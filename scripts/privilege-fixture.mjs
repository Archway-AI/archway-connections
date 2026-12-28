import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createDb } from '../packages/server/src/db/client.ts';

export const setupSql = readFileSync(new URL('../deploy/single-host/setup-app-role.sql', import.meta.url), 'utf8');
export const logins = ['connections_runtime', 'connections_worker'];

export async function require18(client) {
  const { rows: [info] } = await client.query(
    "SELECT current_user AS owner, current_setting('server_version_num')::int AS version");
  if (info.version < 180000 || info.version >= 190000) throw new Error('PostgreSQL 18 required');
  return info.owner;
}

export async function cleanup(actions, original) {
  const failures = [];
  for (const action of actions) {
    try { await action(); } catch (error) { failures.push(error); }
  }
  if (failures.length) {
    if (!original) throw new AggregateError(failures, 'Fixture cleanup failed');
    for (const error of failures) console.error('Cleanup failed', error.code ?? error.name);
  }
}

export async function disposable(run) {
  const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
  if (!adminUrl || process.env.PRIVILEGE_DISPOSABLE !== '1') {
    throw new Error('Set PRIVILEGE_DISPOSABLE=1 and TEST_DATABASE_ADMIN_URL for an isolated cluster');
  }
  const admin = createDb(adminUrl, { max: 1 }).pool;
  const actions = [];
  let original;
  try {
    const setup = await require18(admin);
    const createRole = async role => {
      await admin.query(`CREATE ROLE "${role}" NOINHERIT`);
      actions.unshift(() => admin.query(`DROP ROLE "${role}"`));
    };
    for (const role of logins) await createRole(role);
    const database = async owner => {
      const name = 'connections_priv_' + randomBytes(8).toString('hex');
      const url = new URL(adminUrl);
      url.pathname = '/' + name;
      await admin.query(`CREATE DATABASE ${name} OWNER "${owner.replaceAll('"','""')}"`);
      actions.unshift(() => admin.query(`DROP DATABASE ${name} WITH (FORCE)`));
      const pool = createDb(url.href, { max: 2 }).pool;
      actions.unshift(() => pool.end());
      return { pool, url, name, owner, setup };
    };
    await run({ database, setup, createRole });
  } catch (error) {
    original = error;
    throw error;
  } finally {
    try { await cleanup(actions, original); } finally { await admin.end(); }
  }
}

export async function bootstrap(target, profile, timeoutMs = 60000) {
  const passwords = logins.map(() => randomBytes(24).toString('hex'));
  const args = target.owner === target.setup
    ? ['scripts/quickstart-db-init.mjs']
    : ['scripts/privilege-owner-init.mjs', target.owner];
  const { stdout } = await promisify(execFile)(process.execPath, args, {
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    env: {
      ...process.env, DATABASE_URL: target.url.href,
      CONNECTIONS_RUNTIME_PASSWORD: passwords[0], CONNECTIONS_WORKER_PASSWORD: passwords[1],
      CONNECTIONS_CDP_ENABLED: profile === 'cdp' ? '1' : '0',
    },
  });
  assert.equal(JSON.parse(stdout).cdp_enabled, profile === 'cdp');
  return passwords;
}

// Capture every committed bootstrap before allowing data probes.
export async function installs({ database, setup, createRole }, capture, probe) {
  const owner = "sources";
  await createRole(owner);
  for (const creator of [setup, owner]) {
    const reference = {};
    for (const stages of [['core','core','cdp','cdp'], ['core','core'], ['cdp','cdp'], ['cdp','cdp']]) {
      const target = await database(creator);
      for (const profile of stages) {
        const passwords = await bootstrap(target, profile);
        const bytes = await capture(target, profile);
        reference[profile] ??= bytes;
        assert.ok(bytes === reference[profile], `Fresh/replay/upgrade mismatch for ${profile}`);
        await probe?.(target, profile, passwords);
      }
    }
  }
}
