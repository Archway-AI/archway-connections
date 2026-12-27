// The order in which builds reach one database. Drizzle applies only what is newer than the newest migration applied, so a build whose older migration never ran must stop.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { createDb, MIGRATIONS_DIR, runMigrations } from "../src/db/client.ts";
import { createTestDb } from "./helpers.ts";

type Entry = { tag: string; when: number };
const ALL = (JSON.parse(readFileSync(join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8")) as { entries: Entry[] }).entries;
const ATTRIBUTION_IDX = ALL.findIndex((e) => e.tag === "0031_attribution_links_key");
const ATTRIBUTION = ALL[ATTRIBUTION_IDX]!;
const SKIPPED = ALL.slice(ATTRIBUTION_IDX - 2, ATTRIBUTION_IDX);
const folders: string[] = [];
/** A build that holds only these migrations, and `files` beside the ones of this build. */
const build = (entries: Entry[], files: Record<string, string> = {}): string => {
  const folder = mkdtempSync(join(tmpdir(), "connections-migrations-"));
  folders.push(folder);
  cpSync(MIGRATIONS_DIR, folder, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text);
  writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify({ version: "7", dialect: "postgresql", entries }));
  return folder;
};

describe("the order of the migrations of two builds", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let admin: pg.Client;
  let n = 0;
  before(async () => { t = await createTestDb(); admin = new pg.Client({ connectionString: t.url }); await admin.connect(); });
  after(async () => { await admin.end(); await t.drop(); for (const f of folders) rmSync(f, { recursive: true }); });

  /** Runs the builds one after the other on an empty database, and gives the names applied. */
  const run = async (builds: string[], prepare?: (db: ReturnType<typeof createDb>["db"]) => Promise<void>) => {
    const name = `${new URL(t.url).pathname.slice(1)}_${++n}`;
    await admin.query(`create database ${name}`);
    const url = new URL(t.url); url.pathname = `/${name}`;
    const { db, pool } = createDb(url.toString(), { max: 2 });
    const applied = async () => (await pool.query<{ at: string }>("select created_at as at from drizzle.__drizzle_migrations order by 1")).rows.map((r) => ALL.find((e) => e.when === Number(r.at))?.tag);
    try {
      let error: Error | undefined;
      for (const [i, folder] of builds.entries()) {
        await runMigrations(db, folder).catch((e: Error) => { error = e; });
        if (i === 0) await prepare?.(db);
      }
      return { applied: await applied(), error };
    } finally { await pool.end(); await admin.query(`drop database ${name} with (force)`); }
  };
  const every = ALL.map((e) => e.tag);

  it("the times of the journal only rise", () => {
    ALL.forEach((e, i) => { if (i > 0) assert.ok(e.when > ALL[i - 1]!.when, e.tag); });
  });

  it("a build with an older migration that never ran stops, names it and applies nothing", async () => {
    const ahead = ALL.filter((e) => !SKIPPED.includes(e));
    const r = await run([build(ahead), MIGRATIONS_DIR]);
    assert.ok(r.error, "the start stops");
    for (const e of SKIPPED) assert.ok(r.error.message.includes(e.tag), r.error.message);
    assert.deepEqual(r.applied, ahead.map((e) => e.tag));
  });

  it("a build with an older migration that never ran and a newer one that waits applies neither", async () => {
    const skipped = SKIPPED[0]!;
    const ahead = ALL.slice(0, -1).filter((e) => e !== skipped);
    const r = await run([build(ahead), MIGRATIONS_DIR]);
    assert.ok(r.error, "the start stops");
    assert.ok(r.error.message.includes(skipped.tag), r.error.message);
    assert.deepEqual(r.applied, ahead.map((e) => e.tag));
  });

  it("a migration that is added before 0031_attribution_links_key, between 0029 and 0030, stops the start and is named", async () => {
    const at = ALL.findIndex((e) => e.tag === "0031_attribution_links_key");
    const added = { ...ALL[at]!, tag: "0030_added", when: ALL[at - 2]!.when + 43_200_000 };
    const r = await run([MIGRATIONS_DIR, build([...ALL.slice(0, at - 1), added, ...ALL.slice(at - 1)], { "0030_added.sql": "create table added (id int);" })]);
    assert.ok(r.error, "the start stops");
    assert.ok(r.error.message.includes("0030_added"), r.error.message);
    assert.deepEqual(r.applied, every);
  });

  for (const [name, builds] of [
    ["an empty database", () => [MIGRATIONS_DIR]],
    ["the same build twice", () => [MIGRATIONS_DIR, MIGRATIONS_DIR]],
    ["a build without the newest migration, then this one", () => [build(ALL.slice(0, -1)), MIGRATIONS_DIR]],
    ["a build that is several migrations behind, then this one", () => [build(ALL.slice(0, -3)), MIGRATIONS_DIR]],
    ["this build, then an earlier one, then this one again", () => [MIGRATIONS_DIR, build(ALL.slice(0, -1)), MIGRATIONS_DIR]],
  ] as const) {
    it(`starts: ${name}`, async () => {
      const r = await run([...builds()]);
      assert.equal(r.error, undefined);
      assert.deepEqual(r.applied, every);
    });
  }

  it(`starts: the index of ${ATTRIBUTION.tag} was built before the migration`, async () => {
    const r = await run([build(ALL.slice(0, ATTRIBUTION_IDX)), MIGRATIONS_DIR], async (db) => { await db.execute("create index concurrently attribution_links_key_ix on attribution_links (workspace_id, key_hash)"); });
    assert.equal(r.error, undefined);
    assert.deepEqual(r.applied, every);
  });
});
