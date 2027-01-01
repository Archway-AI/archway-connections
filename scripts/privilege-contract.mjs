import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { sortManifest } from './db-privilege-reader.mjs';

// schema.sql is the separately reviewed pg_dump snapshot. Privilege regeneration
// never writes it. Use its object names and policy expressions for both profiles.
const ddl = readFileSync(new URL('../packages/server/db/schema.sql', import.meta.url), 'utf8');
const logins = ['connections_worker', 'connections_runtime'];
const owner = '<owner>';
const publicOwner = 'pg_database_owner';
const tableRights = 'SELECT INSERT UPDATE DELETE TRUNCATE REFERENCES TRIGGER MAINTAIN';
const sequenceRights = 'USAGE SELECT UPDATE';
const crud = 'SELECT INSERT UPDATE DELETE';
const columnRights = 'SELECT INSERT UPDATE REFERENCES';

export const PRIVILEGE_DEFINERS = [
  'archway_create_workspace', 'archway_list_workspaces', 'archway_lookup_engine_source_by_shop',
  'archway_lookup_link_domain_config', 'archway_lookup_shopify_shop_workspace', 'archway_lookup_short_link',
  'archway_lookup_source_by_id', 'archway_lookup_source_by_key_hash', 'archway_lookup_workspace',
];
export const PRIVILEGE_ADMINISTRATORS = ['archway_apply_table_comments', 'archway_apply_workspace_rls', 'archway_force_workspace_rls'];
const definers = PRIVILEGE_DEFINERS;
const administrators = PRIVILEGE_ADMINISTRATORS;
const helpers = ['archway_workspace_id', 'archway_is_system_scope', 'attribution_reach'];

// The dump includes CDP, excludes Drizzle and omits view column declarations.
export const PRIVILEGE_VIEWS = {
  'public.consent_withdrawal_times': 'effective_at person_key scope workspace_id',
  'public.order_attribution_readable': 'click_ids consent_scope order_id ordered_at received_at touches visitor_id workspace_id',
  'public.cdp_consent_transitions': 'can_grant consent_scope occurred_at person_keys workspace_id',
  'public.cdp_effective_consent': 'channel effective_at endpoint_id profile_id purpose source status workspace_id',
  'cdp_related.account': 'account_id external_id profile_id workspace_id',
  'cdp_related.household': 'external_id household_id profile_id workspace_id',
};
const views = PRIVILEGE_VIEWS;

function grants(grantor, grantees, rights) {
  if (!rights) return [];
  return grantees.flatMap(grantee => rights.split(' ').map(privilege => ({
    grantee, grantor, grantable: false, privilege,
  })));
}

function effective(all, allowed) {
  // jsonb orders these ASCII keys by length, then by byte value.
  const keys = all.split(' ').sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
  const rights = allowed.split(' ');
  const flags = Object.fromEntries(keys.map(right => [right.toLowerCase(), rights.includes(right)]));
  return Object.fromEntries(logins.map(role => [role, { ...flags }]));
}

function access(owner, all, allowed, publicRights = '', acl_null = false) {
  return {
    owner, acl_null,
    acl: [...grants(owner, [owner], all), ...grants(owner, ['PUBLIC'], publicRights), ...grants(owner, logins, allowed)],
    effective: effective(all, allowed),
  };
}

function policy(relation, schemaSql = ddl) {
  // Only a permissive FOR ALL TO PUBLIC policy has this pg_dump form.
  const prefix = 'CREATE POLICY archway_workspace_isolation ON public.' + relation + ' USING (';
  const start = schemaSql.indexOf(prefix);
  if (start < 0) throw new Error(`Missing canonical workspace policy for ${relation}`);
  const expression = schemaSql.slice(start + prefix.length, schemaSql.indexOf(');', start))
    .replaceAll('public.archway_', 'archway_').replaceAll('FROM public.', 'FROM ');
  const [using, check] = expression.split(') WITH CHECK (');
  if (!using || using !== check) throw new Error(`Unexpected policy predicates for ${relation}`);
  return {
    schema: 'public', relation, name: 'archway_workspace_isolation', permissive: true,
    command: '*', roles: ['PUBLIC'], using, check,
  };
}

export function expectedPrivilegeContract(profile, distinct = false, schemaSql = ddl) {
  if (!['core', 'cdp'].includes(profile)) throw new Error('Unknown privilege profile');
  const cdp = profile === 'cdp';
  const include = name => cdp || !/^(cdp_|commerce_|in_app_|journey)/.test(name);
  const creators = distinct ? [owner, '<setup>'] : [owner];
  const targets = [...logins, ...creators, publicOwner];
  const result = {
    version: 1,
    roles: logins.map(name => ({
      name, login: true, superuser: false, bypassrls: false, createdb: false,
      createrole: false, replication: false, inherit: false,
    })),
    memberships: [],
    roleAccess: logins.flatMap(role => targets.map(target => ({
      role, target, member: role === target, usage: role === target, can_set: role === target,
    }))),
    database: [{
      ...access(owner, 'CONNECT CREATE TEMPORARY', 'CONNECT', 'CONNECT'),
      effective: effective('CONNECT CREATE TEMP', 'CONNECT'),
    }],
    schemas: [
      { name: 'public', ...access(publicOwner, 'USAGE CREATE', 'USAGE', 'USAGE') },
      { name: 'drizzle', ...access(owner, 'USAGE CREATE', '') },
    ],
    relations: [], columns: [], routines: [], defaults: [], policies: [],
  };
  if (cdp) result.schemas.push({ name: 'cdp_related', ...access(owner, 'USAGE CREATE', 'USAGE') });

  function relation(schema, name, kind, fields = []) {
    const ledger = schema === 'drizzle' || name === 'cdp_schema_migrations';
    const protectedTable = kind === 'r' && !ledger;
    const allowed = ledger ? '' : kind === 'S' ? 'SELECT USAGE' : kind === 'v' ? 'SELECT' : crud;
    result.relations.push({
      schema, name, kind, owner, rls: protectedTable, force_rls: protectedTable,
      options: kind === 'v' ? ['security_invoker=true'] : null,
      ...access(owner, kind === 'S' ? sequenceRights : tableRights, allowed, '', schema === 'drizzle'),
    });
    if (protectedTable) result.policies.push(policy(name, schemaSql));
    for (const column of fields) {
      result.columns.push({
        schema, relation: name, column, acl_null: true, acl: [],
        effective: effective(columnRights, allowed),
      });
    }
  }

  relation('drizzle', '__drizzle_migrations', 'r', ['id', 'hash', 'created_at']);
  relation('drizzle', '__drizzle_migrations_id_seq', 'S');
  for (const [, name, body] of schemaSql.matchAll(/^CREATE TABLE public\.(\w+) \(\n(.*?)\n\);/gms)) {
    if (!include(name)) continue;
    const columns = [...body.matchAll(/^ {4}(?!CONSTRAINT )"?(\w+)"? [a-z]/gm)].map(match => match[1]);
    relation('public', name, 'r', columns);
  }
  for (const [key, columns] of Object.entries(views)) {
    const [schema, name] = key.split('.');
    if (include(schema) && include(name)) relation(schema, name, 'v', columns.split(' '));
  }
  for (const [, name] of schemaSql.matchAll(/(?:CREATE SEQUENCE|SEQUENCE NAME) public\.(\w+)/g)) {
    if (include(name)) relation('public', name, 'S');
  }

  for (const [, name, args] of schemaSql.matchAll(/^CREATE FUNCTION public\.(\w+)\((.*)\) RETURNS/gm)) {
    if (!include(name)) continue;
    const definer = definers.includes(name);
    const admin = administrators.includes(name);
    const direct = definer || helpers.includes(name);
    let config = null;
    if (definer) config = ['search_path=pg_catalog, pg_temp'];
    if (['archway_workspace_id', 'archway_is_system_scope'].includes(name)) config = ['search_path=pg_catalog, pg_temp'];
    if (admin && name !== 'archway_force_workspace_rls') config = ['search_path=pg_catalog, pg_temp'];
    result.routines.push({
      schema: 'public', name, kind: 'f', arguments: args.replaceAll(/ DEFAULT [^,]+/g, ''),
      owner, definer, config, acl_null: !direct && !admin,
      acl: grants(owner, [owner, ...(!admin && !definer ? ['PUBLIC'] : []), ...(direct ? logins : [])], 'EXECUTE'),
      effective: Object.fromEntries(logins.map(role => [role, !admin])),
    });
  }
  for (const creator of creators) {
    const defaults = (schema, kind, rights) => result.defaults.push({
      creator, schema, kind, acl: grants(creator, logins, rights),
    });
    defaults('public', 'r', crud);
    defaults('public', 'S', 'SELECT USAGE');
    if (cdp) defaults('cdp_related', 'r', 'SELECT');
  }

  return sortManifest(result);
}

export function assertPrivilegeContract(manifest, profile, distinct = false, schemaSql = ddl) {
  const expected = expectedPrivilegeContract(profile, distinct, schemaSql);
  if (!isDeepStrictEqual(manifest, expected)) {
    const field = Object.keys(expected).find(key => !isDeepStrictEqual(manifest?.[key], expected[key]));
    throw new Error(`Privilege contract: unexpected ${field ?? 'manifest shape'} for ${profile}`);
  }
}
