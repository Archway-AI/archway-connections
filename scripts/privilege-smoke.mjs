import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb } from '../packages/server/src/db/client.ts';
import { checkServices, composeServices, smoke } from '../packages/server/test/privilege-smoke.ts';

export { smoke, composeLogins } from '../packages/server/test/privilege-smoke.ts';

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const deadline = setTimeout(() => {
    console.error('Compose role smoke exceeded 60 seconds');
    process.exit(1);
  }, 60_000);
  try {
    const urls = checkServices(composeServices());
    for (const url of urls) {
      url.hostname = '127.0.0.1';
      url.port = '54418';
    }
    const admin = createDb(urls[0].href, { max: 1 }).pool;
    try {
      await smoke(admin, urls[1].href, urls[2].href);
      console.log('Quickstart API and worker scope assertions passed');
    } finally {
      await admin.end();
    }
  } finally {
    clearTimeout(deadline);
  }
}
