import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import core from '../packages/server/db/privileges-core.json' with { type: 'json' };
import cdp from '../packages/server/db/privileges-cdp.json' with { type: 'json' };
import { promisify } from 'node:util';
import { createDb } from '../packages/server/src/db/client.ts';
import { checkServices, composeServices } from '../packages/server/test/privilege-smoke.ts';
import { capture, differences, serializePrivilegeManifest } from './db-privileges.mjs';
import { readPrivilegeManifest } from './db-privilege-reader.mjs';
import { assertPrivilegeContract, expectedPrivilegeContract } from './privilege-contract.mjs';
import { bootstrap, cleanup, disposable, installs, logins, require18, setupSql } from './privilege-fixture.mjs';
import { composeLogins, smoke } from './privilege-smoke.mjs';

const baseline = profile => serializePrivilegeManifest(profile === 'core' ? core : cdp);
const fileHashes = async () => (await promisify(execFile)('git', [
  'hash-object', 'packages/server/db/privileges-core.json', 'packages/server/db/privileges-cdp.json',
])).stdout;
const runtime = logins[0];

test('Compose accepts null defaults and rejects command and entrypoint overrides', () => {
  const services = composeServices({
    PATH: process.env.PATH, HOME: process.env.HOME, CI: process.env.CI,
    CONNECTIONS_SECRET_KEY: 'fixture', CONNECTIONS_ADMIN_KEY: 'fixture',
  });
  const { connections, worker } = services;
  connections.command = null;
  connections.entrypoint = null;
  worker.entrypoint = null;
  checkServices(services);

  assert.throws(() => checkServices({ ...services, connections: { ...connections, command: [] } }), assert.AssertionError);
  for (const name of ['connections', 'worker']) {
    const service = { ...services[name], entrypoint: ['sh'] };
    assert.throws(() => checkServices({ ...services, [name]: service }), assert.AssertionError);
  }
});

test('smoke entry point reports an unreachable database on early Node 24', async () => {
  // Import with the script in argv[1] and no main-module flag. Keep the probe off live services.
  const probe = `
    import { Socket } from 'node:net';
    Socket.prototype.connect = function () {
      this.destroy(Object.assign(new Error('offline'), { code: 'ECONNREFUSED' }));
      return this;
    };
    await import('./scripts/privilege-smoke.mjs');
  `;
  await assert.rejects(promisify(execFile)(process.execPath, [
    '--input-type=module', '--eval', probe, 'scripts/privilege-smoke.mjs',
  ], {
    timeout: 15_000,
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, CI: process.env.CI,
      CONNECTIONS_RUNTIME_PASSWORD: 'fixture', CONNECTIONS_WORKER_PASSWORD: 'fixture',
      CONNECTIONS_SECRET_KEY: 'fixture', CONNECTIONS_ADMIN_KEY: 'fixture',
    },
  }), error => error.code === 1 && error.stderr.includes('ECONNREFUSED'));
});

for (const profile of ['core','cdp']) {
  test(`${profile} rejects malformed, missing and substituted records`, () => {
    const valid = JSON.parse(baseline(profile));
    assertPrivilegeContract(valid, profile);
    for (const invalid of [[], {}, { ...valid, version: 0 }]) {
      assert.throws(() => assertPrivilegeContract(invalid, profile));
    }
    for (const [key, rows] of Object.entries(valid)) {
      if (!Array.isArray(rows)) continue;
      for (const replacement of [[], {}, rows.slice(1), [...rows, rows[0]]]) {
        if (!rows.length && Array.isArray(replacement)) continue;
        assert.throws(() => assertPrivilegeContract({ ...valid, [key]: replacement }, profile), key);
      }
    }
    for (const mutate of [
      m => m.policies[0].using = 'true',
      m => m.policies[0].command = 'r',
      m => m.policies[0].check = null,
      m => m.policies[0].roles = '{PUBLIC}',
      m => m.policies.push({ ...m.policies[0], name: 'extra' }),
      m => m.relations[0].name = 'substitute',
      m => m.columns[0].effective[runtime] = {},
      m => m.columns[0].effective[runtime].references = true,
      m => m.schemas[0].acl.push({ ...m.schemas[0].acl[0], privilege: 'CREATE', grantee: 'other' }),
      m => m.routines.find(r => r.definer).acl.find(a => a.grantee === runtime).grantable = true,
      m => m.routines.find(r => r.name === 'archway_workspace_id').acl.shift(),
      m => m.relations.find(r => r.kind === 'S' && r.acl_null).acl = [],
    ]) {
      const candidate = structuredClone(valid);
      mutate(candidate);
      assert.throws(() => assertPrivilegeContract(candidate, profile));
    }
  });
}

async function drift({ pool, name, owner, setup }) {
  const client = await pool.connect();
  try {
    const read = () => readPrivilegeManifest(client, owner, setup);
    const snapshot = async () => {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      try { return await read(); } finally { await client.query('ROLLBACK'); }
    };
    const original = await snapshot();
    const bytes = serializePrivilegeManifest(original);
    const acl = (identity, privilege, role = runtime) => ({ identity, field: 'acl', role, privilege });
    const table = 'relations.public.sources';
    const fn = 'routines.public.archway_lookup_engine_source_by_shop.p_shop_domain text';
    const mutations = [
      ['ALTER TABLE public.sources OWNER TO id', { identity: table, field: 'owner', observed: '<unknown>' }],
      ['GRANT id TO connections_runtime', { identity: 'memberships.connections_runtime.<unknown>.<owner>', field: 'role', observed: '<unknown>' }],
      [`GRANT TEMP ON DATABASE ${name} TO connections_runtime`, acl('database','TEMPORARY')],
      ['GRANT UPDATE ON public.cdp_effective_consent TO connections_runtime', acl('relations.public.cdp_effective_consent','UPDATE')],
      ['GRANT TRUNCATE ON public.sources TO connections_runtime', acl(table,'TRUNCATE')],
      ['GRANT REFERENCES (id) ON public.sources TO connections_runtime', acl('columns.public.sources.id','REFERENCES')],
      ['REVOKE INSERT ON public.sources FROM connections_runtime', { ...acl(table,'INSERT'), observed: null }],
      ['ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT TRUNCATE ON TABLES TO connections_runtime', acl('defaults.<owner>.public.r','TRUNCATE')],
      ['ALTER TABLE public.sources NO FORCE ROW LEVEL SECURITY', { identity: table, field: 'force_rls', observed: false }],
      ['ALTER FUNCTION public.archway_lookup_engine_source_by_shop(text) SET search_path = public', { identity: fn, field: 'config', observed: ['search_path=public'] }],
      ['GRANT EXECUTE ON FUNCTION public.archway_lookup_engine_source_by_shop(text) TO PUBLIC', acl(fn,'EXECUTE','PUBLIC')],
    ];
    for (const [sql, cause] of mutations) {
      await client.query('BEGIN');
      try {
        await client.query(sql);
        const changed = await read();
        const diff = differences(original, changed);
        const match = diff.find(d => d.identity === cause.identity && d.field === cause.field && d.role === (cause.role ?? null) && d.privilege === (cause.privilege ?? null));
        assert.ok(match, sql + JSON.stringify(diff).slice(0,800));
        if ('observed' in cause) assert.deepEqual(match.observed, cause.observed);
        else {
          assert.equal(match.expected, null);
          assert.equal(match.observed.grantable, false);
        }
        assert.throws(() => assertPrivilegeContract(changed,'cdp'), new RegExp('unexpected ' + cause.identity.split('.')[0]));
      } finally { await client.query('ROLLBACK'); }
      assert.ok(serializePrivilegeManifest(await snapshot()) === bytes, sql);
    }
  } finally { client.release(); }
}

async function future({ pool, setup, owner }, profile) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const schemas = profile === 'core' ? ['public'] : ['public','cdp_related'];
    const tables = ['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER','REFERENCES','MAINTAIN'];
    const sequence = ['USAGE','SELECT','UPDATE'];
    const crud = tables.slice(0,4);
    const probes = [];
    for (const [index, creator] of [...new Set([owner, setup])].entries()) {
      await client.query(`SET LOCAL ROLE "${creator.replaceAll('"','""')}"`);
      for (const schema of schemas) {
        const prefix = `${schema}.future_${index}`;
        await client.query(`CREATE TABLE ${prefix} (id int);
          CREATE VIEW ${prefix}_view AS SELECT id FROM ${prefix};
          CREATE SEQUENCE ${prefix}_seq`);
        probes.push({ prefix, related: schema !== 'public' });
      }
    }
    await client.query('RESET ROLE');
    for (const reconciled of [false,true]) {
      if (reconciled) await client.query(setupSql);
      for (const { prefix, related } of probes) {
        for (const role of logins) {
          for (const suffix of ['', '_view', '_seq']) {
            const seq = suffix === '_seq';
            const rights = seq ? sequence : tables;
            const permitted = seq ? (related ? [] : ['USAGE','SELECT'])
              : related || (suffix && reconciled) ? ['SELECT'] : crud;
            const { rows } = await client.query(`SELECT right_name FROM unnest($3::text[]) right_name
              WHERE has_${seq ? 'sequence' : 'table'}_privilege($1::name,$2::text,right_name)`,
            [role, prefix + suffix, rights]);
            assert.deepEqual(rows.map(row => row.right_name), permitted, role + ' ' + prefix + suffix);
          }
        }
      }
    }
  } finally {
    try { await client.query('ROLLBACK'); } finally { client.release(); }
  }
}

async function cli(target, profile, failure) {
  const args = ['db:privileges:check','--profile',profile,'--owner',target.owner,'--setup',target.setup];
  const env = { ...process.env, PRIVILEGE_TARGET_URL: target.url.href };
  const check = promisify(execFile)('pnpm', args, { env, timeout: 30000 });
  if (failure) {
    await assert.rejects(check, error => error.code === 1 && failure.test(error.stderr));
  } else {
    const { stdout } = await check;
    assert.match(stdout, /Privilege manifest OK/);
  }
}

test('disposable installs, replay, deferred upgrade and target CLI', { timeout: 540000 }, async () => {
  const files = await fileHashes();
  await disposable(async fixture => {
    await fixture.createRole('id');
    const checked = new Set();
    await installs(fixture, async ({ pool, owner, setup }, profile) => {
      const expected = owner === setup ? baseline(profile) : serializePrivilegeManifest(expectedPrivilegeContract(profile, true));
      return capture(pool, owner, setup, profile, expected);
    }, async (target, profile, passwords) => {
      const { pool, owner, setup, url } = target;
      await cli(target, profile);
      const key = profile + (owner === setup);
      if (!checked.has(key)) {
        checked.add(key);
        const wrongOwner = owner === setup ? 'id' : setup;
        await pool.query(`ALTER TABLE public.sources OWNER TO "${wrongOwner.replaceAll('"','""')}"`);
        try {
          await cli(target, profile, /relations.public.sources.*"field":"owner"/);
        } finally {
          await pool.query('ALTER TABLE public.sources OWNER TO "' + owner.replaceAll('"','""') + '"');
        }
        await pool.query('GRANT TRUNCATE ON public.sources TO connections_runtime');
        await cli(target, profile, /relations.public.sources.*TRUNCATE/);
        assert.equal((await pool.query("SELECT has_table_privilege('connections_runtime','public.sources','TRUNCATE') AS drift")).rows[0].drift, true);
        await pool.query('REVOKE TRUNCATE ON public.sources FROM connections_runtime');
        await future(target, profile);
        if (profile === 'cdp' && owner === setup) await drift(target);
        await capture(pool, owner, setup, profile, owner === setup ? baseline(profile) : undefined);
      }
      await smoke(pool, ...composeLogins(url, ...passwords));
    });
  });
  assert.equal(await fileHashes(), files);
});

test('separate-owner bootstrap times out on a blocked CDP migration and cleans up', async () => {
  const owner = 'blocked_migrator';
  let name;
  await assert.rejects(disposable(async ({ database, createRole }) => {
    await createRole(owner);
    const target = await database(owner);
    name = target.name;
    let blocker = await target.pool.connect();
    // Release the lock even if bootstrap ignores its deadline.
    const fallback = setTimeout(() => {
      blocker.release(true);
      blocker = null;
    }, 5000);
    const start = performance.now();
    try {
      await blocker.query("SELECT pg_advisory_lock(hashtextextended('connections:cdp:migrate', 0))");
      await bootstrap(target, 'cdp', 1500);
    } finally {
      clearTimeout(fallback);
      blocker?.release(true);
      assert.ok(performance.now() - start < 4000, 'bootstrap exceeded its deadline tolerance');
    }
  }), { killed: true, signal: 'SIGKILL' });
  await disposable(async ({ database, setup, createRole }) => {
    await createRole(owner);
    const { pool } = await database(setup);
    assert.equal((await pool.query('SELECT 1 FROM pg_database WHERE datname=$1', [name])).rowCount, 0);
  });
});

test('cleanup attempts all actions and preserves original failure', async () => {
  const errors = [];
  await assert.rejects(cleanup([() => { throw Error('drop failed'); }, () => errors.push('closed')]), AggregateError);
  assert.deepEqual(errors, ['closed']);
  const cause = Error('bootstrap');
  try {
    try { throw cause; }
    finally { await cleanup([() => { throw Error('teardown'); }, () => errors.push('released')], cause); }
  } catch (error) { assert.equal(error, cause); }
  assert.deepEqual(errors, ['closed', 'released']);
});

test('provisioning preserves resources created outside its run', async () => {
  assert.equal(process.env.PRIVILEGE_DISPOSABLE, '1');
  assert.ok(process.env.TEST_DATABASE_ADMIN_URL);
  const admin = createDb(process.env.TEST_DATABASE_ADMIN_URL, { max: 1 }).pool;
  let created = false;
  try {

    await require18(admin);
    await admin.query('CREATE ROLE connections_worker NOLOGIN');
    created = true;
    await assert.rejects(disposable(() => assert.fail('preexisting worker')), { code: '42710' });
    const { rows } = await admin.query("SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])", [logins]);
    assert.deepEqual(rows, [{ rolname: 'connections_worker' }]);
  } finally {
    try {
      if (created) await admin.query('DROP ROLE connections_worker');
    } finally { await admin.end(); }
  }
  const original = Error('after creation');
  let name;
  await assert.rejects(disposable(async ({ database, setup }) => {
    name = (await database(setup)).name;
    throw original;
  }), error => error === original);
  await disposable(async ({ database, setup, createRole }) => {
    const { pool } = await database(setup);
    assert.equal((await pool.query('SELECT 1 FROM pg_database WHERE datname=$1', [name])).rowCount, 0);
    await createRole('<owner>');
    await createRole('id');
    for (const owner of ['<owner>', 'id']) {
      const target = await database(owner);
      await bootstrap(target,'core');
      await capture(target.pool, owner, setup, 'core');
    }
  });
});

test('CLI rejects conflicting modes and implicit developer connections', async () => {
  const run = (...args) => promisify(execFile)(process.execPath, ['scripts/db-privileges.mjs', '--check', ...args], {
    env: { ...process.env, PRIVILEGE_TARGET_URL: '', DATABASE_URL: 'invalid' }, timeout: 30000,
  });
  await assert.rejects(run('--write'), /exactly one mode/);
  await assert.rejects(run('--profile', 'core', '--profile', 'cdp'), /supply each option once/);
  await assert.rejects(run('--profile', 'core', '--owner', 'id'), /Check requires/);
});
