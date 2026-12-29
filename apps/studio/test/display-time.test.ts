import test from "node:test";
import assert from "node:assert/strict";
import { formatTimestamp } from "../src/lib/format.ts";

test("today shows local hours and minutes, older events keep their date", () => {
  const today = new Date();
  today.setHours(9, 4, 15);
  assert.equal(formatTimestamp(today.toISOString()), "9:04");
  assert.match(formatTimestamp(new Date(2020, 11, 12, 9, 4).toISOString()), /12\sDec 2020, 9:04/);
  assert.equal(formatTimestamp(null), "Not known");
});
