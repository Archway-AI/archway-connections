// Shared runner for sets of messages that must give the same readable rows in every order of arrival, with and without a prune pass after each message.
import { pruneOnce } from "../src/lifecycle.ts";
import { reset } from "./attribution-harness.ts";
import type { TestApp } from "./helpers.ts";

export type Step = { name: string; send: () => Promise<unknown> };

export function* permutations<T>(items: readonly T[]): Generator<T[]> {
  if (items.length <= 1) { yield [...items]; return; }
  for (let i = 0; i < items.length; i++) for (const rest of permutations([...items.slice(0, i), ...items.slice(i + 1)])) yield [items[i]!, ...rest];
}

/**
 * Sends the steps in every order, and returns a description of the first order that gives other rows than `expected`, or undefined. `read` returns the readable rows.
 * With `prunes` true, every order also runs with a prune pass after each message. The clock is the one of the harness (fixed), so a prune pass removes only what is past its time.
 */
export async function failingOrder(t: TestApp, read: () => Promise<unknown[]>, steps: readonly Step[], expected: unknown[], prunes: readonly boolean[] = [false, true]): Promise<string | undefined> {
  for (const prune of prunes) {
    for (const order of permutations(steps)) {
      await reset(t);
      for (const s of order) { await s.send(); if (prune) await pruneOnce(t.deps); }
      const got = (await read()).sort((x, y) => String((x as unknown[])[0]).localeCompare(String((y as unknown[])[0])));
      if (JSON.stringify(got) !== JSON.stringify(expected)) return `${order.map((m) => m.name).join(" -> ")}${prune ? " with a prune pass after each message" : ""} gave ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`;
    }
  }
  return undefined;
}
