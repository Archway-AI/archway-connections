# Transforms: per-destination event shaping after the consent gate

A transform reshapes one event for one destination. It can rename or drop the event and edit its properties. It cannot touch consent, identity, traits, click ids, the event id, the tenant or the source. It always runs after the consent gate, and the gate runs again on its output.

There are two tiers in one pipeline:

- **Tier 1, declarative ops.** A JSON list of up to 64 operations. No code runs. This covers most needs: rename, copy, coerce, map values, hash, build a label, keep a list of keys.
- **Tier 2, WebAssembly.** An operator's own module for logic the ops cannot express. It runs in a worker thread with no imports, at most 1 MiB of memory and a hard timeout of at most 100 ms.

The pipeline implementation lives in `packages/sdk/src/transforms/` and is wired into live delivery routing (`packages/server/src/router.ts`), the delivery worker (`packages/server/src/worker.ts`), admin `/test-send` previews (`packages/server/src/app.ts`), and declarative config-as-code (`packages/server/src/config-as-code.ts`).

## Live router execution and consent re-gating

1. **Validation at save, config-as-code, and routing time.** Admin destination create/update, config-as-code validation/apply, and `router.ts` (`parseDestConfig` / `decide` / `planBatchDeliveries`) validate `config.transform` with `parseTransformSpec`. Invalid transform specs fail closed (`400` on write, `skipped` with `"invalid destination transform config"` in the router) and never queue deliveries.
2. **Consent gate before transform.** The router enforces event filters, applies `applyConsentGate`, and checks the destination consent category before queueing. At delivery time (and in `/test-send`), `applyDestinationTransform` gates the event again and verifies the destination consent category (honoring GPC and purpose caps) before running any transform step.
3. **Immutable protected fields and clean `drop_event` handling.** Only `event_name` and `properties` come from the transform output; `consent`, `identity`, `traits`, `context` (including click ids), `event_id`, `tenant_id`, and `source` are restored from the gated input. A `drop_event` outcome suppresses delivery cleanly as `skipped` (never entering an error retry loop); transform runtime errors (such as `wasm_timeout` or output bounds violations) fail closed as terminal `dropped`.
4. **Mandatory post-transform consent re-gating.** Before the transformed event is passed to the destination adapter, `applyDestinationTransform` re-runs `applyConsentGate` at the event's effective delivery scope (including GPC and covering withdrawals) and re-checks the destination consent category. This prevents a declarative op or WASM module from bypassing GPC or marketing consent or re-introducing blocked envelope fields (`identity.user_id`, `traits`, ad click IDs, device IDs) or known identity-link property keys (`IDENTITY_LINK_PROPERTY_KEYS` such as `email`, `phone`, `order_id`, `customer_id`, `checkout_id`, `transaction_id`, `conversion_key`, `previous_id`, `household_id`). The gate enforces policy on known schema fields rather than scanning arbitrary free-form property values for personal data, so operators remain responsible for keeping personal data out of custom property keys.

## The spec (`archway.transform/1`)

```json
{
  "version": "archway.transform/1",
  "name": "ga4 shaping",
  "ops": [
    { "op": "drop_event", "reason": "internal traffic", "when": "properties.internal == true" },
    { "op": "rename_event", "to": "sign_up", "when": "event_name == \"signup_completed\"" },
    { "op": "rename", "from": "properties.value_minor", "target": "properties.value_cents" },
    { "op": "coerce", "target": "properties.quantity", "to": "integer" },
    { "op": "map_enum", "target": "properties.plan", "mapping": { "pro-annual": "pro", "pro-monthly": "pro" }, "default": "other" },
    { "op": "hash_sha256", "from": "traits.email", "target": "properties.email_sha256" },
    { "op": "template", "target": "properties.label", "template": "{{event_name}} on {{context.page_path}}", "maxLength": 128 },
    { "op": "allowlist_properties", "keys": ["value_cents", "quantity", "plan", "email_sha256", "label"] }
  ]
}
```

Ops run in order. Each sees the result of the ones before it. Every op except `allowlist_properties` takes an optional `when`: a filter in the same AST or DSL as destination filters (`packages/sdk/src/filter.ts`). The filter reads the event as it stands at that step, after the consent gate.

| Op | Fields | What it does |
|---|---|---|
| `rename_event` | `to` | Sets `event_name`. `to` must be lower snake case, as in the envelope. |
| `drop_event` | `reason` | Stops the pipeline. The result is `{ kind: "drop", reason }`. |
| `set` | `target`, `value`, `overwrite?` | Writes a string (up to 1,024 characters), finite number, boolean or null. `overwrite` defaults to true. With false, an existing value is kept. |
| `copy` | `from`, `target`, `path_mode?` | Copies a readable value (a deep copy). A missing source is skipped. See [Segment path mode](#segment-path-mode). |
| `rename` | `from`, `target` | Moves a property. A missing source is skipped. |
| `delete` | `target` | Removes a property. |
| `coerce` | `target`, `to` | `string`, `number`, `integer`, `boolean`, `lowercase`, `uppercase` or `trim`. A value that cannot be converted is left alone and the trace says `not_coercible`. `number` accepts decimal text only (not `0x10`, not empty). `boolean` accepts true/false, 1/0, yes/no, y/n, on/off. |
| `map_enum` | `target`, `mapping`, `default?` | Looks the value up (as text) in `mapping`. With no match, writes `default` if given, else leaves the value. |
| `hash_sha256` | `from`, `target`, `normalize?` | Writes the lowercase hex SHA-256 of a string or number. `normalize` is `trim_lower` (default), `digits` (keep 0-9, for phones) or `none`. A value that is already a SHA-256 hex digest is written as is, lowercased, so nothing is hashed twice. |
| `template` | `target`, `template`, `maxLength?` | Fills `{{path}}` placeholders from readable paths. Missing values and objects become empty text. Output is cut to `maxLength` (default 256, max 1,024) by code point. At most 16 placeholders. There is no escape for a literal `{{`. |
| `allowlist_properties` | `keys` | Keeps only the listed top-level property keys. |
| `wasm` | `module_sha256`, `timeout_ms?` | Runs a Tier 2 module. See below. |

### Paths

- **Writable:** `properties.<key>[.<key>...]` only. `event_name` changes only through `rename_event`.
- **Readable** (`copy`, `template`, WASM input): `event_name`, `type`, `source`, `environment`, `occurred_at`, `properties.*`, `context.page_url`, `context.page_path`, `context.title`, `context.referrer`, `context.referrer_origin`, `context.locale`, `context.timezone`, `context.campaign.*`, `context.library.*`.
- **Hashable** (`hash_sha256.from`): any readable path, plus `traits.*` and `identity.*`. Hashing is the only way raw identity reaches properties, and it writes only a digest.
- Never readable: `context.ip`, `context.user_agent`, `context.click_ids.*`, `context.device.*`, `event_id` (it can hold an order id, such as `purchase_<order id>`), `consent.*`.

Each segment is an identifier (`[A-Za-z_][A-Za-z0-9_-]*`, up to 64 characters). A path has at most 8 segments. `__proto__`, `constructor` and `prototype` are refused in every segment, in `allowlist_properties.keys`, in `map_enum.mapping` keys and in `when` filters. A property whose key is not an identifier (for example `"Order Total"`) cannot be addressed by an op.

### Segment path mode

For a Segment Actions `@path` mapping such as `$.properties.cart.item`, use the corresponding dot path in a `copy` operation.

```json
{ "op": "copy", "from": "properties.cart.item", "target": "properties.item", "path_mode": "segment" }
```

If `cart` is `null`, `false`, `0` or `""`, this operation copies that value into `properties.item`. Omit `path_mode` to skip the copy in those four cases. Both modes skip a missing field and preserve an explicit null at the end of the path.

This option applies only to `copy` from `properties.*`. It supports the safe dot paths above. Array indexes, quoted keys and other Segment directives are outside its scope. The same consent checks run before and after the transform.

### Bounds

| Bound | Value |
|---|---|
| Ops per spec | 64 |
| WASM steps per spec | 4 |
| Path depth | 8 segments |
| Spec size (serialized) | 64 KiB |
| Output top-level properties | 128 |
| Output properties (serialized) | 64 KiB |

A spec over a bound fails validation. An output over a bound returns `{ kind: "error", code: "output_too_many_properties" | "output_too_large" }`, and the event is not delivered to that destination. An unknown field on any op (for example `"consent": {...}`) fails validation.

## Security invariants

1. **Gate first.** `runTransformPipeline` calls `applyConsentGate(event)` itself before the first op. A caller that forgot to gate still sends nothing unconsented. The gate is idempotent, so gating twice costs nothing.
2. **Only two fields can change.** The ops work on a copy that holds only `event_name` and `properties`. The result is built as `{ ...gated, event_name, properties }`, so every other field is the gated input's own value: `consent`, `source` (trust), `identity`, `traits`, `context` (click ids included), `event_id`, `tenant_id`.
3. **Gate again.** The output is gated once more with the event's own consent. A step that writes `properties.email` or `properties.order_id` under `unknown` or `denied` consent has it removed, and the last trace line lists the removed keys.
4. **No raw identity in properties.** `copy`, `template` and WASM cannot read traits, identity, ip, user agent, click ids, device or the event id. Below `analytics` the first gate has already emptied traits, so `hash_sha256` finds nothing.
5. **Immutable input.** Properties are copied with `structuredClone` before the first op. The input event is never mutated (tested with a deep-frozen event).
6. **No code from the spec.** No `eval`, no `Function`, no operator-supplied regular expression. Templates are split by `indexOf`, not by a pattern.
7. **Deterministic.** No clock and no randomness in either tier. The same spec and event give the same result.
8. **Redacted trace.** A trace line holds the step index, op name, configured target path, an outcome code and, for the final gate, removed key names. It never holds a property value. Error messages are fixed text.

## Running a pipeline

```ts
import { compileTransformPipeline, runTransformPipeline } from "@archwayai/connections-sdk";

const pipeline = compileTransformPipeline(spec, { wasmModules: [moduleBytes] }); // throws TransformSpecError with .issues
const result = await runTransformPipeline(event, pipeline);
// { kind: "keep", event, trace } | { kind: "drop", reason, trace } | { kind: "error", code, message, step? }
await pipeline.dispose(); // on config reload or shutdown
```

Compile once per destination config and reuse the pipeline for every event. Compiling validates the spec and every referenced WASM module but starts no worker and runs no module code.

Outcome codes in the trace: `applied`, `unchanged`, `skipped_condition` (`when` was false), `skipped_missing` (no source value), `not_coercible`, `conflict` (the target path crosses a value that is not an object, or a `rename` moves a value into or out of itself; nothing is written), `dropped`.

To check a spec without compiling it, `parseTransformSpec(raw)` returns `{ ok: true, spec }` or `{ ok: false, issues: [{ path, message }] }`.

### Config-as-code

Destinations accept an optional `config.transform` field using the `archway.transform/1` spec above. Copy-pasteable example using `archway.connections.config/1`:

```json
{
  "schemaVersion": "archway.connections.config/1",
  "destinations": [
    {
      "type": "ga4",
      "name": "GA4 Production",
      "enabled": true,
      "config": {
        "measurementId": "G-EXAMPLE123",
        "transform": {
          "version": "archway.transform/1",
          "ops": [
            { "op": "allowlist_properties", "keys": ["value_cents", "currency", "plan"] }
          ]
        }
      }
    }
  ]
}
```

For Tier 2 WASM steps, add `{ "op": "wasm", "module_sha256": "<64-char lowercase hex SHA-256>", "timeout_ms": 30 }` and register the matching module bytes with the runtime via `deps.transformWasmModules`. Storing modules by digest outside config keeps config small and reviewable, and ensures a module cannot change without its digest changing.

`TransformSpecInput` is the type an author writes (`when` may be a DSL string). `TransformSpec` is the parsed type (`when` is always an AST).

## WASM ABI v1

### Module requirements

Checked before V8 compiles the module, from a private copy of the bytes:

- At most 256 KiB.
- A WebAssembly 1.0 binary with known section ids (0 to 12).
- **No imports at all.** The module is instantiated with `{}`, so it has no clock, randomness, network, filesystem or host calls.
- **No start function.** No code runs at instantiation.
- **Exactly one memory, with a declared maximum of at most 16 pages (1 MiB)**, not shared and not 64-bit. A memory with no maximum is refused.
- Exports `memory`, `alloc(len: i32) -> i32` and `transform(ptr: i32, len: i32) -> i64`.

### Calling contract

For each event, the worker creates a fresh instance (no state survives between events), then:

1. Serializes the input below to UTF-8 JSON (at most 64 KiB, else `wasm_input_too_large`).
2. Calls `alloc(len)` and writes the input at the returned pointer.
3. Calls `transform(ptr, len)`. The i64 result packs the output: `(out_ptr << 32) | out_len`.
4. Reads `out_len` bytes (at most 64 KiB) at `out_ptr` as strict UTF-8 JSON.

Input:

```json
{
  "abi": 1,
  "consent_scope": "analytics",
  "event": {
    "event_name": "page_view", "type": "track", "source": "web", "environment": "production", "occurred_at": "2026-12-11T12:00:00Z",
    "properties": { "plan": "pro" },
    "context": { "page_url": "...", "page_path": "/pricing", "title": "...", "referrer": null, "referrer_origin": null, "locale": "en-US", "timezone": null, "campaign": { "source": "newsletter" }, "library": null }
  }
}
```

The `event` is the readable view: the same paths `copy` may read. `properties` are the current properties after earlier steps.

Output, one of:

```json
{ "action": "keep", "event_name": "optional_new_name", "properties": { "...": "the complete new properties" } }
{ "action": "drop", "reason": "bot_traffic" }
```

`properties` replaces the current properties. A drop `reason` is 1 to 64 characters of `a-z 0-9 _ . : -`, so a module cannot put event data into the reason.

The output is refused (`wasm_invalid_output`) when it is not valid UTF-8 or JSON, has any field besides these, has a bad event name, uses a `__proto__`, `constructor` or `prototype` key at any depth, nests deeper than 9 levels, has more than 4,096 values or more than 128 top-level properties, or holds a NUL or a lone surrogate (Postgres refuses both).

### Execution limits

- Each module gets one worker thread, started on first use, with `resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 4 }`, an empty `env` and no `execArgv`. The worker's JavaScript is a fixed string in `wasm-runner.ts`.
- Calls to one module run one at a time, and each call gets its whole budget.
- The timeout is `timeout_ms` (default 25 ms, clamped to 1 to 100 ms). It starts when the input is posted to a running worker, so worker start-up does not count. On timeout the host calls `worker.terminate()`, which stops V8 even inside `(loop (br 0))`, and returns `wasm_timeout`. The next call starts a fresh worker. The host's event loop is never blocked.
- Idle workers are unref'd and never keep a process alive. A call in flight holds the process open.

### Performance and `eventFilter` best practices

- Always pair Tier 2 `wasm` transforms with a destination `eventFilter` (`include`, `exclude`, or `when`) and/or per-step `when` predicates so high-volume events (such as `page_view`) are filtered out at routing time before queueing or invoking a WASM worker thread.
- When every op in `config.transform` carries a `when` filter proven false using only consent-invariant envelope fields (`event_name`, `type`, `source`, `environment`, `event_id`, `tenant_id`, `occurred_at`), `router.ts` proves the transform cannot run even after consent re-gating and evaluates `adapter.route`/`map` immediately instead of deferring unmappable events to the worker. Predicates referencing fields that re-gating or a covering withdrawal can change (such as `consent.scope`, `traits.*`, `context.*`, or `properties.*`) are conservatively deferred to the worker.

Error codes: `wasm_input_too_large`, `wasm_timeout`, `wasm_trap` (the module trapped), `wasm_crashed` (the worker died, for example out of memory), `wasm_abi_violation` (bad pointer, bad return type), `wasm_invalid_output`. Each one makes the pipeline return `{ kind: "error", code, message, step }`, and the event is not delivered to that destination.

Determinism caveat: WebAssembly float NaN bit patterns are not fully specified. A module that serializes NaN payloads byte for byte may differ across CPUs. JSON has no NaN, so this matters only to modules that print raw bits.

## Testing offline

`previewTransform(spec, event, { wasmModules })` compiles, runs once and disposes. It returns `{ ok: false, issues }` for a bad spec, or `{ ok: true, result, changes }`, where `changes` lists added, removed and changed property paths and any event rename. It lists paths, never values; the values are in `result.event`.

```ts
import { parseEvent } from "@archwayai/connections-spec";
import { previewTransform } from "@archwayai/connections-sdk";

const { event } = parseEvent(sampleJson) as { ok: true; event: ArchwayEvent };
const preview = await previewTransform(spec, event);
// preview.changes → { added: ["properties.label"], removed: ["properties.debug"], changed: ["properties.plan"], event_name: { from: "signup_completed", to: "sign_up" } }
```

Building a module: any toolchain that emits a WebAssembly 1.0 binary works, if the binary has no imports, no start function and a memory maximum of at most 16 pages. Many toolchains by default import an abort or panic handler and declare memory with no maximum, so turn both off. Check a binary with `compileWasmModule(bytes)` before you deploy it: it throws `WasmModuleRejectedError` with the reason.

The tests build real binaries byte by byte in `packages/sdk/src/transforms/wasm-fixtures.test.ts`: a module that writes its input length as JSON, a constant drop, `(loop (br 0))`, a trap, an out-of-range pointer, a forbidden import, a start function and bad memory limits. Run them with:

```sh
node --test "packages/sdk/src/transforms/**/*.test.ts"
```
