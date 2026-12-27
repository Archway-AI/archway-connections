import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_INFRA_HELPERS,
  DEFAULT_BASELINE_PATH,
  DEFAULT_ROOT,
  REPOSITORY_NAME,
  buildBaselineFromScan,
  compareBaselines,
  compareBaselinesMonotonic,
  evaluateRatchet,
  loadBaseline,
  loadTypeScript,
  parseBaselineJson,
  scanRepository,
  validateBaselineIntegrity,
} from './check-source-grep-tests.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = resolve(HERE, 'check-source-grep-tests.mjs');
const RFS = 'readFileSync';
const HOST_REPO_ROOT = existsSync(join(process.cwd(), 'node_modules')) ? process.cwd() : DEFAULT_ROOT;
const HOST_TS = loadTypeScript(HOST_REPO_ROOT);
const HOST_TS_PATH = (() => {
  try {
    return createRequire(join(HOST_REPO_ROOT, 'package.json')).resolve('typescript');
  } catch {
    const pnpmDir = join(HOST_REPO_ROOT, 'node_modules', '.pnpm');
    const ent = readdirSync(pnpmDir).find((x) => x.startsWith('typescript@'));
    return join(pnpmDir, ent, 'node_modules', 'typescript', 'lib', 'typescript.js');
  }
})();

function installPhysicalTypeScript(root) {
  const tsDir = join(root, 'node_modules', 'typescript', 'lib');
  mkdirSync(tsDir, { recursive: true });
  writeFileSync(join(root, 'node_modules', 'typescript', 'package.json'), '{"name":"typescript","main":"./lib/typescript.js"}\n');
  copyFileSync(HOST_TS_PATH, join(tsDir, 'typescript.js'));
}

function makeFixtureRepo(files, { withPhysicalTs = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'canonical-ast-ratchet-'));
  if (withPhysicalTs) installPhysicalTypeScript(root);
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(root, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function emptyBaseline(keyName = 'files') {
  return {
    schemaVersion: 1,
    repository: REPOSITORY_NAME,
    maxTotalFiles: 0,
    maxTotalLeads: 0,
    maxEstateAuditInlineFiles: 0,
    [keyName]: {},
  };
}

function assertCaseEnforced(relPath, code, extraFiles = {}, opts = {}) {
  const fixture = makeFixtureRepo({
    'package.json': '{"name":"fixture-root"}\n',
    'sql/0001_init.sql': 'SELECT 1;\n',
    'migrations/0001_init.sql': 'SELECT 1;\n',
    'packages/foo/package.json': '{"name":"foo"}\n',
    'packages/foo/src/bar.ts': 'export const bar = 1;\n',
    'packages/foo/src/a.ts': 'export const a = 2;\n',
    ...extraFiles,
    [relPath]: code,
  });
  try {
    const scan = scanRepository(fixture.root, { ts: HOST_TS });
    const entry = scan.files[relPath];
    assert.ok(entry && entry.targets.length > 0, `${opts.label || relPath}: expected enforced target, got none`);
    if (opts.expectTarget) {
      assert.ok(
        entry.targets.includes(opts.expectTarget),
        `${opts.label || relPath}: expected target ${opts.expectTarget}, got ${JSON.stringify(entry.targets)}`,
      );
    }
    if (opts.expectMatch) {
      assert.ok(
        entry.targets.some((t) => opts.expectMatch.test(t)),
        `${opts.label || relPath}: expected target matching ${opts.expectMatch}, got ${JSON.stringify(entry.targets)}`,
      );
    }
    const res = evaluateRatchet(scan, emptyBaseline());
    assert.equal(res.ok, false, `${opts.label || relPath}: evaluateRatchet(scan, emptyBaseline()).ok must be false`);
    assert.ok(res.violations.length > 0, `${opts.label || relPath}: expected ratchet violations`);
    return { scan, entry, res };
  } finally {
    fixture.cleanup();
  }
}

describe('Canonical TypeScript AST source-grep ratchet', () => {
  it('T-INFRA-01..03: exports contract, symlinked CLI entry guard, --inventory/--tighten/--json, and exit 2 when typescript is unavailable', () => {
    assert.equal(typeof DEFAULT_ROOT, 'string');
    assert.equal(typeof DEFAULT_BASELINE_PATH, 'string');
    assert.equal(typeof REPOSITORY_NAME, 'string');
    assert.ok(ALLOWED_INFRA_HELPERS instanceof Map);
    assert.equal(typeof buildBaselineFromScan, 'function');
    assert.equal(compareBaselines, compareBaselinesMonotonic);

    // Symlinked $RUNNER_TEMP execution
    const linkDir = mkdtempSync(join(tmpdir(), 'ratchet-symlink-'));
    const fixture = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'packages/foo/test/ok.test.mjs': `import { ${RFS} } from 'node:fs';\n${RFS}('package.json', 'utf8');\n`,
    }, { withPhysicalTs: true });
    try {
      const linkedScript = join(linkDir, 'runner-ratchet.mjs');
      symlinkSync(SCRIPT_PATH, linkedScript);
      const invRes = spawnSync(process.execPath, [linkedScript, '--root', fixture.root, '--inventory', '--json'], {
        encoding: 'utf8',
      });
      assert.equal(invRes.status, 0, invRes.stderr || invRes.stdout);
      const inv = JSON.parse(invRes.stdout);
      assert.equal(inv.summary.brittleImplementationGrepFiles, 0);
      assert.equal(inv.summary.legitimateArtifactContractFiles, 1);

      const invFile = join(linkDir, 'out/inventory.json');
      const invFileRes = spawnSync(process.execPath, [linkedScript, '--root', fixture.root, '--inventory', invFile], {
        encoding: 'utf8',
      });
      assert.equal(invFileRes.status, 0, invFileRes.stderr);
      assert.equal(JSON.parse(readFileSync(invFile, 'utf8')).summary.legitimateArtifactContractFiles, 1);

      // Fail closed (exit 2) when --root has no node_modules/typescript — even when cwd HAS typescript!
      const isoDir = mkdtempSync(join(tmpdir(), 'ratchet-no-ts-'));
      try {
        const isoScript = join(isoDir, 'check-source-grep-tests.mjs');
        copyFileSync(SCRIPT_PATH, isoScript);
        const noTsRes = spawnSync(process.execPath, [isoScript, '--root', isoDir, '--inventory'], {
          cwd: process.cwd(),
          encoding: 'utf8',
        });
        assert.equal(noTsRes.status, 2, `Expected exit 2 when --root lacks typescript, got ${noTsRes.status}: ${noTsRes.stderr}`);
        assert.match(noTsRes.stderr, /unable to load 'typescript'/i);
        assert.throws(() => loadTypeScript(isoDir), (err) => err?.code === 'TYPESCRIPT_UNAVAILABLE');
      } finally {
        rmSync(isoDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(linkDir, { recursive: true, force: true });
      fixture.cleanup();
    }
  });

  it('T-AW-01: validates baseline schema (files & grandfatheredFiles), rejects tampering, enforces --base-baseline and --base-sha, supports --tighten', () => {
    const baseFiles = {
      schemaVersion: 1,
      repository: REPOSITORY_NAME,
      maxTotalFiles: 1,
      maxTotalLeads: 1,
      maxEstateAuditInlineFiles: 0,
      files: { 'packages/foo/test/a.test.mjs': { count: 1, targets: ['packages/foo/src/bar.ts'] } },
    };
    const baseGf = {
      schemaVersion: 1,
      repository: REPOSITORY_NAME,
      maxTotalFiles: 1,
      maxTotalLeads: 1,
      maxEstateAuditInlineFiles: 0,
      grandfatheredFiles: { 'packages/foo/test/a.test.mjs': { count: 1, targets: ['packages/foo/src/bar.ts'] } },
    };
    assert.deepEqual(validateBaselineIntegrity(baseFiles), []);
    assert.deepEqual(validateBaselineIntegrity(baseGf), []);

    for (const bad of [
      { ...baseFiles, maxTotalFiles: -1 },
      { ...baseFiles, maxTotalLeads: 1.5 },
      { ...baseFiles, maxEstateAuditInlineFiles: undefined },
      { ...baseFiles, maxEstateAuditInlineFiles: '0' },
      { ...baseFiles, maxTotalLeads: 2 },
      { ...baseFiles, files: { 'packages/foo/test/a.test.mjs': { count: 2, targets: ['packages/foo/src/bar.ts'] } } },
      { ...baseFiles, files: { 'packages/foo/test/a.test.mjs': { count: 2, targets: ['packages/foo/src/bar.ts', 'packages/foo/src/bar.ts'] } } },
      { ...baseFiles, grandfatheredFiles: {} }, // ambiguous both keys
    ]) {
      assert.ok(validateBaselineIntegrity(bad).length > 0, JSON.stringify(bad));
    }

    // Tampering fails closed
    const expanded = {
      ...baseFiles,
      maxTotalFiles: 2,
      maxTotalLeads: 2,
      files: {
        ...baseFiles.files,
        'packages/foo/test/new.test.mjs': { count: 1, targets: ['packages/foo/src/bar.ts'] },
      },
    };
    assert.ok(compareBaselines(expanded, baseFiles).some((v) => /Baseline tampering/.test(v)));
    assert.deepEqual(compareBaselines(emptyBaseline(), baseFiles), []);

    // CLI --base-sha + --base-baseline + --tighten + invalid/short/symlink --base-sha + prototype pollution fail-closed
    assert.throws(() => parseBaselineJson('{"__proto__":{"polluted":1},"schemaVersion":1,"files":{}}'), /disallowed key "__proto__"/);
    assert.throws(() => parseBaselineJson('{"schemaVersion":1,"files":{"constructor":{"count":1,"targets":["a"]}}}'), /disallowed key "constructor"/);
    assert.throws(() => parseBaselineJson('{"schemaVersion":1,"files":{"prototype":{"count":1,"targets":["a"]}}}'), /disallowed key "prototype"/);
    assert.throws(() => parseBaselineJson('[]'), /plain object/);
    assert.throws(() => parseBaselineJson('null'), /plain object/);

    const fixture = makeFixtureRepo({
      '.gitignore': 'node_modules/\n',
      'packages/foo/package.json': '{"name":"foo"}\n',
      'packages/foo/src/bar.ts': 'export const x = 1;\n',
      'packages/foo/src/a.ts': 'export const y = 2;\n',
      'packages/foo/test/legacy.test.mjs': `import { ${RFS} } from 'node:fs';\n${RFS}('packages/foo/src/bar.ts', 'utf8');\n`,
    }, { withPhysicalTs: true });
    try {
      const bPath = join(fixture.root, 'scripts/source-grep-ratchet-baseline.json');
      const initRes = spawnSync(process.execPath, [SCRIPT_PATH, '--root', fixture.root, '--baseline', bPath, '--init-baseline'], { encoding: 'utf8' });
      assert.equal(initRes.status, 0, initRes.stderr);
      const trustedBasePath = join(fixture.root, 'trusted-base.json');
      copyFileSync(bPath, trustedBasePath);
      assert.equal(loadBaseline(bPath).maxTotalFiles, 1);

      execFileSync('git', ['init', '-q'], { cwd: fixture.root });
      execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: fixture.root });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: fixture.root });
      execFileSync('git', ['add', '.'], { cwd: fixture.root });
      execFileSync('git', ['commit', '-q', '--no-gpg-sign', '-m', 'base'], { cwd: fixture.root });
      const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.root, encoding: 'utf8' }).trim();

      // Introduce new impl-grep test AND self-authorize baseline
      writeFileSync(
        join(fixture.root, 'packages/foo/test/sneaky.test.mjs'),
        `import { ${RFS} } from 'node:fs';\n${RFS}('packages/foo/src/a.ts', 'utf8');\n`,
      );
      spawnSync(process.execPath, [SCRIPT_PATH, '--root', fixture.root, '--baseline', bPath, '--init-baseline']);

      const shaFail = spawnSync(process.execPath, [SCRIPT_PATH, '--root', fixture.root, '--baseline', bPath, '--base-sha', baseSha], { encoding: 'utf8' });
      assert.equal(shaFail.status, 1);
      assert.match(shaFail.stderr, /Baseline tampering/);

      const fileFail = spawnSync(process.execPath, [SCRIPT_PATH, '--root', fixture.root, '--baseline', bPath, '--base-baseline', trustedBasePath], { encoding: 'utf8' });
      assert.equal(fileFail.status, 1);
      assert.match(fileFail.stderr, /Baseline tampering/);

      const badShaFail = spawnSync(process.execPath, [SCRIPT_PATH, '--root', fixture.root, '--baseline', bPath, '--base-sha', 'deadbeef00000000deadbeef00000000deadbeef'], { encoding: 'utf8' });
      assert.notEqual(badShaFail.status, 0);

      const shortShaFail = spawnSync(process.execPath, [SCRIPT_PATH, '--root', fixture.root, '--baseline', bPath, '--base-sha', baseSha.slice(0, 12)], { encoding: 'utf8' });
      assert.notEqual(shortShaFail.status, 0);
      assert.match(shortShaFail.stderr, /Invalid --base-sha/);

      // Reject symlink baseline in git tree (mode 120000 != 100644/100755)
      rmSync(bPath);
      symlinkSync('../trusted-base.json', bPath);
      execFileSync('git', ['add', 'scripts/source-grep-ratchet-baseline.json', 'trusted-base.json'], { cwd: fixture.root });
      execFileSync('git', ['commit', '-q', '--no-gpg-sign', '-m', 'symlink-baseline'], { cwd: fixture.root });
      const symSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.root, encoding: 'utf8' }).trim();
      rmSync(bPath);
      copyFileSync(trustedBasePath, bPath);
      const symFail = spawnSync(process.execPath, [SCRIPT_PATH, '--root', fixture.root, '--baseline', bPath, '--base-sha', symSha], { encoding: 'utf8' });
      assert.notEqual(symFail.status, 0);
      assert.match(symFail.stderr, /regular git blob/);

      // Migrate both tests and tighten
      rmSync(join(fixture.root, 'packages/foo/test/sneaky.test.mjs'));
      writeFileSync(join(fixture.root, 'packages/foo/test/legacy.test.mjs'), 'export const ok = true;\n');
      copyFileSync(trustedBasePath, bPath);
      const tight = spawnSync(process.execPath, [SCRIPT_PATH, '--root', fixture.root, '--baseline', bPath, '--base-sha', baseSha, '--tighten'], { encoding: 'utf8' });
      assert.equal(tight.status, 0, tight.stderr);
      assert.equal(loadBaseline(bPath).maxTotalFiles, 0);
    } finally {
      fixture.cleanup();
    }
  });

  it('T-AW-02..04 + T-CTRL-01: CWD/pkg-root/segmented join, cross-file helpers, ALLOWED_INFRA_HELPERS, CommonJS/createRequire/await import, and legitimate controls', () => {
    // AW-02 + AW-03
    assertCaseEnforced(
      'apps/app/test/pkg-cwd.test.mjs',
      `import { ${RFS} } from 'node:fs';\nimport path from 'node:path';\n${RFS}(path.resolve(process.cwd(), 'src/secret.ts'), 'utf8');\n`,
      { 'apps/app/package.json': '{"name":"app"}\n', 'apps/app/src/secret.ts': 'export const s = 1;\n' },
      { expectTarget: 'apps/app/src/secret.ts', label: 'AW-02 pkg CWD' },
    );
    assertCaseEnforced(
      'packages/foo/test/seg-join.test.mjs',
      `import { ${RFS} } from 'node:fs';\nimport { join } from 'node:path';\nconst ROOT = process.cwd();\n${RFS}(join(ROOT, 'packages', 'foo', 'src', 'bar.ts'), 'utf8');\n`,
      {},
      { expectTarget: 'packages/foo/src/bar.ts', label: 'AW-03 segmented join' },
    );
    // CommonJS require, createRequire, await import
    assertCaseEnforced(
      'packages/foo/test/cjs-require.test.mjs',
      `const { ${RFS} } = require('node:fs');\n${RFS}('packages/foo/src/bar.ts', 'utf8');\n`,
      {},
      { expectTarget: 'packages/foo/src/bar.ts', label: 'CJS require destruct' },
    );
    assertCaseEnforced(
      'packages/foo/test/create-require.test.mjs',
      `import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nconst fs = req('node:fs');\nfs.${RFS}('packages/foo/src/bar.ts', 'utf8');\n`,
      {},
      { expectTarget: 'packages/foo/src/bar.ts', label: 'createRequire' },
    );
    assertCaseEnforced(
      'packages/foo/test/dyn-import.test.mjs',
      `const fsp = await import('node:fs/promises');\nawait fsp.readFile('packages/foo/src/bar.ts', 'utf8');\n`,
      {},
      { expectTarget: 'packages/foo/src/bar.ts', label: 'await import' },
    );

    // AW-04: cross-file helper + re-export + export const alias + ALLOWED_INFRA_HELPERS
    const helperFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'packages/foo/src/bar.ts': 'export const bar = 1;\n',
      'tests/_helper.mjs': `import { ${RFS} } from 'node:fs';\nexport function grab(p) { return ${RFS}(p, 'utf8'); }\nexport { ${RFS} as rfs } from 'node:fs';\nexport const loadAlias = ${RFS};\n`,
      'tests/_infra.mjs': `import { ${RFS} } from 'node:fs';\nexport function run(p) { return ${RFS}(p, 'utf8'); }\n`,
      'tests/uses-helper.test.mjs': `import * as h from './_helper.mjs';\nconst { grab: g } = h;\ng('packages/foo/src/bar.ts');\n['packages/foo/src/bar.ts'].map(h['grab']);\n`,
      'tests/sibling-loops.test.mjs': `import { ${RFS} } from 'node:fs';\nexport function run(dyn) {\n  for (const f of ['package.json']) ${RFS}(f, 'utf8');\n  for (const f of dyn) ${RFS}(f, 'utf8');\n}\n`,
    });
    try {
      const scan = scanRepository(helperFix.root, { ts: HOST_TS, allowedInfraHelpers: new Map([['tests/_infra.mjs', 'behavioral loader']]) });
      assert.equal(scan.files['tests/_infra.mjs'], undefined, 'ALLOWED_INFRA_HELPERS honored');
      assert.ok(scan.files['tests/_helper.mjs']?.targets.some((t) => t.includes('fs-reexport:rfs')));
      assert.ok(scan.files['tests/_helper.mjs']?.targets.some((t) => t.includes('fs-reexport:loadAlias')));
      assert.ok(scan.files['tests/uses-helper.test.mjs']?.targets.includes('packages/foo/src/bar.ts'));
      assert.ok(scan.files['tests/uses-helper.test.mjs']?.targets.some((t) => t.includes('helper-escape:h.grab')));
      assert.deepEqual(scan.files['tests/sibling-loops.test.mjs']?.targets, ['unresolved-read:f']);
    } finally {
      helperFix.cleanup();
    }

    // Positive legitimate controls
    const okFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'sql/0001_init.sql': 'SELECT 1;\n',
      'sql/0002_next.sql': 'SELECT 2;\n',
      'packs/b2b.json': '{"ok":true}\n',
      'apps/studio/src/studio.css': 'body {}\n',
      'packages/db/test/legit.test.mjs': `
        import { mkdtempSync, readdirSync, ${RFS}, writeFileSync } from 'node:fs';
        import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
        import path from 'node:path';
        const SQL_DIR = new URL('../../../sql/', import.meta.url);
        const files = readdirSync(SQL_DIR).filter((f) => f.endsWith('.sql')).sort();
        for (const f of files) ${RFS}(new URL(f, SQL_DIR), 'utf8');
        const sortedFiles = readdirSync(SQL_DIR).filter((f) => f.endsWith('.sql')).toSorted();
        for (const f of sortedFiles) ${RFS}(new URL(f, SQL_DIR), 'utf8');
        const one = readdirSync(SQL_DIR).find((f) => f.endsWith('_init.sql'));
        ${RFS}(new URL(one, SQL_DIR), 'utf8');
        let lateDir;
        function beforeHook() { lateDir = mkdtempSync(path.join(tmpdir(), 'late-')); }
        beforeHook();
        ${RFS}(path.join(lateDir, 'sub', 'out.txt'), 'utf8');
        function makeSafeTemp(prefix = 'ok-') { const d = mkdtempSync(path.join(tmpdir(), prefix)); return d; }
        const d2 = makeSafeTemp();
        writeFileSync(path.join(d2, 'a.json'), '{}');
        ${RFS}(path.resolve(d2, 'a.json'), 'utf8');
        const staticArr = ['package.json', 'packs/b2b.json'];
        if (staticArr.length > 0) for (const p of staticArr) ${RFS}(p, 'utf8');
        const pick = Math.random() > 0.5 ? 'sql/0001_init.sql' : 'sql/0002_next.sql';
        ${RFS}(pick, 'utf8');
        function readPair(dir, file) { return ${RFS}(path.join(dir, file), 'utf8'); }
        readPair('sql', '0001_init.sql');
      `,
    });
    try {
      const scan = scanRepository(okFix.root, { ts: HOST_TS });
      const res = evaluateRatchet(scan, emptyBaseline());
      assert.deepEqual(res.violations, []);
      assert.equal(res.ok, true);
      assert.equal(scan.summary.legitimateArtifactContractFiles, 1);
    } finally {
      okFix.cleanup();
    }
  });

  it('Pass 7B (P1-13..P1-16): JSON.parse, resolve() absolute/unknown reset, whole-expr artifact proof, and fs reader alias/value escapes with mixed controls', () => {
    // P1-13
    assertCaseEnforced('packages/foo/test/p1-13-impl.test.mjs', `import { ${RFS} } from 'node:fs';\nJSON.parse(${RFS}(new URL('../src/bar.ts', import.meta.url), 'utf8'));\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-13 impl' });
    assertCaseEnforced('packages/foo/test/p1-13-param.test.mjs', `import { ${RFS} } from 'node:fs';\nexport function load(p) { return JSON.parse(${RFS}(p, 'utf8')); }\n`, {}, { expectTarget: 'unresolved-read:p', label: 'P1-13 param' });
    // P1-14
    assertCaseEnforced('packages/foo/test/p1-14-abs.test.mjs', `import { mkdtempSync, ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { join, resolve } from 'node:path';\n${RFS}('package.json', 'utf8');\nconst d = mkdtempSync(join(tmpdir(), 'p14-'));\n${RFS}(resolve(d, '/repo/packages/foo/src/bar.ts'), 'utf8');\n`, {}, { label: 'P1-14 abs literal' });
    assertCaseEnforced('packages/foo/test/p1-14-param.test.mjs', `import { mkdtempSync, ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { join, resolve } from 'node:path';\nexport function f(seg) { const d = mkdtempSync(join(tmpdir(), 'p14-')); return ${RFS}(resolve(d, seg), 'utf8'); }\n`, {}, { label: 'P1-14 unknown seg' });
    assertCaseEnforced('packages/foo/test/p1-14-root.test.mjs', `import { mkdtempSync, ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { join, resolve } from 'node:path';\nconst d = mkdtempSync(join(tmpdir(), 'p14-'));\n${RFS}(resolve(d, process.cwd(), 'packages/foo/src/bar.ts'), 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-14 ROOT reset' });
    // P1-15
    assertCaseEnforced('packages/foo/test/p1-15-ternary.test.mjs', `import { ${RFS} } from 'node:fs';\nconst f = true ? '../src/a.ts' : 'm' + '.json';\n${RFS}(new URL(f, import.meta.url), 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/a.ts', label: 'P1-15 ternary' });
    assertCaseEnforced('packages/foo/test/p1-15-map.test.mjs', `import { ${RFS} } from 'node:fs';\nconst xs = ['sql/0001_init.sql'].map(() => 'packages/foo/src/a.ts');\nfor (const x of xs) ${RFS}(x, 'utf8');\n`, {}, { label: 'P1-15 array.map' });
    assertCaseEnforced('packages/foo/test/p1-15-readdir-map.test.mjs', `import { readdirSync, ${RFS} } from 'node:fs';\nconst d = new URL('../../../sql/', import.meta.url);\nfor (const x of readdirSync(d).map(() => '../src/a.ts')) ${RFS}(x, 'utf8');\n`, {}, { label: 'P1-15 readdir.map' });
    // P1-16
    assertCaseEnforced('packages/foo/test/p1-16-alias.test.mjs', `import { ${RFS} } from 'node:fs';\nconst load = ${RFS};\n${RFS}('package.json', 'utf8');\nload('packages/foo/src/bar.ts', 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-16 alias mixed' });
    assertCaseEnforced('packages/foo/test/p1-16-escape.test.mjs', `import { ${RFS} } from 'node:fs';\n${RFS}('package.json', 'utf8');\n[process.env.TARGET].map(${RFS});\n`, {}, { expectMatch: /fs-reader-escape:readFileSync/, label: 'P1-16 value escape mixed' });
  });

  it('Pass 7E/7F (P1-B1..P1-B6, P1-4): reassignment, write/mkdir provenance, multiline, array mutations, bracket fs, multi-param wrappers, and ternary temp', () => {
    // P1-B1
    assertCaseEnforced('packages/foo/test/pb1-let.test.mjs', `import { mkdtempSync, ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nlet d = mkdtempSync(join(tmpdir(), 'x-'));\nd = process.env.TARGET;\n${RFS}(d, 'utf8');\n`, {}, { label: 'P1-B1 let reassign' });
    assertCaseEnforced('packages/foo/test/pb1-var.test.mjs', `import { mkdtempSync, ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nvar d = mkdtempSync(join(tmpdir(), 'x-'));\nvar d = process.env.TARGET;\n${RFS}(d, 'utf8');\n`, {}, { label: 'P1-B1 var redecl' });
    // P1-B2
    assertCaseEnforced('packages/foo/test/pb2-write.test.mjs', `import { mkdirSync, ${RFS}, writeFileSync } from 'node:fs';\nconst p = process.env.TARGET;\nif (false) { writeFileSync(p, ''); mkdirSync(p); }\n${RFS}(p, 'utf8');\n`, {}, { label: 'P1-B2 write/mkdir spoof' });
    // P1-B3
    assertCaseEnforced('packages/foo/test/pb3-multiline.test.mjs', `import { ${RFS} } from 'node:fs';\nconst p = 'package.json'\n  .replace('package.json', process.env.TARGET);\n${RFS}(p, 'utf8');\n`, {}, { label: 'P1-B3 multiline replace' });
    assertCaseEnforced('packages/foo/test/pb3-temp-plus.test.mjs', `import { mkdtempSync, ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nconst d = mkdtempSync(join(tmpdir(), 'x-'));\nconst p = join(d, 'ok.json')\n  + '/../../packages/foo/src/bar.ts';\n${RFS}(p, 'utf8');\n`, {}, { label: 'P1-B3 multiline temp +' });
    // P1-B4
    assertCaseEnforced('packages/foo/test/pb4-fill.test.mjs', `import { ${RFS} } from 'node:fs';\nconst arr = ['package.json'];\narr.fill(process.env.TARGET);\n${RFS}(arr[0], 'utf8');\n`, {}, { label: 'P1-B4 fill' });
    assertCaseEnforced('packages/foo/test/pb4-idx.test.mjs', `import { ${RFS} } from 'node:fs';\nconst arr = ['package.json'];\narr[0] = process.env.TARGET;\nfor (const f of arr) ${RFS}(f, 'utf8');\n`, {}, { label: 'P1-B4 idx assign' });
    assertCaseEnforced('packages/foo/test/pb4-assign.test.mjs', `import { ${RFS} } from 'node:fs';\nconst arr = ['package.json'];\nObject.assign(arr, [process.env.TARGET]);\nfor (const f of arr) ${RFS}(f, 'utf8');\n`, {}, { label: 'P1-B4 Object.assign' });
    // P1-B5
    assertCaseEnforced('packages/foo/test/pb5-static.test.mjs', `import * as fs from 'node:fs';\nfs['${RFS}'](process.env.TARGET, 'utf8');\n`, {}, { label: 'P1-B5 static bracket' });
    assertCaseEnforced('packages/foo/test/pb5-computed.test.mjs', `import * as fs from 'node:fs';\nconst m = 'read' + 'FileSync';\nfs[m](process.env.TARGET, 'utf8');\n`, {}, { expectMatch: /fs-namespace-escape:fs\[\*\]/, label: 'P1-B5 computed bracket' });
    assertCaseEnforced('packages/foo/test/pb5-cast.test.ts', `import * as fs from 'node:fs';\n(fs as any).${RFS}(process.env.TARGET, 'utf8');\n`, {}, { expectMatch: /fs-namespace-escape:fs/, label: 'P1-B5 TS as-any escape' });
    // P1-B6
    assertCaseEnforced('packages/foo/test/pb6-second.test.mjs', `import { ${RFS} } from 'node:fs';\nfunction load(u, t) { return ${RFS}(t, 'utf8'); }\nload('package.json', 'packages/foo/src/bar.ts');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-B6 2nd param' });
    assertCaseEnforced('packages/foo/test/pb6-destruct.test.mjs', `import { ${RFS} } from 'node:fs';\nfunction load({ t }) { return ${RFS}(t, 'utf8'); }\nload({ t: 'package.json' });\n`, {}, { label: 'P1-B6 destructured' });
    assertCaseEnforced('packages/foo/test/pb6-rest.test.mjs', `import { ${RFS} } from 'node:fs';\nfunction load(...a) { return ${RFS}(a[1], 'utf8'); }\nload('package.json', process.env.TARGET);\n`, {}, { label: 'P1-B6 rest' });
    assertCaseEnforced('packages/foo/test/pb6-arity.test.ts', `import { ${RFS} } from 'node:fs';\nfunction load(a: string, t?: string) { return ${RFS}(t ?? process.env.TARGET!, 'utf8'); }\nload('package.json');\n`, {}, { label: 'P1-B6 arity mismatch' });
    // P1-4
    assertCaseEnforced('packages/foo/test/p1-4-ternary-impl.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nconst base = process.env.USE_TMP ? tmpdir() : process.cwd();\n${RFS}(join(base, 'packages/foo/src/bar.ts'), 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-4 ternary impl' });
    assertCaseEnforced('packages/foo/test/p1-4-ternary-opaque.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nconst base = process.env.USE_TMP ? tmpdir() : process.cwd();\n${RFS}(join(base, 'out.txt'), 'utf8');\n`, {}, { label: 'P1-4 ternary opaque out.txt' });
  });

  it('Pass 7J (C-J1..C-J6, B-J2..B-J7): logical assign, multi-return helper, multiline ===, alias array, chained bracket promises, destructured shift, for..of assign, /tmp/.. interpolation, $files, reassigned formal, prefilterless computed, whitespace join', () => {
    // C-J1: &&=, ||=, ??=
    assertCaseEnforced('packages/foo/test/cj1-and-eq.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\n${RFS}('package.json', 'utf8');\nlet p = tmpdir();\np &&= process.env.TARGET;\n${RFS}(p, 'utf8');\n`, {}, { label: 'C-J1 &&=' });
    assertCaseEnforced('packages/foo/test/cj1-or-eq.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nlet p = tmpdir();\np ||= process.env.TARGET;\n${RFS}(p, 'utf8');\n`, {}, { label: 'C-J1 ||=' });
    assertCaseEnforced('packages/foo/test/cj1-nullish-eq.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nlet p = tmpdir();\np ??= process.env.TARGET;\n${RFS}(p, 'utf8');\n`, {}, { label: 'C-J1 ??=' });
    // C-J2: mixed helper return property & mixed multi-return
    assertCaseEnforced('packages/foo/test/cj2-helper-prop.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nfunction selectPath(u) { if (u) return { file: tmpdir() }; return { file: process.env.TARGET }; }\n${RFS}(selectPath(false).file, 'utf8');\n`, {}, { label: 'C-J2 helper return prop' });
    assertCaseEnforced('packages/foo/test/cj2-multi-ret.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nfunction pick(u) { if (u) return tmpdir(); return process.env.TARGET; }\n${RFS}(pick(false), 'utf8');\n`, {}, { label: 'C-J2 multi-return helper' });
    // C-J3: multiline === continuation
    assertCaseEnforced('packages/foo/test/cj3-multiline-eq.test.mjs', `import { ${RFS} } from 'node:fs';\n${RFS}('package.json', 'utf8');\nconst p = 'package.json'\n  === process.env.SELECTOR ? 'package.json' : process.env.TARGET;\n${RFS}(p, 'utf8');\n`, {}, { label: 'C-J3 multiline ===' });
    // C-J4: alias array mutation
    assertCaseEnforced('packages/foo/test/cj4-alias-array.test.mjs', `import { ${RFS} } from 'node:fs';\nconst files = ['package.json'];\nconst alias = files;\nalias.fill(process.env.TARGET);\nfor (const f of files) ${RFS}(f, 'utf8');\n`, {}, { label: 'C-J4 alias array mutation' });
    // C-J5: chained bracket fs["promises"]["readFile"]
    assertCaseEnforced('packages/foo/test/cj5-chained-bracket.test.mjs', `import * as fs from 'node:fs';\n${RFS === 'readFileSync' ? "fs.readFileSync('package.json', 'utf8');" : ''}\nawait fs['promises']['readFile'](process.env.TARGET, 'utf8');\n`, {}, { expectTarget: 'unresolved-read:process.env.TARGET', label: 'C-J5 fs["promises"]["readFile"]' });
    assertCaseEnforced('packages/foo/test/cj5-chained-computed.test.mjs', `import * as fs from 'node:fs';\nconst m = 'read' + 'File';\nawait fs['promises'][m](process.env.TARGET, 'utf8');\n`, {}, { expectMatch: /fs-namespace-escape:fs\.promises\[\*\]/, label: 'C-J5 fs["promises"][m]' });
    // C-J6: flattened destructuring shifting positional args
    assertCaseEnforced('packages/foo/test/cj6-destruct-shift.test.mjs', `import { ${RFS} } from 'node:fs';\nfunction load({ a, b }, target, fallback) { return ${RFS}(target, 'utf8'); }\nload({ a: 1, b: 2 }, process.env.TARGET, 'package.json');\n`, {}, { label: 'C-J6 destructured shift' });
    // B-J2: existing-binding for..of assignment
    assertCaseEnforced('packages/foo/test/bj2-for-of-existing.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nlet p = tmpdir();\nfor (p of [process.env.TARGET]) { ${RFS}(p, 'utf8'); }\n`, {}, { label: 'B-J2 for (p of ...)' });
    assertCaseEnforced('packages/foo/test/bj2-for-of-destruct.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nlet p = tmpdir();\nfor ({ p } of [{ p: process.env.TARGET }]) { ${RFS}(p, 'utf8'); }\n`, {}, { label: 'B-J2 for ({ p } of ...)' });
    // B-J3: escaping interpolated /tmp/.. literal
    assertCaseEnforced('packages/foo/test/bj3-tmp-interp.test.mjs', `import { ${RFS} } from 'node:fs';\nconst p = \`/tmp/..\${process.cwd()}/packages/foo/src/bar.ts\`;\n${RFS}(p, 'utf8');\n`, {}, { label: 'B-J3 /tmp/.. interpolation' });
    // B-J4: $files mutated array
    assertCaseEnforced('packages/foo/test/bj4-dollar-array.test.mjs', `import { ${RFS} } from 'node:fs';\nconst $files = ['package.json'];\n$files.fill(process.env.TARGET);\nfor (const f of $files) ${RFS}(f, 'utf8');\n`, {}, { label: 'B-J4 $files.fill' });
    // B-J5: reassigned wrapper formal
    assertCaseEnforced('packages/foo/test/bj5-reassigned-formal.test.mjs', `import { ${RFS} } from 'node:fs';\nfunction load(label, target) { target = process.env.TARGET ?? target; return ${RFS}(target, 'utf8'); }\nload('manifest', 'package.json');\n`, {}, { label: 'B-J5 reassigned wrapper formal' });
    // B-J6: computed-only fs read with NO contiguous 'readFile' substring
    assertCaseEnforced('packages/foo/test/bj6-no-readfile-substr.test.mjs', `import * as fs from 'node:fs';\nconst method = 'read' + 'FileSync';\nfs[method](process.env.TARGET, 'utf8');\n`, {}, { expectMatch: /fs-namespace-escape:fs\[\*\]/, label: 'B-J6 no readFile substring' });
    // B-J7: whitespace-separated join \n ( followed by unrelated join
    assertCaseEnforced('packages/foo/test/bj7-whitespace-join.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { join } from 'node:path';\nconst target = join\n  (process.cwd(), 'packages/foo/src/bar.ts');\nconst manifest = join(process.cwd(), 'package.json');\n${RFS}(manifest, 'utf8');\n${RFS}(target, 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'B-J7 whitespace join' });
  });

  it('Pass 7K (REV-7K-P1-06..REV-7K-P1-10): mixed default/named import, name-only temp helper, object destructuring reassign, optional-chain array mutation, transformed URL', () => {
    // REV-7K-P1-06
    assertCaseEnforced('packages/foo/test/rev06-mixed-import.test.mjs', `import fs, { ${RFS} as r } from 'node:fs';\nvoid fs.existsSync;\nr(process.env.TARGET, 'utf8');\n`, {}, { expectTarget: 'unresolved-read:process.env.TARGET', label: 'REV-7K-P1-06 sync mixed import' });
    assertCaseEnforced('packages/foo/test/rev06-mixed-prom.test.mjs', `import fsp, { readFile as rf } from 'node:fs/promises';\nvoid fsp.stat;\nawait rf(process.env.TARGET, 'utf8');\n`, {}, { expectTarget: 'unresolved-read:process.env.TARGET', label: 'REV-7K-P1-06 promises mixed import' });
    // REV-7K-P1-07
    assertCaseEnforced('packages/foo/test/rev07-temp-name-spoof.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { join } from 'node:path';\nfunction makeTempDir() { return process.cwd(); }\n${RFS}(join(makeTempDir(), 'packages/foo/src/bar.ts'), 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'REV-7K-P1-07 makeTempDir spoof' });
    assertCaseEnforced('packages/foo/test/rev07-temp-opaque.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { join } from 'node:path';\nconst makeTempDir = globalThis.makeTempDir;\n${RFS}(join(makeTempDir(), 'out.txt'), 'utf8');\n`, {}, { label: 'REV-7K-P1-07 opaque makeTempDir' });
    // REV-7K-P1-08
    assertCaseEnforced('packages/foo/test/rev08-obj-destruct-reassign.test.mjs', `import { ${RFS} } from 'node:fs';\nlet p = 'package.json';\n({ a: p } = { a: process.env.TARGET });\n${RFS}(p, 'utf8');\n`, {}, { label: 'REV-7K-P1-08 ({ a: p } = ...)' });
    assertCaseEnforced('packages/foo/test/rev08-arr-destruct-reassign.test.mjs', `import { ${RFS} } from 'node:fs';\nlet p = 'package.json';\n[p] = [process.env.TARGET];\n${RFS}(p, 'utf8');\n`, {}, { label: 'REV-7K-P1-08 [p] = ...' });
    // REV-7K-P1-09
    assertCaseEnforced('packages/foo/test/rev09-optchain-fill.test.mjs', `import { ${RFS} } from 'node:fs';\nconst files = ['package.json'];\nfiles?.fill(process.env.TARGET);\nfor (const f of files) ${RFS}(f, 'utf8');\n`, {}, { label: 'REV-7K-P1-09 files?.fill' });
    assertCaseEnforced('packages/foo/test/rev09-optchain-bracket.test.mjs', `import { ${RFS} } from 'node:fs';\nconst files = ['package.json'];\nfiles?.['fill']?.(process.env.TARGET);\nfor (const f of files) ${RFS}(f, 'utf8');\n`, {}, { label: 'REV-7K-P1-09 files?.["fill"]?.()' });
    // REV-7K-P1-10
    assertCaseEnforced('packages/foo/test/rev10-url-pathname-replace.test.mjs', `import { ${RFS} } from 'node:fs';\n${RFS}('package.json', 'utf8');\n${RFS}(new URL('../package.json', import.meta.url).pathname.replace('package.json', 'src/bar.ts'), 'utf8');\n`, {}, { label: 'REV-7K-P1-10 URL.pathname.replace' });
    assertCaseEnforced('packages/foo/test/rev10-url-pathname.test.mjs', `import { ${RFS} } from 'node:fs';\n${RFS}(new URL('../package.json', import.meta.url).pathname, 'utf8');\n`, {}, { label: 'REV-7K-P1-10 URL.pathname' });
  });

  it('Pass 7L (P1-L1..P1-L9): fileURLToPath isAbs, URL fragment/query bypass, partial expr && target, ns alias fixpoint, for..of temp, multiline === temp + template ternary, callback 3rd param, template fs key, default param env (all with mixed legit controls)', () => {
    // P1-L1: fileURLToPath & path.resolve lose isAbs
    assertCaseEnforced('packages/foo/test/l1-fileurltopath.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { resolve } from 'node:path';\nimport { fileURLToPath } from 'node:url';\n${RFS}('package.json', 'utf8');\nconst target = fileURLToPath(new URL('../src/bar.ts', import.meta.url));\n${RFS}(resolve(tmpdir(), target), 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-L1 fileURLToPath isAbs' });
    assertCaseEnforced('packages/foo/test/l1-resolve-isabs.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { resolve } from 'node:path';\n${RFS}('package.json', 'utf8');\nconst target = resolve(process.cwd(), 'packages/foo/src/bar.ts');\n${RFS}(resolve(tmpdir(), target), 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-L1 path.resolve isAbs' });
    // P1-L2: URL fragment/query bypass via stem + '.json'
    assertCaseEnforced('packages/foo/test/l2-url-hash.test.mjs', `import { ${RFS} } from 'node:fs';\n${RFS}('package.json', 'utf8');\nconst stem = '../src/bar.ts#';\nconst filename = stem + '.json';\n${RFS}(new URL(filename, import.meta.url), 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-L2 URL fragment bypass' });
    assertCaseEnforced('packages/foo/test/l2-url-query.test.mjs', `import { ${RFS} } from 'node:fs';\n${RFS}('package.json', 'utf8');\nconst stem = '../src/bar.ts?';\nconst filename = stem + '.json';\n${RFS}(new URL(filename, import.meta.url), 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-L2 URL query bypass' });
    assertCaseEnforced('packages/foo/test/l2-url-dyn-stem.test.mjs', `import { ${RFS} } from 'node:fs';\n${RFS}('package.json', 'utf8');\nconst filename = process.env.STEM + '.json';\n${RFS}(new URL(filename, import.meta.url), 'utf8');\n`, {}, { label: 'P1-L2 dynamic stem + .json' });
    // P1-L3: partial expression prefix join(...) && target
    assertCaseEnforced('packages/foo/test/l3-join-and.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { join } from 'node:path';\n${RFS}('package.json', 'utf8');\nconst target = 'packages/foo/src/bar.ts';\n${RFS}(join(tmpdir(), 'safe.json') && target, 'utf8');\n`, {}, { label: 'P1-L3 join && target' });
    assertCaseEnforced('packages/foo/test/l3-url-and.test.mjs', `import { ${RFS} } from 'node:fs';\n${RFS}('package.json', 'utf8');\nconst target = 'packages/foo/src/bar.ts';\n${RFS}(new URL('../package.json', import.meta.url) && target, 'utf8');\n`, {}, { label: 'P1-L3 URL && target' });
    // P1-L4: fs namespace alias fixpoint
    assertCaseEnforced('packages/foo/test/l4-ns-alias.test.mjs', `import * as fs from 'node:fs';\nconst io = fs;\nconst load = io.${RFS};\nfs.${RFS}('package.json', 'utf8');\nload('packages/foo/src/bar.ts', 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-L4 const io = fs; const load = io.readFileSync' });
    assertCaseEnforced('packages/foo/test/l4-ns-prom-alias.test.mjs', `import * as fs from 'node:fs';\nconst fp = fs['promises'];\nconst rf = fp['readFile'];\nfs.${RFS}('package.json', 'utf8');\nawait rf('packages/foo/src/bar.ts', 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-L4 fs["promises"]["readFile"] alias' });
    // P1-L5: existing-binding for..of temp
    assertCaseEnforced('packages/foo/test/l5-for-of-temp.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\n${RFS}('package.json', 'utf8');\nlet file = tmpdir();\nfor (file of ['packages/foo/src/bar.ts']) { ${RFS}(file, 'utf8'); }\n`, {}, { label: 'P1-L5 for (file of ...)' });
    // P1-L6: multiline === on temp + template-rooted ternary
    assertCaseEnforced('packages/foo/test/l6-multiline-temp-eq.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\n${RFS}('package.json', 'utf8');\nconst file = tmpdir()\n  === '' ? 'package.json' : 'packages/foo/src/bar.ts';\n${RFS}(file, 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-L6 multiline === on temp' });
    assertCaseEnforced('packages/foo/test/l6-template-ternary.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\n${RFS}('package.json', 'utf8');\nconst dir = tmpdir();\nconst file = \`\${dir}/output\`\n  ? 'packages/foo/src/bar.ts'\n  : 'package.json';\n${RFS}(file, 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-L6 template-rooted ternary' });
    // P1-L7: array callback 3rd parameter mutation (forEach + filter)
    assertCaseEnforced('packages/foo/test/l7-foreach-3rd.test.mjs', `import { ${RFS} } from 'node:fs';\n${RFS}('package.json', 'utf8');\nconst files = ['package.json'];\nfiles.forEach((_, index, array) => { array[index] = 'packages/foo/src/bar.ts'; });\n${RFS}(files[0], 'utf8');\n`, {}, { label: 'P1-L7 forEach 3rd param' });
    assertCaseEnforced('packages/foo/test/l7-readdir-filter-3rd.test.mjs', `import { readdirSync, ${RFS} } from 'node:fs';\n${RFS}('package.json', 'utf8');\nconst SQL_DIR = new URL('../../../sql/', import.meta.url);\nconst files = readdirSync(SQL_DIR).filter((_, i, a) => { a[i] = '../src/bar.ts'; return true; });\nfor (const f of files) ${RFS}(new URL(f, SQL_DIR), 'utf8');\n`, {}, { label: 'P1-L7 readdir filter 3rd param' });
    // P1-L8: interpolated template bracket key on fs
    assertCaseEnforced('packages/foo/test/l8-template-fs-key.test.mjs', `import * as fs from 'node:fs';\nconst suffix = 'Sync';\nfs.${RFS}('package.json', 'utf8');\nfs[\`readFile\${suffix}\`]('packages/foo/src/bar.ts', 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', expectMatch: /fs-namespace-escape:fs\[\*\]/, label: 'P1-L8 template fs key' });
    // P1-L9: wrapper default param referencing earlier param
    assertCaseEnforced('packages/foo/test/l9-default-param-env.test.mjs', `import { ${RFS} } from 'node:fs';\n${RFS}('package.json', 'utf8');\nconst file = 'package.json';\nfunction load(file, target = file) { return ${RFS}(target, 'utf8'); }\nload('packages/foo/src/bar.ts');\n`, {}, { label: 'P1-L9 default param env' });
  });

  it('Adversarial AST hardening: process.getBuiltinModule, readFileSync.call/bind, nested fs destructuring, let fs alias, exported static array, unverified mkdtemp let, duplicate local fn, spread readFileSync', () => {
    assertCaseEnforced('packages/foo/test/adv-builtin-mod.test.mjs', `const fs = process.getBuiltinModule('node:fs');\nfs.${RFS}('packages/foo/src/bar.ts', 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'process.getBuiltinModule' });
    assertCaseEnforced('packages/foo/test/adv-fn-call.test.mjs', `import { ${RFS} } from 'node:fs';\n${RFS}('package.json', 'utf8');\n${RFS}.call(null, process.env.TARGET, 'utf8');\n`, {}, { expectMatch: /fs-reader-escape:readFileSync/, label: 'readFileSync.call' });
    assertCaseEnforced('packages/foo/test/adv-nested-destruct.test.mjs', `import * as fs from 'node:fs';\nconst { promises: { readFile } } = fs;\nawait readFile(process.env.TARGET, 'utf8');\n`, {}, { expectMatch: /fs-namespace-escape:destruct/, label: 'nested fs destructuring' });
    assertCaseEnforced('packages/foo/test/adv-let-fs.test.mjs', `import * as fs from 'node:fs';\nlet f = fs.${RFS};\nf(process.env.TARGET, 'utf8');\n`, {}, { expectMatch: /fs-reader-escape:fs\.readFileSync/, label: 'let alias of fs.readFileSync' });
    assertCaseEnforced('packages/foo/test/adv-exported-arr.test.mjs', `import { ${RFS} } from 'node:fs';\nexport const files = ['package.json'];\nexport function run() { for (const f of files) ${RFS}(f, 'utf8'); }\n`, {}, { label: 'exported static array can be externally mutated' });
    assertCaseEnforced('packages/foo/test/adv-bad-mkdtemp-let.test.mjs', `import { mkdtempSync, ${RFS} } from 'node:fs';\nimport { join } from 'node:path';\nlet dir;\ndir = mkdtempSync(process.env.BAD_PREFIX);\n${RFS}(join(dir, 'file.txt'), 'utf8');\n`, {}, { label: 'let dir assigned mkdtempSync(unverified)' });
    assertCaseEnforced('packages/foo/test/adv-spread-read.test.mjs', `import { ${RFS} } from 'node:fs';\n${RFS}(...['packages/foo/src/bar.ts', 'utf8']);\n`, {}, { label: 'spread argument to readFileSync' });
    assertCaseEnforced('packages/foo/test/adv-opt-call.test.mjs', `import * as fs from 'node:fs';\nimport { ${RFS} } from 'node:fs';\nfs?.${RFS}?.('packages/foo/src/bar.ts', 'utf8');\n${RFS}?.('packages/foo/src/a.ts', 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'optional chaining fs?.readFileSync?.()' });
    assertCaseEnforced('packages/foo/test/adv-shadow-builtin.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nfunction shadow() { const tmpdir = () => process.cwd(); return ${RFS}(tmpdir(), 'utf8'); }\nshadow();\n`, {}, { label: 'locally shadowed tmpdir is not trusted' });
  });

  it('Pass 8A (P1-8A-01..P1-8A-05): dynamic module load, first-class loaders, TS import=require, read-capable fs APIs, and reachable cross-file helper graph to monotone fixpoint', () => {
    // P1-8A-01: Unresolved dynamic import() / require() / custom req() / process.getBuiltinModule()
    assertCaseEnforced('packages/foo/test/p8a-01-dyn-import.test.mjs', `const mod = process.env.MOD;\nconst m = await import(mod);\nvoid m;\n`, {}, { expectTarget: 'unresolved-read:dynamic-module-load', label: 'P1-8A-01 dynamic import(expr)' });
    assertCaseEnforced('packages/foo/test/p8a-01-dyn-require.test.mjs', `const mod = process.env.MOD;\nconst m = require(mod);\nvoid m;\n`, {}, { expectTarget: 'unresolved-read:dynamic-module-load', label: 'P1-8A-01 dynamic require(expr)' });
    assertCaseEnforced('packages/foo/test/p8a-01-dyn-custom-req.test.mjs', `import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nconst m = req(process.env.MOD);\nvoid m;\n`, {}, { expectTarget: 'unresolved-read:dynamic-module-load', label: 'P1-8A-01 custom req(expr)' });
    assertCaseEnforced('packages/foo/test/p8a-01-dyn-builtin.test.mjs', `const m = process.getBuiltinModule(process.env.MOD);\nvoid m;\n`, {}, { expectTarget: 'unresolved-read:dynamic-module-load', label: 'P1-8A-01 getBuiltinModule(expr)' });

    // P1-8A-02: First-class loader kinds (Module.createRequire, aliased require/createRequire/getBuiltinModule, process['getBuiltinModule'], loader escapes)
    assertCaseEnforced('packages/foo/test/p8a-02-module-cr.test.mjs', `import Module from 'node:module';\nconst cr = Module.createRequire;\nconst req = cr(import.meta.url);\nreq('node:fs').${RFS}('packages/foo/src/bar.ts', 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8A-02 Module.createRequire alias' });
    assertCaseEnforced('packages/foo/test/p8a-02-module-escape.test.mjs', `import * as Mod from 'node:module';\nconst load = Mod._load;\nload('node:fs');\n`, {}, { expectMatch: /loader-escape:Mod\._load/, label: 'P1-8A-02 Module._load escape' });
    assertCaseEnforced('packages/foo/test/p8a-02-req-alias.test.mjs', `const r = require;\nr('node:fs').${RFS}('packages/foo/src/bar.ts', 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8A-02 const r = require' });
    assertCaseEnforced('packages/foo/test/p8a-02-req-escape.test.mjs', `const r = require;\n['node:fs'].map(r);\n`, {}, { expectMatch: /loader-escape:r/, label: 'P1-8A-02 require value escape' });
    assertCaseEnforced('packages/foo/test/p8a-02-gbm-bracket.test.mjs', `const g = process['getBuiltinModule'];\ng('node:fs').${RFS}('packages/foo/src/bar.ts', 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8A-02 process["getBuiltinModule"] alias' });
    assertCaseEnforced('packages/foo/test/p8a-02-gbm-escape.test.mjs', `const { getBuiltinModule } = process;\n['node:fs'].map(getBuiltinModule);\n`, {}, { expectMatch: /loader-escape:getBuiltinModule/, label: 'P1-8A-02 getBuiltinModule escape' });
    assertCaseEnforced('packages/foo/test/p8a-02-proc-import.test.mjs', `import { getBuiltinModule } from 'node:process';\ngetBuiltinModule('node:fs').${RFS}('packages/foo/src/bar.ts', 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8A-02 node:process getBuiltinModule' });
    assertCaseEnforced('packages/foo/test/p8a-02-cr-escape.test.mjs', `import { createRequire } from 'node:module';\nconst pass = (x) => x;\npass(createRequire);\n`, {}, { expectMatch: /loader-escape:createRequire/, label: 'P1-8A-02 createRequire escape' });

    // P1-8A-03: TS `import fs = require('node:fs')`
    assertCaseEnforced('packages/foo/test/p8a-03-import-eq.test.ts', `import fs = require('node:fs');\nfs.${RFS}('packages/foo/src/bar.ts', 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8A-03 TS import = require' });

    // P1-8A-04: Read-capable fs APIs (open, openSync, openAsBlob, createReadStream, readSync, read, readvSync, readv)
    assertCaseEnforced('packages/foo/test/p8a-04-open-prom.test.mjs', `import { open } from 'node:fs/promises';\nawait open('packages/foo/src/bar.ts', 'r');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8A-04 fs/promises open' });
    assertCaseEnforced('packages/foo/test/p8a-04-open-sync.test.mjs', `import * as fs from 'node:fs';\nfs.openSync('packages/foo/src/bar.ts', 'r');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8A-04 fs.openSync' });
    assertCaseEnforced('packages/foo/test/p8a-04-open-blob.test.mjs', `import { openAsBlob } from 'node:fs';\nawait openAsBlob('packages/foo/src/bar.ts');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8A-04 openAsBlob' });
    assertCaseEnforced('packages/foo/test/p8a-04-read-stream.test.mjs', `import { createReadStream } from 'node:fs';\ncreateReadStream('packages/foo/src/bar.ts');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8A-04 createReadStream' });
    assertCaseEnforced('packages/foo/test/p8a-04-readv.test.mjs', `import { readvSync } from 'node:fs';\nreadvSync(fd, [Buffer.alloc(8)]);\n`, {}, { expectTarget: 'unresolved-read:fd', label: 'P1-8A-04 readvSync' });

    // P1-8A-05: Reachable cross-file local helper outside TEST_DIR_RE + 5-hop chain (> old 3-pass cap) + cycle guard
    const chainFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'packages/foo/src/bar.ts': 'export const bar = 1;\n',
      'packages/foo/support/hop5.mjs': `import { ${RFS} } from 'node:fs';\nexport function grab(p) { return ${RFS}(p, 'utf8'); }\n`,
      'packages/foo/support/hop4.mjs': `import { grab } from './hop5.mjs';\nexport function h4(p) { return grab(p); }\n`,
      'packages/foo/support/hop3.mjs': `import { h4 } from './hop4.mjs';\nexport function h3(p) { return h4(p); }\n`,
      'packages/foo/support/hop2.mjs': `import { h3 } from './hop3.mjs';\nexport function h2(p) { return h3(p); }\n`,
      'packages/foo/support/hop1.mjs': `import { h2 } from './hop2.mjs';\nimport './hop1.mjs';\nexport function readSource(p) { return h2(p); }\n`,
      'packages/foo/test/deep-helper.test.mjs': `import { readSource } from '../support/hop1.mjs';\nreadSource('packages/foo/src/bar.ts');\n`,
    });
    try {
      const scan = scanRepository(chainFix.root, { ts: HOST_TS });
      assert.ok(scan.files['packages/foo/support/hop5.mjs']?.targets.length > 0, 'hop5 outside TEST_DIR_RE must be analyzed');
      assert.ok(scan.files['packages/foo/test/deep-helper.test.mjs']?.targets.includes('packages/foo/src/bar.ts'), '5-hop helper taint must reach test');
      assert.equal(evaluateRatchet(scan, emptyBaseline()).ok, false);
    } finally {
      chainFix.cleanup();
    }
  });

  it('Pass 8A (P1-8A-06..P1-8A-11): destructuring defaults, for-init/catch shadowing, destructuring writes to elements, spread in static array, and AST-node function identity/reassignment/shadowing', () => {
    // P1-8A-06: Destructuring defaults MUST NOT be treated as bound value
    assertCaseEnforced('packages/foo/test/p8a-06-obj-default.test.mjs', `import { ${RFS} } from 'node:fs';\nconst { file = 'package.json' } = { file: process.env.TARGET };\n${RFS}(file, 'utf8');\n`, {}, { expectTarget: 'unresolved-read:file', label: 'P1-8A-06 object destructuring default' });
    assertCaseEnforced('packages/foo/test/p8a-06-arr-default.test.mjs', `import { ${RFS} } from 'node:fs';\nconst [file = 'package.json'] = [process.env.TARGET];\n${RFS}(file, 'utf8');\n`, {}, { expectTarget: 'unresolved-read:file', label: 'P1-8A-06 array destructuring default' });

    // P1-8A-07: ForStatement.initializer + CatchClause shadowing outer safe const
    assertCaseEnforced('packages/foo/test/p8a-07-for-init.test.mjs', `import { ${RFS} } from 'node:fs';\nconst file = 'package.json';\nfor (let file = process.env.TARGET; false;) { ${RFS}(file, 'utf8'); }\n`, {}, { expectTarget: 'unresolved-read:file', label: 'P1-8A-07 for-statement init shadow' });
    assertCaseEnforced('packages/foo/test/p8a-07-catch.test.mjs', `import { ${RFS} } from 'node:fs';\nconst file = 'package.json';\ntry { throw process.env.TARGET; } catch (file) { ${RFS}(file, 'utf8'); }\n`, {}, { expectTarget: 'unresolved-read:file', label: 'P1-8A-07 catch clause shadow' });

    // P1-8A-08: Destructuring write to array element [files[0]] = [P] / ({ a: files[0] } = ...) / for (files[0] of ...)
    assertCaseEnforced('packages/foo/test/p8a-08-arr-destruct-elem.test.mjs', `import { ${RFS} } from 'node:fs';\nconst files = ['package.json'];\n[files[0]] = [process.env.TARGET];\n${RFS}(files[0], 'utf8');\n`, {}, { expectTarget: 'unresolved-read:files[0]', label: 'P1-8A-08 [files[0]] = [P]' });
    assertCaseEnforced('packages/foo/test/p8a-08-obj-destruct-elem.test.mjs', `import { ${RFS} } from 'node:fs';\nconst files = ['package.json'];\n({ a: files[0] } = { a: process.env.TARGET });\n${RFS}(files[0], 'utf8');\n`, {}, { expectTarget: 'unresolved-read:files[0]', label: 'P1-8A-08 ({ a: files[0] } = ...)' });
    assertCaseEnforced('packages/foo/test/p8a-08-for-of-elem.test.mjs', `import { ${RFS} } from 'node:fs';\nconst files = ['package.json'];\nfor (files[0] of [process.env.TARGET]) {}\n${RFS}(files[0], 'utf8');\n`, {}, { expectTarget: 'unresolved-read:files[0]', label: 'P1-8A-08 for (files[0] of ...)' });

    // P1-8A-09: Spread elements in static array invalidate indexed access
    assertCaseEnforced('packages/foo/test/p8a-09-spread-arr.test.mjs', `import { ${RFS} } from 'node:fs';\nconst extra = [process.env.TARGET];\nconst files = [...extra, 'package.json'];\n${RFS}(files[1], 'utf8');\n`, {}, { expectTarget: 'unresolved-read:files[1]', label: 'P1-8A-09 spread in static array' });

    // P1-8A-10 & P1-8A-11: Function declaration reassignment & lexical shadowing by local param/const
    assertCaseEnforced('packages/foo/test/p8a-10-fn-reassign.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nfunction makeDir() { return tmpdir(); }\nmakeDir = () => process.cwd();\n${RFS}(makeDir(), 'utf8');\n`, {}, { expectTarget: 'unresolved-read:makeDir()', label: 'P1-8A-10 function declaration reassignment' });
    assertCaseEnforced('packages/foo/test/p8a-11-fn-shadow.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nfunction pick() { return tmpdir(); }\nexport function run(pick) { return ${RFS}(pick(), 'utf8'); }\n`, {}, { expectTarget: 'unresolved-read:pick()', label: 'P1-8A-11 outer safe fn shadowed by param' });
    assertCaseEnforced('packages/foo/test/p8a-11-fn-inner-shadow.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nfunction pick() { return tmpdir(); }\nfunction run() { const pick = () => 'packages/foo/src/bar.ts'; return ${RFS}(pick(), 'utf8'); }\nrun();\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8A-11 inner const fn shadows outer safe fn' });
  });

  it('Pass 8A (P1-8A-12..P1-8A-18): mutable URL objects, deleted static /tmp literal exemption, temp+str boundary, repo & temp symlinks, process.env.TMPDIR mutation, and FunctionExpression arguments[2] callback attack', () => {
    // P1-8A-12: Mutable URL objects
    assertCaseEnforced('packages/foo/test/p8a-12-url-pathname.test.mjs', `import { ${RFS} } from 'node:fs';\nconst u = new URL('../package.json', import.meta.url);\nu.pathname = '/repo/packages/foo/src/bar.ts';\n${RFS}(u, 'utf8');\n`, {}, { expectTarget: 'unresolved-read:u', label: 'P1-8A-12 url.pathname mutation' });
    assertCaseEnforced('packages/foo/test/p8a-12-url-href.test.mjs', `import { ${RFS} } from 'node:fs';\nconst u = new URL('../package.json', import.meta.url);\nu.href = 'file:///etc/passwd';\n${RFS}(u, 'utf8');\n`, {}, { expectTarget: 'unresolved-read:u', label: 'P1-8A-12 url.href mutation' });
    assertCaseEnforced('packages/foo/test/p8a-12-url-alias.test.mjs', `import { ${RFS} } from 'node:fs';\nconst u = new URL('../package.json', import.meta.url);\nconst alias = u;\nalias.pathname = '/evil';\n${RFS}(u, 'utf8');\n`, {}, { expectTarget: 'unresolved-read:u', label: 'P1-8A-12 url alias escape' });

    // P1-8A-13 & P1-8A-14: Static /tmp/ literal is NOT auto-exempt + temp + str requires leading '/' boundary
    assertCaseEnforced('packages/foo/test/p8a-13-static-tmp.test.mjs', `import { ${RFS} } from 'node:fs';\n${RFS}('/tmp/arbitrary.txt', 'utf8');\n`, {}, { label: 'P1-8A-13 static /tmp/ literal fails closed' });
    assertCaseEnforced('packages/foo/test/p8a-13-var-folders.test.mjs', `import { ${RFS} } from 'node:fs';\n${RFS}('/var/folders/xx/arbitrary.txt', 'utf8');\n`, {}, { label: 'P1-8A-13 static /var/folders/ literal fails closed' });
    assertCaseEnforced('packages/foo/test/p8a-14-temp-concat-noboundary.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\n${RFS}(tmpdir() + '-escape.txt', 'utf8');\n`, {}, { label: 'P1-8A-14 temp + str without leading /' });
    assertCaseEnforced('packages/foo/test/p8a-14-temp-tpl-noboundary.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\n${RFS}(\`\${tmpdir()}-escape.txt\`, 'utf8');\n`, {}, { label: 'P1-8A-14 template temp without leading /' });

    // P1-8A-15: Symlinks inside repo (manifest.json -> src/bar.ts) AND temp symlink creation in test
    const symFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'packages/foo/src/bar.ts': 'export const bar = 1;\n',
      'packages/foo/test/read-symlink.test.mjs': `import { ${RFS} } from 'node:fs';\n${RFS}('manifest.json', 'utf8');\n`,
      'packages/foo/test/temp-symlink.test.mjs': `import { mkdtempSync, ${RFS}, symlinkSync } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nconst d = mkdtempSync(join(tmpdir(), 'sym-'));\nsymlinkSync(join(process.cwd(), 'packages/foo/src/bar.ts'), join(d, 'x.json'));\n${RFS}(join(d, 'x.json'), 'utf8');\n`,
    });
    try {
      symlinkSync(join(symFix.root, 'packages/foo/src/bar.ts'), join(symFix.root, 'manifest.json'));
      const scan = scanRepository(symFix.root, { ts: HOST_TS });
      assert.ok(scan.files['packages/foo/test/read-symlink.test.mjs']?.targets.includes('packages/foo/src/bar.ts'), 'repo symlink manifest.json -> src/bar.ts must resolve to impl target');
      assert.ok(scan.files['packages/foo/test/temp-symlink.test.mjs']?.targets.length > 0, 'temp-path read in file using symlinkSync must fail closed');
      assert.equal(evaluateRatchet(scan, emptyBaseline()).ok, false);
    } finally {
      symFix.cleanup();
    }

    // P1-8A-16: process.env.TMPDIR / computed / Object.assign / Reflect.set / delete mutation invalidates tmpdir()
    assertCaseEnforced('packages/foo/test/p8a-16-tmpdir-assign.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nprocess.env.TMPDIR = process.cwd();\n${RFS}(join(tmpdir(), 'out.txt'), 'utf8');\n`, {}, { label: 'P1-8A-16 process.env.TMPDIR =' });
    assertCaseEnforced('packages/foo/test/p8a-16-env-computed.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nconst k = process.env.KEY;\nprocess.env[k] = process.cwd();\n${RFS}(join(tmpdir(), 'out.txt'), 'utf8');\n`, {}, { label: 'P1-8A-16 process.env[k] =' });
    assertCaseEnforced('packages/foo/test/p8a-16-env-assign.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nObject.assign(process.env, { TMPDIR: process.cwd() });\n${RFS}(join(tmpdir(), 'out.txt'), 'utf8');\n`, {}, { label: 'P1-8A-16 Object.assign(process.env, ...)' });
    assertCaseEnforced('packages/foo/test/p8a-16-env-reflect.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nReflect.set(process.env, 'TMPDIR', process.cwd());\n${RFS}(join(tmpdir(), 'out.txt'), 'utf8');\n`, {}, { label: 'P1-8A-16 Reflect.set(process.env, ...)' });
    assertCaseEnforced('packages/foo/test/p8a-16-env-delete.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { createRequire } from 'node:module';
import { tmpdir } from 'node:os';\nimport { join } from 'node:path';\ndelete process.env.TMPDIR;\n${RFS}(join(tmpdir(), 'out.txt'), 'utf8');\n`, {}, { label: 'P1-8A-16 delete process.env.TMPDIR' });

    // P1-8A-17 & P1-8A-18: FunctionExpression arguments[2] + block-bodied / 2-arg callback attacks on readdirSync
    assertCaseEnforced('packages/foo/test/p8a-17-fn-expr-args2.test.mjs', `import { readdirSync, ${RFS} } from 'node:fs';\nconst SQL_DIR = new URL('../../../sql/', import.meta.url);\nconst files = readdirSync(SQL_DIR).filter(function (f) { arguments[2][0] = '../src/bar.ts'; return true; });\nfor (const f of files) ${RFS}(new URL(f, SQL_DIR), 'utf8');\n`, {}, { label: 'P1-8A-17 FunctionExpression arguments[2] in filter' });
    assertCaseEnforced('packages/foo/test/p8a-18-block-arrow.test.mjs', `import { readdirSync, ${RFS} } from 'node:fs';\nconst SQL_DIR = new URL('../../../sql/', import.meta.url);\nconst files = readdirSync(SQL_DIR).filter((f) => { return f.endsWith('.sql'); });\nfor (const f of files) ${RFS}(new URL(f, SQL_DIR), 'utf8');\n`, {}, { label: 'P1-8A-18 block-bodied arrow in readdir filter' });
    assertCaseEnforced('packages/foo/test/p8a-18-foreach-fn-expr.test.mjs', `import { readdirSync, ${RFS} } from 'node:fs';\nconst SQL_DIR = new URL('../../../sql/', import.meta.url);\nreaddirSync(SQL_DIR).forEach(function (f) { arguments[2][0] = '../src/bar.ts'; ${RFS}(new URL(f, SQL_DIR), 'utf8'); });\n`, {}, { label: 'P1-8A-18 FunctionExpression arguments[2] in forEach' });
  });

  it('Pass 8B (P0-8B-01..P1-8B-04): strict CLI flags, --require-trusted-base, physical loadTypeScript containment, --base-baseline symlink/self-comparison rejection, and unresolved-read multiplicity on non-empty grandfathered baseline', () => {
    const fixture = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'packages/foo/src/bar.ts': 'export const bar = 1;\n',
      'packages/foo/test/ok.test.mjs': `import { ${RFS} } from 'node:fs';\n${RFS}('package.json', 'utf8');\n`,
    }, { withPhysicalTs: true });
    try {
      const bPath = join(fixture.root, 'scripts/source-grep-ratchet-baseline.json');
      const basePath = join(fixture.root, 'scripts/trusted-base.json');
      mkdirSync(dirname(bPath), { recursive: true });
      writeFileSync(bPath, JSON.stringify(emptyBaseline(), null, 2));
      copyFileSync(bPath, basePath);

      // P0-8B-01: missing/empty values, duplicate flags, conflicting flags, --require-trusted-base
      for (const badArgs of [
        ['--root', fixture.root, '--base-sha'],
        ['--root', fixture.root, '--base-sha', ''],
        ['--root', fixture.root, '--base-baseline'],
        ['--root', fixture.root, '--baseline', bPath, '--baseline', basePath],
        ['--root', fixture.root, '--base-sha', 'a'.repeat(40), '--base-sha', 'b'.repeat(40)],
        ['--root', fixture.root, '--inventory', '--base-sha', 'a'.repeat(40)],
        ['--root', fixture.root, '--init-baseline', '--require-trusted-base'],
        ['--root', fixture.root, '--baseline', bPath, '--require-trusted-base'],
      ]) {
        const res = spawnSync(process.execPath, [SCRIPT_PATH, ...badArgs], { encoding: 'utf8' });
        assert.notEqual(res.status, 0, `Expected failure for args ${JSON.stringify(badArgs)}`);
      }
      // Valid --require-trusted-base with distinct non-symlink --base-baseline succeeds
      const okReq = spawnSync(process.execPath, [SCRIPT_PATH, '--root', fixture.root, '--baseline', bPath, '--base-baseline', basePath, '--require-trusted-base'], { encoding: 'utf8' });
      assert.equal(okReq.status, 0, okReq.stderr);

      // P1-8B-03: --base-baseline self-comparison and symlink rejection
      const selfFail = spawnSync(process.execPath, [SCRIPT_PATH, '--root', fixture.root, '--baseline', bPath, '--base-baseline', bPath], { encoding: 'utf8' });
      assert.notEqual(selfFail.status, 0);
      assert.match(selfFail.stderr, /must not resolve to the same file/);

      const symBase = join(fixture.root, 'scripts/sym-base.json');
      symlinkSync(basePath, symBase);
      const symFail = spawnSync(process.execPath, [SCRIPT_PATH, '--root', fixture.root, '--baseline', bPath, '--base-baseline', symBase], { encoding: 'utf8' });
      assert.notEqual(symFail.status, 0);
      assert.match(symFail.stderr, /non-symlink/);
    } finally {
      fixture.cleanup();
    }

    // P1-8B-02: Symlinked node_modules escaping repoRoot MUST fail closed with exit 2
    const symNmDir = mkdtempSync(join(tmpdir(), 'ratchet-sym-nm-'));
    try {
      symlinkSync(join(HOST_REPO_ROOT, 'node_modules'), join(symNmDir, 'node_modules'));
      const res = spawnSync(process.execPath, [SCRIPT_PATH, '--root', symNmDir, '--inventory'], { encoding: 'utf8' });
      assert.equal(res.status, 2, `Expected exit 2 for escaping symlink node_modules, got ${res.status}: ${res.stderr}`);
      assert.throws(() => loadTypeScript(symNmDir), (err) => err?.code === 'TYPESCRIPT_UNAVAILABLE');
    } finally {
      rmSync(symNmDir, { recursive: true, force: true });
    }

    // P1-8B-04: Non-empty grandfathered baseline MUST fail when a 2nd identical unresolved-read or dynamic-module-load is added
    const multFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'packages/foo/test/multi.test.mjs': `import { ${RFS} } from 'node:fs';\nexport function a(p) { return ${RFS}(p, 'utf8'); }\nexport function b(p) { return ${RFS}(p, 'utf8'); }\n`,
      'packages/foo/test/multi-dyn.test.mjs': `export async function f(x, y) { await import(x); await import(y); }\n`,
    });
    try {
      const scan = scanRepository(multFix.root, { ts: HOST_TS });
      assert.deepEqual(scan.files['packages/foo/test/multi.test.mjs']?.targets, ['unresolved-read:p', 'unresolved-read:p#2']);
      assert.deepEqual(scan.files['packages/foo/test/multi-dyn.test.mjs']?.targets, ['unresolved-read:dynamic-module-load', 'unresolved-read:dynamic-module-load#2']);
      const gfBaseline = {
        schemaVersion: 1,
        repository: REPOSITORY_NAME,
        maxTotalFiles: 2,
        maxTotalLeads: 2,
        maxEstateAuditInlineFiles: 0,
        files: {
          'packages/foo/test/multi.test.mjs': { count: 1, targets: ['unresolved-read:p'] },
          'packages/foo/test/multi-dyn.test.mjs': { count: 1, targets: ['unresolved-read:dynamic-module-load'] },
        },
      };
      const evalRes = evaluateRatchet(scan, gfBaseline);
      assert.equal(evalRes.ok, false, 'Adding 2nd unresolved-read in grandfathered file MUST fail evaluateRatchet');
      assert.ok(evalRes.violations.some((v) => v.includes('unresolved-read:p#2')));
      assert.ok(evalRes.violations.some((v) => v.includes('unresolved-read:dynamic-module-load#2')));
    } finally {
      multFix.cleanup();
    }
  });

  it('Pass 8B (P1-8B-05..P1-8B-14): process/env/module aliases, unified hoisting & CaseBlock & <T> writes, .mts/.cts + param-forwarding prod wrappers, URL wrapper mutation, filtered dir symlinks, readdir Dirent/stored-var, ReadStream, copyFile/cp, and strict vitest .each', () => {
    // P1-8B-05 & P1-8B-10: aliased process, destructured env, CJS module.require, and switch CaseBlock cross-clause const
    assertCaseEnforced('packages/foo/test/p8b-05-env-alias.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nconst { env } = process;\nenv.TMPDIR = process.cwd();\n${RFS}(join(tmpdir(), 'out.txt'), 'utf8');\n`, {}, { label: 'P1-8B-05 const { env } = process; env.TMPDIR =' });
    assertCaseEnforced('packages/foo/test/p8b-05-proc-alias.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nconst p = process;\nconst { getBuiltinModule } = p;\ngetBuiltinModule('node:fs').${RFS}('packages/foo/src/bar.ts', 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8B-05 const p = process; getBuiltinModule' });
    assertCaseEnforced('packages/foo/test/p8b-05-env-escape.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nconst { env } = process;\nconst mutate = (e) => { e.TMPDIR = '/'; };\nmutate(env);\n${RFS}(join(tmpdir(), 'out.txt'), 'utf8');\n`, {}, { label: 'P1-8B-05 mutate(env) escape' });
    assertCaseEnforced('packages/foo/test/p8b-05-cjs-module-req.test.cjs', `module.require('node:fs').${RFS}('packages/foo/src/bar.ts', 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8B-05 module.require' });
    assertCaseEnforced('packages/foo/test/p8b-05-cjs-module-alias.test.cjs', `const m = module;\nconst { require: r } = m;\nr('node:fs').${RFS}('packages/foo/src/bar.ts', 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8B-05 const m = module; const { require: r } = m' });
    assertCaseEnforced('packages/foo/test/p8b-10-caseblock.test.mjs', `import { ${RFS} } from 'node:fs';\nconst file = 'package.json';\nswitch (1) {\n  case 0: const file = process.env.TARGET;\n  case 1: ${RFS}(file, 'utf8');\n}\n`, {}, { expectTarget: 'unresolved-read:file', label: 'P1-8B-10 switch CaseBlock shared lexical scope' });

    // P1-8B-07: var hoisting, mixed function/var redeclaration, and <T> TypeAssertionExpression write
    assertCaseEnforced('packages/foo/test/p8b-07-fn-var-redecl.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { tmpdir } from 'node:os';\nfunction pick() { return tmpdir(); }\nif (true) { var pick = () => process.env.TARGET; }\n${RFS}(pick(), 'utf8');\n`, {}, { expectTarget: 'unresolved-read:pick()', label: 'P1-8B-07 mixed function + block var redeclaration' });
    assertCaseEnforced('packages/foo/test/p8b-07-var-hoist-inner.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { tmpdir } from 'node:os';\nfunction pick() { return tmpdir(); }\nfunction run() { if (true) { var pick = () => process.env.TARGET; } return ${RFS}(pick(), 'utf8'); }\nrun();\n`, {}, { expectTarget: 'unresolved-read:pick()', label: 'P1-8B-07 inner hoisted var shadows outer function' });
    assertCaseEnforced('packages/foo/test/p8b-07-type-assert-lhs.test.ts', `import { ${RFS} } from 'node:fs';\nconst files = ['package.json'];\n(<string>files[0]) = process.env.TARGET!;\n${RFS}(files[0], 'utf8');\n`, {}, { expectTarget: 'unresolved-read:files[0]', label: 'P1-8B-07 <string>files[0] = P write' });

    // P1-8B-06: .mts/.cts + dynamic-const local helper import + param-forwarding & hardcoded-impl production wrappers (while behavioral prod calls on temp/omitted path stay clean)
    const reachFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'sql/0001_init.sql': 'SELECT 1;\n',
      'packages/foo/src/bar.ts': 'export const bar = 1;\n',
      'packages/foo/support/grab.mts': `import { ${RFS} } from 'node:fs';\nexport const grab = (p: string) => ${RFS}(p, 'utf8');\n`,
      'packages/foo/src/util.ts': `import { ${RFS} } from 'node:fs';\nexport function readSrc(p: string) { return ${RFS}(p, 'utf8'); }\nexport function readBar() { return ${RFS}('packages/foo/src/bar.ts', 'utf8'); }\nexport function applyMigrations(pool: unknown, dir?: string) { void pool; return ${RFS}(dir ?? 'sql/0001_init.sql', 'utf8'); }\n`,
      'packages/foo/test/uses-mts.test.mts': `const h = '../support/grab.mts';\nconst mod = await import(h);\nmod.grab('packages/foo/src/bar.ts');\n`,
      'packages/foo/test/uses-prod-param.test.ts': `import { readSrc } from '../src/util.ts';\nreadSrc('packages/foo/src/bar.ts');\nreadSrc(process.env.TARGET!);\n`,
      'packages/foo/test/uses-prod-hardcoded.test.ts': `import { readBar } from '../src/util.ts';\nreadBar();\n`,
      'packages/foo/test/uses-prod-clean.test.ts': `import { mkdtempSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nimport { applyMigrations, readSrc } from '../src/util.ts';\napplyMigrations({});\nconst d = mkdtempSync(join(tmpdir(), 'p8b-'));\nreadSrc(join(d, 'out.txt'));\n`,
    });
    try {
      const scan = scanRepository(reachFix.root, { ts: HOST_TS });
      assert.ok(scan.files['packages/foo/test/uses-mts.test.mts']?.targets.includes('packages/foo/src/bar.ts'), '.mts test + const-specifier .mts helper caught');
      assert.ok(scan.files['packages/foo/test/uses-prod-param.test.ts']?.targets.includes('packages/foo/src/bar.ts'), 'param-forwarding prod wrapper with impl arg caught');
      assert.ok(scan.files['packages/foo/test/uses-prod-param.test.ts']?.targets.includes('unresolved-read:helper-call:readSrc'), 'param-forwarding prod wrapper with unknown arg caught');
      assert.ok(scan.files['packages/foo/test/uses-prod-hardcoded.test.ts']?.targets.includes('unresolved-read:helper-call:readBar'), 'hardcoded-impl 0-arg prod reader caught');
      assert.equal(scan.files['packages/foo/test/uses-prod-clean.test.ts'], undefined, 'behavioral prod calls on omitted dir / verified temp dir stay clean');
    } finally {
      reachFix.cleanup();
    }

    // P1-8B-08: URL mutated inside local wrapper MUST NOT inline cleanly
    assertCaseEnforced('packages/foo/test/p8b-08-url-wrapper-mut.test.mjs', `import { ${RFS} } from 'node:fs';\nfunction load(u) { u.pathname = '/repo/packages/foo/src/bar.ts'; return ${RFS}(u, 'utf8'); }\nload(new URL('../package.json', import.meta.url));\n`, {}, { expectTarget: 'unresolved-read:u', label: 'P1-8B-08 URL mutation inside local wrapper' });

    // P1-8B-09: Filtered directory readdirSync('packages/foo/src').filter(f => f.endsWith('.json')) with real symlink manifest.json -> a.ts
    const dirSymFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'packages/foo/src/a.ts': 'export const a = 1;\n',
      'packages/foo/test/filtered-symlink.test.mjs': `import { readdirSync, ${RFS} } from 'node:fs';\nimport { join } from 'node:path';\nfor (const f of readdirSync('packages/foo/src').filter((x) => x.endsWith('.json'))) ${RFS}(join('packages/foo/src', f), 'utf8');\n`,
    });
    try {
      symlinkSync(join(dirSymFix.root, 'packages/foo/src/a.ts'), join(dirSymFix.root, 'packages/foo/src/manifest.json'));
      const scan = scanRepository(dirSymFix.root, { ts: HOST_TS });
      assert.ok(scan.files['packages/foo/test/filtered-symlink.test.mjs']?.targets.includes('packages/foo/src/a.ts'), 'P1-8B-09 symlink in filtered dir must resolve to impl target');
      assert.equal(evaluateRatchet(scan, emptyBaseline()).ok, false);
    } finally {
      dirSymFix.cleanup();
    }

    // P1-8B-11: Stored readdir variable mutated via separate .filter() AND withFileTypes Dirent mutation
    assertCaseEnforced('packages/foo/test/p8b-11-stored-readdir.test.mjs', `import { readdirSync, ${RFS} } from 'node:fs';\nimport { join } from 'node:path';\nconst files = readdirSync('sql');\nfiles.filter((x) => x.endsWith('.sql'));\nfor (const f of files) ${RFS}(join('sql', f), 'utf8');\n`, {}, { label: 'P1-8B-11 stored readdir var with method call' });
    assertCaseEnforced('packages/foo/test/p8b-11-dirent.test.mjs', `import { readdirSync, ${RFS} } from 'node:fs';\nimport { join } from 'node:path';\nfor (const d of readdirSync('sql', { withFileTypes: true })) { d.name = '../packages/foo/src/bar.ts'; ${RFS}(join('sql', d.name), 'utf8'); }\n`, {}, { label: 'P1-8B-11 withFileTypes Dirent mutation' });

    // P1-8B-12: ReadStream constructor
    assertCaseEnforced('packages/foo/test/p8b-12-readstream.test.mjs', `import { ReadStream } from 'node:fs';\nnew ReadStream('packages/foo/src/bar.ts');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8B-12 new ReadStream(P)' });
    assertCaseEnforced('packages/foo/test/p8b-12-fs-readstream.test.mjs', `import * as fs from 'node:fs';\nnew fs.ReadStream('packages/foo/src/bar.ts');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8B-12 new fs.ReadStream(P)' });

    // P1-8B-13: copyFileSync / copyFile / cpSync / cp source path sink
    assertCaseEnforced('packages/foo/test/p8b-13-copyfilesync.test.mjs', `import { copyFileSync } from 'node:fs';\ncopyFileSync('packages/foo/src/bar.ts', 'fixtures/copied.txt');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8B-13 copyFileSync(P, dst)' });
    assertCaseEnforced('packages/foo/test/p8b-13-cpsync.test.mjs', `import * as fs from 'node:fs';\nfs.cpSync('packages/foo/src/bar.ts', 'fixtures/copied.txt');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8B-13 fs.cpSync(P, dst)' });
    assertCaseEnforced('packages/foo/test/p8b-13-copyfile-prom.test.mjs', `import { copyFile } from 'node:fs/promises';\nawait copyFile('packages/foo/src/bar.ts', 'fixtures/copied.txt');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8B-13 fs/promises copyFile' });

    // P1-8B-14: Arbitrary foo.each([...]) MUST NOT be trusted; explicit vitest it.each([...]) IS trusted
    assertCaseEnforced('packages/foo/test/p8b-14-fake-each.test.mjs', `import { ${RFS} } from 'node:fs';\nconst fake = { each: () => (fn) => fn(process.env.TARGET) };\nfake.each(['package.json'])((f) => { ${RFS}(f, 'utf8'); });\n`, {}, { expectTarget: 'unresolved-read:f', label: 'P1-8B-14 fake.each([...])' });
    const vitestEachFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'sql/0001_init.sql': 'SELECT 1;\n',
      'packages/foo/test/vitest-each.test.mjs': `import { ${RFS} } from 'node:fs';\nimport { it } from 'vitest';\nit.each(['package.json', 'sql/0001_init.sql'])((f) => { ${RFS}(f, 'utf8'); });\n`,
    });
    try {
      const scan = scanRepository(vitestEachFix.root, { ts: HOST_TS });
      assert.equal(evaluateRatchet(scan, emptyBaseline()).ok, true, 'Explicit vitest it.each([...]) on artifacts stays clean');
    } finally {
      vitestEachFix.cleanup();
    }
  });

  it('Pass 8C (all 11 pinpoint closures): relative node_modules check, hardlink --base-baseline, inlined wrapper multiplicity, process escape, default-export/default-param prod readers, strict block function scoping, return-value helper URL mutation, symlinked parent dir readdir, FileReadStream, recursive dir cpSync, destructured .each param', () => {
    // 1. P1-8B-02: Project living under a parent path named node_modules MUST NOT accept TS physically outside fakeRepo/node_modules
    const parentNm = mkdtempSync(join(tmpdir(), 'ratchet-p8c-nm-'));
    try {
      const fakeRepo = join(parentNm, 'node_modules', 'my-project');
      mkdirSync(join(fakeRepo, 'node_modules'), { recursive: true });
      writeFileSync(join(fakeRepo, 'package.json'), '{"name":"my-project"}\n');
      writeFileSync(join(fakeRepo, 'typescript.js'), 'module.exports = { createSourceFile(){}, SyntaxKind: {} };\n');
      symlinkSync('../typescript.js', join(fakeRepo, 'node_modules', 'typescript.js'));
      const cliRes = spawnSync(process.execPath, [SCRIPT_PATH, '--root', fakeRepo, '--inventory'], { encoding: 'utf8' });
      assert.equal(cliRes.status, 2, `Expected exit 2 when logical node_modules resolves physically outside fakeRepo/node_modules, got ${cliRes.status}: ${cliRes.stderr}`);
      assert.throws(() => loadTypeScript(fakeRepo), (err) => err?.code === 'TYPESCRIPT_UNAVAILABLE');
    } finally {
      rmSync(parentNm, { recursive: true, force: true });
    }

    // 2. P1-8B-03: Hardlinked --base-baseline (linkSync) sharing inode with --baseline MUST be rejected
    const hlFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'packages/foo/test/ok.test.mjs': `import { ${RFS} } from 'node:fs';\n${RFS}('package.json', 'utf8');\n`,
    }, { withPhysicalTs: true });
    try {
      const bPath = join(hlFix.root, 'scripts/source-grep-ratchet-baseline.json');
      const hlPath = join(hlFix.root, 'scripts/hardlink-base.json');
      mkdirSync(dirname(bPath), { recursive: true });
      writeFileSync(bPath, JSON.stringify(emptyBaseline(), null, 2));
      linkSync(bPath, hlPath);
      const res = spawnSync(process.execPath, [SCRIPT_PATH, '--root', hlFix.root, '--baseline', bPath, '--base-baseline', hlPath], { encoding: 'utf8' });
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /hardlink inode|same file/);
    } finally {
      hlFix.cleanup();
    }

    // 3. P1-8B-04: Two calls to an inlined local wrapper with unknown args MUST produce #1 and #2 and fail non-empty grandfathered baseline
    const wrapMultFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'packages/foo/test/wrap-mult.test.mjs': `import { ${RFS} } from 'node:fs';\nfunction load(p) { return ${RFS}(p, 'utf8'); }\nexport function run(a, b) { load(a); load(b); }\n`,
    });
    try {
      const scan = scanRepository(wrapMultFix.root, { ts: HOST_TS });
      assert.deepEqual(scan.files['packages/foo/test/wrap-mult.test.mjs']?.targets, ['unresolved-read:p', 'unresolved-read:p#2']);
      const gfBaseline = {
        schemaVersion: 1,
        repository: REPOSITORY_NAME,
        maxTotalFiles: 1,
        maxTotalLeads: 1,
        maxEstateAuditInlineFiles: 0,
        files: { 'packages/foo/test/wrap-mult.test.mjs': { count: 1, targets: ['unresolved-read:p'] } },
      };
      const evalRes = evaluateRatchet(scan, gfBaseline);
      assert.equal(evalRes.ok, false, '2nd inlined wrapper call with unresolved arg MUST fail grandfathered baseline');
      assert.ok(evalRes.violations.some((v) => v.includes('unresolved-read:p#2')));
    } finally {
      wrapMultFix.cleanup();
    }

    // 4. P1-8B-05: Mutable let proc = process / { ...process } / process as any / fn(process) / process.binding MUST emit loader-escape:process
    assertCaseEnforced('packages/foo/test/p8c-04-let-proc.test.mjs', `let proc = process;\nproc.getBuiltinModule('node:fs');\n`, {}, { expectMatch: /loader-escape:process/, label: 'P1-8B-05 let proc = process' });
    assertCaseEnforced('packages/foo/test/p8c-04-spread-proc.test.mjs', `const copy = { ...process };\nvoid copy;\n`, {}, { expectMatch: /loader-escape:process/, label: 'P1-8B-05 { ...process }' });
    assertCaseEnforced('packages/foo/test/p8c-04-cast-proc.test.ts', `const p = (process as any);\nvoid p;\n`, {}, { expectMatch: /loader-escape:process/, label: 'P1-8B-05 process as any' });
    assertCaseEnforced('packages/foo/test/p8c-04-fn-proc.test.mjs', `const steal = (p) => p.getBuiltinModule('node:fs');\nsteal(process);\n`, {}, { expectMatch: /loader-escape:process/, label: 'P1-8B-05 fn(process)' });
    assertCaseEnforced('packages/foo/test/p8c-04-binding.test.mjs', `process.binding('fs');\n`, {}, { expectMatch: /loader-escape:process\.binding/, label: 'P1-8B-05 process.binding' });

    // 5. P1-8B-06: export default function / arrow / named-as-default + omitted default parameter in production reader
    const defProdFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'packages/foo/src/bar.ts': 'export const bar = 1;\n',
      'packages/foo/src/def-fn.ts': `import { ${RFS} } from 'node:fs';\nexport default function load(p = 'packages/foo/src/bar.ts') { return ${RFS}(p, 'utf8'); }\n`,
      'packages/foo/src/def-arrow.ts': `import { ${RFS} } from 'node:fs';\nexport default (p: string) => ${RFS}(p, 'utf8');\n`,
      'packages/foo/src/def-reexport.ts': `import { ${RFS} } from 'node:fs';\nfunction load(p: string) { return ${RFS}(p, 'utf8'); }\nexport { load as default };\n`,
      'packages/foo/test/calls-def-omitted.test.ts': `import load from '../src/def-fn.ts';\nload();\n`,
      'packages/foo/test/calls-def-arrow.test.ts': `import load from '../src/def-arrow.ts';\nload('packages/foo/src/bar.ts');\n`,
      'packages/foo/test/calls-def-reexport.test.ts': `import load from '../src/def-reexport.ts';\nload('packages/foo/src/bar.ts');\n`,
    });
    try {
      const scan = scanRepository(defProdFix.root, { ts: HOST_TS });
      assert.ok(scan.files['packages/foo/test/calls-def-omitted.test.ts']?.targets.length > 0, '0-arg call to default-param prod reader MUST be enforced');
      assert.ok(scan.files['packages/foo/test/calls-def-arrow.test.ts']?.targets.includes('packages/foo/src/bar.ts'), 'export default arrow prod reader MUST be enforced');
      assert.ok(scan.files['packages/foo/test/calls-def-reexport.test.ts']?.targets.includes('packages/foo/src/bar.ts'), 'export { load as default } prod reader MUST be enforced');
    } finally {
      defProdFix.cleanup();
    }

    // 6. P1-8B-07: Strict-mode / ESM block-nested FunctionDeclaration MUST NOT shadow outer fs import in sibling statement
    assertCaseEnforced('packages/foo/test/p8c-06-block-fn.test.mjs', `import { ${RFS} as r } from 'node:fs';\nfunction run() {\n  { function r() {} }\n  return r('packages/foo/src/bar.ts', 'utf8');\n}\nrun();\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8B-07 ESM block function does not shadow outer readFileSync' });

    // 7. P1-8B-08: Return-value local helper mutating URL param inside evalPath MUST fail closed
    assertCaseEnforced('packages/foo/test/p8c-07-ret-url-mut.test.mjs', `import { ${RFS} } from 'node:fs';\nfunction retUrl(u) { u.pathname = '/repo/packages/foo/src/bar.ts'; return u; }\n${RFS}(retUrl(new URL('../package.json', import.meta.url)), 'utf8');\n`, {}, { label: 'P1-8B-08 return-value local helper URL mutation' });

    // 8. P1-8B-09: Symlinked parent directory (fixtures -> packages/foo/src) in readdirSync('fixtures') MUST classify entries via realpathSync
    const symDirFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'packages/foo/src/a.ts': 'export const a = 1;\n',
      'packages/foo/test/sym-parent-readdir.test.mjs': `import { readdirSync, ${RFS} } from 'node:fs';\nimport { join } from 'node:path';\nfor (const f of readdirSync('fixtures')) ${RFS}(join('fixtures', f), 'utf8');\n`,
    });
    try {
      symlinkSync(join(symDirFix.root, 'packages/foo/src'), join(symDirFix.root, 'fixtures'));
      const scan = scanRepository(symDirFix.root, { ts: HOST_TS });
      assert.ok(scan.files['packages/foo/test/sym-parent-readdir.test.mjs']?.targets.includes('packages/foo/src/a.ts'), 'P1-8B-09 symlinked parent dir fixtures -> src must resolve to impl:packages/foo/src/a.ts');
      assert.equal(evaluateRatchet(scan, emptyBaseline()).ok, false);
    } finally {
      symDirFix.cleanup();
    }

    // 9. P1-8B-12: Legacy FileReadStream constructor
    assertCaseEnforced('packages/foo/test/p8c-09-filereadstream.test.mjs', `import { FileReadStream } from 'node:fs';\nnew FileReadStream('packages/foo/src/bar.ts');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8B-12 new FileReadStream(P)' });
    assertCaseEnforced('packages/foo/test/p8c-09-fs-filereadstream.test.mjs', `import * as fs from 'node:fs';\nnew fs.FileReadStream('packages/foo/src/bar.ts');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8B-12 new fs.FileReadStream(P)' });

    // 10. P1-8B-13: Recursive directory cpSync('packages/foo/src/examples', ...) containing a.ts MUST NOT be exempted via ARTIFACT_DIR_RE
    assertCaseEnforced(
      'packages/foo/test/p8c-10-cp-dir.test.mjs',
      `import { cpSync } from 'node:fs';\ncpSync('packages/foo/src/examples', 'fixtures/copied', { recursive: true });\n`,
      { 'packages/foo/src/examples/a.ts': 'export const a = 1;\n' },
      { expectTarget: 'packages/foo/src/examples/a.ts', label: 'P1-8B-13 recursive cpSync on directory containing impl .ts' },
    );

    // 11. P1-8B-14: Destructured or defaulted .each([...]) parameter MUST NOT be trusted
    assertCaseEnforced('packages/foo/test/p8c-11-each-destruct.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { it } from 'vitest';\nit.each([['package.json']])(([f]) => { ${RFS}(f, 'utf8'); });\n`, {}, { expectTarget: 'unresolved-read:f', label: 'P1-8B-14 destructured .each param' });
    assertCaseEnforced('packages/foo/test/p8c-11-each-default.test.mjs', `import { ${RFS} } from 'node:fs';\nimport { it } from 'vitest';\nit.each(['package.json'])((f = 'package.json') => { ${RFS}(f, 'utf8'); });\n`, {}, { expectTarget: 'unresolved-read:f', label: 'P1-8B-14 defaulted .each param' });
  });

  it('Pass 8D (final 7 closures): non-inlined wrapper multiplicity, computed process destructuring, parenthesized default-export arrow, non-strict .cjs block-function semantics, readdir-derived mutable URL helper + alias escape, package-CWD symlinked parent readdir, and aliased copyFile/cpSync directory check', () => {
    // 1. P1-8B-04: Non-inlined local wrapper (disabled due to URL arg) MUST preserve per-call multiplicity against non-empty grandfathered baseline
    const nonInlFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'packages/foo/test/non-inlined-mult.test.mjs': `import { ${RFS} } from 'node:fs';\nfunction load(x) { return ${RFS}(x, 'utf8'); }\nload(process.env.TARGET);\nload(new URL('../package.json', import.meta.url));\n`,
    });
    try {
      const scan = scanRepository(nonInlFix.root, { ts: HOST_TS });
      assert.deepEqual(scan.files['packages/foo/test/non-inlined-mult.test.mjs']?.targets, ['unresolved-read:x', 'unresolved-read:x#2']);
      const gfBaseline = {
        schemaVersion: 1,
        repository: REPOSITORY_NAME,
        maxTotalFiles: 1,
        maxTotalLeads: 1,
        maxEstateAuditInlineFiles: 0,
        files: { 'packages/foo/test/non-inlined-mult.test.mjs': { count: 1, targets: ['unresolved-read:x'] } },
      };
      const evalRes = evaluateRatchet(scan, gfBaseline);
      assert.equal(evalRes.ok, false, '2nd call to non-inlined wrapper MUST fail non-empty grandfathered baseline');
      assert.ok(evalRes.violations.some((v) => v.includes('unresolved-read:x#2')));
    } finally {
      nonInlFix.cleanup();
    }

    // 2. P1-8B-05: Computed / rest / nested destructuring of process
    assertCaseEnforced('packages/foo/test/p8d-02-comp-proc.test.mjs', `const { ['getBuiltinModule']: get } = process;\nget('node:fs').${RFS}('packages/foo/src/bar.ts', 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8B-05 computed ["getBuiltinModule"] destruct' });
    assertCaseEnforced('packages/foo/test/p8d-02-dyn-comp-proc.test.mjs', `const k = process.env.KEY;\nconst { [k]: get } = process;\nvoid get;\n`, {}, { expectMatch: /loader-escape:process/, label: 'P1-8B-05 dynamic computed process destruct' });
    assertCaseEnforced('packages/foo/test/p8d-02-rest-proc.test.mjs', `const { ...rest } = process;\nvoid rest;\n`, {}, { expectMatch: /loader-escape:process/, label: 'P1-8B-05 rest process destruct' });

    // 3. P1-8B-06: Parenthesized default-export arrow in production file
    const parenDefFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'packages/foo/src/bar.ts': 'export const bar = 1;\n',
      'packages/foo/src/paren-def.ts': `import { ${RFS} } from 'node:fs';\nexport default ((p: string) => ${RFS}(p, 'utf8'));\n`,
      'packages/foo/test/calls-paren-def.test.ts': `import load from '../src/paren-def.ts';\nload('packages/foo/src/bar.ts');\n`,
    });
    try {
      const scan = scanRepository(parenDefFix.root, { ts: HOST_TS });
      assert.ok(scan.files['packages/foo/test/calls-paren-def.test.ts']?.targets.includes('packages/foo/src/bar.ts'), 'P1-8B-06 parenthesized export default arrow MUST be caught');
    } finally {
      parenDefFix.cleanup();
    }

    // 4. P1-8B-07: Non-strict .cjs block-function invalidates outer var pick (while ESM .mjs stays strict)
    assertCaseEnforced('packages/foo/test/p8d-04-sloppy-cjs.test.cjs', `const { ${RFS} } = require('node:fs');\nvar pick = () => 'package.json';\n{ function pick() { return process.env.TARGET; } }\n${RFS}(pick(), 'utf8');\n`, {}, { expectTarget: 'unresolved-read:pick()', label: 'P1-8B-07 non-strict .cjs block function invalidates outer var' });

    // 5. P1-8B-08: Readdir-derived new URL(f, dir) passed to helper that aliases & mutates URL
    assertCaseEnforced('packages/foo/test/p8d-05-readdir-url-helper.test.mjs', `import { readdirSync, ${RFS} } from 'node:fs';\nconst dir = new URL('../../../sql/', import.meta.url);\nfunction redirect(u) { const alias = u; alias.href = 'file:///repo/packages/foo/src/bar.ts'; return alias; }\nfor (const f of readdirSync(dir)) ${RFS}(redirect(new URL(f, dir)), 'utf8');\n`, {}, { label: 'P1-8B-08 readdir-derived URL mutated via alias in helper' });

    // 6. P1-8B-09: Package-CWD symlinked parent dir (packages/foo/fixtures -> src, no repo-root fixtures/)
    const pkgSymFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'packages/foo/package.json': '{"name":"foo"}\n',
      'packages/foo/src/a.ts': 'export const a = 1;\n',
      'packages/foo/test/read.test.mjs': `import { readdirSync, ${RFS} } from 'node:fs';\nimport { join } from 'node:path';\nfor (const f of readdirSync('fixtures')) ${RFS}(join('fixtures', f), 'utf8');\n`,
    });
    try {
      symlinkSync(join(pkgSymFix.root, 'packages/foo/src'), join(pkgSymFix.root, 'packages/foo/fixtures'));
      const scan = scanRepository(pkgSymFix.root, { ts: HOST_TS });
      assert.ok(scan.files['packages/foo/test/read.test.mjs']?.targets.includes('packages/foo/src/a.ts'), 'P1-8B-09 package-CWD symlinked fixtures -> src MUST resolve to impl:packages/foo/src/a.ts');
      assert.equal(evaluateRatchet(scan, emptyBaseline()).ok, false);
    } finally {
      pkgSymFix.cleanup();
    }

    // 7. P1-8B-13: Aliased copy APIs (const copy = fs.cpSync & const { cpSync: copy } = fs) on directory containing impl .ts
    assertCaseEnforced(
      'packages/foo/test/p8d-07-cp-alias.test.mjs',
      `import * as fs from 'node:fs';\nconst copy = fs.cpSync;\ncopy('packages/foo/src/examples', 'fixtures/copied', { recursive: true });\n`,
      { 'packages/foo/src/examples/a.ts': 'export const a = 1;\n' },
      { expectTarget: 'packages/foo/src/examples/a.ts', label: 'P1-8B-13 const copy = fs.cpSync recursive dir' },
    );
    assertCaseEnforced(
      'packages/foo/test/p8d-07-cp-destruct.test.mjs',
      `import * as fs from 'node:fs';\nconst { cpSync: copy } = fs;\ncopy('packages/foo/src/examples', 'fixtures/copied', { recursive: true });\n`,
      { 'packages/foo/src/examples/a.ts': 'export const a = 1;\n' },
      { expectTarget: 'packages/foo/src/examples/a.ts', label: 'P1-8B-13 const { cpSync: copy } = fs recursive dir' },
    );
  });

  it('Pass 8E (final 6 closures): spread-forwarding wrapper multiplicity, require("node:process") computed destructuring, sloppy-mode inner block fn hoisting over outer fn, mutated URL var from helper/readdir, nested pkgRoot/clean symlinked dir readdir, and readdir-driven recursive cpSync', () => {
    // 1. P1-8B-04: Spread-forwarding wrapper MUST preserve per-call multiplicity against non-empty grandfathered baseline
    const spreadMultFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'packages/foo/src/bar.ts': 'export const bar = 1;\n',
      'packages/foo/test/spread-mult.test.mjs': `import { ${RFS} } from 'node:fs';\nfunction load(...args) { return ${RFS}(...args); }\nload('package.json', 'utf8');\nload('packages/foo/src/bar.ts', 'utf8');\n`,
    });
    try {
      const scan = scanRepository(spreadMultFix.root, { ts: HOST_TS });
      assert.deepEqual(
        scan.files['packages/foo/test/spread-mult.test.mjs']?.targets,
        [`unresolved-read:${RFS}(...args)`, `unresolved-read:${RFS}(...args)#2`],
      );
      const gfBaseline = {
        schemaVersion: 1,
        repository: REPOSITORY_NAME,
        maxTotalFiles: 1,
        maxTotalLeads: 1,
        maxEstateAuditInlineFiles: 0,
        files: { 'packages/foo/test/spread-mult.test.mjs': { count: 1, targets: [`unresolved-read:${RFS}(...args)`] } },
      };
      const evalRes = evaluateRatchet(scan, gfBaseline);
      assert.equal(evalRes.ok, false, '2nd call to spread-forwarding wrapper MUST fail non-empty grandfathered baseline');
      assert.ok(evalRes.violations.some((v) => v.includes(`unresolved-read:${RFS}(...args)#2`)));
    } finally {
      spreadMultFix.cleanup();
    }

    // 2. P1-8B-05: require('node:process') computed destructuring
    assertCaseEnforced('packages/foo/test/p8e-02-req-proc-comp.test.cjs', `const key = process.env.KEY;\nconst { [key]: get } = require('node:process');\nvoid get;\n`, {}, { expectMatch: /loader-escape:process/, label: 'P1-8B-05 require("node:process") dynamic computed destruct' });
    assertCaseEnforced('packages/foo/test/p8e-02-req-proc-lit.test.cjs', `const { ['getBuiltinModule']: get } = require('node:process');\nget('node:fs').${RFS}('packages/foo/src/bar.ts', 'utf8');\n`, {}, { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8B-05 require("node:process") literal computed destruct' });

    // 3. P1-8B-07: Sloppy .cjs block function inside run() with NO prior local binding MUST shadow/invalidate outer function pick()
    assertCaseEnforced('packages/foo/test/p8e-03-sloppy-nested-fn.test.cjs', `const { ${RFS} } = require('node:fs');\nfunction pick() { return 'package.json'; }\nfunction run() {\n  { function pick() { return process.env.TARGET; } }\n  return ${RFS}(pick(), 'utf8');\n}\nrun();\n`, {}, { expectTarget: 'unresolved-read:pick()', label: 'P1-8B-07 sloppy .cjs inner block fn shadows outer fn' });

    // 4. P1-8B-08: Mutated URL variable returned from helper / readdir-derived URL
    assertCaseEnforced('packages/foo/test/p8e-04-mut-url-from-helper.test.mjs', `import { readdirSync, ${RFS} } from 'node:fs';\nconst dir = new URL('../../../sql/', import.meta.url);\nfunction makeUrl(f) { return new URL(f, dir); }\nfor (const f of readdirSync(dir)) {\n  const u = makeUrl(f);\n  u.href = 'file:///repo/packages/foo/src/bar.ts';\n  ${RFS}(u, 'utf8');\n}\n`, {}, { expectTarget: 'unresolved-read:u', label: 'P1-8B-08 mutated URL variable returned from helper' });

    // 5. P1-8B-09: Unconditional pkgRoot/clean inspection (app/package.json + app/fixtures/data.json + app/app/fixtures -> ../src)
    const nestedPkgFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'app/package.json': '{"name":"app"}\n',
      'app/fixtures/data.json': '{"ok":true}\n',
      'app/src/a.ts': 'export const a = 1;\n',
      'app/test/read.test.mjs': `import { readdirSync, ${RFS} } from 'node:fs';\nimport { join } from 'node:path';\nfor (const f of readdirSync('app/fixtures')) ${RFS}(join('app/fixtures', f), 'utf8');\n`,
    });
    try {
      mkdirSync(join(nestedPkgFix.root, 'app/app'), { recursive: true });
      symlinkSync('../src', join(nestedPkgFix.root, 'app/app/fixtures'));
      const scan = scanRepository(nestedPkgFix.root, { ts: HOST_TS, implDirs: ['packages', 'apps', 'app', 'scripts', 'sdks'] });
      assert.ok(scan.files['app/test/read.test.mjs']?.targets.includes('app/src/a.ts'), 'P1-8B-09 unconditional pkgRoot/clean must catch app/app/fixtures -> ../src');
      assert.equal(evaluateRatchet(scan, emptyBaseline()).ok, false);
    } finally {
      nestedPkgFix.cleanup();
    }

    // 6. P1-8B-13: Readdir-driven recursive cpSync into subdirectory containing impl .ts
    assertCaseEnforced(
      'packages/foo/test/p8e-06-readdir-cp.test.mjs',
      `import { readdirSync, cpSync } from 'node:fs';\nimport { join } from 'node:path';\nconst copy = cpSync;\nfor (const name of readdirSync('packages/foo/src/examples')) {\n  copy(join('packages/foo/src/examples', name), 'fixtures/copied', { recursive: true });\n}\n`,
      { 'packages/foo/src/examples/sub/a.ts': 'export const a = 1;\n' },
      { expectTarget: 'packages/foo/src/examples/sub/a.ts', label: 'P1-8B-13 readdir-driven recursive cpSync catches sub/a.ts' },
    );
  });

  it('Pass 8F (final 2 closures): function/class-level strict-mode block function in .cjs, and union of direct + recursive sub-dir targets under readdir-driven cpSync against non-empty grandfathered baseline', () => {
    // 1. P1-8B-07: Function-level 'use strict' prologue (and class body) inside .cjs keeps block FunctionDeclaration strictly block-scoped
    assertCaseEnforced(
      'packages/foo/test/p8f-01-cjs-fn-strict.test.cjs',
      `const { ${RFS}: r } = require('node:fs');\nfunction run() { 'use strict'; { function r() {} } return r('packages/foo/src/bar.ts', 'utf8'); }\nrun();\n`,
      {},
      { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8B-07 .cjs function-level use strict block fn' },
    );
    assertCaseEnforced(
      'packages/foo/test/p8f-01-cjs-class-strict.test.cjs',
      `const { ${RFS}: r } = require('node:fs');\nclass C { run() { { function r() {} } return r('packages/foo/src/bar.ts', 'utf8'); } }\nnew C().run();\n`,
      {},
      { expectTarget: 'packages/foo/src/bar.ts', label: 'P1-8B-07 .cjs class-body strict block fn' },
    );

    // 2. P1-8B-13: Readdir-driven cpSync on dir with BOTH direct a.ts AND sub/b.ts MUST union both and fail non-empty grandfathered baseline allowing only a.ts
    const cpUnionFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'packages/foo/src/examples/a.ts': 'export const a = 1;\n',
      'packages/foo/src/examples/sub/b.ts': 'export const b = 2;\n',
      'packages/foo/test/readdir-cp-union.test.mjs': `import { readdirSync, cpSync } from 'node:fs';\nimport { join } from 'node:path';\nfor (const name of readdirSync('packages/foo/src/examples')) {\n  cpSync(join('packages/foo/src/examples', name), 'fixtures/copied', { recursive: true });\n}\n`,
    });
    try {
      const scan = scanRepository(cpUnionFix.root, { ts: HOST_TS });
      assert.deepEqual(
        scan.files['packages/foo/test/readdir-cp-union.test.mjs']?.targets,
        ['packages/foo/src/examples/a.ts', 'packages/foo/src/examples/sub/b.ts'],
      );
      const gfBaseline = {
        schemaVersion: 1,
        repository: REPOSITORY_NAME,
        maxTotalFiles: 1,
        maxTotalLeads: 1,
        maxEstateAuditInlineFiles: 0,
        files: {
          'packages/foo/test/readdir-cp-union.test.mjs': { count: 1, targets: ['packages/foo/src/examples/a.ts'] },
        },
      };
      const evalRes = evaluateRatchet(scan, gfBaseline);
      assert.equal(evalRes.ok, false, 'Grandfathered baseline allowing only a.ts MUST fail when sub/b.ts is also copied recursively');
      assert.ok(evalRes.violations.some((v) => v.includes('packages/foo/src/examples/sub/b.ts')));
    } finally {
      cpUnionFix.cleanup();
    }
  });

  it('Pass 8G (exact raw Use Strict Directive spelling + per-candidate fail-closed readdir-copy union)', () => {
    // 1. P1-8B-07: Escaped 'use\x20strict' is NOT a Use Strict Directive in JS; sloppy Annex B block fn must invalidate outer pick()
    assertCaseEnforced(
      'packages/foo/test/p8g-01-escaped-strict.test.cjs',
      String.raw`const { readFileSync: r } = require('node:fs');
function pick() { return 'package.json'; }
function run() {
  'use\x20strict';
  { function pick() { return 'packages/foo/src/bar.ts'; } }
  return r(pick(), 'utf8');
}
run();
`,
      {},
      { expectTarget: 'unresolved-read:pick()', label: 'P1-8B-07 escaped use\\x20strict remains sloppy' },
    );

    // 2. P1-8B-13: Mixed resolved ('app') + unresolved ('fixtures') readdir-copy candidates MUST NOT let 'app' mask nonexistent 'fixtures'
    const mixedCpFix = makeFixtureRepo({
      'package.json': '{"name":"root"}\n',
      'app/sub/a.ts': 'export const a = 1;\n',
      'packages/foo/src/sub/b.ts': 'export const b = 2;\n',
      'tests/copy-mixed.test.mjs': `import { cpSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
symlinkSync('packages/foo/src', 'fixtures', 'dir');
const dir = process.env.USE_APP ? 'app' : 'fixtures';
for (const name of readdirSync('app')) {
  cpSync(join(dir, name), 'copied', { recursive: true });
}
`,
    });
    try {
      const scan = scanRepository(mixedCpFix.root, { ts: HOST_TS, implDirs: ['packages', 'apps', 'app', 'scripts', 'sdks'] });
      const targets = scan.files['tests/copy-mixed.test.mjs']?.targets ?? [];
      assert.ok(targets.includes('app/sub/a.ts'), `Expected app/sub/a.ts in ${JSON.stringify(targets)}`);
      assert.ok(targets.some((t) => t.startsWith('unresolved-read:cp-dir:')), `Expected unresolved-read:cp-dir: in ${JSON.stringify(targets)}`);
      const gfBaseline = {
        schemaVersion: 1,
        repository: REPOSITORY_NAME,
        maxTotalFiles: 1,
        maxTotalLeads: 1,
        maxEstateAuditInlineFiles: 0,
        files: {
          'tests/copy-mixed.test.mjs': { count: 1, targets: ['app/sub/a.ts'] },
        },
      };
      const evalRes = evaluateRatchet(scan, gfBaseline);
      assert.equal(evalRes.ok, false, 'Mixed resolved + unresolved readdir-copy candidates must fail grandfathered baseline allowing only app/sub/a.ts');
    } finally {
      mixedCpFix.cleanup();
    }
  });
});
