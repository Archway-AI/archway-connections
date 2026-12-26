import { ConsentBlock, effectiveScope } from "@archwayai/connections-spec";
import { z } from "zod";

const binding = z.strictObject({
  workspaceId: z.uuid(), provider: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  region: z.string().regex(/^[a-z0-9-]{2,32}$/), revision: z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/),
});
const observation = z.strictObject({
  subject: z.uuid(), arm: z.enum(["treatment", "holdout"]), consent: ConsentBlock,
  suppressed: z.boolean(), exposed: z.boolean(),
  match: z.enum(["matched", "unmatched", "unobservable"]),
});
const sample = binding.extend({ asOf: z.iso.datetime(), observations: z.array(observation).max(100_000) });
export type MatchBinding = z.infer<typeof binding>;
export type MatchSample = z.infer<typeof sample>;

function emptyArm() {
  return { assigned: 0, suppressed: 0, withheld: 0, unobservable: 0, matched: 0, unmatched: 0, exposed: 0 };
}

function measure(counts: ReturnType<typeof emptyArm>) {
  const observable = counts.matched + counts.unmatched;
  return { ...counts, observable, matchRate: observable ? counts.matched / observable : null };
}

/** Offline, aggregate-only. The host supplies trusted region grants and a single authorized snapshot. */
export function compareMatchRates(grants: readonly MatchBinding[], input: MatchSample) {
  const parsed = sample.safeParse(input);
  if (!parsed.success) throw new Error("Invalid match sample");
  const { observations, asOf, ...source } = parsed.data;
  if (!grants.some(g => binding.safeParse(g).success && g.workspaceId === source.workspaceId &&
      g.provider === source.provider && g.region === source.region && g.revision === source.revision)) {
    throw new Error("Match provider or region is not approved for this workspace and revision");
  }
  const seen = new Set<string>();
  const arms = { treatment: emptyArm(), holdout: emptyArm() };
  for (const row of observations) {
    const subject = row.subject.toLowerCase();
    if (seen.has(subject)) throw new Error("Duplicate assignment");
    seen.add(subject);
    const counts = arms[row.arm];
    counts.assigned++;
    const withheld = effectiveScope(row.consent) !== "marketing";
    if (row.exposed && (row.arm === "holdout" || row.suppressed || withheld)) throw new Error("Ineligible exposure");
    if (row.suppressed) counts.suppressed++;
    else if (withheld) counts.withheld++;
    else {
      counts[row.match]++;
      if (row.exposed) counts.exposed++;
    }
  }
  const treatment = measure(arms.treatment);
  const holdout = measure(arms.holdout);
  return {
    source, asOf, treatment, holdout, activationAllowed: false,
    observedDifference: treatment.matchRate === null || holdout.matchRate === null ? null : treatment.matchRate - holdout.matchRate,
  };
}
