import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { it } from "node:test";
import { BigQueryWarehouseDriver } from "../src/warehouses/drivers.ts";

const config = {
  projectId: "example-project", dataset: "customer_views", location: "US", timeoutMs: 7000,
  clientEmail: "reader@example-project.iam.gserviceaccount.com",
  privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};
const reference = { projectId: config.projectId, location: "US", jobId: "job-1" };
const stopped = { state: "DONE", errorResult: { reason: "stopped" } };
const base = "/bigquery/v2/projects/example-project";
const completed = { jobReference: reference, jobComplete: true, totalRows: "0", schema: { fields: [{ name: "id", type: "STRING" }] } };

function fixture(respond: (path: string, controller: AbortController, signal: AbortSignal) => Response | Promise<Response>, loopback = true) {
  const controller = new AbortController();
  const outcomes: string[] = [];
  const requests: { method: string; path: string; empty: boolean; authenticated: boolean }[] = [];
  const driver = new BigQueryWarehouseDriver(config, {
    loopbackOrigin: loopback ? "http://127.0.0.1:41001" : undefined,
    async fetch(url, init) {
      const { pathname, search } = new URL(String(url));
      if (pathname === "/token") return Response.json({ access_token: "fixture" });
      requests.push({
        path: pathname + search, method: init!.method!, empty: init?.body === undefined,
        authenticated: new Headers(init?.headers).get("authorization") === "Bearer fixture",
      });
      if (pathname === base + "/queries") {
        const body = JSON.parse(String(init?.body));
        assert.equal(body.jobTimeoutMs, String(config.timeoutMs));
        assert.equal(body.timeoutMs, loopback ? 250 : config.timeoutMs);
      }
      return respond(pathname, controller, init!.signal!);
    },
  });
  const query = () => driver.query({ sql: "SELECT id FROM customers" }, {
    maxRows: 2, control: { signal: controller.signal, report: result => outcomes.push(result) },
  });
  return { outcomes, requests, query, controller };
}

it("interrupts a blocked results read, cancels only that job once and waits for matching terminal evidence", async () => {
  let polls = 0;
  let interrupted = false;
  const run = fixture(async (path, controller, signal) => {
    if (path === base + "/queries") return Response.json({ jobComplete: false, jobReference: reference });
    if (path === base + "/queries/job-1") {
      queueMicrotask(() => controller.abort());
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 500);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          interrupted = true;
          reject(signal.reason);
        }, { once: true });
      });
      return Response.json(completed);
    }
    assert.equal(signal.aborted, false);
    if (path.endsWith("/cancel")) return Response.json({ job: { jobReference: reference, status: { state: "RUNNING" } } });
    return Response.json({ jobReference: reference, status: ++polls === 1 ? { state: "RUNNING" } : stopped });
  });
  await assert.rejects(run.query());
  assert.equal(interrupted, true);
  assert.deepEqual(run.outcomes, ["stopped"]);
  const job = base + "/jobs/job-1";
  assert.deepEqual(run.requests.slice(2), [
    { method: "POST", path: job + "/cancel?location=US", empty: true, authenticated: true },
    { method: "GET", path: job + "?location=US", empty: true, authenticated: true },
    { method: "GET", path: job + "?location=US", empty: true, authenticated: true },
  ]);
});

it("a submit race uses the returned handle, never a supplied or mismatched job", async () => {
  for (const jobReference of [
    undefined, { ...reference, jobId: "../unsafe" }, { ...reference, projectId: "other-project" },
    { ...reference, location: "EU" }, { ...reference, location: "US?x=1" },
  ]) {
    const run = fixture((_, controller) => {
      controller.abort();
      return Response.json({ jobReference, jobComplete: false });
    });
    await assert.rejects(run.query());
    assert.deepEqual(run.outcomes, []);
    assert.equal(run.requests.length, 1);
  }
});

it("acknowledgement alone, failed cancellation, unknown states and stale receipts do not prove a stop", async () => {
  for (const [reply, expected] of [
    [{ jobReference: reference, status: { state: "DONE" } }, ["finished"]],
    [{ jobReference: reference, status: { state: "DONE", errorResult: { reason: "quotaExceeded" } } }, []],
    [{ jobReference: reference, status: { state: "DONE", errors: [{ reason: "unknown" }] } }, []],
    [{ jobReference: reference, status: { state: "RUNNING" } }, []],
    [{ jobReference: { ...reference, jobId: "job-2" }, status: stopped }, []],
    [{ jobReference: { ...reference, location: "EU" }, status: stopped }, []],
    [{ jobReference: { ...reference, projectId: "other-project" }, status: stopped }, []],
    [{ status: stopped }, []],
    [null, []],
  ] as const) {
    const run = fixture((path, controller) => {
      if (path === base + "/queries") {
        controller.abort();
        return Response.json({ jobReference: reference, jobComplete: false });
      }
      if (path.endsWith("/cancel")) {
        if (!reply) return new Response("", { status: 403 });
        return Response.json({ job: { jobReference: reference, status: stopped } });
      }
      return Response.json(reply);
    });
    await assert.rejects(run.query());
    assert.deepEqual(run.outcomes, expected);
    assert.equal(run.requests.filter(r => r.path.endsWith("/cancel?location=US")).length, 1);
    assert.ok(run.requests.length <= 12);
  }
});

it("never treats accepted or partial responses as a complete job receipt", async () => {
  for (const status of [202, 206]) {
    const run = fixture((path, controller) => {
      if (path === base + "/queries") {
        controller.abort();
        return Response.json({ jobReference: reference, jobComplete: false });
      }
      if (path.endsWith("/cancel")) return Response.json({});
      return Response.json({ jobReference: reference, status: stopped }, { status });
    });
    await assert.rejects(run.query());
    assert.equal(run.requests.length, 3);
    assert.deepEqual(run.outcomes, []);
  }
});

it("does not start a cancelled read or stop a completed job", async () => {
  const run = fixture((_, controller) => {
    controller.abort();
    return Response.json(completed);
  });
  await assert.rejects(run.query());
  assert.deepEqual(run.outcomes, ["finished"]);
  assert.equal(run.requests.length, 1);
  const early = fixture(() => Response.json(completed));
  early.controller.abort();
  await assert.rejects(early.query());
  assert.equal(early.requests.length, 0);
  assert.deepEqual(early.outcomes, []);
});

it("never redirects a cancellation to a handle from a later results page", async () => {
  const stale = fixture((path, controller) => {
    if (path === base + "/queries") return Response.json({ jobReference: reference, jobComplete: false });
    controller.abort();
    return Response.json({ jobReference: { ...reference, jobId: "other-job" }, jobComplete: false });
  });
  await assert.rejects(stale.query(), /invalid warehouse response/);
  assert.equal(stale.requests.length, 2);
  assert.deepEqual(stale.outcomes, []);
});

it("interrupting pagination discards the rows without sending a cancel for a completed query", async () => {
  const run = fixture((path, controller) => {
    if (path === base + "/queries") return Response.json({ ...completed, pageToken: "more" });
    controller.abort();
    throw new Error("private marker");
  });
  await assert.rejects(run.query(), /bigquery warehouse read cancelled/);
  assert.equal(run.requests.length, 2);
  assert.deepEqual(run.outcomes, ["finished"]);
});

it("ignores test read controls outside the isolated loopback warehouse", async () => {
  const run = fixture((path, controller) => {
    controller.abort();
    if (path === base + "/queries") return Response.json({ jobComplete: false, jobReference: reference });
    return Response.json(completed);
  }, false);
  assert.deepEqual(await run.query(), []);
  assert.deepEqual(run.outcomes, []);
  assert.equal(run.requests.length, 2);
});
