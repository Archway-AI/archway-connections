// Edge Ingress Volume & Bot Guardrails:
// Opt-in pre-storage protection against automated crawler traffic, runaway noisy event bursts,
// and configurable deterministic SHA-256 event sampling (retries always yield the identical keep/drop decision).
import { createHash } from "node:crypto";

const BOT_UA_RE =
  /(?:googlebot|bingbot|yandexbot|baiduspider|duckduckbot|slurp|facebookexternalhit|twitterbot|linkedinbot|semrushbot|ahrefsbot|mj12bot|dotbot|petalbot|bytespider|headlesschrome|phantomjs|puppeteer|playwright|lighthouse|uptimebot|pingdom|datadoghq)/i;

export interface IngressGuardConfig {
  /** Drops browser/web events carrying known crawler/headless-bot User-Agent headers. Default false. */
  readonly dropBotUserAgents: boolean;
  /** Exact event_name set to drop at the edge before storage/routing. */
  readonly dropEventNames: ReadonlySet<string>;
  /** Per-event-name keep ratio in `[0, 1]` evaluated deterministically via SHA-256(event_id). */
  readonly sampleRates: Readonly<Record<string, number>>;
}

export type IngressGuardDecision =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: "bot_user_agent" | "dropped_event_name" | "sampled_out" };

export function ingressGuardFromEnv(env: Record<string, string | undefined> = process.env): IngressGuardConfig {
  const dropBotUserAgents = env.CONNECTIONS_DROP_BOT_UA === "1" || env.CONNECTIONS_DROP_BOT_UA === "true";
  const dropEventNames = new Set(
    (env.CONNECTIONS_EVENT_DROP_LIST ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const sampleRates: Record<string, number> = {};
  const rawSamples = env.CONNECTIONS_EVENT_SAMPLE_RATES_JSON?.trim();
  if (rawSamples) {
    try {
      const parsed = JSON.parse(rawSamples) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1) {
            sampleRates[k] = v;
          }
        }
      }
    } catch {
      // Ignore malformed optional env JSON rather than crashing server startup.
    }
  }
  return { dropBotUserAgents, dropEventNames, sampleRates };
}

export function isBotUserAgent(ua: string | null | undefined): boolean {
  if (!ua || !ua.trim()) return false;
  return BOT_UA_RE.test(ua);
}

/** Deterministic SHA-256 sample bucket in `[0, 1)` so retried events get the exact same keep/drop verdict. */
export function deterministicSampleUnit(seed: string): number {
  const digest = createHash("sha256").update(`ingress_sample:${seed}`, "utf8").digest();
  return (digest.readUInt32BE(0) % 10_000) / 10_000;
}

export function evaluateIngressGuard(
  config: IngressGuardConfig | undefined,
  params: {
    readonly sourceKind: string;
    readonly userAgent?: string | null;
    readonly eventName?: string | null;
    readonly eventType?: string | null;
    readonly eventId?: string | null;
  },
): IngressGuardDecision {
  if (!config) return { allow: true };
  const evName = params.eventName?.trim() ?? "";
  // Consent transitions & opt-outs MUST NEVER be dropped by bot-UA filters, drop-lists, or sampling.
  if (params.eventType === "consent" || evName === "consent_updated") {
    return { allow: true };
  }
  if (config.dropBotUserAgents && params.sourceKind !== "engine" && params.sourceKind !== "reverse_etl") {
    if (isBotUserAgent(params.userAgent)) {
      return { allow: false, reason: "bot_user_agent" };
    }
  }
  if (evName && config.dropEventNames.has(evName)) {
    return { allow: false, reason: "dropped_event_name" };
  }
  if (evName && Object.hasOwn(config.sampleRates, evName)) {
    const rate = config.sampleRates[evName]!;
    if (rate <= 0) return { allow: false, reason: "sampled_out" };
    if (rate < 1) {
      const seed = params.eventId?.trim() || `${evName}:${Date.now()}`;
      if (deterministicSampleUnit(seed) >= rate) {
        return { allow: false, reason: "sampled_out" };
      }
    }
  }
  return { allow: true };
}
