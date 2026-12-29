#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createDb } from '../packages/server/src/db/client.ts';
import { readPrivilegeManifest } from './db-privilege-reader.mjs';
import { assertPrivilegeContract, expectedPrivilegeContract } from './privilege-contract.mjs';
import { disposable, installs, require18 } from './privilege-fixture.mjs';

const files = {
  core: new URL('../packages/server/db/privileges-core.json', import.meta.url),
  cdp: new URL('../packages/server/db/privileges-cdp.json', import.meta.url),
};
const baseline = profile => readFileSync(files[profile], 'utf8');
export const serializePrivilegeManifest = manifest => JSON.stringify(manifest, null, 2) + '\n';

const keys = {
  roles: ['name'], memberships: ['member','role','grantor'], roleAccess: ['role','target'],
  database: [], schemas: ['name'], relations: ['schema','name'], columns: ['schema','relation','column'],
  routines: ['schema','name','arguments'], defaults: ['creator','schema','kind'], policies: ['schema','relation','name'],
};

function facts(manifest) {
  const result = new Map();
  for (const [section, fields] of Object.entries(keys)) {
    if (!Array.isArray(manifest[section])) continue;
    for (const row of manifest[section]) {
      const identity = [section, ...fields.map(key => row[key])].join('.');
      function add(field, value, role = null, privilege = null) {
        result.set(JSON.stringify({ identity, field, role, privilege }), value);
      }
      for (const [field, value] of Object.entries(row)) {
        if (field === 'acl') {
          for (const grant of value) add(field, grant, grant.grantee, grant.privilege);
        } else if (field === 'effective') {
          for (const [role, rights] of Object.entries(value)) {
            if (typeof rights === 'boolean') add(field, rights, role, 'EXECUTE');
            else for (const [right, allowed] of Object.entries(rights)) add(field, allowed, role, right.toUpperCase());
          }
        } else add(field, value);
      }
    }
  }
  return result;
}

export function differences(expected, observed) {
  const before = facts(expected), after = facts(observed);
  const changes = [];
  const bound = value => JSON.stringify(value).length > 180 ? JSON.stringify(value).slice(0, 177) + '...' : value;
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(key) ?? null, b = after.get(key) ?? null;
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    changes.push({ ...JSON.parse(key), expected: bound(a), observed: bound(b) });
    if (changes.length === 12) break;
  }
  return changes;
}

export async function capture(pool, owner, setup, profile, expected) {
  const client = await pool.connect();
  try {
    await require18(client);
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      const actual = await readPrivilegeManifest(client, owner, setup);
      try {
        assertPrivilegeContract(actual, profile, owner !== setup);
        const bytes = serializePrivilegeManifest(actual);
        if (expected !== undefined && bytes !== expected) throw new Error('Manifest bytes differ');
        return bytes;
      } catch (error) {
        if (!expected) throw error;
        const changes = differences(JSON.parse(expected), actual);
        throw new Error(`Privilege drift: ${error.message.slice(0,180)} ${JSON.stringify(changes).slice(0,4000)}`, { cause: error });
      }
    } finally { await client.query('ROLLBACK'); }
  } finally { client.release(); }
}

async function main() {
  const { values, tokens } = parseArgs({ tokens: true, options: {
    check: { type: 'boolean' }, write: { type: 'boolean' },
    url: { type: 'string' }, profile: { type: 'string' }, owner: { type: 'string' }, setup: { type: 'string' },
  } });
  if (tokens.length !== Object.keys(values).length || !!values.write === !!values.check) {
    throw new Error('Select exactly one mode and supply each option once');
  }
  if (values.write) {
    if (tokens.length !== 1) throw new Error('Write only accepts disposable fixture settings');
    const snapshots = {};
    await disposable(fixture => installs(fixture, async ({ pool, owner, setup }, profile) => {
      const bytes = await capture(pool, owner, setup, profile);
      if (owner === setup) snapshots[profile] = bytes;
      return bytes;
    }));
    for (const profile of ['core','cdp']) writeFileSync(files[profile], snapshots[profile]);
    return;
  }
  const { profile, owner, setup = owner, url = process.env.PRIVILEGE_TARGET_URL } = values;
  if (!url || !owner || !setup || !['core','cdp'].includes(profile)) {
    throw new Error('Check requires --url or PRIVILEGE_TARGET_URL, --profile core|cdp and --owner NAME [--setup NAME]');
  }
  const bytes = baseline(profile);
  assertPrivilegeContract(JSON.parse(bytes), profile);
  const expected = setup === owner ? bytes : serializePrivilegeManifest(expectedPrivilegeContract(profile, true));
  const { pool } = createDb(url, { max: 1 });
  try {
    await capture(pool, owner, setup, profile, expected);
    console.log(`Privilege manifest OK: ${profile}`);
  } finally { await pool.end(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message.slice(0, 4400));
    process.exitCode = 1;
  });
}
