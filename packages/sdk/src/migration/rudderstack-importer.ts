// RudderStack workspace config + rudder-cli data catalog specs -> archway.connections.config.v1,
// plus a checklist for each JavaScript or Python transformation. Offline and deterministic.
import { z } from "zod";
import {
  addObservePlan, canonicalEventName, collectSecretPaths, compareCodePoints, directConfig, failure, isRecord, looksSecret,
  MigrationDraft, moneyFromIncumbentSetting, pick, propertyName, propertyRule, str, trackingPlanName,
} from "./types.ts";
import type {
  ArchwayDestinationType, MigrationImportOptions, MigrationImportResult, TrackingEventRules, TransformationFinding,
} from "./types.ts";

export type RudderstackImportInput = MigrationImportOptions & {
  /** Control-plane workspace config (`{ sources: [{ destinations: [...] }] }`), as an object or JSON text. */
  readonly workspace_config?: unknown;
  /** rudder-cli data catalog specs (`kind: events | properties | tp`), each as an object or YAML/JSON text. */
  readonly specs?: readonly unknown[];
};

export class YamlSubsetError extends Error {
  constructor(line: number, message: string) {
    super(`line ${line}: ${message}`);
    this.name = "YamlSubsetError";
  }
}

type YamlLine = { readonly indent: number; readonly text: string; readonly line: number };

function stripComment(text: string): string {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote && !(quote === '"' && text[i - 1] === "\\")) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "#" && (i === 0 || /\s/.test(text[i - 1]!))) {
      return text.slice(0, i);
    }
  }
  return text;
}

/** Index of the `:` that ends a mapping key, or -1 when the text is not a mapping entry. */
function keyEnd(text: string): number {
  if (text.startsWith('"') || text.startsWith("'")) {
    const close = text.indexOf(text[0]!, 1);
    return close > 0 && text[close + 1] === ":" && (close + 2 === text.length || text[close + 2] === " ") ? close + 1 : -1;
  }
  if (/^[[{]/.test(text)) return -1;
  const match = /:(?: |$)/.exec(text);
  return match ? match.index : -1;
}

function flowSplit(body: string, line: number): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  if (quote || depth !== 0) throw new YamlSubsetError(line, "unbalanced flow collection");
  parts.push(body.slice(start));
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

function scalar(raw: string, line: number): unknown {
  const text = raw.trim();
  if (text.startsWith("[") || text.startsWith("{")) {
    const open = text[0]!;
    if (!text.endsWith(open === "[" ? "]" : "}")) throw new YamlSubsetError(line, "unterminated flow collection");
    const items = flowSplit(text.slice(1, -1), line);
    if (open === "[") return items.map((item) => scalar(item, line));
    const out: Record<string, unknown> = {};
    for (const item of items) {
      const end = keyEnd(item);
      if (end < 0) throw new YamlSubsetError(line, "expected key: value in flow mapping");
      setKey(out, String(scalar(item.slice(0, end), line)), scalar(item.slice(end + 1), line), line);
    }
    return out;
  }
  if (text.startsWith('"')) {
    try {
      return JSON.parse(text) as string;
    } catch {
      throw new YamlSubsetError(line, "invalid double-quoted string");
    }
  }
  if (text.startsWith("'")) {
    if (!text.endsWith("'") || text.length < 2) throw new YamlSubsetError(line, "unterminated single-quoted string");
    return text.slice(1, -1).replaceAll("''", "'");
  }
  if (/^[&*!|>%@`]/.test(text)) throw new YamlSubsetError(line, "anchors, aliases, tags and block scalars are not supported");
  if (text === "" || text === "~" || /^null$/i.test(text)) return null;
  if (/^(?:true|false)$/i.test(text)) return text.toLowerCase() === "true";
  if (/^-?(?:0|[1-9]\d*)$/.test(text)) return Number(text);
  if (/^-?(?:0|[1-9]\d*)\.\d+$/.test(text)) return Number(text);
  return text;
}

function setKey(target: Record<string, unknown>, key: string, value: unknown, line: number): void {
  if (key === "__proto__" || key === "constructor" || key === "prototype") throw new YamlSubsetError(line, `forbidden key "${key}"`);
  if (Object.hasOwn(target, key)) throw new YamlSubsetError(line, `duplicate key "${key}"`);
  target[key] = value;
}

function yamlLines(doc: string, offset: number): YamlLine[] {
  const out: YamlLine[] = [];
  doc.split("\n").forEach((rawLine, i) => {
    const line = offset + i + 1;
    const body = stripComment(rawLine.replace(/\r$/, "")).replace(/\s+$/, "");
    if (!body.trim()) return;
    const lead = /^[ \t]*/.exec(body)![0];
    if (lead.includes("\t")) throw new YamlSubsetError(line, "tabs are not allowed in indentation");
    let indent = lead.length;
    let text = body.slice(indent);
    // "- key: v" and "- - v" open a nested block on the same line; split them so each block starts on its own line.
    while (/^-(?: |$)/.test(text)) {
      const rest = text.slice(1).replace(/^ +/, "");
      if (rest && (keyEnd(rest) >= 0 || /^-(?: |$)/.test(rest))) {
        out.push({ indent, text: "-", line });
        indent += text.length - rest.length;
        text = rest;
      } else break;
    }
    out.push({ indent, text, line });
  });
  return out;
}

function parseBlock(lines: YamlLine[], start: number, indent: number): [unknown, number] {
  const first = lines[start]!;
  if (/^-(?: |$)/.test(first.text)) {
    const list: unknown[] = [];
    let i = start;
    while (i < lines.length && lines[i]!.indent === indent && /^-(?: |$)/.test(lines[i]!.text)) {
      const rest = lines[i]!.text.slice(1).trim();
      if (rest) {
        list.push(scalar(rest, lines[i]!.line));
        i++;
      } else if (i + 1 < lines.length && lines[i + 1]!.indent > indent) {
        const [value, next] = parseBlock(lines, i + 1, lines[i + 1]!.indent);
        list.push(value);
        i = next;
      } else {
        list.push(null);
        i++;
      }
    }
    if (i < lines.length && lines[i]!.indent > indent) throw new YamlSubsetError(lines[i]!.line, "unexpected indentation");
    return [list, i];
  }
  const map: Record<string, unknown> = {};
  let i = start;
  while (i < lines.length && lines[i]!.indent === indent && !/^-(?: |$)/.test(lines[i]!.text)) {
    const { text, line } = lines[i]!;
    const end = keyEnd(text);
    if (end < 0) throw new YamlSubsetError(line, "expected key: value");
    const key = String(scalar(text.slice(0, end), line));
    const rest = text.slice(end + 1).trim();
    i++;
    if (rest) {
      setKey(map, key, scalar(rest, line), line);
    } else if (i < lines.length && (lines[i]!.indent > indent || (lines[i]!.indent === indent && /^-(?: |$)/.test(lines[i]!.text)))) {
      const [value, next] = parseBlock(lines, i, lines[i]!.indent);
      setKey(map, key, value, line);
      i = next;
    } else {
      setKey(map, key, null, line);
    }
  }
  if (i < lines.length && lines[i]!.indent > indent) throw new YamlSubsetError(lines[i]!.line, "unexpected indentation");
  return [map, i];
}

/**
 * Parses the YAML subset rudder-cli writes: block mappings and sequences, plain and quoted scalars, and flow
 * collections. Rejects anchors, aliases, tags, block scalars, tabs and duplicate keys instead of guessing.
 * JSON text is accepted as is. Returns one value per `---` document.
 */
export function parseYamlDocuments(text: string): unknown[] {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return [JSON.parse(trimmed) as unknown];
  const docs: unknown[] = [];
  const rawLines = text.split("\n");
  let startLine = 0;
  const flush = (end: number) => {
    const lines = yamlLines(rawLines.slice(startLine, end).join("\n"), startLine);
    if (lines.length === 0) return;
    const [value, next] = parseBlock(lines, 0, lines[0]!.indent);
    if (next < lines.length) throw new YamlSubsetError(lines[next]!.line, "unexpected content after document");
    docs.push(value);
  };
  rawLines.forEach((line, i) => {
    if (/^(?:---|\.\.\.)\s*(?:#.*)?$/.test(line.replace(/\r$/, ""))) {
      flush(i);
      startLine = i + 1;
    }
  });
  flush(rawLines.length);
  return docs;
}

const RudderDestination = z.looseObject({
  id: z.string().optional(),
  name: z.string().min(1),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  destinationDefinition: z.looseObject({ name: z.string(), displayName: z.string().optional() }),
  transformations: z.array(z.looseObject({
    id: z.string().optional(),
    name: z.string().optional(),
    versionId: z.string().optional(),
    language: z.string().optional(),
    code: z.string().optional(),
  })).default([]),
});
const RudderSource = z.looseObject({
  id: z.string().optional(),
  name: z.string().min(1),
  enabled: z.boolean().optional(),
  sourceDefinition: z.looseObject({ name: z.string() }),
  destinations: z.array(RudderDestination).default([]),
});
const RudderWorkspace = z.looseObject({ sources: z.array(RudderSource).default([]) });

const SpecDoc = z.looseObject({
  kind: z.string(),
  metadata: z.looseObject({ name: z.string() }),
  spec: z.record(z.string(), z.unknown()),
});

/** RudderStack destination definition names with a direct Archway adapter. */
const RUDDER_DIRECT: Readonly<Record<string, Exclude<ArchwayDestinationType, "segment">>> = {
  FACEBOOK_CONVERSIONS: "meta",
  FB_PIXEL: "meta",
  GA4: "ga4",
  GOOGLE_ADWORDS_OFFLINE_CONVERSIONS: "google_ads",
  GOOGLE_ADWORDS_ENHANCED_CONVERSIONS: "google_ads",
  KLAVIYO: "klaviyo",
  HS: "hubspot",
  POSTHOG: "posthog",
  WEBHOOK: "webhook",
};

function rudderSourceKind(definition: string): "pixel" | "http" | "shopify" | null {
  const d = definition.toLowerCase().replace(/[^a-z]/g, "");
  if (/^(?:javascript|ios|android|reactnative|flutter|cordova|unity|amp)$/.test(d)) return "pixel";
  if (/^(?:node|nodejs|python|go|java|ruby|http|dotnet|net|php|rust|webhook)$/.test(d)) return "http";
  if (d === "shopify") return "shopify";
  return null;
}

/**
 * Static patterns in a transformation and the Archway feature that replaces each. Patterns are matched on the
 * code but only their names are reported, so transformation code never reaches the output.
 */
const TRANSFORMATION_PATTERNS: readonly { readonly pattern: string; readonly test: RegExp; readonly archway: string; readonly portable: boolean }[] = [
  { pattern: "drops_events", test: /return\s*(?:null|undefined|;|\n|\[\s*\])|return\s+None\b/, archway: "Destination eventFilter.exclude or eventFilter.when", portable: true },
  { pattern: "renames_events", test: /\.event\s*=(?!=)|\[["']event["']\]\s*=(?!=)/, archway: "Destination config.eventMap", portable: true },
  { pattern: "hashes_identifiers", test: /sha256|createHash|hashlib|\bhash\(/i, archway: "Adapters hash email and phone per vendor rules; send raw values after consent", portable: true },
  { pattern: "edits_properties", test: /\.properties\s*(?:\.\w+|\[[^\]]+\])\s*=(?!=)|delete\s+\w+\.properties|\[["']properties["']\]\s*\[/, archway: "Tracking plan property rules, or emit the corrected property from the app", portable: true },
  { pattern: "edits_traits", test: /\.(?:context\.)?traits\s*(?:\.\w+|\[[^\]]+\])\s*=(?!=)|\[["']traits["']\]\s*\[/, archway: "Identify calls with canonical traits", portable: true },
  { pattern: "network_call", test: /\bfetch(?:V2)?\s*\(|axios|requests\.(?:get|post)|urllib|http\.request/, archway: "No equivalent. Move the lookup to a webhook destination or the warehouse", portable: false },
  { pattern: "batch_transformation", test: /transformBatch/, archway: "No equivalent. Rewrite as per-event rules", portable: false },
];

/** A string literal of 8+ characters assigned to a key-, secret-, token- or password-named identifier. */
const SECRET_ASSIGNMENT_RE = /\b\w*(?:key|secret|token|password|passwd)\w*["']?\s*[:=]\s*["'][^"'\s]{8,}["']/i;

function transformationFindings(code: string | undefined): { findings: TransformationFinding[]; portable: boolean } {
  if (!code) {
    return { findings: [{ pattern: "code_not_exported", archway_equivalent: "Export the transformation code and import again" }], portable: false };
  }
  const hits = TRANSFORMATION_PATTERNS.filter((p) => p.test.test(code));
  return {
    findings: hits.map((p) => ({ pattern: p.pattern, archway_equivalent: p.archway })),
    portable: hits.every((p) => p.portable),
  };
}

function parseInput(raw: unknown, path: string): { value: unknown[] } | { error: string } {
  if (typeof raw !== "string") return { value: [raw] };
  try {
    return { value: parseYamlDocuments(raw) };
  } catch (err) {
    return { error: `${path}: ${err instanceof Error ? err.message : "unreadable document"}` };
  }
}

/** Resolves rudder-cli `#/events/<group>/<id>` and `#/properties/<group>/<id>` references. */
function importSpecs(draft: MigrationDraft, docs: readonly z.output<typeof SpecDoc>[], hasServer: boolean): void {
  const events = new Map<string, Record<string, unknown>>();
  const properties = new Map<string, Record<string, unknown>>();
  for (const doc of docs) {
    const group = doc.metadata.name;
    if (doc.kind === "events" || doc.kind === "properties") {
      const list = doc.spec[doc.kind];
      for (const item of Array.isArray(list) ? list.filter(isRecord) : []) {
        const id = str(item.id);
        if (id) (doc.kind === "events" ? events : properties).set(`#/${doc.kind}/${group}/${id}`, item);
      }
    }
  }
  for (const doc of [...docs].filter((d) => d.kind === "tp").sort((a, b) => compareCodePoints(a.metadata.name, b.metadata.name))) {
    const rules: TrackingEventRules = {};
    const ruleList = Array.isArray(doc.spec.rules) ? doc.spec.rules.filter(isRecord) : [];
    for (const rule of ruleList) {
      const eventRef = isRecord(rule.event) ? str(rule.event.$ref) : undefined;
      const event = eventRef ? events.get(eventRef) : undefined;
      if (!event) {
        draft.warnings.push(`Tracking plan "${doc.metadata.name}" rule "${str(rule.id) ?? "?"}" references an unknown event and was left out.`);
        continue;
      }
      const eventType = (str(event.event_type) ?? "track").toLowerCase();
      const rawName = eventType === "page" ? "page_view" : eventType === "screen" ? "screen_view" : str(event.name) ?? str(event.id) ?? "";
      const name = canonicalEventName(rawName);
      if (!name) {
        draft.gaps.push({
          kind: "tracking_plan", incumbent_name: rawName, incumbent_type: eventType, reason: "invalid_event_name",
          recommendation: "manual_review", detail: "No valid Archway event name can be derived from this RudderStack event.",
        });
        continue;
      }
      draft.mapEvent(rawName, name);
      const props: TrackingEventRules[string]["properties"] = {};
      for (const entry of Array.isArray(rule.properties) ? rule.properties.filter(isRecord) : []) {
        const ref = str(entry.$ref);
        const def = ref ? properties.get(ref) : undefined;
        const rawProp = def && (str(def.name) ?? str(def.id));
        const prop = rawProp ? propertyName(rawProp) : null;
        if (!def || !rawProp || !prop) {
          draft.warnings.push(`Tracking plan "${doc.metadata.name}" property "${ref ?? "?"}" on "${rawName}" was left out.`);
          continue;
        }
        const config = isRecord(def.propConfig) ? def.propConfig : isRecord(def.config) ? def.config : {};
        props[prop] ??= propertyRule({ type: def.type, enum: config.enum }, entry.required === true);
      }
      const targets = name === "purchase_observed" && hasServer ? [name, "purchase"] : [name];
      for (const target of targets) {
        rules[target] ??= { strip_unknown_properties: false, properties: props };
      }
    }
    addObservePlan(draft, trackingPlanName(str(doc.spec.display_name) ?? doc.metadata.name, "RudderStack migration"), rules);
  }
}

/**
 * Imports a RudderStack workspace config and rudder-cli specs. Destinations are created disabled and in test
 * mode. Each transformation gets a checklist entry naming the Archway feature that replaces it.
 */
export function importRudderstackConfig(input: RudderstackImportInput): MigrationImportResult {
  if (input.workspace_config === undefined && (input.specs ?? []).length === 0) {
    return failure("rudderstack", "input", "Supply workspace_config, specs, or both.");
  }
  const draft = new MigrationDraft("rudderstack", input);

  let workspace: z.output<typeof RudderWorkspace> = { sources: [] };
  if (input.workspace_config !== undefined) {
    const raw = parseInput(input.workspace_config, "workspace_config");
    if ("error" in raw) return failure("rudderstack", "workspace_config", raw.error);
    const parsed = RudderWorkspace.safeParse(raw.value[0]);
    if (!parsed.success) {
      return { ok: false, incumbent: "rudderstack", issues: parsed.error.issues.map((i) => ({ path: ["workspace_config", ...i.path].join("."), code: "invalid_export", message: i.message })) };
    }
    workspace = parsed.data;
    draft.strippedSecrets.push(...collectSecretPaths(raw.value[0], "workspace_config"));
  }
  const docs: z.output<typeof SpecDoc>[] = [];
  for (const [i, spec] of (input.specs ?? []).entries()) {
    const raw = parseInput(spec, `specs[${i}]`);
    if ("error" in raw) return failure("rudderstack", `specs[${i}]`, raw.error);
    for (const doc of raw.value) {
      const parsed = SpecDoc.safeParse(doc);
      if (!parsed.success) return failure("rudderstack", `specs[${i}]`, "Each spec needs kind, metadata.name and spec.");
      docs.push(parsed.data);
    }
    draft.strippedSecrets.push(...collectSecretPaths(raw.value, `specs[${i}]`));
  }

  let hasServer = false;
  const transformations = new Map<string, { language: string; code?: string; destinations: Set<string> }>();
  const sources = [...workspace.sources].sort((a, b) => compareCodePoints(`${a.name}\u0000${a.id ?? ""}`, `${b.name}\u0000${b.id ?? ""}`));
  for (const source of sources) {
    const kind = rudderSourceKind(source.sourceDefinition.name);
    let sourceName: string | undefined;
    if (kind) {
      hasServer ||= kind === "http";
      sourceName = draft.addSource(kind, source.name);
    } else {
      draft.gaps.push({
        kind: "source", incumbent_name: source.name, incumbent_type: source.sourceDefinition.name, reason: "unsupported_source",
        recommendation: "keep_incumbent", detail: "Archway has no collector for this RudderStack source type. Keep it on RudderStack.",
      });
    }
    const destinations = [...source.destinations].sort((a, b) => compareCodePoints(`${a.name}\u0000${a.id ?? ""}`, `${b.name}\u0000${b.id ?? ""}`));
    for (const dest of destinations) {
      if (dest.enabled === false) {
        draft.warnings.push(`RudderStack destination "${dest.name}" is disabled and was not imported.`);
        continue;
      }
      const definition = dest.destinationDefinition.name;
      const type = RUDDER_DIRECT[definition];
      const config = dest.config ?? {};
      let archwayName: string | null = null;
      if (type && !(type === "ga4" && /firebase/i.test(String(config.typesOfClient ?? "")))) {
        const built = directConfig(type, {
          pixelId: pick(config, "datasetId", "pixelId"),
          measurementId: pick(config, "measurementId"),
          customerId: pick(config, "customerId"),
          host: pick(config, "yourInstance"),
          url: pick(config, "webhookUrl"),
        });
        if ("config" in built) {
          const { money, basis } = moneyFromIncumbentSetting(pick(config, "valueFieldIdentifier", "revenueProperty"));
          archwayName = draft.addDestination({
            name: dest.name, type, config: built.config, sourceNames: sourceName ? [sourceName] : [], money, moneyBasis: basis,
          });
        } else {
          draft.gaps.push({
            kind: "destination", incumbent_name: dest.name, incumbent_type: definition, reason: `missing_setting:${built.missing}`,
            recommendation: "manual_review", detail: `The workspace config has no usable ${built.missing}. Add it, then import again.`,
          });
        }
      } else {
        draft.gaps.push({
          kind: "destination", incumbent_name: dest.name, incumbent_type: definition, reason: "no_direct_adapter",
          recommendation: "keep_incumbent", detail: "Archway has no direct adapter for it. Keep it on RudderStack.",
        });
      }
      draft.cutover.push({
        incumbent_destination: dest.name, mode: archwayName ? "direct_enable" : "keep_incumbent",
        archway_destination: archwayName, archway_type: archwayName ? type ?? null : null, relay_destination: null, segment_target: null,
      });
      for (const t of dest.transformations) {
        const key = t.name ?? t.id ?? t.versionId ?? "unnamed";
        const entry = transformations.get(key) ?? { language: t.language ?? "", ...(t.code !== undefined ? { code: t.code } : {}), destinations: new Set<string>() };
        entry.destinations.add(dest.name);
        transformations.set(key, entry);
      }
    }
  }

  for (const [name, t] of transformations) {
    const { findings, portable } = transformationFindings(t.code);
    if (t.code && (looksSecret(t.code) || SECRET_ASSIGNMENT_RE.test(t.code))) {
      findings.push({ pattern: "embedded_secret", archway_equivalent: "Rotate the secret. Archway adapters read credentials from $secretRef only" });
    }
    const language = /python/i.test(t.language) ? "python" : /javascript|js/i.test(t.language) ? "javascript" : "unknown";
    draft.transformations.push({
      transformation: name, language, destinations: [...t.destinations].sort(compareCodePoints),
      findings: findings.sort((a, b) => compareCodePoints(a.pattern, b.pattern)), portable,
    });
    if (!portable) {
      draft.gaps.push({
        kind: "transformation", incumbent_name: name, incumbent_type: language, reason: "transformation_not_portable",
        recommendation: "manual_review", detail: "Part of this transformation has no Archway equivalent. Review the findings before cutover.",
      });
    }
  }
  if (transformations.size > 0) {
    draft.checklist.push({
      id: "transformations",
      title: "Port every RudderStack transformation before cutover",
      detail: "Each entry in transformations names what the code does and the Archway feature that replaces it. Archway does not run user code.",
    });
  }

  importSpecs(draft, docs, hasServer);
  return draft.finish();
}
