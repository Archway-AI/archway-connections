#!/usr/bin/env node
/** Compare post-setup PostgreSQL 18 privileges in a disposable, isolated cluster.
 * The cluster must not already contain either canonical Connections login.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb, runCdpMigrations, runMigrations } from '../packages/server/src/db/client.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const setup = readFileSync(path.join(root, 'deploy/single-host/setup-app-role.sql'), 'utf8');
const url = process.env.TEST_DATABASE_ADMIN_URL ?? process.env.DATABASE_URL ?? 'postgresql://postgres:dev@127.0.0.1:54418/postgres';
const roles = ['connections_runtime', 'connections_worker'];
const extensionFilter = `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = $CLASS::regclass AND d.objid = $OID AND d.deptype = 'e')`;
const ext = (cls, oid) => extensionFilter.replace('$CLASS', `'pg_catalog.${cls}'`).replace('$OID', oid);

// Caller controls the transaction, so drift tests can observe uncommitted catalog changes.
export async function readPrivilegeManifest(client, owner) {
  const query = async (sql, params = []) => (await client.query(sql, params)).rows;
  const result = { version: 1 };
  result.roles = await query(`SELECT rolname AS name, rolcanlogin AS login, rolsuper AS superuser,
    rolbypassrls AS bypassrls, rolcreatedb AS createdb, rolcreaterole AS createrole,
    rolreplication AS replication, rolinherit AS inherit FROM pg_catalog.pg_roles
    WHERE rolname = ANY($1::text[]) ORDER BY rolname COLLATE "C"`, [roles]);
  if (result.roles.length !== 2) throw new Error('Both canonical roles must exist');
  result.memberships = await query(`SELECT pg_catalog.pg_get_userbyid(m.member) AS member,
    pg_catalog.pg_get_userbyid(m.roleid) AS role, pg_catalog.pg_get_userbyid(m.grantor) AS grantor,
    m.admin_option, m.inherit_option, m.set_option FROM pg_catalog.pg_auth_members m
    WHERE m.member IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[]))
       OR m.roleid IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[]))`, [roles]);
  result.roleAccess = await query(`SELECT r.rolname AS role, t.rolname AS target,
    pg_catalog.pg_has_role(r.oid, t.oid, 'MEMBER') AS member,
    pg_catalog.pg_has_role(r.oid, t.oid, 'USAGE') AS usage,
    pg_catalog.pg_has_role(r.oid, t.oid, 'SET') AS can_set
    FROM pg_catalog.pg_roles r CROSS JOIN pg_catalog.pg_roles t
    WHERE r.rolname = ANY($1::text[]) AND (t.rolname = ANY($1::text[]) OR t.rolname = $2 OR t.rolsuper OR t.rolbypassrls OR t.rolcreatedb OR t.rolcreaterole OR t.rolreplication)`, [roles, owner]);
  result.database = await query(`SELECT pg_catalog.pg_get_userbyid(datdba) AS owner, datacl IS NULL AS acl_null,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('grantor', pg_catalog.pg_get_userbyid(a.grantor), 'grantee', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END, 'privilege', a.privilege_type, 'grantable', a.is_grantable) ORDER BY a.grantee, a.grantor, a.privilege_type) FROM pg_catalog.aclexplode(COALESCE(datacl, pg_catalog.acldefault('d', datdba))) a), '[]'::jsonb) AS acl,
    (SELECT jsonb_object_agg(r, jsonb_build_object('connect', pg_catalog.has_database_privilege(r, d.oid, 'CONNECT'), 'create', pg_catalog.has_database_privilege(r, d.oid, 'CREATE'), 'temp', pg_catalog.has_database_privilege(r, d.oid, 'TEMPORARY'))) FROM unnest($1::text[]) r) AS effective
    FROM pg_catalog.pg_database d WHERE datname = current_database()`, [roles]);
  const schemas = `n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`;
  const acl = (column, kind, ownerExpr) => `COALESCE((SELECT jsonb_agg(jsonb_build_object('grantor', pg_catalog.pg_get_userbyid(a.grantor), 'grantee', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END, 'privilege', a.privilege_type, 'grantable', a.is_grantable) ORDER BY CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END COLLATE "C", pg_catalog.pg_get_userbyid(a.grantor) COLLATE "C", a.privilege_type COLLATE "C") FROM pg_catalog.aclexplode(COALESCE(${column}, pg_catalog.acldefault((${kind})::"char", ${ownerExpr}))) a), '[]'::jsonb)`;
  result.schemas = await query(`SELECT n.nspname AS name, pg_catalog.pg_get_userbyid(n.nspowner) AS owner, n.nspacl IS NULL AS acl_null,
    ${acl('n.nspacl', "'n'", 'n.nspowner')} AS acl,
    (SELECT jsonb_object_agg(r, jsonb_build_object('usage', pg_catalog.has_schema_privilege(r, n.oid, 'USAGE'), 'create', pg_catalog.has_schema_privilege(r, n.oid, 'CREATE'))) FROM unnest($1::text[]) r) AS effective
    FROM pg_catalog.pg_namespace n WHERE ${schemas} AND ${ext('pg_namespace', 'n.oid')}`, [roles]);
  result.relations = await query(`SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind, pg_catalog.pg_get_userbyid(c.relowner) AS owner,
    c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls, c.reloptions AS options, c.relacl IS NULL AS acl_null,
    ${acl('c.relacl', "CASE WHEN c.relkind = 'S' THEN 'S' ELSE 'r' END", 'c.relowner')} AS acl,
    (SELECT jsonb_object_agg(r, CASE WHEN c.relkind = 'S' THEN jsonb_build_object('usage', pg_catalog.has_sequence_privilege(r,c.oid,'USAGE'), 'select', pg_catalog.has_sequence_privilege(r,c.oid,'SELECT'), 'update', pg_catalog.has_sequence_privilege(r,c.oid,'UPDATE')) ELSE jsonb_build_object('select', pg_catalog.has_table_privilege(r,c.oid,'SELECT'), 'insert', pg_catalog.has_table_privilege(r,c.oid,'INSERT'), 'update', pg_catalog.has_table_privilege(r,c.oid,'UPDATE'), 'delete', pg_catalog.has_table_privilege(r,c.oid,'DELETE'), 'truncate', pg_catalog.has_table_privilege(r,c.oid,'TRUNCATE'), 'references', pg_catalog.has_table_privilege(r,c.oid,'REFERENCES'), 'trigger', pg_catalog.has_table_privilege(r,c.oid,'TRIGGER'), 'maintain', pg_catalog.has_table_privilege(r,c.oid,'MAINTAIN')) END) FROM unnest($1::text[]) r) AS effective
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE ${schemas} AND c.relkind IN ('r','p','v','m','S','f') AND ${ext('pg_class', 'c.oid')}`, [roles]);
  result.columns = await query(`SELECT n.nspname AS schema, c.relname AS relation, a.attname AS column, a.attacl IS NULL AS acl_null,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('grantor', pg_catalog.pg_get_userbyid(x.grantor), 'grantee', CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(x.grantee) END, 'privilege', x.privilege_type, 'grantable', x.is_grantable)) FROM pg_catalog.aclexplode(a.attacl) x), '[]'::jsonb) AS acl
    FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE ${schemas} AND c.relkind IN ('r','p','v','m','f') AND a.attnum > 0 AND NOT a.attisdropped AND ${ext('pg_class', 'c.oid')}`);
  result.routines = await query(`SELECT n.nspname AS schema, p.proname AS name, p.prokind AS kind,
    pg_catalog.pg_get_function_identity_arguments(p.oid) AS arguments, pg_catalog.pg_get_userbyid(p.proowner) AS owner,
    p.prosecdef AS definer, p.proconfig AS config, p.proacl IS NULL AS acl_null,
    ${acl('p.proacl', "'f'", 'p.proowner')} AS acl,
    (SELECT jsonb_object_agg(r, pg_catalog.has_function_privilege(r,p.oid,'EXECUTE')) FROM unnest($1::text[]) r) AS effective
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE ${schemas} AND ${ext('pg_proc', 'p.oid')}`, [roles]);
  result.defaults = await query(`SELECT pg_catalog.pg_get_userbyid(d.defaclrole) AS creator, n.nspname AS schema,
    d.defaclobjtype AS kind, ${acl('d.defaclacl', "'r'", 'd.defaclrole')} AS acl
    FROM pg_catalog.pg_default_acl d LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace`);
  result.policies = await query(`SELECT n.nspname AS schema, c.relname AS relation, p.polname AS name,
    p.polpermissive AS permissive, p.polcmd AS command,
    ARRAY(SELECT CASE WHEN x = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(x) END FROM unnest(p.polroles) x ORDER BY 1) AS roles,
    pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS using, pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS check
    FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE ${schemas}`);
  // Normalize only the known migration owner. Sort every set after normalization.
  const normalize = (v) => {
    if (v === owner) return '<owner>';
    if (Array.isArray(v)) return v.map(normalize);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'acl' && Array.isArray(x) ? x.map(normalize).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0) : normalize(x)]));
    return v;
  };
  for (const [key, value] of Object.entries(result)) {
    if (Array.isArray(value)) result[key] = value.map(normalize).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0);
  }
  return result;
}

// Invariants are independent of the generated baseline and apply in write mode too.
export function assertPrivilegeContract(m) {
  const fail = (message) => { throw new Error(`Privilege contract: ${message}`); };
  for (const r of m.roles) {
    if (!r.login || r.inherit || r.superuser || r.bypassrls || r.createdb || r.createrole || r.replication) fail(`unsafe role ${r.name}`);
  }
  if (m.memberships.length) fail('unexpected role membership');
  for (const edge of m.roleAccess) if (edge.role !== edge.target && (edge.member || edge.usage || edge.can_set)) fail(`role access ${edge.role} -> ${edge.target}`);
  if (m.database[0].owner !== '<owner>') fail('database owner');
  for (const role of roles) {
    const access = m.database[0].effective[role];
    if (!access.connect || access.create || access.temp) fail(`database privileges for ${role}`);
  }
  for (const schema of m.schemas) {
    if (schema.owner !== (schema.name === 'public' ? 'pg_database_owner' : '<owner>')) fail(`schema owner ${schema.name}`);
    for (const role of roles) {
      const access = schema.effective[role];
      if (access.create || access.usage !== ['public', 'cdp_related'].includes(schema.name)) fail(`schema privileges ${schema.name} ${role}`);
    }
  }
  const has = (access, permitted) => Object.entries(access).every(([key, value]) => value === permitted.includes(key));
  for (const rel of m.relations) {
    if (rel.owner !== '<owner>') fail(`relation owner ${rel.schema}.${rel.name}`);
    const ledger = rel.schema === 'drizzle' || rel.name === 'cdp_schema_migrations';
    if (rel.kind === 'r' && !ledger && (!rel.rls || !rel.force_rls)) fail(`RLS ${rel.schema}.${rel.name}`);
    if (rel.kind === 'v' && !rel.options?.includes('security_invoker=true')) fail(`view invoker ${rel.schema}.${rel.name}`);
    for (const role of roles) {
      const rights = ledger ? [] : rel.kind === 'S' ? ['usage', 'select'] : rel.kind === 'v' ? ['select'] : rel.schema === 'public' ? ['select', 'insert', 'update', 'delete'] : ['select'];
      if (!has(rel.effective[role], rights)) fail(`relation privileges ${rel.schema}.${rel.name} ${role}`);
    }
    if (rel.acl.some(a => !['<owner>', ...roles].includes(a.grantee) || a.grantable)) fail(`unexpected relation ACL ${rel.schema}.${rel.name}`);
  }
  if (m.columns.some(c => c.acl.length)) fail('unexpected column ACL');
  const names = new Map([
    ['archway_lookup_workspace', 'p_ref text'],
    ['archway_list_workspaces', 'p_ids uuid[]'],
    ['archway_create_workspace', 'p_slug text, p_name text, p_shop_domain text'],
    ['archway_lookup_source_by_key_hash', 'p_key_hash text, p_include_active_plan boolean'],
    ['archway_lookup_engine_source_by_shop', 'p_shop_domain text'],
    ['archway_lookup_source_by_id', 'p_source_id uuid, p_kind text'],
    ['archway_lookup_link_domain_config', 'p_custom_domain text, p_workspace_slug text'],
    ['archway_lookup_short_link', 'p_code text, p_host text, p_shared_host text, p_now timestamp with time zone'],
    ['archway_lookup_shopify_shop_workspace', 'p_shop_id text'],
  ]);
  const definers = m.routines.filter(r => r.definer);
  if (definers.length !== names.size || [...names].some(([name, args]) => definers.filter(r => r.schema === 'public' && r.name === name && r.arguments === args && r.kind === 'f').length !== 1)) fail('definer inventory');
  for (const routine of m.routines) {
    if (routine.owner !== '<owner>') fail(`routine owner ${routine.name}`);
    if (routine.definer && (JSON.stringify(routine.config) !== JSON.stringify(['search_path=pg_catalog']) || routine.acl.some(a => a.grantee === 'PUBLIC') || roles.some(role => !routine.effective[role]))) fail(`definer privileges or path ${routine.name}`);
    if (['archway_apply_workspace_rls', 'archway_force_workspace_rls', 'archway_apply_table_comments'].includes(routine.name) && roles.some(role => routine.effective[role])) fail(`admin function ${routine.name}`);
  }
  const defaults = [{ schema: 'public', kind: 'r', rights: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'] }, { schema: 'public', kind: 'S', rights: ['SELECT', 'USAGE'] }];
  if (m.schemas.some(s => s.name === 'cdp_related')) defaults.push({ schema: 'cdp_related', kind: 'r', rights: ['SELECT'] });
  if (m.defaults.length !== defaults.length) fail('default ACL inventory');
  for (const want of defaults) {
    const found = m.defaults.find(d => d.creator === '<owner>' && d.schema === want.schema && d.kind === want.kind);
    if (!found || found.acl.length !== roles.length * want.rights.length || found.acl.some(a => a.grantor !== '<owner>' || !roles.includes(a.grantee) || !want.rights.includes(a.privilege) || a.grantable)) fail(`default ACL ${want.schema} ${want.kind}`);
  }
}

export function serializePrivilegeManifest(manifest) { return `${JSON.stringify(manifest, null, 2)}\n`; }

export async function generatePrivilegeSnapshots(adminUrl = url) {
  const admin = createDb(adminUrl, { max: 2 });
  const created = [];
  const snapshots = {};
  let conn;
  const rolesCreated = [];
  try {
    const info = await admin.pool.query(`SELECT current_user AS owner, current_setting('server_version_num')::integer AS version, rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user`);
    const { owner, version, rolsuper } = info.rows[0];
    if (version < 180000 || version >= 190000) throw new Error('PostgreSQL 18 is required');
    if (!rolsuper) throw new Error('An isolated superuser connection is required');
    const existing = await admin.pool.query('SELECT rolname FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[])', [roles]);
    if (existing.rowCount) throw new Error('Canonical roles already exist; use an isolated PostgreSQL cluster');
    for (const role of roles) { await admin.pool.query(`CREATE ROLE ${role} LOGIN NOINHERIT`); rolesCreated.push(role); }
    async function database() {
      const name = `connections_priv_${randomBytes(6).toString('hex')}`;
      await admin.pool.query(`CREATE DATABASE ${name}`);
      created.push(name);
      const scratch = new URL(adminUrl); scratch.pathname = `/${name}`;
      return createDb(scratch.toString(), { max: 2 });
    }
    async function capture() {
      const c = await conn.pool.connect();
      try {
        await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const value = await readPrivilegeManifest(c, owner);
        assertPrivilegeContract(value);
        const manifest = serializePrivilegeManifest(value);
        await c.query('COMMIT');
        return manifest;
      } catch (error) { await c.query('ROLLBACK'); throw error; } finally { c.release(); }
    }
    async function provision(cdp) {
      conn = await database();
      await runMigrations(conn.db);
      if (cdp) await runCdpMigrations(conn.db);
      await conn.pool.query(setup);
      const fresh = await capture();
      await conn.pool.query(setup);
      if (fresh !== await capture()) throw new Error(`Role setup replay drift: ${cdp ? 'CDP' : 'Core'}`);
      return fresh;
    }
    snapshots.core = await provision(false);
    await runCdpMigrations(conn.db);
    await conn.pool.query(setup);
    const deferred = await capture();
    await conn.pool.end(); conn = undefined;
    snapshots.cdp = await provision(true);
    if (snapshots.cdp !== deferred) throw new Error('Deferred CDP upgrade differs from fresh CDP');
    return snapshots;
  } finally {
    await conn?.pool.end().catch(() => {});
    for (const name of created) await admin.pool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    for (const role of rolesCreated) await admin.pool.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.pool.end();
  }
}

export function firstDiff(expected, actual) {
  const a = expected.split('\n'), b = actual.split('\n');
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) return `line ${i + 1}\n  expected ${a[i]}\n  actual   ${b[i]}`;
  return 'unknown difference';
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv.includes('--write') ? 'write' : process.argv.includes('--check') ? 'check' : null;
  if (!mode) throw new Error('Usage: node scripts/db-privileges.mjs --write | --check');
  const snapshots = await generatePrivilegeSnapshots();
  let drift = false;
  for (const [profile, actual] of Object.entries(snapshots)) {
    const target = path.join(root, 'packages/server/db', `privileges-${profile}.json`);
    if (mode === 'write') { writeFileSync(target, actual); console.log(`Wrote ${path.relative(root, target)}`); }
    else if (!existsSync(target)) { console.error(`Missing ${path.relative(root, target)}`); drift = true; }
    else {
      const expected = readFileSync(target, 'utf8');
      if (expected !== actual) { console.error(`Privilege drift in ${path.relative(root, target)}: ${firstDiff(expected, actual)}`); drift = true; }
      else console.log(`Privilege manifest OK: ${path.relative(root, target)}`);
    }
  }
  if (drift) process.exitCode = 1;
}
