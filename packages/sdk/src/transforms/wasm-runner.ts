// Tier 2: runs an operator's WebAssembly transform (Archway Transform WASM ABI v1) in a worker thread with no imports, bounded memory and a hard timeout.
// The module gets an empty import object, so it has no clock, randomness, network or filesystem. It sees only the readable view of a gated event and
// can return only new properties, a new event name, or a drop decision. Anything else is refused.
import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { z } from "zod";
import { BLOCKED_KEYS, MAX_OUTPUT_PROPERTIES, MAX_PATH_DEPTH, MAX_TRANSFORM_JSON_BYTES, TransformEventNameSchema } from "./ast.ts";

export const WASM_ABI_VERSION = 1;
export const MAX_WASM_MODULE_BYTES = 256 * 1024;
export const MAX_WASM_MEMORY_PAGES = 16;
export const DEFAULT_WASM_TIMEOUT_MS = 25;
export const MAX_WASM_TIMEOUT_MS = 100;
const MAX_OUTPUT_NODES = 4096;

export const WasmTransformOutputSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("keep"), event_name: TransformEventNameSchema.optional(), properties: z.record(z.string().max(256), z.unknown()) }),
  z.strictObject({ action: z.literal("drop"), reason: z.string().regex(/^[a-z0-9_.:-]{1,64}$/) }),
]);
export type WasmTransformOutput = z.infer<typeof WasmTransformOutputSchema>;

export type WasmErrorCode = "wasm_input_too_large" | "wasm_timeout" | "wasm_trap" | "wasm_crashed" | "wasm_abi_violation" | "wasm_invalid_output";
export type WasmRunResult = { ok: true; output: WasmTransformOutput } | { ok: false; code: WasmErrorCode; message: string };

export class WasmModuleRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WasmModuleRejectedError";
  }
}

/** A compiled, validated module with its own worker. The worker starts on the first run and is replaced after a timeout or crash. */
export interface WasmTransform {
  readonly sha256: string;
  run(input: unknown, opts?: { timeoutMs?: number }): Promise<WasmRunResult>;
  dispose(): Promise<void>;
}

function readU32(bytes: Uint8Array, at: number): { value: number; next: number } {
  let value = 0;
  for (let shift = 0, i = at; shift < 35; shift += 7, i++) {
    if (i >= bytes.length) throw new WasmModuleRejectedError("truncated LEB128");
    const b = bytes[i]!;
    value += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return { value, next: i + 1 };
  }
  throw new WasmModuleRejectedError("LEB128 too long");
}

/**
 * Checks the binary before V8 compiles it: size, header, known sections only, no imports, no start function,
 * exactly one memory with a declared maximum of at most 16 pages (1 MiB), not shared and not 64-bit.
 */
export function inspectWasmModule(bytes: Uint8Array): void {
  if (bytes.byteLength > MAX_WASM_MODULE_BYTES) throw new WasmModuleRejectedError(`module exceeds ${MAX_WASM_MODULE_BYTES} bytes`);
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  if (bytes.byteLength < 8 || header.some((b, i) => bytes[i] !== b)) throw new WasmModuleRejectedError("not a WebAssembly 1.0 binary");
  let at = 8;
  let memories = 0;
  while (at < bytes.byteLength) {
    const id = bytes[at]!;
    const size = readU32(bytes, at + 1);
    const body = size.next;
    const end = body + size.value;
    if (end > bytes.byteLength) throw new WasmModuleRejectedError("section overruns the module");
    if (id > 12) throw new WasmModuleRejectedError(`unknown section id ${id}`);
    if (id === 2 && readU32(bytes, body).value > 0) throw new WasmModuleRejectedError("module declares imports; ABI v1 allows none");
    if (id === 8) throw new WasmModuleRejectedError("module declares a start function; ABI v1 allows none");
    if (id === 5) {
      const count = readU32(bytes, body);
      memories++;
      if (count.value !== 1) throw new WasmModuleRejectedError("module must declare exactly one memory");
      const flags = bytes[count.next];
      if (flags !== 0x01) throw new WasmModuleRejectedError(`memory must declare a maximum of at most ${MAX_WASM_MEMORY_PAGES} pages and be neither shared nor 64-bit`);
      const min = readU32(bytes, count.next + 1);
      const max = readU32(bytes, min.next);
      if (max.value > MAX_WASM_MEMORY_PAGES || min.value > max.value) throw new WasmModuleRejectedError(`memory maximum exceeds ${MAX_WASM_MEMORY_PAGES} pages`);
    }
    at = end;
  }
  if (memories !== 1) throw new WasmModuleRejectedError("module must declare exactly one memory");
}

/** Inspects, compiles and checks the exports of a module. Throws WasmModuleRejectedError; never runs module code. */
export function compileWasmModule(bytes: Uint8Array): WebAssembly.Module {
  // A private copy: the caller (or another thread, for a shared buffer) cannot change the bytes between inspection and compilation.
  const own = new Uint8Array(bytes);
  inspectWasmModule(own);
  let mod: WebAssembly.Module;
  try {
    mod = new WebAssembly.Module(own);
  } catch {
    throw new WasmModuleRejectedError("module failed WebAssembly validation");
  }
  if (WebAssembly.Module.imports(mod).length > 0) throw new WasmModuleRejectedError("module declares imports; ABI v1 allows none");
  const kinds = new Map(WebAssembly.Module.exports(mod).map((e) => [e.name, e.kind]));
  if (kinds.get("memory") !== "memory" || kinds.get("alloc") !== "function" || kinds.get("transform") !== "function") {
    throw new WasmModuleRejectedError("module must export memory, alloc(len) -> ptr and transform(ptr, len) -> i64");
  }
  return mod;
}

// The worker body. Fixed source, never built from input. Each call gets a fresh instance, so no state survives from one event to the next.
const WORKER_SOURCE = `
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const mod = workerData.module;
const MAX_OUT = workerData.maxOutputBytes;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
parentPort.on("message", (msg) => {
  let reply;
  try {
    const exports = new WebAssembly.Instance(mod, {}).exports;
    if (exports.alloc.length !== 1 || exports.transform.length !== 2) throw new Error("abi:signature");
    const input = encoder.encode(msg.input);
    const ptr = exports.alloc(input.length) >>> 0;
    if (ptr + input.length > exports.memory.buffer.byteLength) throw new Error("abi:alloc");
    new Uint8Array(exports.memory.buffer, ptr, input.length).set(input);
    const packed = exports.transform(ptr, input.length);
    if (typeof packed !== "bigint") throw new Error("abi:return");
    const outPtr = Number(BigInt.asUintN(64, packed) >> 32n);
    const outLen = Number(BigInt.asUintN(32, packed));
    if (outLen > MAX_OUT || outPtr + outLen > exports.memory.buffer.byteLength) throw new Error("abi:output_range");
    const bytes = new Uint8Array(exports.memory.buffer, outPtr, outLen);
    try {
      reply = { id: msg.id, ok: true, output: decoder.decode(bytes) };
    } catch {
      reply = { id: msg.id, ok: false, code: "wasm_invalid_output" };
    }
  } catch (e) {
    reply = { id: msg.id, ok: false, code: e instanceof WebAssembly.RuntimeError ? "wasm_trap" : "wasm_abi_violation" };
  }
  parentPort.postMessage(reply);
});
parentPort.postMessage({ ready: true });
`;

const fail = (code: WasmErrorCode, message: string): WasmRunResult => ({ ok: false, code, message });

/** Walks parsed output without recursion: refuses prototype keys, deep nesting, huge trees and strings Postgres cannot store. */
function unsafeTreeReason(root: unknown): string | undefined {
  const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (++nodes > MAX_OUTPUT_NODES) return "output has too many values";
    if (typeof value === "string") {
      if (value.includes("\u0000") || !value.isWellFormed()) return "output has a string that cannot be stored";
      continue;
    }
    if (typeof value !== "object" || value === null) continue;
    if (depth > MAX_PATH_DEPTH + 1) return "output nests too deeply";
    for (const [key, child] of Object.entries(value)) {
      if (BLOCKED_KEYS.has(key)) return "output uses a forbidden key (__proto__, constructor or prototype)";
      if (key.includes("\u0000") || !key.isWellFormed()) return "output has a key that cannot be stored";
      stack.push({ value: child, depth: depth + 1 });
    }
  }
  return undefined;
}

/** Parses and checks the module's raw output text. Exported so the same checks can be tested and reused offline. */
export function parseWasmOutput(text: string): WasmRunResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("wasm_invalid_output", "output is not valid JSON");
  }
  const unsafe = unsafeTreeReason(parsed);
  if (unsafe) return fail("wasm_invalid_output", unsafe);
  const checked = WasmTransformOutputSchema.safeParse(parsed);
  if (!checked.success) return fail("wasm_invalid_output", "output does not match the ABI v1 output schema");
  if (checked.data.action === "keep" && Object.keys(checked.data.properties).length > MAX_OUTPUT_PROPERTIES) {
    return fail("wasm_invalid_output", `output has more than ${MAX_OUTPUT_PROPERTIES} properties`);
  }
  return { ok: true, output: checked.data };
}

const ABI_MESSAGES: Partial<Record<WasmErrorCode, string>> = {
  wasm_trap: "module trapped",
  wasm_abi_violation: "module broke the ABI v1 calling contract",
  wasm_invalid_output: "module output is not valid UTF-8",
};

export const clampWasmTimeout = (ms: number | undefined): number => Math.min(Math.max(Math.trunc(ms ?? DEFAULT_WASM_TIMEOUT_MS), 1), MAX_WASM_TIMEOUT_MS);

/** Validates and compiles a module now; the worker starts on the first run. */
export function loadWasmTransform(bytes: Uint8Array): WasmTransform {
  const own = new Uint8Array(bytes);
  const mod = compileWasmModule(own);
  const sha256 = createHash("sha256").update(own).digest("hex");
  let worker: Worker | undefined;
  let online: Promise<void> | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  let seq = 0;

  const forget = (w: Worker): void => {
    if (worker === w) {
      worker = undefined;
      online = undefined;
    }
  };

  const spawn = (): { w: Worker; ready: Promise<void> } => {
    if (worker && online) return { w: worker, ready: online };
    const w = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { module: mod, maxOutputBytes: MAX_TRANSFORM_JSON_BYTES },
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 4 },
    });
    w.unref();
    // A worker that dies while idle is replaced on the next run. Without these listeners an 'error' event would crash the host.
    w.on("error", () => forget(w));
    w.on("exit", () => forget(w));
    worker = w;
    online = new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        w.off("message", onReady);
        w.off("error", onErr);
        w.off("exit", onExit);
      };
      const onReady = (msg: { ready?: boolean }): void => {
        if (msg?.ready === true) {
          cleanup();
          resolve();
        }
      };
      const onErr = (err: Error): void => {
        cleanup();
        reject(err);
      };
      const onExit = (): void => {
        cleanup();
        reject(new Error("worker exited before start"));
      };
      w.on("message", onReady);
      w.once("error", onErr);
      w.once("exit", onExit);
    });
    return { w, ready: online };
  };

  const exec = async (json: string, timeoutMs: number): Promise<WasmRunResult> => {
    const { w, ready } = spawn();
    // Idle workers are unref'd; a call in flight (start-up included) must hold the event loop open or a script could exit mid-await.
    w.ref();
    try {
      return await call(w, ready, json, timeoutMs);
    } finally {
      w.unref();
    }
  };

  const call = async (w: Worker, ready: Promise<void>, json: string, timeoutMs: number): Promise<WasmRunResult> => {
    try {
      await ready;
    } catch {
      forget(w);
      return fail("wasm_crashed", "worker failed to start");
    }
    return new Promise<WasmRunResult>((resolve) => {
      const id = ++seq;
      const finish = (result: WasmRunResult): void => {
        clearTimeout(timer);
        w.off("message", onMessage);
        w.off("error", onGone);
        w.off("exit", onGone);
        resolve(result);
      };
      const onMessage = (msg: { id: number; ok: boolean; output?: string; code?: WasmErrorCode }): void => {
        if (msg.id !== id) return;
        if (msg.ok && typeof msg.output === "string") finish(parseWasmOutput(msg.output));
        else {
          const code = msg.code ?? "wasm_abi_violation";
          finish(fail(code, ABI_MESSAGES[code] ?? "module failed"));
        }
      };
      const onGone = (): void => {
        forget(w);
        finish(fail("wasm_crashed", "worker stopped during the call"));
      };
      // The timer runs on the host's event loop, which a looping module cannot block. terminate() stops V8 mid-loop.
      const timer = setTimeout(() => {
        forget(w);
        finish(fail("wasm_timeout", `module ran longer than ${timeoutMs} ms`));
        void w.terminate();
      }, timeoutMs);
      w.on("message", onMessage);
      w.on("error", onGone);
      w.on("exit", onGone);
      w.postMessage({ id, input: json });
    });
  };

  return {
    sha256,
    run(input, opts) {
      const json = JSON.stringify(input);
      if (Buffer.byteLength(json, "utf8") > MAX_TRANSFORM_JSON_BYTES) return Promise.resolve(fail("wasm_input_too_large", `input exceeds ${MAX_TRANSFORM_JSON_BYTES} bytes`));
      const timeoutMs = clampWasmTimeout(opts?.timeoutMs);
      // One call at a time per module, so each call gets its whole budget.
      const result = tail.then(() => exec(json, timeoutMs));
      tail = result.catch(() => undefined);
      return result;
    },
    async dispose() {
      const w = worker;
      worker = undefined;
      online = undefined;
      if (w) await w.terminate();
    },
  };
}
