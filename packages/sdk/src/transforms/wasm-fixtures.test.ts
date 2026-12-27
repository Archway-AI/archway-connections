// Real WebAssembly binaries for the runner and pipeline tests, built byte by byte by a tiny encoder (no wabt, no mocks).
// Named *.test.ts so the build skips it; it registers no tests of its own.

const I32 = 0x7f;
const I64 = 0x7e;

const u32 = (n: number): number[] => {
  const out: number[] = [];
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n !== 0) b |= 0x80;
    out.push(b);
  } while (n !== 0);
  return out;
};
const s64 = (value: bigint): number[] => {
  const out: number[] = [];
  let n = value;
  for (;;) {
    const b = Number(n & 0x7fn);
    n >>= 7n;
    const last = (n === 0n && (b & 0x40) === 0) || (n === -1n && (b & 0x40) !== 0);
    out.push(last ? b : b | 0x80);
    if (last) return out;
  }
};
const s32 = (n: number): number[] => s64(BigInt(n));
const bytesOf = (s: string | number[]): number[] => (typeof s === "string" ? [...new TextEncoder().encode(s)] : s);
const name = (s: string | number[]): number[] => { const b = bytesOf(s); return [...u32(b.length), ...b]; };
const vec = (items: number[][]): number[] => [...u32(items.length), ...items.flat()];
const section = (id: number, body: number[]): number[] => [id, ...u32(body.length), ...body];

/** Opcodes used by the fixtures. */
export const op = {
  unreachable: 0x00, loop: 0x03, end: 0x0b, br: 0x0c, br_if: 0x0d,
  local_get: 0x20, local_set: 0x21, local_tee: 0x22, i32_store8: 0x3a,
  i32_const: 0x41, i64_const: 0x42, i32_add: 0x6a, i32_sub: 0x6b, i32_div_u: 0x6e, i32_rem_u: 0x70,
  i64_or: 0x84, i64_extend_i32_u: 0xad, void: 0x40,
} as const;

type FuncDef = { type: number; i32Locals?: number; body: number[] };
export type ModuleDef = {
  types: [params: number[], results: number[]][];
  imports?: { module: string; field: string; type: number }[];
  funcs: FuncDef[];
  memory?: { min: number; max?: number; flags?: number };
  exports: [name: string, kind: 0 | 2, index: number][];
  start?: number;
  data?: { offset: number; bytes: string | number[] }[];
};

/** Encodes a module in the WebAssembly 1.0 binary format. */
export function assemble(def: ModuleDef): Uint8Array {
  const out = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  out.push(...section(1, vec(def.types.map(([p, r]) => [0x60, ...u32(p.length), ...p, ...u32(r.length), ...r]))));
  if (def.imports) out.push(...section(2, vec(def.imports.map((i) => [...name(i.module), ...name(i.field), 0x00, ...u32(i.type)]))));
  out.push(...section(3, vec(def.funcs.map((f) => u32(f.type)))));
  if (def.memory) {
    const { min, max, flags = max === undefined ? 0x00 : 0x01 } = def.memory;
    out.push(...section(5, vec([[flags, ...u32(min), ...(max === undefined ? [] : u32(max))]])));
  }
  out.push(...section(7, vec(def.exports.map(([n, kind, index]) => [...name(n), kind, ...u32(index)]))));
  if (def.start !== undefined) out.push(...section(8, u32(def.start)));
  out.push(...section(10, vec(def.funcs.map((f) => {
    const body = [...(f.i32Locals ? vec([[...u32(f.i32Locals), I32]]) : [0x00]), ...f.body, op.end];
    return [...u32(body.length), ...body];
  }))));
  if (def.data) out.push(...section(11, vec(def.data.map((d) => [0x00, op.i32_const, ...s32(d.offset), op.end, ...name(d.bytes)]))));
  return new Uint8Array(out);
}

const ALLOC = 0;
const TRANSFORM = 1;
/** Every ABI v1 module here: memory of 2 pages (max 2), alloc always returns 1024, transform(ptr, len) -> i64 packed (ptr << 32 | len). */
function abiModule(transformBody: number[], opts: { data?: ModuleDef["data"]; i32Locals?: number; memory?: ModuleDef["memory"] } = {}): Uint8Array {
  return assemble({
    types: [[[I32], [I32]], [[I32, I32], [I64]]],
    funcs: [
      { type: 0, body: [op.i32_const, ...s32(1024)] },
      { type: 1, i32Locals: opts.i32Locals, body: transformBody },
    ],
    memory: opts.memory ?? { min: 2, max: 2 },
    exports: [["memory", 2, 0], ["alloc", 0, ALLOC], ["transform", 0, TRANSFORM]],
    data: opts.data,
  });
}

/** A module whose transform returns fixed bytes stored at offset 0. */
export function constantOutputModule(output: string | number[]): Uint8Array {
  const length = bytesOf(output).length;
  return abiModule([op.i64_const, ...s64(BigInt(length))], { data: [{ offset: 0, bytes: output }] });
}

const INPUT_LEN_PREFIX = '{"action":"keep","event_name":"wasm_seen","properties":{"input_len":';
/**
 * A module that reads its input: it writes `{"action":"keep","event_name":"wasm_seen","properties":{"input_len":<len>}}`,
 * converting the input byte length to decimal digits in WebAssembly.
 */
export function inputLengthModule(): Uint8Array {
  const base = 512;
  const p = INPUT_LEN_PREFIX.length;
  const [len, n, count, pos] = [1, 2, 3, 4]; // local 0 is ptr; only the input length is used
  const body = [
    op.local_get, len, op.local_set, n,
    op.i32_const, ...s32(0), op.local_set, count,
    op.loop, op.void, // count the digits
    op.local_get, count, op.i32_const, ...s32(1), op.i32_add, op.local_set, count,
    op.local_get, n, op.i32_const, ...s32(10), op.i32_div_u, op.local_tee, n,
    op.br_if, 0,
    op.end,
    op.i32_const, ...s32(base + p), op.local_get, count, op.i32_add, op.local_set, pos, // pos = one past the last digit
    op.local_get, pos, op.i32_const, ...s32(0x7d), op.i32_store8, 0, 0, // "}}"
    op.local_get, pos, op.i32_const, ...s32(0x7d), op.i32_store8, 0, 1,
    op.local_get, len, op.local_set, n,
    op.loop, op.void, // write digits right to left
    op.local_get, pos, op.i32_const, ...s32(1), op.i32_sub, op.local_set, pos,
    op.local_get, pos, op.local_get, n, op.i32_const, ...s32(10), op.i32_rem_u, op.i32_const, ...s32(48), op.i32_add, op.i32_store8, 0, 0,
    op.local_get, n, op.i32_const, ...s32(10), op.i32_div_u, op.local_tee, n,
    op.br_if, 0,
    op.end,
    op.i64_const, ...s64(BigInt(base) << 32n), op.local_get, count, op.i32_const, ...s32(p + 2), op.i32_add, op.i64_extend_i32_u, op.i64_or,
  ];
  return abiModule(body, { i32Locals: 3, data: [{ offset: base, bytes: INPUT_LEN_PREFIX }] });
}

/** `(loop (br 0))`: never returns. */
export const infiniteLoopModule = (): Uint8Array => abiModule([op.loop, op.void, op.br, 0, op.end, op.i64_const, 0]);
/** Traps on its first instruction. */
export const trapModule = (): Uint8Array => abiModule([op.unreachable]);
/** Returns a pointer far past the end of its memory. */
export const outOfRangeModule = (): Uint8Array => abiModule([op.i64_const, ...s64((0x7fff0000n << 32n) | 100n)]);

/** Declares memory with the given limits (e.g. 17 pages, or no maximum). */
export const memoryModule = (memory: NonNullable<ModuleDef["memory"]>): Uint8Array => abiModule([op.i64_const, 0], { memory });

/** Imports a host function `env.now`: the clock that ABI v1 forbids. */
export function forbiddenImportModule(): Uint8Array {
  return assemble({
    types: [[[I32], [I32]], [[I32, I32], [I64]]],
    imports: [{ module: "env", field: "now", type: 0 }],
    funcs: [{ type: 0, body: [op.i32_const, ...s32(1024)] }, { type: 1, body: [op.i64_const, 0] }],
    memory: { min: 1, max: 1 },
    exports: [["memory", 2, 0], ["alloc", 0, 1], ["transform", 0, 2]],
  });
}

/** Declares a start function, which would run code at instantiation. */
export function startFunctionModule(): Uint8Array {
  return assemble({
    types: [[[I32], [I32]], [[I32, I32], [I64]], [[], []]],
    funcs: [{ type: 0, body: [op.i32_const, ...s32(1024)] }, { type: 1, body: [op.i64_const, 0] }, { type: 2, body: [] }],
    memory: { min: 1, max: 1 },
    exports: [["memory", 2, 0], ["alloc", 0, 0], ["transform", 0, 1]],
    start: 2,
  });
}
