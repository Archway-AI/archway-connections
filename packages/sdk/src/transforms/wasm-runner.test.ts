import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, describe, it } from "node:test";
import { promisify } from "node:util";
import { compileWasmModule, inspectWasmModule, loadWasmTransform, MAX_WASM_MODULE_BYTES, parseWasmOutput, WasmModuleRejectedError } from "./wasm-runner.ts";
import type { WasmTransform } from "./wasm-runner.ts";
import {
  constantOutputModule,
  forbiddenImportModule,
  infiniteLoopModule,
  inputLengthModule,
  memoryModule,
  outOfRangeModule,
  startFunctionModule,
  trapModule,
} from "./wasm-fixtures.test.ts";

const loaded: WasmTransform[] = [];
const load = (bytes: Uint8Array): WasmTransform => {
  const t = loadWasmTransform(bytes);
  loaded.push(t);
  return t;
};
after(async () => {
  await Promise.all(loaded.map((t) => t.dispose()));
});

describe("WASM module validation (before any instantiation)", () => {
  it("accepts every well-formed ABI v1 fixture", () => {
    for (const bytes of [constantOutputModule("{}"), inputLengthModule(), infiniteLoopModule(), trapModule(), outOfRangeModule()]) {
      assert.equal(WebAssembly.validate(new Uint8Array(bytes)), true);
      assert.doesNotThrow(() => compileWasmModule(bytes));
    }
  });

  it("rejects a module that imports a host function", () => {
    const bytes = forbiddenImportModule();
    assert.equal(WebAssembly.validate(new Uint8Array(bytes)), true, "the fixture is valid WebAssembly; only the ABI refuses it");
    assert.throws(() => inspectWasmModule(bytes), (e: unknown) => e instanceof WasmModuleRejectedError && /imports/.test(e.message));
    assert.throws(() => loadWasmTransform(bytes), WasmModuleRejectedError);
  });

  it("rejects memory above 16 pages, memory with no maximum, and shared memory", () => {
    assert.throws(() => compileWasmModule(memoryModule({ min: 1, max: 17 })), /16 pages/);
    assert.throws(() => compileWasmModule(memoryModule({ min: 1 })), /maximum/);
    assert.throws(() => compileWasmModule(memoryModule({ min: 1, max: 1, flags: 0x03 })), /shared/);
    assert.doesNotThrow(() => compileWasmModule(memoryModule({ min: 1, max: 16 })));
  });

  it("rejects a start function, garbage bytes and oversized modules", () => {
    assert.throws(() => compileWasmModule(startFunctionModule()), /start function/);
    assert.throws(() => compileWasmModule(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9])), /not a WebAssembly/);
    assert.throws(() => compileWasmModule(new Uint8Array(MAX_WASM_MODULE_BYTES + 1)), /exceeds/);
  });
});

describe("WASM execution in the worker sandbox", () => {
  it("runs a real module that reads its input and returns new properties, deterministically", async () => {
    const t = load(inputLengthModule());
    const input = { abi: 1, consent_scope: "analytics", event: { event_name: "page_view", properties: { plan: "pro" } } };
    const expected = Buffer.byteLength(JSON.stringify(input), "utf8");
    const first = await t.run(input);
    const second = await t.run(input);
    assert.deepEqual(first, { ok: true, output: { action: "keep", event_name: "wasm_seen", properties: { input_len: expected } } });
    assert.deepEqual(second, first);
    const longer = await t.run({ ...input, padding: "x".repeat(10_000) });
    assert.equal(longer.ok && longer.output.action === "keep" && longer.output.properties.input_len, expected + 10_000 + ',"padding":""'.length);
  });

  it("returns a drop decision from a real module", async () => {
    const t = load(constantOutputModule('{"action":"drop","reason":"wasm_policy"}'));
    assert.deepEqual(await t.run({}), { ok: true, output: { action: "drop", reason: "wasm_policy" } });
  });

  it("terminates (loop (br 0)) within the timeout, keeps the host responsive, and recovers on the next call", async () => {
    const t = load(infiniteLoopModule());
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 5);
    const started = performance.now();
    const result = await t.run({}, { timeoutMs: 25 });
    const elapsed = performance.now() - started;
    clearInterval(ticker);
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.code, "wasm_timeout");
    assert.ok(elapsed < 2000, `took ${elapsed} ms`);
    assert.ok(ticks > 0, "the host event loop kept running while the module looped");
    const again = await t.run({}, { timeoutMs: 10 });
    assert.equal(!again.ok && again.code, "wasm_timeout", "a fresh worker replaces the terminated one");
  });

  it("clamps the timeout to 100 ms", async () => {
    const t = load(infiniteLoopModule());
    const started = performance.now();
    const result = await t.run({}, { timeoutMs: 60_000 });
    assert.equal(!result.ok && result.code, "wasm_timeout");
    assert.ok(performance.now() - started < 2000);
  });

  it("reports traps and out-of-range output pointers", async () => {
    assert.equal(((r) => !r.ok && r.code)(await load(trapModule()).run({})), "wasm_trap");
    assert.equal(((r) => !r.ok && r.code)(await load(outOfRangeModule()).run({})), "wasm_abi_violation");
  });

  it("refuses output that uses __proto__, constructor or prototype keys", async () => {
    for (const output of [
      '{"action":"keep","properties":{"__proto__":{"polluted":true}}}',
      '{"action":"keep","properties":{"a":{"b":{"constructor":{"prototype":{"x":1}}}}}}',
    ]) {
      const result = await load(constantOutputModule(output)).run({});
      assert.equal(!result.ok && result.code, "wasm_invalid_output");
    }
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it("refuses invalid JSON, invalid UTF-8 and any field beyond properties, event_name or a drop", async () => {
    for (const output of [
      '{"action":"keep",',
      [0xff, 0xfe, 0xfd],
      '{"action":"keep","properties":{},"consent":{"scope":"marketing"}}',
      '{"action":"keep","properties":{},"event_id":"forged_000001"}',
      '{"action":"keep","properties":{},"traits":{"email":"a@b.co"}}',
      '{"action":"keep","event_name":"Bad Name","properties":{}}',
      '{"action":"drop","reason":"contains an email a@b.co"}',
    ]) {
      const result = await load(constantOutputModule(output)).run({});
      assert.equal(!result.ok && result.code, "wasm_invalid_output", `accepted ${String(output)}`);
    }
  });

  it("holds the event loop open during a call and lets a script exit without dispose()", async () => {
    const here = (f: string) => JSON.stringify(new URL(f, import.meta.url).href);
    const script = [
      `import { loadWasmTransform } from ${here("./wasm-runner.ts")};`,
      `import { constantOutputModule } from ${here("./wasm-fixtures.test.ts")};`,
      `const r = await loadWasmTransform(constantOutputModule('{"action":"drop","reason":"x"}')).run({});`,
      "console.log(r.ok && r.output.action);",
    ].join("\n");
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { timeout: 15_000 });
    assert.equal(stdout.trim(), "drop");
  });

  it("refuses input over 64 KiB before calling the module", async () => {
    const result = await load(inputLengthModule()).run({ big: "x".repeat(70_000) });
    assert.equal(!result.ok && result.code, "wasm_input_too_large");
  });
});

describe("parseWasmOutput", () => {
  it("refuses deep nesting, too many properties and unstorable strings", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 20; i++) deep = { k: deep };
    assert.equal(parseWasmOutput(JSON.stringify({ action: "keep", properties: { deep } })).ok, false);
    const many = Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`p${i}`, i]));
    assert.equal(parseWasmOutput(JSON.stringify({ action: "keep", properties: many })).ok, false);
    assert.equal(parseWasmOutput('{"action":"keep","properties":{"a":"\\u0000"}}').ok, false);
    assert.equal(parseWasmOutput('{"action":"keep","properties":{"a":"\\ud800"}}').ok, false);
    assert.equal(parseWasmOutput('{"action":"keep","properties":{"a":"ok"}}').ok, true);
  });
});
