const roles = ['connections_runtime', 'connections_worker'];
const extensionFilter = `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = $CLASS::regclass AND d.objid = $OID AND d.deptype = 'e')`;
const ext = (cls, oid) => extensionFilter.replace('$CLASS', `'pg_catalog.${cls}'`).replace('$OID', oid);

// Caller controls the transaction, so drift tests can observe uncommitted catalog changes.
export async function readPrivilegeManifest(client, owner, setup = owner) {
  const query = async (sql, params = []) => (await client.query(sql, params)).rows;
  const result = { version: 1 };
  await client.query('SET LOCAL search_path = pg_catalog, public');
  const expected = new Map([
    ...roles.map(name => [name, name]),
    ['pg_database_owner', 'pg_database_owner'],
    [owner, '<owner>'],
  ]);
  if (setup !== owner) expected.set(setup, '<setup>');
  if (expected.size !== (setup === owner ? 4 : 5)) throw new Error('Owner and login identities overlap');
  const principals = await query(`SELECT oid, rolname FROM pg_catalog.pg_roles
    WHERE rolname::text = ANY($1::text[])`, [[...expected.keys()]]);
  if (principals.length !== expected.size) throw new Error('Missing required privilege principal');
  const labels = new Map(principals.map(({ oid, rolname }) => [oid, expected.get(rolname)]));
  labels.set(0, 'PUBLIC');
  const approved = principals.map(row => row.oid);
  const logins = principals.filter(row => roles.includes(row.rolname)).map(row => row.oid);
  result.roles = await query(`SELECT rolname AS name, rolcanlogin AS login, rolsuper AS superuser,
    rolbypassrls AS bypassrls, rolcreatedb AS createdb, rolcreaterole AS createrole,
    rolreplication AS replication, rolinherit AS inherit FROM pg_catalog.pg_roles
    WHERE oid = ANY($1::oid[])`, [logins]);
  if (result.roles.length !== 2) throw new Error('Both canonical roles must exist');
  result.memberships = await query(`SELECT m.member AS member,
    m.roleid AS role, m.grantor AS grantor,
    m.admin_option, m.inherit_option, m.set_option FROM pg_catalog.pg_auth_members m
    WHERE m.member = ANY($1::oid[]) OR m.roleid = ANY($1::oid[])`, [logins]);
  const access = await query(`SELECT r.oid AS role, t.oid AS target,
    pg_catalog.pg_has_role(r.oid, t.oid, 'MEMBER') AS member,
    pg_catalog.pg_has_role(r.oid, t.oid, 'USAGE') AS usage,
    pg_catalog.pg_has_role(r.oid, t.oid, 'SET') AS can_set
    FROM pg_catalog.pg_roles r CROSS JOIN pg_catalog.pg_roles t
    WHERE r.oid = ANY($1::oid[]) AND (t.oid = ANY($2::oid[]) OR t.rolsuper OR t.rolbypassrls
      OR t.rolcreatedb OR t.rolcreaterole OR t.rolreplication)`, [logins, approved]);
  result.roleAccess = access.filter(row => {
    if (labels.has(row.target)) return true;
    if (row.member || row.usage || row.can_set) throw new Error('Unexpected privileged role access');
    return false;
  });

  // A NULL ACL uses the object default. An explicit empty ACL grants nothing.
  const acl = (column, kind, ownerExpr) => {
    const source = kind ? `COALESCE(${column}, pg_catalog.acldefault((${kind})::"char", ${ownerExpr}))` : column;
    return `COALESCE((SELECT jsonb_agg(jsonb_build_object('grantor', a.grantor, 'grantee', a.grantee,
      'privilege', a.privilege_type, 'grantable', a.is_grantable))
      FROM pg_catalog.aclexplode(${source}) a), '[]'::jsonb)`;
  };
  const effective = expression => `(SELECT jsonb_object_agg(r.rolname, ${expression})
    FROM pg_catalog.pg_roles r WHERE r.oid = ANY($1::oid[])) AS effective`;
  result.database = await query(`SELECT datdba AS owner, datacl IS NULL AS acl_null,
    ${acl('datacl', "'d'", 'datdba')} AS acl,
    ${effective(`jsonb_build_object(
      'connect', pg_catalog.has_database_privilege(r.oid, d.oid, 'CONNECT'),
      'create', pg_catalog.has_database_privilege(r.oid, d.oid, 'CREATE'),
      'temp', pg_catalog.has_database_privilege(r.oid, d.oid, 'TEMPORARY'))`)}
    FROM pg_catalog.pg_database d WHERE datname = current_database()`, [logins]);
  const schemas = `n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`;
  result.schemas = await query(`SELECT n.nspname AS name, n.nspowner AS owner, n.nspacl IS NULL AS acl_null,
    ${acl('n.nspacl', "'n'", 'n.nspowner')} AS acl,
    ${effective(`jsonb_build_object(
      'usage', pg_catalog.has_schema_privilege(r.oid, n.oid, 'USAGE'),
      'create', pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE'))`)}
    FROM pg_catalog.pg_namespace n WHERE ${schemas} AND ${ext('pg_namespace', 'n.oid')}`, [logins]);
  result.relations = await query(`SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind, c.relowner AS owner,
    c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls, c.reloptions AS options, c.relacl IS NULL AS acl_null,
    ${acl('c.relacl', "CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END", 'c.relowner')} AS acl,
    ${effective(`CASE WHEN c.relkind = 'S' THEN jsonb_build_object(
      'usage', pg_catalog.has_sequence_privilege(r.oid, c.oid, 'USAGE'),
      'select', pg_catalog.has_sequence_privilege(r.oid, c.oid, 'SELECT'),
      'update', pg_catalog.has_sequence_privilege(r.oid, c.oid, 'UPDATE'))
    ELSE jsonb_build_object(
      'select', pg_catalog.has_table_privilege(r.oid, c.oid, 'SELECT'),
      'insert', pg_catalog.has_table_privilege(r.oid, c.oid, 'INSERT'),
      'update', pg_catalog.has_table_privilege(r.oid, c.oid, 'UPDATE'),
      'delete', pg_catalog.has_table_privilege(r.oid, c.oid, 'DELETE'),
      'truncate', pg_catalog.has_table_privilege(r.oid, c.oid, 'TRUNCATE'),
      'references', pg_catalog.has_table_privilege(r.oid, c.oid, 'REFERENCES'),
      'trigger', pg_catalog.has_table_privilege(r.oid, c.oid, 'TRIGGER'),
      'maintain', pg_catalog.has_table_privilege(r.oid, c.oid, 'MAINTAIN')) END`)}
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE ${schemas} AND c.relkind IN ('r','p','v','m','S','f') AND ${ext('pg_class', 'c.oid')}`, [logins]);
  result.columns = await query(`SELECT n.nspname AS schema, c.relname AS relation, a.attname AS column, a.attacl IS NULL AS acl_null,
    ${acl('a.attacl')} AS acl,
    ${effective(`jsonb_build_object(
      'select', pg_catalog.has_column_privilege(r.oid, c.oid, a.attnum, 'SELECT'),
      'insert', pg_catalog.has_column_privilege(r.oid, c.oid, a.attnum, 'INSERT'),
      'update', pg_catalog.has_column_privilege(r.oid, c.oid, a.attnum, 'UPDATE'),
      'references', pg_catalog.has_column_privilege(r.oid, c.oid, a.attnum, 'REFERENCES'))`)}
    FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE ${schemas} AND c.relkind IN ('r','p','v','m','f') AND a.attnum > 0 AND NOT a.attisdropped AND ${ext('pg_class', 'c.oid')}`, [logins]);
  result.routines = await query(`SELECT n.nspname AS schema, p.proname AS name, p.prokind AS kind,
    pg_catalog.pg_get_function_identity_arguments(p.oid) AS arguments, p.proowner AS owner,
    p.prosecdef AS definer, p.proconfig AS config, p.proacl IS NULL AS acl_null,
    ${acl('p.proacl', "'f'", 'p.proowner')} AS acl,
    ${effective(`pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE')`)}
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE ${schemas} AND ${ext('pg_proc', 'p.oid')}`, [logins]);
  result.defaults = await query(`SELECT d.defaclrole AS creator, n.nspname AS schema,
    d.defaclobjtype AS kind, ${acl('d.defaclacl')} AS acl
    FROM pg_catalog.pg_default_acl d LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
    WHERE d.defaclnamespace = 0 OR (${schemas} AND ${ext('pg_namespace', 'n.oid')})`);
  result.policies = await query(`SELECT n.nspname AS schema, c.relname AS relation, p.polname AS name,
    p.polpermissive AS permissive, p.polcmd AS command,
    pg_catalog.to_jsonb(p.polroles) AS roles,
    pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS using, pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS check
    FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE ${schemas} AND ${ext('pg_class', 'c.oid')}`);

  // Only catalog fields containing principal OIDs are eligible for normalization.
  const principal = oid => labels.get(Number(oid)) ?? '<unknown>';
  for (const row of result.memberships) {
    row.member = principal(row.member);
    row.role = principal(row.role);
    row.grantor = principal(row.grantor);
  }
  for (const row of result.roleAccess) {
    row.role = principal(row.role);
    row.target = principal(row.target);
  }
  for (const row of result.policies) row.roles = row.roles.map(principal).sort();
  for (const row of result.defaults) row.creator = principal(row.creator);
  for (const rows of Object.values(result)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if ('owner' in row) row.owner = principal(row.owner);
      for (const grant of row.acl ?? []) {
        grant.grantor = principal(grant.grantor);
        grant.grantee = principal(grant.grantee);
      }
    }
  }
  return sortManifest(result);
}

function compare(a, b) {
  const left = JSON.stringify(a);
  const right = JSON.stringify(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

export function sortManifest(manifest) {
  for (const rows of Object.values(manifest)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      row.acl?.sort(compare);
      row.options?.sort();
    }
    rows.sort(compare);
  }
  return manifest;
}
