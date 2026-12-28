import { createDb, runMigrations, runCdpMigrations } from '../packages/server/src/db/client.ts';
import { logins, setupSql } from './privilege-fixture.mjs';

const { DATABASE_URL, CONNECTIONS_RUNTIME_PASSWORD, CONNECTIONS_WORKER_PASSWORD } = process.env;
const passwords = [CONNECTIONS_RUNTIME_PASSWORD, CONNECTIONS_WORKER_PASSWORD];
const cdpEnabled = process.env.CONNECTIONS_CDP_ENABLED === '1';

const migrationUrl = new URL(DATABASE_URL);
migrationUrl.searchParams.set('options', '-c role=' + process.argv[2]);
const { db, pool } = createDb(migrationUrl.href, { max: 1 });
try {
  await runMigrations(db);
  if (cdpEnabled) await runCdpMigrations(db);
} finally {
  await pool.end();
}

const setup = createDb(DATABASE_URL, { max: 1 }).pool;
try {
  await setup.query(setupSql);
  for (const [index, login] of logins.entries()) {
    const { rows } = await setup.query(
      "SELECT format('ALTER ROLE %I PASSWORD %L', $1::text, $2::text) AS statement", [login, passwords[index]]);
    await setup.query(rows[0].statement);
  }
} finally {
  await setup.end();
}
console.log(JSON.stringify({ cdp_enabled: cdpEnabled }));
