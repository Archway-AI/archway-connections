#!/usr/bin/env node
/**
 * Canonical fail-closed TypeScript AST (`ts.createSourceFile`) source-grep test
 * ratchet and inventory scanner. Zero regex parsing of JS/TS code.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// --- Per-repository configuration block (edit only this block per repo) ---
const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = resolve(__dirname, '..');
export const DEFAULT_BASELINE_PATH = resolve(__dirname, 'source-grep-ratchet-baseline.json');
export const REPOSITORY_NAME = 'Archway-AI/archway-connections';
export const IMPL_DIRS = ['packages', 'apps', 'scripts', 'sdks'];
export const IMPL_ROOT_FILES = new Set(['eslint.config.js', 'eslint.config.mjs']);
export const ALLOWED_INFRA_HELPERS = new Map();
export const SKIP_PATH_PREFIXES = [];
export const ESTATE_AUDIT_INLINE_RE =
  /readFileSync\([^)]*(?:src|lib|app|apps|components|packages|scripts|modules|extensions|workers)\//;
// --- End per-repository configuration block ---

const CODE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const DTS_RE = /\.d\.[cm]?ts$/;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_DIR_RE = /(?:^|\/)(?:tests?|__tests__|e2e)\//;
const TEST_SUPPORT_DIR_RE =
  /(?:^|\/)(?:support|helpers?|test-helpers?|test-utils?|fixtures|__fixtures__|mocks|__mocks__)\//;
const PROD_SOURCE_DIR_RE = /(?:^|\/)(?:src|lib|app|components|hooks|scripts)\//;
const IMPL_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|rs)$/i;
const NON_IMPL_EXT_RE =
  /\.(?:css|json|jsonl|sql|md|mdx|yml|yaml|svg|txt|xml|csv|html|ndjson|log|png|jpg|jpeg|webp|ico|lock|wasm|toml|liquid|sh|py|snap|graphql|gql|proto|tgz|woff2|blob|sha256)$/i;
const DOTENV_BUILD_RE =
  /(?:^|\/)(?:\.env(?:\.[a-z0-9._-]+)?|\.prettierignore|\.gitignore|\.node-version|\.npmrc|BUILD_ID|LICENSE|NOTICE|Dockerfile|package\.json|vercel\.json|tsconfig(?:\.[^/]+)?\.json|turbo\.json|wrangler\.toml|pnpm-workspace\.yaml|pnpm-lock\.yaml|robots\.txt|sitemap\.xml|feed\.xml|SHA256SUMS)$/i;
const ARTIFACT_DIR_RE =
  /(?:^|\/)(?:fixtures|__fixtures__|testdata|golden|snapshots|__snapshots__|docs|sql|migrations|packs|schemas|content|deploy|examples|public|blocks|snippets|locales|\.github|\.velite|\.next|agent-pack)(?:\/|$)/i;
const FIXTURE_DIR_RE = /(?:^|\/)(?:fixtures|__fixtures__|testdata|golden|snapshots|__snapshots__)(?:\/|$)/i;
const SKIP_DIRS = new Set(
  'node_modules .next .velite .git dist out build target .turbo .astro coverage vendor playwright-report test-results bundle-reports'.split(' '),
);
const FS_READ_MEMBERS = new Set([
  'readFileSync', 'readFile', 'createReadStream', 'readSync', 'read',
  'readvSync', 'readv', 'open', 'openSync', 'openAsBlob',
  'copyFileSync', 'copyFile', 'cpSync', 'cp',
]);
const FS_CTOR_MEMBERS = new Set(['ReadStream', 'FileReadStream']);
const FS_COPY_MEMBERS = new Set(['copyFileSync', 'copyFile', 'cpSync', 'cp']);
const FS_LINK_MEMBERS = new Set(['symlinkSync', 'symlink', 'linkSync', 'link']);
const SAFE_FS_NON_READ = new Set(
  'existsSync mkdirSync mkdir mkdtempSync mkdtemp writeFileSync writeFile appendFileSync appendFile rmSync rm rmdirSync rmdir readdirSync readdir statSync stat lstatSync lstat realpathSync realpath unlinkSync unlink renameSync rename accessSync access chmodSync chmod closeSync createWriteStream constants'.split(' '),
);
const SAFE_MODULE_NON_LOADER = new Set(
  'register registerHooks builtinModules isBuiltin findPackageJSON syncBuiltinESMExports stripTypeScriptTypes enableCompileCache constants'.split(' '),
);
const SAFE_CJS_MODULE_META = new Set('exports id filename loaded parent children paths path'.split(' '));
const SAFE_PROCESS_PROPS = new Set(
  'cwd platform arch version versions argv exit exitCode stdout stderr stdin pid ppid hrtime nextTick execPath execArgv umask chdir kill on once off removeListener removeAllListeners listeners listenerCount emit memoryUsage cpuUsage threadCpuUsage resourceUsage uptime title getuid geteuid send disconnect'.split(' '),
);
const TEMP_ENV_KEYS = new Set(['TMPDIR', 'TMP', 'TEMP']);
const UNSAFE_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MOD_EXPORTS = {
  fs: {
    '*': 'fs-sync', default: 'fs-sync', promises: 'fs-prom',
    readFileSync: 'fs-reader', readFile: 'fs-reader', createReadStream: 'fs-reader',
    readSync: 'fs-reader', read: 'fs-reader', readvSync: 'fs-reader', readv: 'fs-reader',
    open: 'fs-reader', openSync: 'fs-reader', openAsBlob: 'fs-reader',
    copyFileSync: 'fs-copy-reader', copyFile: 'fs-copy-reader', cpSync: 'fs-copy-reader', cp: 'fs-copy-reader',
    ReadStream: 'fs-reader-ctor', FileReadStream: 'fs-reader-ctor',
    symlinkSync: 'fs-link', symlink: 'fs-link', linkSync: 'fs-link', link: 'fs-link',
    mkdtempSync: 'mkdtemp', mkdtemp: 'mkdtemp', readdirSync: 'readdir', readdir: 'readdir',
  },
  'fs/promises': {
    '*': 'fs-prom', default: 'fs-prom',
    readFile: 'fs-reader', open: 'fs-reader', copyFile: 'fs-copy-reader', cp: 'fs-copy-reader',
    symlink: 'fs-link', link: 'fs-link',
    mkdtemp: 'mkdtemp', readdir: 'readdir',
  },
  path: { '*': 'path-ns', default: 'path-ns', posix: 'path-ns', join: 'path-join', resolve: 'path-resolve', dirname: 'path-dirname' },
  os: { '*': 'os-ns', default: 'os-ns', tmpdir: 'os-tmpdir' },
  url: { '*': 'url-ns', default: 'url-ns', fileURLToPath: 'url-f2p' },
  module: { '*': 'module-ns', default: 'module-ns', createRequire: 'create-require' },
  process: { '*': 'process-ns', default: 'process-ns', getBuiltinModule: 'get-builtin-fn', env: 'process-env' },
  vitest: { it: 'test-runner', test: 'test-runner', describe: 'test-runner' },
  '@jest/globals': { it: 'test-runner', test: 'test-runner', describe: 'test-runner' },
};
const WS_SCAN_DIRS = ['apps', 'packages', 'modules', 'sdks', 'extensions', 'workers'];
const CEILING_KEYS = ['maxTotalFiles', 'maxTotalLeads', 'maxEstateAuditInlineFiles'];
const tsCache = new Map();

const normMod = (s) => (typeof s === 'string' ? s.replace(/^node:/, '').replace(/^path\/posix$/, 'path') : '');
const toPosix = (p) => String(p).replace(/\\/g, '/');
const isAbsStr = (s) => s.startsWith('/') || s.startsWith('\\') || /^[A-Za-z]:/.test(s);
const hasDotDot = (s) => toPosix(s).split('/').includes('..');
const isConfinedRel = (s) => typeof s === 'string' && !isAbsStr(s) && !hasDotDot(s) && !s.includes('\0');
const safeRealpath = (p) => { try { return realpathSync(p); } catch { return null; } };
const isProdSourceFile = (rel, implRootFiles = IMPL_ROOT_FILES) =>
  !TEST_DIR_RE.test(rel) && !TEST_SUPPORT_DIR_RE.test(rel)
  && (PROD_SOURCE_DIR_RE.test(rel) || implRootFiles.has(rel));

export function loadTypeScript(repoRoot = DEFAULT_ROOT) {
  const absRoot = resolve(repoRoot);
  if (tsCache.has(absRoot)) return tsCache.get(absRoot);
  const rootReal = safeRealpath(absRoot);
  if (!rootReal) {
    const err = new Error(`Fail-closed: repository root does not exist: ${absRoot}`);
    err.code = 'TYPESCRIPT_UNAVAILABLE';
    throw err;
  }
  const isPhysicallyInsideRepoNodeModules = (realPath) =>
    Boolean(realPath && realPath.startsWith(rootReal + sep) && relative(rootReal, realPath).split(sep).includes('node_modules'));
  const tryReq = (fromDir, target = 'typescript') => {
    try {
      const req = createRequire(join(fromDir, 'package.json'));
      const resolved = req.resolve(target);
      const real = safeRealpath(resolved);
      if (!isPhysicallyInsideRepoNodeModules(real)) return null;
      const m = req(real);
      return typeof m?.createSourceFile === 'function' && m.SyntaxKind ? m : null;
    } catch { return null; }
  };
  let mod = tryReq(absRoot);
  if (!mod) {
    for (const ws of WS_SCAN_DIRS) {
      const wsDir = join(absRoot, ws);
      if (!existsSync(wsDir)) continue;
      for (const e of readdirSync(wsDir, { withFileTypes: true })) {
        if (e.isDirectory() && !e.isSymbolicLink() && (mod = tryReq(join(wsDir, e.name)))) break;
      }
      if (mod) break;
    }
  }
  const pnpmDir = join(absRoot, 'node_modules', '.pnpm');
  if (!mod && existsSync(pnpmDir)) {
    const pnpmReal = safeRealpath(pnpmDir);
    if (pnpmReal && pnpmReal.startsWith(rootReal + sep)) {
      for (const e of readdirSync(pnpmDir).filter((x) => x.startsWith('typescript@')).sort().reverse()) {
        const cand = join(pnpmDir, e, 'node_modules', 'typescript', 'lib', 'typescript.js');
        if (existsSync(cand) && (mod = tryReq(absRoot, cand))) break;
      }
    }
  }
  if (mod) { tsCache.set(absRoot, mod); return mod; }
  const err = new Error(`Fail-closed: unable to load 'typescript' physically inside ${absRoot}/node_modules`);
  err.code = 'TYPESCRIPT_UNAVAILABLE';
  throw err;
}

function findPkgRoot(relPath, rootDir) {
  for (let cur = posix.dirname(relPath); cur && cur !== '.' && cur !== '/'; cur = posix.dirname(cur)) {
    if (existsSync(join(rootDir, cur, 'package.json'))) return cur;
    if (posix.dirname(cur) === cur) break;
  }
  return '';
}

function classifyPath(normPath, rootDir, implDirs = IMPL_DIRS, implRootFiles = IMPL_ROOT_FILES) {
  const clean = toPosix(normPath).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!clean || clean === '.' || clean.startsWith('..') || isAbsStr(clean)) return null;
  if (implRootFiles.has(clean)) return 'impl';
  if (TEST_FILE_RE.test(clean) || DOTENV_BUILD_RE.test(clean)) return 'artifact';
  const inImplDir = implDirs.includes(clean.split('/')[0]);
  if (NON_IMPL_EXT_RE.test(clean)) {
    return existsSync(join(rootDir, clean)) || ARTIFACT_DIR_RE.test(clean) ? 'artifact' : null;
  }
  if (ARTIFACT_DIR_RE.test(clean)) {
    if (IMPL_EXT_RE.test(clean) && inImplDir && !FIXTURE_DIR_RE.test(clean)) return 'impl';
    return existsSync(join(rootDir, clean)) ? 'artifact' : null;
  }
  return inImplDir && IMPL_EXT_RE.test(clean) ? 'impl' : null;
}

function inspectReaddirTargetDir(dirRel, testRelPath, rootDir, implDirs, implRootFiles, filterExt = null) {
  const clean = toPosix(dirRel).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!clean || clean.startsWith('..') || isAbsStr(clean)) return { kind: 'unknown' };
  const pkgRoot = findPkgRoot(testRelPath, rootDir);
  const candRels = [...new Set([
    clean,
    ...(pkgRoot ? [posix.normalize(posix.join(pkgRoot, clean))] : []),
  ])].filter((c) => c && !c.startsWith('..') && !isAbsStr(c));
  const existing = candRels.filter((c) => existsSync(join(rootDir, c)));
  if (existing.length === 0) {
    return !filterExt && ARTIFACT_DIR_RE.test(clean + '/')
      ? { kind: 'artifact-verified', target: `${clean}/*`, fromReaddir: true, readdirDirs: [clean] } : { kind: 'unknown' };
  }
  const rootReal = safeRealpath(rootDir);
  if (!rootReal) return { kind: 'unknown' };
  const implHits = [];
  let sawUnsafe = false, totalMatching = 0;
  for (const cand of existing) {
    const abs = join(rootDir, cand);
    const absReal = safeRealpath(abs);
    if (!absReal || (absReal !== rootReal && !absReal.startsWith(rootReal + sep))) { sawUnsafe = true; continue; }
    let ents;
    try { ents = readdirSync(abs, { withFileTypes: true }); } catch { sawUnsafe = true; continue; }
    const matching = filterExt ? ents.filter((e) => e.name.endsWith(filterExt)) : ents;
    totalMatching += matching.length;
    for (const e of matching) {
      if (e.isDirectory()) continue;
      const tReal = safeRealpath(join(abs, e.name));
      if (!tReal || !tReal.startsWith(rootReal + sep)) { sawUnsafe = true; continue; }
      const tRel = toPosix(tReal.slice(rootReal.length + 1));
      const cls = classifyPath(tRel, rootDir, implDirs, implRootFiles);
      if (cls === 'impl') implHits.push(tRel);
      else if (cls !== 'artifact') sawUnsafe = true;
    }
  }
  if (implHits.length > 0) {
    const uniq = [...new Set(implHits)].map((t) => ({ kind: 'str', value: t, isAbs: true, fromReaddir: true, readdirDirs: existing }));
    return uniq.length === 1 ? uniq[0] : { kind: 'branch', values: uniq, fromReaddir: true, readdirDirs: existing };
  }
  if (sawUnsafe) return { kind: 'unknown', fromReaddir: true, readdirDirs: existing };
  if (totalMatching === 0 && !ARTIFACT_DIR_RE.test(clean + '/')) return { kind: 'unknown', fromReaddir: true, readdirDirs: existing };
  return { kind: 'artifact-verified', target: `${existing[0]}/*`, fromReaddir: true, readdirDirs: existing };
}

function resolveAndClassifyStr(val, testRelPath, rootDir, implDirs, implRootFiles) {
  const raw = toPosix(val.value);
  const absRoot = toPosix(resolve(rootDir)).replace(/\/+$/, '');
  const realRoot = toPosix(safeRealpath(rootDir) || resolve(rootDir)).replace(/\/+$/, '');
  const pkgRoot = findPkgRoot(testRelPath, rootDir);
  const cands = [];
  if (val.isAbs) {
    if (isAbsStr(raw)) {
      if (raw.startsWith(absRoot + '/')) cands.push(posix.normalize(raw.slice(absRoot.length + 1)));
      else if (raw.startsWith(realRoot + '/')) cands.push(posix.normalize(raw.slice(realRoot.length + 1)));
      else return { kind: 'unresolved' };
    } else {
      cands.push(posix.normalize(raw));
      if (val.fromCwd && pkgRoot) cands.push(posix.normalize(posix.join(pkgRoot, raw)));
    }
  } else {
    cands.push(posix.normalize(raw), posix.normalize(posix.join(posix.dirname(testRelPath), raw)));
    if (pkgRoot) cands.push(posix.normalize(posix.join(pkgRoot, raw)));
  }
  const scored = [];
  for (const c of [...new Set(cands.filter((x) => !x.startsWith('..')))]) {
    const full = join(rootDir, c);
    const exists = existsSync(full);
    let target = c.replace(/^\.\//, '').replace(/\/+$/, '');
    if (exists) {
      const realFull = safeRealpath(full);
      const realPosix = realFull ? toPosix(realFull) : null;
      if (!realPosix || (realPosix !== realRoot && !realPosix.startsWith(realRoot + '/'))) return { kind: 'unresolved' };
      target = realPosix === realRoot ? '' : realPosix.slice(realRoot.length + 1);
    }
    scored.push({ target, cls: classifyPath(target, rootDir, implDirs, implRootFiles), exists });
  }
  const implHit = scored.find((s) => s.cls === 'impl' && s.exists) || scored.find((s) => s.cls === 'impl');
  if (implHit) return { kind: 'impl', target: implHit.target };
  const artHit = scored.find((s) => s.cls === 'artifact' && s.exists) || scored.find((s) => s.cls === 'artifact');
  return artHit ? { kind: 'artifact', target: artHit.target } : { kind: 'unresolved' };
}

function inspectCopyDirectory(val, testRelPath, rootDir, implDirs, implRootFiles) {
  const raw = toPosix(val.value);
  const absRoot = toPosix(resolve(rootDir)).replace(/\/+$/, '');
  const rootReal = safeRealpath(rootDir);
  if (!rootReal) return null;
  const realRootPosix = toPosix(rootReal).replace(/\/+$/, '');
  const pkgRoot = findPkgRoot(testRelPath, rootDir);
  const cands = [];
  if (val.isAbs) {
    if (isAbsStr(raw)) {
      if (raw.startsWith(absRoot + '/')) cands.push(posix.normalize(raw.slice(absRoot.length + 1)));
      else if (raw.startsWith(realRootPosix + '/')) cands.push(posix.normalize(raw.slice(realRootPosix.length + 1)));
      else return null;
    } else {
      cands.push(posix.normalize(raw));
      if (val.fromCwd && pkgRoot) cands.push(posix.normalize(posix.join(pkgRoot, raw)));
    }
  } else {
    cands.push(posix.normalize(raw), posix.normalize(posix.join(posix.dirname(testRelPath), raw)));
    if (pkgRoot) cands.push(posix.normalize(posix.join(pkgRoot, raw)));
  }
  const existingDir = cands.filter((c) => !c.startsWith('..')).map((c) => join(rootDir, c)).find((full) => {
    try { return statSync(full).isDirectory(); } catch { return false; }
  });
  if (!existingDir) return null;
  const implHits = [], visited = new Set();
  let sawUnsafe = false;
  const walkCopy = (dirPath, depth) => {
    if (depth > 16) { sawUnsafe = true; return; }
    const dReal = safeRealpath(dirPath);
    if (!dReal || (dReal !== rootReal && !dReal.startsWith(rootReal + sep))) { sawUnsafe = true; return; }
    if (visited.has(dReal)) { sawUnsafe = true; return; }
    visited.add(dReal);
    let ents;
    try { ents = readdirSync(dReal, { withFileTypes: true }); } catch { sawUnsafe = true; return; }
    for (const e of ents) {
      const eReal = safeRealpath(join(dReal, e.name));
      if (!eReal || !eReal.startsWith(rootReal + sep)) { sawUnsafe = true; continue; }
      let st;
      try { st = statSync(eReal); } catch { sawUnsafe = true; continue; }
      if (st.isDirectory()) { walkCopy(eReal, depth + 1); continue; }
      const tRel = toPosix(eReal.slice(rootReal.length + 1));
      const cls = classifyPath(tRel, rootDir, implDirs, implRootFiles);
      if (cls === 'impl') implHits.push(tRel);
      else if (cls !== 'artifact') sawUnsafe = true;
    }
  };
  walkCopy(existingDir, 0);
  if (implHits.length > 0) return { kind: 'impl-list', targets: [...new Set(implHits)] };
  if (sawUnsafe) return { kind: 'unresolved' };
  const dirRel = toPosix(relative(rootReal, safeRealpath(existingDir))).replace(/\/+$/, '');
  return { kind: 'artifact', target: `${dirRel}/*` };
}

function stripCommentsViaTs(ts, code) {
  const sc = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, code);
  const out = [];
  for (let pos = 0, tok = sc.scan(); tok !== ts.SyntaxKind.EndOfFileToken; tok = sc.scan()) {
    const s = sc.getTokenPos(), e = sc.getTextPos();
    if (s > pos) out.push(code.slice(pos, s));
    const isCmt = tok === ts.SyntaxKind.SingleLineCommentTrivia || tok === ts.SyntaxKind.MultiLineCommentTrivia;
    out.push(isCmt ? code.slice(s, e).replace(/[^\n]/g, ' ') : code.slice(s, e));
    pos = e;
  }
  return out.join('');
}

const unwrapParens = (ts, n) => { while (n && ts.isParenthesizedExpression(n)) n = n.expression; return n; };
const climbParens = (ts, n) => { while (n.parent && ts.isParenthesizedExpression(n.parent)) n = n.parent; return n; };
const hasSpread = (ts, args) => Boolean(args?.some((a) => ts.isSpreadElement(a)));
const getStaticStr = (ts, n) => {
  n = unwrapParens(ts, n);
  return n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null;
};
const getAccess = (ts, n) => {
  if (ts.isPropertyAccessExpression(n)) return { obj: n.expression, key: n.name.text, opt: Boolean(n.questionDotToken) };
  if (ts.isElementAccessExpression(n)) {
    return { obj: n.expression, key: getStaticStr(ts, n.argumentExpression), opt: Boolean(n.questionDotToken), arg: n.argumentExpression };
  }
  return null;
};
const isAssignOp = (ts, k) => k >= ts.SyntaxKind.FirstAssignment && k <= ts.SyntaxKind.LastAssignment;
const isIncDec = (ts, k) => k === ts.SyntaxKind.PlusPlusToken || k === ts.SyntaxKind.MinusMinusToken;
const hasExportMod = (ts, n) => Boolean(n?.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
const hasDefaultMod = (ts, n) => Boolean(n?.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));
const snippetOf = (node, sf) => node.getText(sf).replace(/\s+/g, ' ').trim().slice(0, 80);

function isInWriteContext(ts, node) {
  let cur = node;
  while (cur && cur.parent) {
    const p = cur.parent;
    if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isTypeAssertionExpression(p)
      || ts.isNonNullExpression(p) || ts.isSatisfiesExpression(p) || ts.isArrayLiteralExpression(p)
      || ts.isObjectLiteralExpression(p) || ts.isSpreadElement(p) || ts.isSpreadAssignment(p)
      || ts.isShorthandPropertyAssignment(p)) {
      cur = p; continue;
    }
    if (ts.isPropertyAssignment(p) && p.initializer === cur) { cur = p; continue; }
    if (ts.isBinaryExpression(p) && isAssignOp(ts, p.operatorToken.kind) && p.left === cur) return true;
    if ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && isIncDec(ts, p.operator) && p.operand === cur) return true;
    if (ts.isDeleteExpression(p) && p.expression === cur) return true;
    if ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === cur) return true;
    return false;
  }
  return false;
}

function resolveRelImport(spec, fromRel, rootDir) {
  if (!spec || (!spec.startsWith('./') && !spec.startsWith('../'))) return null;
  const base = posix.normalize(posix.join(posix.dirname(fromRel), spec));
  const stem = base.replace(/\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/, '');
  const cands = [
    base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, `${stem}.mjs`,
    `${stem}.js`, `${stem}.cjs`, `${base}/index.ts`, `${base}/index.mts`, `${base}/index.mjs`, `${base}/index.js`,
  ];
  for (const t of cands) {
    if (t.startsWith('..') || t.includes('node_modules/') || t.split('/').some((seg) => SKIP_DIRS.has(seg))) continue;
    const full = join(rootDir, t);
    if (existsSync(full) && CODE_RE.test(t) && !DTS_RE.test(t)) {
      try { if (lstatSync(full).isFile()) return t; } catch { /* ignore */ }
    }
  }
  return null;
}

function isRuntimeIdRef(ts, id) {
  const p = id.parent;
  if (!p || ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isImportEqualsDeclaration(p)) return false;
  if (ts.isExportSpecifier(p) && p.propertyName && p.name === id) return false;
  if ((ts.isPropertyAccessExpression(p) || ts.isPropertyAssignment(p)) && p.name === id) return false;
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p)
    || ts.isClassDeclaration(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isBindingElement(p))
    && p.name === id) return false;
  if ((ts.isBindingElement(p) && p.propertyName === id)
    || ((ts.isLabeledStatement(p) || ts.isBreakStatement(p) || ts.isContinueStatement(p)) && p.label === id)) return false;
  for (let a = p; a; a = a.parent) {
    if (ts.isTypeNode(a) || ts.isInterfaceDeclaration(a) || ts.isTypeAliasDeclaration(a) || ts.isTypeParameterDeclaration(a)) return false;
  }
  return true;
}

function collectBindingIds(ts, nameNode, out) {
  if (ts.isIdentifier(nameNode)) { out.push({ name: nameNode.text, decl: nameNode.parent }); return; }
  if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) if (ts.isBindingElement(el)) collectBindingIds(ts, el.name, out);
  }
}

function collectLhsIds(ts, node, out) {
  const n = unwrapParens(ts, node);
  if (!n) return;
  if (ts.isIdentifier(n)) { out.push(n); return; }
  if (ts.isAsExpression(n) || ts.isTypeAssertionExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n)) {
    collectLhsIds(ts, n.expression, out); return;
  }
  if (ts.isArrayLiteralExpression(n)) {
    for (const el of n.elements) {
      const inner = ts.isSpreadElement(el) ? el.expression
        : ts.isBinaryExpression(el) && el.operatorToken.kind === ts.SyntaxKind.EqualsToken ? el.left : el;
      collectLhsIds(ts, inner, out);
    }
  } else if (ts.isObjectLiteralExpression(n)) {
    for (const prop of n.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) out.push(prop.name);
      else if (ts.isSpreadAssignment(prop)) collectLhsIds(ts, prop.expression, out);
      else if (ts.isPropertyAssignment(prop)) {
        const init = prop.initializer;
        const tgt = ts.isBinaryExpression(init) && init.operatorToken.kind === ts.SyntaxKind.EqualsToken ? init.left : init;
        collectLhsIds(ts, tgt, out);
      }
    }
  }
}

function hasUseStrictPrologue(ts, stmts, sf) {
  for (const st of stmts) {
    if (ts.isExpressionStatement(st) && ts.isStringLiteral(st.expression)) {
      const raw = st.expression.getText(sf);
      if (raw === "'use strict'" || raw === '"use strict"') return true;
    } else break;
  }
  return false;
}

function isStrictModeSourceFile(ts, sf, relPath) {
  if (/\.(?:mjs|mts|ts|tsx)$/i.test(relPath)) return true;
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) || ts.isExportDeclaration(st) || ts.isExportAssignment(st)) return true;
  }
  if (hasUseStrictPrologue(ts, sf.statements, sf)) return true;
  let hasImportMeta = false;
  const scanMeta = (n) => {
    if (hasImportMeta) return;
    if (ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword) { hasImportMeta = true; return; }
    ts.forEachChild(n, scanMeta);
  };
  scanMeta(sf);
  return hasImportMeta;
}

function isEffectiveStrictAt(ts, node, fileIsStrict, sf) {
  if (fileIsStrict) return true;
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (ts.isClassDeclaration(cur) || ts.isClassExpression(cur)) return true;
    if (ts.isFunctionLike(cur) && cur.body && ts.isBlock(cur.body) && hasUseStrictPrologue(ts, cur.body.statements, sf)) {
      return true;
    }
  }
  return false;
}

// Unified lexical scope index with true JS hoisting (`var` & `function`), shared `CaseBlock`, and strict vs sloppy block-function rules
function buildScopeIndex(ts, sf, relPath = '') {
  const scopeByNode = new Map();
  const ambiguousDecls = new Set();
  const sloppyBlockFnTargets = [];
  const isStrict = isStrictModeSourceFile(ts, sf, relPath);
  const isVarScopeNode = (n) => ts.isSourceFile(n) || ts.isFunctionLike(n) || ts.isClassStaticBlockDeclaration(n);
  const isScopeNode = (n) => isVarScopeNode(n) || ts.isBlock(n) || ts.isCaseBlock(n)
    || ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isCatchClause(n);
  const makeScope = (node, parent) => {
    const sc = { node, parent, isVarScope: isVarScopeNode(node), bindings: new Map() };
    scopeByNode.set(node, sc);
    return sc;
  };
  const nearestVarScope = (sc) => { let c = sc; while (c && !c.isVarScope) c = c.parent; return c; };
  const addBinding = (sc, name, entry) => {
    const arr = sc.bindings.get(name) || [];
    if (!arr.some((x) => x.decl === entry.decl)) arr.push(entry);
    sc.bindings.set(name, arr);
  };
  const rootScope = makeScope(sf, null);

  const walk = (node, curScope) => {
    let sc = curScope;
    if (node !== sf && isScopeNode(node)) {
      sc = makeScope(node, curScope);
      if (ts.isFunctionLike(node)) {
        if (ts.isFunctionExpression(node) && node.name) addBinding(sc, node.name.text, { kind: 'fn', decl: node });
        node.parameters.forEach((pr, i) => {
          const ids = []; collectBindingIds(ts, pr.name, ids);
          ids.forEach(({ name, decl }) => addBinding(sc, name, { kind: 'param', decl, paramIdx: i, fn: node }));
        });
      } else if (ts.isCatchClause(node) && node.variableDeclaration) {
        const ids = []; collectBindingIds(ts, node.variableDeclaration.name, ids);
        ids.forEach(({ name, decl }) => addBinding(sc, name, { kind: 'catch', decl }));
      }
    }
    if (ts.isImportDeclaration(node) && node.importClause && !node.importClause.isTypeOnly) {
      const cl = node.importClause;
      if (cl.name) addBinding(rootScope, cl.name.text, { kind: 'import', decl: cl });
      if (cl.namedBindings) {
        if (ts.isNamespaceImport(cl.namedBindings)) addBinding(rootScope, cl.namedBindings.name.text, { kind: 'import', decl: cl.namedBindings });
        else for (const el of cl.namedBindings.elements) if (!el.isTypeOnly) addBinding(rootScope, el.name.text, { kind: 'import', decl: el });
      }
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly) {
      addBinding(rootScope, node.name.text, { kind: 'import', decl: node });
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      const parent = node.parent;
      const isDirectFnBody = ts.isBlock(parent) && ts.isFunctionLike(parent.parent);
      const targetSc = (ts.isSourceFile(parent) || isDirectFnBody) ? nearestVarScope(curScope) : curScope;
      addBinding(targetSc, node.name.text, { kind: 'fn', decl: node });
      if (!isEffectiveStrictAt(ts, node, isStrict, sf) && targetSc === curScope && curScope !== nearestVarScope(curScope)) {
        sloppyBlockFnTargets.push({ varSc: nearestVarScope(curScope), name: node.name.text, decl: node });
      }
    } else if (ts.isVariableDeclarationList(node)) {
      const isLex = Boolean(node.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let));
      const inForOfIn = (ts.isForOfStatement(node.parent) || ts.isForInStatement(node.parent)) && node.parent.initializer === node;
      const targetSc = isLex ? curScope : nearestVarScope(curScope);
      for (const d of node.declarations) {
        const ids = []; collectBindingIds(ts, d.name, ids);
        for (const { name, decl } of ids) {
          const kind = inForOfIn && isLex ? 'for-of' : 'var';
          addBinding(targetSc, name, { kind, decl, list: node, stmt: inForOfIn ? node.parent : undefined });
          if (inForOfIn && !isLex) ambiguousDecls.add(decl);
        }
      }
    }
    ts.forEachChild(node, (child) => walk(child, sc));
  };
  walk(sf, rootScope);

  for (const sc of scopeByNode.values()) {
    for (const entries of sc.bindings.values()) {
      if (entries.length > 1) entries.forEach((e) => ambiguousDecls.add(e.decl));
    }
  }
  for (const { varSc, name, decl } of sloppyBlockFnTargets) {
    const outerEntries = varSc?.bindings.get(name);
    if (outerEntries && outerEntries.length > 0) {
      outerEntries.forEach((e) => ambiguousDecls.add(e.decl));
    } else if (varSc) {
      addBinding(varSc, name, { kind: 'var', decl });
      ambiguousDecls.add(decl);
    }
  }
  const resolveId = (id) => {
    let sc = null;
    for (let cur = id.parent; cur; cur = cur.parent) {
      if (scopeByNode.has(cur)) { sc = scopeByNode.get(cur); break; }
    }
    for (; sc; sc = sc.parent) {
      const entries = sc.bindings.get(id.text);
      if (entries && entries.length > 0) return entries[0];
    }
    return null;
  };
  return { rootScope, scopeByNode, ambiguousDecls, resolveId };
}

function evalStaticConcat(ts, n, scopeIndex, mutatedDecls, depth = 0) {
  if (!n || depth > 6) return null;
  n = unwrapParens(ts, n);
  const s = getStaticStr(ts, n);
  if (s !== null) return s;
  if (ts.isTemplateExpression(n)) {
    let out = n.head.text;
    for (const sp of n.templateSpans) {
      const sv = evalStaticConcat(ts, sp.expression, scopeIndex, mutatedDecls, depth + 1);
      if (sv === null) return null;
      out += sv + sp.literal.text;
    }
    return out;
  }
  if (ts.isIdentifier(n)) {
    const lex = scopeIndex.resolveId(n);
    if (lex?.kind === 'var' && ts.isVariableDeclaration(lex.decl) && ts.isIdentifier(lex.decl.name)
      && !scopeIndex.ambiguousDecls.has(lex.decl) && (!mutatedDecls || !mutatedDecls.has(lex.decl)) && lex.decl.initializer) {
      return evalStaticConcat(ts, lex.decl.initializer, scopeIndex, mutatedDecls, depth + 1);
    }
    return null;
  }
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const l = evalStaticConcat(ts, n.left, scopeIndex, mutatedDecls, depth + 1);
    const r = evalStaticConcat(ts, n.right, scopeIndex, mutatedDecls, depth + 1);
    return l !== null && r !== null ? l + r : null;
  }
  return null;
}

function parseSourceFile(ts, relPath, raw) {
  const ext = relPath.slice(relPath.lastIndexOf('.')).toLowerCase();
  const kind = ext === '.tsx' ? ts.ScriptKind.TSX : ext === '.jsx' ? ts.ScriptKind.JSX
    : ext.endsWith('ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  return ts.createSourceFile(relPath, raw, ts.ScriptTarget.Latest, true, kind);
}

function collectRelativeSpecifiers(ts, sf, scopeIndex) {
  const specs = new Set();
  const walk = (n) => {
    if (ts.isImportDeclaration(n) && !n.importClause?.isTypeOnly && ts.isStringLiteral(n.moduleSpecifier)) {
      specs.add(n.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(n) && !n.isTypeOnly && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      specs.add(n.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(n) && !n.isTypeOnly && ts.isExternalModuleReference(n.moduleReference)) {
      const s = evalStaticConcat(ts, n.moduleReference.expression, scopeIndex, null);
      if (s) specs.add(s);
    } else if (ts.isCallExpression(n) && n.arguments.length >= 1) {
      const s = evalStaticConcat(ts, n.arguments[0], scopeIndex, null);
      if (s && (s.startsWith('./') || s.startsWith('../'))) specs.add(s);
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return [...specs].filter((s) => s.startsWith('./') || s.startsWith('../'));
}

function analyzeFile(ts, relPath, raw, rootDir, taintedHelpers, opts, cached = null) {
  const sf = cached?.sf || parseSourceFile(ts, relPath, raw);
  const scopeIndex = cached?.scopeIndex || buildScopeIndex(ts, sf, relPath);
  const fileDir = posix.dirname(relPath);
  const inEstateAuditInline = ESTATE_AUDIT_INLINE_RE.test(stripCommentsViaTs(ts, raw));

  const declKind = new Map(), enforced = new Map(), legitLeads = [], exportedReaderNames = new Set();
  const unresCounts = new Map(), seenUnresSite = new Set();
  let exportsAllReaders = false, fileUsesLinks = false, fileMutatesTempEnv = false;
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const recordEnforced = (target, node, cls, sitePrefix = '') => {
    if (cls === 'unresolved-read') {
      const siteKey = `${sitePrefix}->${node.pos}:${node.end}:${target}`;
      if (seenUnresSite.has(siteKey)) return;
      seenUnresSite.add(siteKey);
      const count = (unresCounts.get(target) || 0) + 1;
      unresCounts.set(target, count);
      const key = count === 1 ? target : `${target}#${count}`;
      enforced.set(key, { line: lineOf(node), cls });
    } else if (!enforced.has(target)) {
      enforced.set(target, { line: lineOf(node), cls });
    }
  };

  const resolveKind = (id) => {
    const lex = scopeIndex.resolveId(id);
    if (lex) return declKind.get(lex.decl) || null;
    if (id.text === 'require') return 'require-fn';
    if (id.text === 'process') return 'process-ns';
    if (id.text === 'module') return 'cjs-module-ns';
    return null;
  };
  const isGlobalIdent = (node, name) => {
    const n = unwrapParens(ts, node);
    return ts.isIdentifier(n) && n.text === name && !scopeIndex.resolveId(n);
  };
  const lookupModExport = (spec, imp) => {
    const table = MOD_EXPORTS[normMod(spec)];
    if (table) return table[imp] || null;
    const rel = resolveRelImport(spec, relPath, rootDir);
    if (rel && taintedHelpers.has(rel)) {
      const info = taintedHelpers.get(rel);
      if (imp === '*') return { helperNs: info };
      if (info === '*') return 'helper-reader';
      if (info instanceof Map) {
        if (!info.has(imp)) return null;
        const specInfo = info.get(imp);
        return specInfo === 'strict' ? 'helper-reader' : { prodReaderParams: specInfo };
      }
      if (info.has(imp)) return 'helper-reader';
    }
    return null;
  };
  const isHelperReaderKind = (k) => k === 'helper-reader' || Boolean(typeof k === 'object' && k?.prodReaderParams);
  const isFsLikeNs = (k) => k === 'fs-sync' || k === 'fs-prom' || Boolean(typeof k === 'object' && k?.helperNs);
  const isLoaderKind = (k) =>
    k === 'module-ns' || k === 'create-require' || k === 'custom-require'
    || k === 'require-fn' || k === 'get-builtin-fn' || k === 'cjs-module-ns';
  const recordReexport = (name, k, node) => {
    if (k !== 'fs-reader' && k !== 'fs-copy-reader' && k !== 'fs-reader-ctor' && !isHelperReaderKind(k) && !isFsLikeNs(k) && !isLoaderKind(k)) return;
    recordEnforced(`unresolved-read:fs-reexport:${name}`, node, 'unresolved-read');
    if (k === 'fs-reader' || k === 'fs-copy-reader' || k === 'fs-reader-ctor' || isHelperReaderKind(k)) exportedReaderNames.add(name);
    else exportsAllReaders = true;
  };

  // Phase A: static ESM imports, TS `import x = require(...)`, & re-exports
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause && !stmt.importClause.isTypeOnly && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text, cl = stmt.importClause;
      if (cl.name) { const k = lookupModExport(spec, 'default'); if (k) declKind.set(cl, k); }
      if (cl.namedBindings) {
        if (ts.isNamespaceImport(cl.namedBindings)) {
          const k = lookupModExport(spec, '*');
          if (k) declKind.set(cl.namedBindings, k);
        } else {
          for (const el of cl.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            const k = lookupModExport(spec, el.propertyName ? el.propertyName.text : el.name.text);
            if (k) declKind.set(el, k);
          }
        }
      }
    } else if (ts.isImportEqualsDeclaration(stmt) && !stmt.isTypeOnly && ts.isExternalModuleReference(stmt.moduleReference)) {
      const spec = evalStaticConcat(ts, stmt.moduleReference.expression, scopeIndex, null);
      if (spec === null) {
        recordEnforced('unresolved-read:dynamic-module-load', stmt, 'unresolved-read');
      } else {
        const k = lookupModExport(spec, '*');
        if (k) {
          declKind.set(stmt, k);
          if (hasExportMod(ts, stmt)) recordReexport(stmt.name.text, k, stmt);
        }
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text, nm = normMod(spec), isFs = nm === 'fs' || nm === 'fs/promises';
      const rel = isFs ? null : resolveRelImport(spec, relPath, rootDir);
      const hInfo = rel && taintedHelpers.has(rel) ? taintedHelpers.get(rel) : null;
      if (!isFs && !hInfo) continue;
      if (!stmt.exportClause || ts.isNamespaceExport(stmt.exportClause)) {
        recordEnforced(`unresolved-read:${isFs ? 'fs' : 'helper'}-reexport:${isFs ? '*' : rel}`, stmt, 'unresolved-read');
        exportsAllReaders = true;
      } else {
        for (const el of stmt.exportClause.elements) {
          if (el.isTypeOnly) continue;
          const orig = el.propertyName ? el.propertyName.text : el.name.text;
          const tainted = isFs
            ? (FS_READ_MEMBERS.has(orig) || FS_CTOR_MEMBERS.has(orig) || orig === 'promises' || orig === 'default')
            : (hInfo === '*' || hInfo.has(orig));
          if (tainted) {
            recordEnforced(`unresolved-read:${isFs ? 'fs' : 'helper'}-reexport:${el.name.text}`, el, 'unresolved-read');
            exportedReaderNames.add(el.name.text);
          }
        }
      }
    }
  }

  // Phase B: Whole-AST mutability & local function discovery
  const mutatedDecls = new Set(scopeIndex.ambiguousDecls);
  const nonSimpleMutDecls = new Set(scopeIndex.ambiguousDecls);
  const letNoInitDecls = new Set(), letSimpleAssigns = new Map(), staticArrayDecls = new Map();
  const escapedArrayDecls = new Set(), urlVarDecls = new Set(), escapedUrlDecls = new Set();
  const localFns = new Map(), escapedLocalFns = new Set(), localFnCallSites = new Map();
  const markMut = (id, simpleRhs = null) => {
    const lex = scopeIndex.resolveId(id);
    if (!lex) return;
    mutatedDecls.add(lex.decl);
    if (simpleRhs) {
      const list = letSimpleAssigns.get(lex.decl) || [];
      list.push(simpleRhs);
      letSimpleAssigns.set(lex.decl, list);
    } else nonSimpleMutDecls.add(lex.decl);
  };
  const markAllLhs = (expr) => { const ids = []; collectLhsIds(ts, expr, ids); ids.forEach((id) => markMut(id)); };

  const walkCollect = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const name = node.name.text, list = node.parent;
      const isConst = ts.isVariableDeclarationList(list) && Boolean(list.flags & ts.NodeFlags.Const);
      const isLet = ts.isVariableDeclarationList(list) && Boolean(list.flags & ts.NodeFlags.Let);
      if (isLet && !node.initializer) letNoInitDecls.add(node);
      if (node.initializer) {
        let init = unwrapParens(ts, node.initializer);
        if (ts.isNewExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'URL') {
          urlVarDecls.add(node);
          if (hasExportMod(ts, list.parent)) escapedUrlDecls.add(node);
        }
        if (isConst) {
          if (ts.isAsExpression(init) && ts.isTypeReferenceNode(init.type) && ts.isIdentifier(init.type.typeName)
            && init.type.typeName.text === 'const') init = unwrapParens(ts, init.expression);
          if (ts.isArrayLiteralExpression(init)) {
            if (hasExportMod(ts, list.parent)) escapedArrayDecls.add(node);
            else staticArrayDecls.set(node, init);
          }
        }
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          localFns.set(node, { node: init, decl: node, name, isExported: hasExportMod(ts, list.parent) });
        }
      }
    } else if (ts.isFunctionDeclaration(node)) {
      const isDef = hasDefaultMod(ts, node);
      if (node.name || isDef) {
        localFns.set(node, {
          node, decl: node, name: node.name ? node.name.text : 'default',
          isExported: hasExportMod(ts, node), isDefault: isDef,
        });
      }
    } else if (ts.isExportAssignment(node) && !node.isExportEquals) {
      const expr = unwrapParens(ts, node.expression);
      if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
        localFns.set(node, { node: expr, decl: node, name: 'default', isExported: true, isDefault: true });
      }
    } else if (ts.isBinaryExpression(node) && isAssignOp(ts, node.operatorToken.kind)) {
      const lhs = unwrapParens(ts, node.left);
      if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(lhs)) markMut(lhs, node.right);
      else markAllLhs(node.left);
    } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && isIncDec(ts, node.operator)) {
      markAllLhs(node.operand);
    } else if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) {
      markAllLhs(node.initializer);
    }
    ts.forEachChild(node, walkCollect);
  };
  walkCollect(sf);

  // Phase C: Dynamic require/import + first-class loaders/process/module + fixpoint alias propagation + total reference audit
  const staticConcat = (n, d = 0) => evalStaticConcat(ts, n, scopeIndex, mutatedDecls, d);
  const getStaticAccessKey = (acc) => (acc.key !== null ? acc.key : acc.arg ? staticConcat(acc.arg) : null);
  const isProcessNsExpr = (node) => { const n = unwrapParens(ts, node); return ts.isIdentifier(n) && resolveKind(n) === 'process-ns'; };
  const isCjsModNsExpr = (node) => { const n = unwrapParens(ts, node); return ts.isIdentifier(n) && resolveKind(n) === 'cjs-module-ns'; };
  const isCreateRequireExpr = (node) => {
    const n = unwrapParens(ts, node);
    if (ts.isIdentifier(n)) return resolveKind(n) === 'create-require';
    const acc = getAccess(ts, n);
    if (!acc || getStaticAccessKey(acc) !== 'createRequire') return false;
    const obj = unwrapParens(ts, acc.obj);
    return (ts.isIdentifier(obj) && resolveKind(obj) === 'module-ns') || getModuleNsKind(obj) === 'module-ns';
  };
  const isGetBuiltinExpr = (node) => {
    const n = unwrapParens(ts, node);
    if (ts.isIdentifier(n)) return resolveKind(n) === 'get-builtin-fn';
    const acc = getAccess(ts, n);
    return Boolean(acc && getStaticAccessKey(acc) === 'getBuiltinModule' && isProcessNsExpr(acc.obj));
  };
  const isCjsModRequireExpr = (node) => {
    const acc = getAccess(ts, unwrapParens(ts, node));
    return Boolean(acc && getStaticAccessKey(acc) === 'require' && isCjsModNsExpr(acc.obj));
  };
  const inspectDynModLoad = (node) => {
    let n = unwrapParens(ts, node);
    if (ts.isAwaitExpression(n)) n = unwrapParens(ts, n.expression);
    if (!ts.isCallExpression(n)) return { kind: 'none' };
    const c = unwrapParens(ts, n.expression);
    const isLoad = c.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(c) && (resolveKind(c) === 'require-fn' || resolveKind(c) === 'custom-require'))
      || (ts.isCallExpression(c) && isCreateRequireExpr(c.expression))
      || isGetBuiltinExpr(c)
      || isCjsModRequireExpr(c);
    if (!isLoad) return { kind: 'none' };
    if (n.arguments.length < 1 || hasSpread(ts, n.arguments)) return { kind: 'unresolved', call: n };
    const spec = staticConcat(n.arguments[0]);
    return spec !== null ? { kind: 'resolved', spec, call: n } : { kind: 'unresolved', call: n };
  };
  const getModuleNsKind = (node) => {
    const n = unwrapParens(ts, node);
    if (ts.isIdentifier(n)) return resolveKind(n) === 'module-ns' ? 'module-ns' : null;
    const load = inspectDynModLoad(n);
    return load.kind === 'resolved' && normMod(load.spec) === 'module' ? 'module-ns' : null;
  };
  const getNsKind = (node) => {
    const n = unwrapParens(ts, node);
    if (ts.isIdentifier(n)) { const k = resolveKind(n); return isFsLikeNs(k) ? k : null; }
    const load = inspectDynModLoad(n);
    if (load.kind === 'resolved') { const k = lookupModExport(load.spec, '*'); return isFsLikeNs(k) ? k : null; }
    const acc = getAccess(ts, n);
    return acc && getStaticAccessKey(acc) === 'promises' && getNsKind(acc.obj) === 'fs-sync' ? 'fs-prom' : null;
  };

  const trackedAliasDecls = new Set(), trackedDestructDecls = new Set();
  for (let changed = true; changed;) {
    changed = false;
    const visitAliases = (node) => {
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isVariableDeclarationList(node.parent)
        && (node.parent.flags & ts.NodeFlags.Const)) {
        const rhs = unwrapParens(ts, node.initializer);
        const isExp = hasExportMod(ts, node.parent.parent);
        const dynLoad = inspectDynModLoad(rhs);
        const dynSpec = dynLoad.kind === 'resolved' ? dynLoad.spec : null;
        if (ts.isIdentifier(node.name) && !mutatedDecls.has(node) && !declKind.has(node)) {
          let k = dynSpec ? lookupModExport(dynSpec, '*') : null;
          if (!k && ts.isCallExpression(rhs) && isCreateRequireExpr(rhs.expression)) k = 'custom-require';
          if (!k && isCreateRequireExpr(rhs)) k = 'create-require';
          if (!k && isGetBuiltinExpr(rhs)) k = 'get-builtin-fn';
          if (!k && isCjsModRequireExpr(rhs)) k = 'custom-require';
          if (!k) {
            const acc = getAccess(ts, rhs);
            if (acc && getStaticAccessKey(acc) === 'env' && isProcessNsExpr(acc.obj)) k = 'process-env';
          }
          if (!k && ts.isIdentifier(rhs)) {
            const rk = resolveKind(rhs);
            k = rk === 'require-fn' ? 'custom-require' : rk;
          }
          if (!k) k = getNsKind(rhs) || getModuleNsKind(rhs);
          if (!k) {
            const acc = getAccess(ts, rhs), ak = acc ? getStaticAccessKey(acc) : null, bk = acc ? getNsKind(acc.obj) : null;
            if ((bk === 'fs-sync' || bk === 'fs-prom') && ak && FS_COPY_MEMBERS.has(ak)) k = 'fs-copy-reader';
            else if ((bk === 'fs-sync' || bk === 'fs-prom') && ak && FS_READ_MEMBERS.has(ak)) k = 'fs-reader';
            else if (bk === 'fs-sync' && ak && FS_CTOR_MEMBERS.has(ak)) k = 'fs-reader-ctor';
            else if ((bk === 'fs-sync' || bk === 'fs-prom') && ak && FS_LINK_MEMBERS.has(ak)) k = 'fs-link';
            else if (typeof bk === 'object' && bk?.helperNs && ak) {
              const hi = bk.helperNs;
              if (hi === '*') k = 'helper-reader';
              else if (hi instanceof Map && hi.has(ak)) k = hi.get(ak) === 'strict' ? 'helper-reader' : { prodReaderParams: hi.get(ak) };
              else if (hi instanceof Set && hi.has(ak)) k = 'helper-reader';
            }
          }
          if (k) {
            declKind.set(node, k); trackedAliasDecls.add(node); changed = true;
            if (isExp) recordReexport(node.name.text, k, node);
          }
        } else if (ts.isObjectBindingPattern(node.name) && !trackedDestructDecls.has(node)) {
          const bk = getNsKind(rhs) || getModuleNsKind(rhs);
          const isProc = isProcessNsExpr(rhs) || (dynSpec !== null && normMod(dynSpec) === 'process');
          const isCjsMod = isCjsModNsExpr(rhs);
          if (bk || isProc || isCjsMod || (dynSpec && MOD_EXPORTS[normMod(dynSpec)])) {
            trackedDestructDecls.add(node);
            for (const el of node.name.elements) {
              const isComputedProp = Boolean(el.propertyName && ts.isComputedPropertyName(el.propertyName));
              const orig = !el.dotDotDotToken && ts.isIdentifier(el.name)
                ? (el.propertyName
                  ? (ts.isIdentifier(el.propertyName) ? el.propertyName.text
                    : isComputedProp ? staticConcat(el.propertyName.expression)
                      : getStaticStr(ts, el.propertyName))
                  : el.name.text)
                : null;
              if (!orig || mutatedDecls.has(el)) {
                if (bk || isCjsMod) recordEnforced('unresolved-read:fs-namespace-escape:destruct', el, 'unresolved-read');
                if (isProc) {
                  fileMutatesTempEnv = true;
                  recordEnforced('unresolved-read:loader-escape:process', el, 'unresolved-read');
                }
                continue;
              }
              let k = null;
              if (isProc) {
                if (orig === 'getBuiltinModule') k = 'get-builtin-fn';
                else if (orig === 'env') k = 'process-env';
                else if (isComputedProp || !SAFE_PROCESS_PROPS.has(orig)) {
                  fileMutatesTempEnv = true;
                  recordEnforced(`unresolved-read:loader-escape:process.${orig}`, el, 'unresolved-read');
                }
              } else if (isCjsMod) {
                if (orig === 'require') k = 'custom-require';
                else if (!SAFE_CJS_MODULE_META.has(orig)) recordEnforced(`unresolved-read:loader-escape:module.${orig}`, el, 'unresolved-read');
              } else if (!bk) {
                k = lookupModExport(dynSpec, orig);
              } else if (bk === 'module-ns') {
                k = MOD_EXPORTS.module[orig] || null;
                if (!k && !SAFE_MODULE_NON_LOADER.has(orig)) recordEnforced(`unresolved-read:loader-escape:module.${orig}`, el, 'unresolved-read');
              } else if (typeof bk === 'object' && bk.helperNs) {
                const hi = bk.helperNs;
                if (hi === '*') k = 'helper-reader';
                else if (hi instanceof Map && hi.has(orig)) k = hi.get(orig) === 'strict' ? 'helper-reader' : { prodReaderParams: hi.get(orig) };
                else if (hi instanceof Set && hi.has(orig)) k = 'helper-reader';
              } else {
                k = MOD_EXPORTS[bk === 'fs-prom' ? 'fs/promises' : 'fs'][orig] || null;
                if (!k && !SAFE_FS_NON_READ.has(orig)) recordEnforced(`unresolved-read:fs-namespace-escape:${orig}`, el, 'unresolved-read');
              }
              if (k) { declKind.set(el, k); changed = true; }
              if (isExp && k) recordReexport(el.name.text, k, el);
            }
          }
        }
      }
      ts.forEachChild(node, visitAliases);
    };
    visitAliases(sf);
  }

  const isTrackedAliasInit = (cur) => ts.isVariableDeclaration(cur.parent) && cur.parent.initializer === cur && trackedAliasDecls.has(cur.parent);
  const isTrackedDestructInit = (cur) => ts.isVariableDeclaration(cur.parent) && cur.parent.initializer === cur && trackedDestructDecls.has(cur.parent);

  const fsReadCalls = [], copyReadCalls = new Set(), helperCalls = [];
  const auditReaderUse = (node, mode, label, prodParams = null) => {
    const cur = climbParens(ts, node), p = cur.parent;
    if (mode === 'ctor') {
      if ((ts.isNewExpression(p) || ts.isCallExpression(p)) && p.expression === cur) fsReadCalls.push(p);
      else if (!isTrackedAliasInit(cur)) recordEnforced(`unresolved-read:fs-reader-escape:${label}`, node, 'unresolved-read');
      return;
    }
    if (ts.isCallExpression(p) && p.expression === cur) {
      if (mode === 'helper') helperCalls.push({ call: p, label, prodParams });
      else {
        fsReadCalls.push(p);
        if (mode === 'copy') copyReadCalls.add(p);
      }
    } else if (!isTrackedAliasInit(cur)) {
      recordEnforced(`unresolved-read:${mode === 'helper' ? 'helper' : 'fs-reader'}-escape:${label}`, node, 'unresolved-read');
    }
  };
  const auditProcessEnvUse = (node) => {
    const cur = climbParens(ts, node), p = cur.parent;
    if (isTrackedAliasInit(cur) || ts.isSpreadAssignment(p)) return;
    if (ts.isVariableDeclaration(p) && p.initializer === cur && ts.isObjectBindingPattern(p.name)) return;
    if (isInWriteContext(ts, cur)) { fileMutatesTempEnv = true; return; }
    const acc = getAccess(ts, p);
    if (acc && acc.obj === cur) {
      const ak = getStaticAccessKey(acc);
      if (isInWriteContext(ts, p) && (ak === null || TEMP_ENV_KEYS.has(ak))) fileMutatesTempEnv = true;
      return;
    }
    if (ts.isCallExpression(p)) {
      const ca = getAccess(ts, unwrapParens(ts, p.expression));
      const safeObjRead = ca && isGlobalIdent(ca.obj, 'Object')
        && (['keys', 'values', 'entries'].includes(ca.key) || (ca.key === 'assign' && p.arguments[0] !== cur));
      if (safeObjRead) return;
    }
    fileMutatesTempEnv = true;
  };
  const auditProcessNsUse = (node, label) => {
    const cur = climbParens(ts, node), p = cur.parent;
    if (isTrackedAliasInit(cur) || isTrackedDestructInit(cur)) return;
    const acc = getAccess(ts, p);
    if (acc && acc.obj === cur) {
      const ak = getStaticAccessKey(acc);
      if (ak === 'env') { auditProcessEnvUse(p); return; }
      if (ak === 'getBuiltinModule') { auditLoaderUse(p, 'get-builtin-fn', `${label}.getBuiltinModule`); return; }
      if (ak !== null && SAFE_PROCESS_PROPS.has(ak)) return;
      fileMutatesTempEnv = true;
      recordEnforced(`unresolved-read:loader-escape:${label}${ak ? '.' + ak : '[*]'}`, p, 'unresolved-read');
      return;
    }
    if (ts.isCallExpression(p) && p.arguments[0] === cur) {
      const ca = getAccess(ts, unwrapParens(ts, p.expression));
      const spyKey = p.arguments[1] ? getStaticStr(ts, p.arguments[1]) : null;
      if (ca?.key === 'spyOn' && spyKey && SAFE_PROCESS_PROPS.has(spyKey)) return;
    }
    fileMutatesTempEnv = true;
    recordEnforced(`unresolved-read:loader-escape:${label}`, cur, 'unresolved-read');
  };
  const auditLoaderUse = (node, kind, label) => {
    const cur = climbParens(ts, node), p = cur.parent;
    if (isTrackedAliasInit(cur)) return;
    if (kind === 'require-fn' || kind === 'custom-require') {
      if (ts.isCallExpression(p) && p.expression === cur) return;
      const acc = getAccess(ts, p);
      if (acc && acc.obj === cur && getStaticAccessKey(acc) === 'resolve') {
        const cp = climbParens(ts, p);
        if (ts.isCallExpression(cp.parent) && cp.parent.expression === cp) return;
      }
      recordEnforced(`unresolved-read:loader-escape:${label}`, node, 'unresolved-read');
      return;
    }
    if (kind === 'get-builtin-fn') {
      if (ts.isCallExpression(p) && p.expression === cur) return;
      recordEnforced(`unresolved-read:loader-escape:${label}`, node, 'unresolved-read');
      return;
    }
    if (kind === 'create-require') {
      if (ts.isCallExpression(p) && p.expression === cur) {
        const cp = climbParens(ts, p), gp = cp.parent;
        if (isTrackedAliasInit(cp) || (ts.isCallExpression(gp) && gp.expression === cp)) return;
        const acc = getAccess(ts, gp);
        if (acc && acc.obj === cp && getStaticAccessKey(acc) === 'resolve') {
          const ggp = climbParens(ts, gp);
          if (ts.isCallExpression(ggp.parent) && ggp.parent.expression === ggp) return;
        }
      }
      recordEnforced(`unresolved-read:loader-escape:${label}`, node, 'unresolved-read');
      return;
    }
    if (kind === 'cjs-module-ns') {
      if (isTrackedDestructInit(cur)) return;
      const acc = getAccess(ts, p);
      if (!acc || acc.obj !== cur) { recordEnforced(`unresolved-read:loader-escape:${label}`, cur, 'unresolved-read'); return; }
      const ak = getStaticAccessKey(acc);
      if (ak === 'require') { auditLoaderUse(p, 'custom-require', `${label}.require`); return; }
      if (ak && SAFE_CJS_MODULE_META.has(ak)) return;
      recordEnforced(`unresolved-read:loader-escape:${label}.${ak || '*'}`, p, 'unresolved-read');
      return;
    }
    if (kind === 'module-ns') {
      if (isTrackedDestructInit(cur)) return;
      const acc = getAccess(ts, p);
      if (!acc || acc.obj !== cur) { recordEnforced(`unresolved-read:loader-escape:${label}`, cur, 'unresolved-read'); return; }
      const ak = getStaticAccessKey(acc);
      if (ak === 'createRequire') { auditLoaderUse(p, 'create-require', `${label}.createRequire`); return; }
      const cp = climbParens(ts, p);
      if (ak && SAFE_MODULE_NON_LOADER.has(ak) && (ak === 'constants' || ak === 'builtinModules'
        || (ts.isCallExpression(cp.parent) && cp.parent.expression === cp))) return;
      recordEnforced(`unresolved-read:loader-escape:${label}.${ak || '*'}`, p, 'unresolved-read');
    }
  };
  const auditNs = (startNode, nsKind, label) => {
    const cur = climbParens(ts, startNode), p = cur.parent;
    if (isTrackedAliasInit(cur) || isTrackedDestructInit(cur)) return;
    const acc = getAccess(ts, p);
    if (!acc || acc.obj !== cur) { recordEnforced(`unresolved-read:fs-namespace-escape:${label}`, cur, 'unresolved-read'); return; }
    const ak = acc.key, cp = climbParens(ts, p);
    if (ak === null) {
      recordEnforced(`unresolved-read:fs-namespace-escape:${label}[*]`, p, 'unresolved-read');
      if (ts.isCallExpression(cp.parent) && cp.parent.expression === cp) fsReadCalls.push(cp.parent);
      return;
    }
    if (nsKind === 'fs-sync' && ak === 'promises') { auditNs(p, 'fs-prom', `${label}.promises`); return; }
    if (typeof nsKind === 'object' && nsKind.helperNs) {
      const hi = nsKind.helperNs;
      if (hi === '*') auditReaderUse(p, 'helper', `${label}.${ak}`);
      else if (hi instanceof Map && hi.has(ak)) auditReaderUse(p, 'helper', `${label}.${ak}`, hi.get(ak) === 'strict' ? null : hi.get(ak));
      else if (hi instanceof Set && hi.has(ak)) auditReaderUse(p, 'helper', `${label}.${ak}`);
      return;
    }
    if (FS_COPY_MEMBERS.has(ak)) { auditReaderUse(p, 'copy', `${label}.${ak}`); return; }
    if (FS_READ_MEMBERS.has(ak)) { auditReaderUse(p, 'fs', `${label}.${ak}`); return; }
    if (nsKind === 'fs-sync' && FS_CTOR_MEMBERS.has(ak)) { auditReaderUse(p, 'ctor', `${label}.${ak}`); return; }
    if (FS_LINK_MEMBERS.has(ak)) { fileUsesLinks = true; return; }
    if (SAFE_FS_NON_READ.has(ak) && (ak === 'constants' || (ts.isCallExpression(cp.parent) && cp.parent.expression === cp))) return;
    recordEnforced(`unresolved-read:fs-namespace-escape:${label}.${ak}`, p, 'unresolved-read');
  };
  const auditRefs = (node) => {
    if (ts.isIdentifier(node) && isRuntimeIdRef(ts, node)) {
      const k = resolveKind(node);
      if (k === 'fs-reader') auditReaderUse(node, 'fs', node.text);
      else if (k === 'fs-copy-reader') auditReaderUse(node, 'copy', node.text);
      else if (k === 'fs-reader-ctor') auditReaderUse(node, 'ctor', node.text);
      else if (k === 'helper-reader') auditReaderUse(node, 'helper', node.text);
      else if (typeof k === 'object' && k?.prodReaderParams) auditReaderUse(node, 'helper', node.text, k.prodReaderParams);
      else if (k === 'fs-link') fileUsesLinks = true;
      else if (k === 'process-ns') auditProcessNsUse(node, node.text);
      else if (k === 'process-env') auditProcessEnvUse(node);
      else if (isFsLikeNs(k)) auditNs(node, k, node.text);
      else if (isLoaderKind(k)) auditLoaderUse(node, k, node.text);
    } else if (ts.isCallExpression(node)) {
      const load = inspectDynModLoad(node);
      if (load.kind === 'unresolved') {
        recordEnforced('unresolved-read:dynamic-module-load', node, 'unresolved-read');
      } else if (load.kind === 'resolved') {
        const nm = normMod(load.spec);
        let h = node;
        while (h.parent && (ts.isParenthesizedExpression(h.parent) || ts.isAwaitExpression(h.parent))) h = h.parent;
        if (nm === 'fs' || nm === 'fs/promises') auditNs(h, nm === 'fs/promises' ? 'fs-prom' : 'fs-sync', 'fs');
        else if (nm === 'module') auditLoaderUse(h, 'module-ns', 'module');
        else if (nm === 'process') auditProcessNsUse(h, 'process');
        else {
          const rel = resolveRelImport(load.spec, relPath, rootDir);
          if (rel && taintedHelpers.has(rel)) auditNs(h, { helperNs: taintedHelpers.get(rel) }, rel);
        }
      }
    }
    ts.forEachChild(node, auditRefs);
  };
  auditRefs(sf);

  // Builtin call matcher + Phase B2 escape analysis (arrays, URLs, local functions)
  const isBuiltinCall = (e, directKind, nsKind, methods) => {
    e = unwrapParens(ts, e);
    if (ts.isIdentifier(e) && resolveKind(e) === directKind) return true;
    const acc = getAccess(ts, e), ak = acc ? getStaticAccessKey(acc) : null;
    if (!acc || !ak || !methods.includes(ak)) return false;
    if (nsKind === 'fs') return getNsKind(acc.obj) !== null;
    const base = unwrapParens(ts, acc.obj);
    return ts.isIdentifier(base) && resolveKind(base) === nsKind;
  };
  const isFsPathAcceptingCall = (call) => {
    const c = unwrapParens(ts, call.expression);
    if (ts.isIdentifier(c)) {
      const k = resolveKind(c);
      return k === 'fs-reader' || k === 'fs-copy-reader' || k === 'fs-reader-ctor' || k === 'readdir' || k === 'mkdtemp';
    }
    const acc = getAccess(ts, c), ak = acc ? getStaticAccessKey(acc) : null;
    return Boolean(acc && ak && getNsKind(acc.obj) !== null
      && (FS_READ_MEMBERS.has(ak) || FS_CTOR_MEMBERS.has(ak) || SAFE_FS_NON_READ.has(ak)));
  };

  const walkEscapes = (node) => {
    if (ts.isIdentifier(node) && isRuntimeIdRef(ts, node)) {
      const lex = scopeIndex.resolveId(node), p = node.parent;
      if (lex?.kind === 'var') {
        const cur = climbParens(ts, node), cp = cur.parent;
        const okForOf = ts.isForOfStatement(p) && p.expression === node;
        const okLen = ts.isPropertyAccessExpression(p) && p.expression === node && p.name.text === 'length'
          && !p.questionDotToken && !isInWriteContext(ts, p);
        const okIdx = ts.isElementAccessExpression(p) && p.expression === node && !p.questionDotToken
          && ts.isNumericLiteral(p.argumentExpression) && !isInWriteContext(ts, p)
          && !(ts.isCallExpression(p.parent) && p.parent.expression === p);
        if (!okForOf && !okLen && !okIdx) escapedArrayDecls.add(lex.decl);

        const okUrlUse = ((ts.isCallExpression(cp) || ts.isNewExpression(cp)) && cp.arguments?.[0] === cur
          && (isFsPathAcceptingCall(cp) || isBuiltinCall(cp.expression, 'url-f2p', 'url-ns', ['fileURLToPath'])))
          || (ts.isNewExpression(cp) && ts.isIdentifier(cp.expression) && cp.expression.text === 'URL' && cp.arguments?.[1] === cur);
        if (!okUrlUse) escapedUrlDecls.add(lex.decl);
      }
      if (lex && localFns.has(lex.decl)) {
        if (ts.isCallExpression(p) && p.expression === node) {
          const calls = localFnCallSites.get(lex.decl) || [];
          calls.push(p);
          localFnCallSites.set(lex.decl, calls);
        } else escapedLocalFns.add(lex.decl);
      }
    }
    ts.forEachChild(node, walkEscapes);
  };
  walkEscapes(sf);

  // Phase D: Total Conservative AST Path Evaluator
  const flatten = (v) => (v.kind === 'branch' ? v.values.flatMap(flatten) : [v]);
  const isSimpleArrowParam = (pr) => ts.isIdentifier(pr.name) && !pr.dotDotDotToken && !pr.initializer;
  const isSafeCb = (cb) => ts.isArrowFunction(cb)
    && !cb.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
    && !ts.isBlock(cb.body) && cb.parameters.length <= 1 && cb.parameters.every(isSimpleArrowParam);
  const isSafeComparator = (cb) => ts.isArrowFunction(cb)
    && !cb.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
    && !ts.isBlock(cb.body) && cb.parameters.length <= 2 && cb.parameters.every(isSimpleArrowParam);
  const guaranteesReturn = (st) => {
    if (ts.isReturnStatement(st)) return Boolean(st.expression);
    if (ts.isBlock(st)) return st.statements.some(guaranteesReturn);
    if (ts.isIfStatement(st)) return Boolean(st.elseStatement) && guaranteesReturn(st.thenStatement) && guaranteesReturn(st.elseStatement);
    return false;
  };
  const collectReturns = (n, out) => {
    if (ts.isReturnStatement(n)) { out.push(n); return; }
    if (!ts.isFunctionLike(n) && !ts.isClassLike(n)) ts.forEachChild(n, (c) => collectReturns(c, out));
  };
  const fnMutatesParamObj = (fnNode, paramSet) => {
    let mutated = false;
    const scan = (n) => {
      if (mutated) return;
      if (ts.isIdentifier(n) && isRuntimeIdRef(ts, n)) {
        const lex = scopeIndex.resolveId(n);
        if (lex && paramSet.has(lex.decl)) {
          const cur = climbParens(ts, n), p = cur.parent;
          const acc = getAccess(ts, p);
          if (acc && acc.obj === cur) { mutated = true; return; }
          if (ts.isVariableDeclaration(p) && p.initializer === cur) { mutated = true; return; }
          if (ts.isBinaryExpression(p) && isAssignOp(ts, p.operatorToken.kind)) { mutated = true; return; }
          if (ts.isCallExpression(p) && p.arguments.includes(cur)) {
            const safeCallee = isFsPathAcceptingCall(p)
              || isBuiltinCall(p.expression, 'path-join', 'path-ns', ['join'])
              || isBuiltinCall(p.expression, 'path-resolve', 'path-ns', ['resolve'])
              || isBuiltinCall(p.expression, 'path-dirname', 'path-ns', ['dirname'])
              || isBuiltinCall(p.expression, 'url-f2p', 'url-ns', ['fileURLToPath']);
            if (!safeCallee) { mutated = true; return; }
          }
        }
      }
      ts.forEachChild(n, scan);
    };
    scan(fnNode.body);
    return mutated;
  };
  const expandCombos = (lists) => {
    let cur = [[]];
    for (const l of lists) {
      const next = [];
      for (const p of cur) for (const x of l) { if (next.length >= 16) return null; next.push([...p, x]); }
      cur = next;
    }
    return cur;
  };
  const classifyValStr = (v) => v.kind === 'file-url'
    ? resolveAndClassifyStr({ value: posix.normalize(posix.join(v.baseRelDir, v.relUrl)), isAbs: true }, relPath, rootDir, opts.implDirs, opts.implRootFiles)
    : resolveAndClassifyStr(v, relPath, rootDir, opts.implDirs, opts.implRootFiles);
  const getSafeStaticArray = (node) => {
    const n = unwrapParens(ts, node);
    if (ts.isArrayLiteralExpression(n)) return hasSpread(ts, n.elements) ? null : n;
    const lex = ts.isIdentifier(n) ? scopeIndex.resolveId(n) : null;
    if (lex?.kind === 'var' && staticArrayDecls.has(lex.decl) && !mutatedDecls.has(lex.decl) && !escapedArrayDecls.has(lex.decl)) {
      const arr = staticArrayDecls.get(lex.decl);
      return hasSpread(ts, arr.elements) ? null : arr;
    }
    return null;
  };
  const evalStaticArray = (arr, env, depth, seen) =>
    arr.elements.length === 0 || arr.elements.length > 32 || hasSpread(ts, arr.elements)
      ? { kind: 'unknown' } : { kind: 'branch', values: arr.elements.map((e) => evalPath(e, env, depth + 1, seen)) };

  function evalReaddirIterable(node, env, depth, seen, allowFind = false) {
    let cur = unwrapParens(ts, node), filterExt = null;
    while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression) && !cur.expression.questionDotToken) {
      const m = cur.expression.name.text;
      if ((m === 'sort' || m === 'toSorted') && !hasSpread(ts, cur.arguments)
        && (cur.arguments.length === 0 || (cur.arguments.length === 1 && isSafeComparator(unwrapParens(ts, cur.arguments[0]))))) {
        cur = unwrapParens(ts, cur.expression.expression);
      } else if (m === 'slice' && !hasSpread(ts, cur.arguments)) {
        cur = unwrapParens(ts, cur.expression.expression);
      } else if ((m === 'filter' || (allowFind && m === 'find')) && cur.arguments.length === 1
        && isSafeCb(unwrapParens(ts, cur.arguments[0]))) {
        const cb = unwrapParens(ts, cur.arguments[0]);
        if (cb.parameters.length === 1) {
          const b = unwrapParens(ts, cb.body);
          if (ts.isCallExpression(b) && ts.isPropertyAccessExpression(b.expression) && b.expression.name.text === 'endsWith'
            && ts.isIdentifier(b.expression.expression) && b.expression.expression.text === cb.parameters[0].name.text
            && b.arguments.length === 1) {
            const extLit = getStaticStr(ts, b.arguments[0]);
            if (extLit && NON_IMPL_EXT_RE.test('x' + extLit)) filterExt = extLit;
          }
        }
        cur = unwrapParens(ts, cur.expression.expression);
        if (m === 'find') allowFind = false;
      } else return null;
    }
    if (ts.isAwaitExpression(cur)) cur = unwrapParens(ts, cur.expression);
    if (ts.isIdentifier(cur)) {
      const lex = scopeIndex.resolveId(cur);
      if (lex?.kind === 'var' && ts.isVariableDeclaration(lex.decl) && ts.isIdentifier(lex.decl.name)
        && !mutatedDecls.has(lex.decl) && !escapedArrayDecls.has(lex.decl) && lex.decl.initializer && !seen.has(lex.decl)) {
        const nextSeen = new Set(seen); nextSeen.add(lex.decl);
        const inner = evalReaddirIterable(lex.decl.initializer, new Map(), depth + 1, nextSeen, false);
        return inner ? { ...inner, filterExt: filterExt || inner.filterExt } : null;
      }
      return null;
    }
    // Reject `withFileTypes: true` or any 2nd options arg (require exact arity 1)
    if (!ts.isCallExpression(cur) || !isBuiltinCall(cur.expression, 'readdir', 'fs', ['readdirSync', 'readdir'])
      || cur.arguments.length !== 1 || hasSpread(ts, cur.arguments)) return null;
    const dirVal = evalPath(cur.arguments[0], env, depth + 1, seen);
    if (dirVal.kind === 'temp-root' || dirVal.kind === 'temp-path') return { kind: 'readdir-entry', dirKind: 'temp', filterExt };
    const dirRel = dirVal.kind === 'file-url' ? posix.normalize(posix.join(dirVal.baseRelDir, dirVal.relUrl))
      : dirVal.kind === 'str' && !isAbsStr(dirVal.value) ? posix.normalize(dirVal.value) : null;
    if (!dirRel || dirRel.startsWith('..')) return null;
    const inspected = inspectReaddirTargetDir(dirRel, relPath, rootDir, opts.implDirs, opts.implRootFiles, filterExt);
    return { kind: 'readdir-entry', dirKind: 'disk', dirRel, filterExt, inspected };
  }

  const pureMkdtempLetDecls = new Set();
  function evalPath(node, env, depth = 0, seen = new Set()) {
    if (!node || depth > 12) return { kind: 'unknown' };
    const n = unwrapParens(ts, node);
    if (!n) return { kind: 'unknown' };
    if (ts.isAwaitExpression(n)) {
      const inner = unwrapParens(ts, n.expression);
      return ts.isCallExpression(inner) && isBuiltinCall(inner.expression, 'mkdtemp', 'fs', ['mkdtempSync', 'mkdtemp'])
        ? evalPath(inner, env, depth + 1, seen) : { kind: 'unknown' };
    }
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      return { kind: 'str', value: n.text, isAbs: isAbsStr(n.text) };
    }
    if (ts.isTemplateExpression(n)) {
      const head = n.head.text;
      const spans = n.templateSpans.map((sp) => ({ v: evalPath(sp.expression, env, depth + 1, seen), lit: sp.literal.text }));
      if (head === '' && spans.length > 0 && ['temp-root', 'temp-path', 'cwd'].includes(spans[0].v.kind)) {
        if (!spans.slice(1).every((s) => s.v.kind === 'str')) return { kind: 'unknown' };
        const rest = spans[0].lit + spans.slice(1).map((s) => s.v.value + s.lit).join('');
        if (!rest.startsWith('/')) return { kind: 'unknown' };
        return spans[0].v.kind === 'cwd'
          ? { kind: 'str', value: rest.slice(1), isAbs: true, fromCwd: true }
          : (!hasDotDot(rest) && !rest.includes('\0') ? { kind: 'temp-path' } : { kind: 'unknown' });
      }
      if (head === '' && spans.length === 2 && spans[0].lit === '/' && spans[1].lit === '' && spans[1].v.kind === 'readdir-entry') {
        const d = spans[0].v, e = spans[1].v;
        if ((d.kind === 'temp-root' || d.kind === 'temp-path') && e.dirKind === 'temp') return { kind: 'temp-path' };
        if (d.kind === 'str' && e.dirKind === 'disk') {
          return inspectReaddirTargetDir(d.value, relPath, rootDir, opts.implDirs, opts.implRootFiles, e.filterExt);
        }
      }
      if (spans.every((s) => flatten(s.v).every((x) => x.kind === 'str'))) {
        const combos = expandCombos(spans.map((s) => flatten(s.v)));
        if (!combos) return { kind: 'unknown' };
        const out = combos.map((vals) => {
          const str = head + vals.map((v, i) => v.value + spans[i].lit).join('');
          return { kind: 'str', value: str, isAbs: head ? isAbsStr(head) : Boolean(vals[0]?.isAbs) };
        });
        return out.length === 1 ? out[0] : { kind: 'branch', values: out };
      }
      return { kind: 'unknown' };
    }
    if (ts.isBinaryExpression(n)) {
      if (n.operatorToken.kind !== ts.SyntaxKind.PlusToken) return { kind: 'unknown' };
      const l = evalPath(n.left, env, depth + 1, seen), r = evalPath(n.right, env, depth + 1, seen);
      if (l.kind === 'str' && r.kind === 'str') return { kind: 'str', value: l.value + r.value, isAbs: l.isAbs };
      if ((l.kind === 'temp-root' || l.kind === 'temp-path') && r.kind === 'str'
        && r.value.startsWith('/') && !hasDotDot(r.value) && !r.value.includes('\0')) return { kind: 'temp-path' };
      return l.kind === 'cwd' && r.kind === 'str' && r.value.startsWith('/')
        ? { kind: 'str', value: r.value.slice(1), isAbs: true, fromCwd: true } : { kind: 'unknown' };
    }
    if (ts.isConditionalExpression(n)) {
      const all = [...flatten(evalPath(n.whenTrue, env, depth + 1, seen)), ...flatten(evalPath(n.whenFalse, env, depth + 1, seen))];
      return all.length <= 16 ? { kind: 'branch', values: all } : { kind: 'unknown' };
    }
    if (ts.isPropertyAccessExpression(n) && !n.questionDotToken) {
      if (ts.isMetaProperty(n.expression) && n.expression.keywordToken === ts.SyntaxKind.ImportKeyword) {
        if (n.name.text === 'url') return { kind: 'file-url', relUrl: '', baseRelDir: fileDir, isImportMetaUrl: true };
        if (n.name.text === 'dirname') return { kind: 'str', value: fileDir, isAbs: true };
        if (n.name.text === 'filename') return { kind: 'str', value: relPath, isAbs: true };
      }
      return { kind: 'unknown' };
    }
    if (ts.isElementAccessExpression(n) && !n.questionDotToken && ts.isNumericLiteral(n.argumentExpression)) {
      const arr = getSafeStaticArray(n.expression), idx = Number(n.argumentExpression.text);
      if (arr && Number.isInteger(idx) && idx >= 0 && idx < arr.elements.length) {
        return evalPath(arr.elements[idx], new Map(), depth + 1, seen);
      }
      return { kind: 'unknown' };
    }
    if (ts.isIdentifier(n)) {
      const lex = scopeIndex.resolveId(n);
      if (!lex) {
        if (n.text === '__dirname') return { kind: 'str', value: fileDir, isAbs: true };
        if (n.text === '__filename') return { kind: 'str', value: relPath, isAbs: true };
        return { kind: 'unknown' };
      }
      if (lex.kind === 'param') {
        if (env.has(lex.decl)) return env.get(lex.decl);
        if (lex.paramIdx === 0 && ts.isParameter(lex.decl) && ts.isIdentifier(lex.decl.name)
          && !lex.decl.initializer && !lex.decl.dotDotDotToken
          && !mutatedDecls.has(lex.decl) && ts.isCallExpression(lex.fn.parent)) {
          const call = lex.fn.parent, ce = unwrapParens(ts, call.expression);
          if (ts.isCallExpression(ce) && ts.isPropertyAccessExpression(ce.expression) && ce.expression.name.text === 'each'
            && ce.arguments.length === 1 && ts.isIdentifier(ce.expression.expression)
            && resolveKind(ce.expression.expression) === 'test-runner') {
            const arr = getSafeStaticArray(ce.arguments[0]);
            if (arr) return evalStaticArray(arr, new Map(), depth + 1, seen);
          }
        }
        return { kind: 'unknown' };
      }
      if (lex.kind === 'for-of') {
        if (mutatedDecls.has(lex.decl) || !ts.isVariableDeclaration(lex.decl) || !ts.isIdentifier(lex.decl.name)) return { kind: 'unknown' };
        const arr = getSafeStaticArray(lex.stmt.expression);
        if (arr) return evalStaticArray(arr, new Map(), depth + 1, seen);
        return evalReaddirIterable(lex.stmt.expression, env, depth + 1, seen, false) || { kind: 'unknown' };
      }
      if (lex.kind === 'var') {
        if (!ts.isVariableDeclaration(lex.decl) || !ts.isIdentifier(lex.decl.name)) return { kind: 'unknown' };
        if (pureMkdtempLetDecls.has(lex.decl)) return { kind: 'temp-root' };
        if (mutatedDecls.has(lex.decl) || !lex.decl.initializer || seen.has(lex.decl)) return { kind: 'unknown' };
        if (urlVarDecls.has(lex.decl) && escapedUrlDecls.has(lex.decl)) return { kind: 'unknown' };
        const nextSeen = new Set(seen); nextSeen.add(lex.decl);
        const val = evalPath(lex.decl.initializer, env, depth + 1, nextSeen);
        if ((val.isMutableUrl || flatten(val).some((v) => v.kind === 'file-url' || v.isMutableUrl === true)) && escapedUrlDecls.has(lex.decl)) {
          return { kind: 'unknown' };
        }
        return val;
      }
      return { kind: 'unknown' };
    }
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'URL'
      && n.arguments?.length === 2 && !hasSpread(ts, n.arguments)) {
      const baseVal = evalPath(n.arguments[1], env, depth + 1, seen);
      if (baseVal.kind !== 'file-url') return { kind: 'unknown' };
      const baseDir = baseVal.isImportMetaUrl ? baseVal.baseRelDir
        : baseVal.relUrl.endsWith('/') ? posix.normalize(posix.join(baseVal.baseRelDir, baseVal.relUrl))
          : posix.dirname(posix.normalize(posix.join(baseVal.baseRelDir, baseVal.relUrl)));
      const out = flatten(evalPath(n.arguments[0], env, depth + 1, seen)).map((av) => {
        if (av.kind === 'readdir-entry') {
          if (av.dirKind !== 'disk') return { kind: 'unknown', isMutableUrl: true };
          const res = inspectReaddirTargetDir(baseDir, relPath, rootDir, opts.implDirs, opts.implRootFiles, av.filterExt);
          return res.kind === 'branch'
            ? { kind: 'branch', values: res.values.map((x) => ({ ...x, isMutableUrl: true })), isMutableUrl: true }
            : { ...res, isMutableUrl: true };
        }
        if (av.kind !== 'str' || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(av.value)) return { kind: 'unknown', isMutableUrl: true };
        if (av.value.includes('#') || av.value.includes('?')) {
          const stripped = av.value.split(/[?#]/, 1)[0];
          const cand = { kind: 'file-url', relUrl: stripped, baseRelDir: baseDir, isMutableUrl: true };
          return classifyValStr(cand).kind === 'impl' ? cand : { kind: 'unknown', isMutableUrl: true };
        }
        return { kind: 'file-url', relUrl: av.value, baseRelDir: baseDir, isMutableUrl: true };
      });
      return out.length === 1 ? out[0] : { kind: 'branch', values: out, isMutableUrl: true };
    }
    if (ts.isCallExpression(n) && !hasSpread(ts, n.arguments)) {
      const c = unwrapParens(ts, n.expression);
      if (ts.isPropertyAccessExpression(c) && c.name.text === 'find') {
        const rd = evalReaddirIterable(n, env, depth + 1, seen, true);
        if (rd) return rd;
      }
      if (ts.isPropertyAccessExpression(c) && isProcessNsExpr(c.expression)
        && c.name.text === 'cwd' && n.arguments.length === 0) return { kind: 'cwd' };
      if (isBuiltinCall(c, 'os-tmpdir', 'os-ns', ['tmpdir'])) {
        return fileMutatesTempEnv ? { kind: 'unknown' } : { kind: 'temp-root' };
      }
      if (isBuiltinCall(c, 'mkdtemp', 'fs', ['mkdtempSync', 'mkdtemp']) && n.arguments.length >= 1) {
        const prefix = evalPath(n.arguments[0], env, depth + 1, seen);
        return prefix.kind === 'temp-root' || prefix.kind === 'temp-path' ? { kind: 'temp-root' } : { kind: 'unknown' };
      }
      if (isBuiltinCall(c, 'url-f2p', 'url-ns', ['fileURLToPath']) && n.arguments.length === 1) {
        const mapped = flatten(evalPath(n.arguments[0], env, depth + 1, seen)).map((v) =>
          v.kind !== 'file-url' ? { kind: 'unknown' } : v.isImportMetaUrl ? { kind: 'str', value: relPath, isAbs: true }
            : { kind: 'str', value: posix.normalize(posix.join(v.baseRelDir, v.relUrl)) + (v.relUrl.endsWith('/') ? '/' : ''), isAbs: true });
        return mapped.length === 1 ? mapped[0] : { kind: 'branch', values: mapped };
      }
      if (isBuiltinCall(c, 'path-dirname', 'path-ns', ['dirname']) && n.arguments.length === 1) {
        const v = evalPath(n.arguments[0], env, depth + 1, seen);
        return v.kind === 'str' ? { kind: 'str', value: posix.dirname(v.value), isAbs: v.isAbs } : { kind: 'unknown' };
      }
      const isJoin = isBuiltinCall(c, 'path-join', 'path-ns', ['join']);
      const isRes = !isJoin && isBuiltinCall(c, 'path-resolve', 'path-ns', ['resolve']);
      if ((isJoin || isRes) && n.arguments.length >= 1) {
        const combos = expandCombos(n.arguments.map((a) => flatten(evalPath(a, env, depth + 1, seen))));
        if (!combos) return { kind: 'unknown' };
        const out = combos.map((vals) => {
          let active = vals, lastAbs = -1;
          if (isRes) {
            vals.forEach((v, i) => {
              if (['temp-root', 'temp-path', 'cwd'].includes(v.kind) || (v.kind === 'str' && v.isAbs)) lastAbs = i;
            });
            if (lastAbs >= 0) active = vals.slice(lastAbs);
          }
          if (active[0].kind === 'temp-root' || active[0].kind === 'temp-path') {
            const ok = active.slice(1).every((s) =>
              (s.kind === 'str' && !s.isAbs && isConfinedRel(s.value)) || (s.kind === 'readdir-entry' && s.dirKind === 'temp'));
            return ok ? { kind: 'temp-path' } : { kind: 'unknown' };
          }
          const last = active[active.length - 1];
          if (last.kind === 'readdir-entry') {
            const pre = active.slice(0, -1);
            if (!pre.every((v) => v.kind === 'cwd' || v.kind === 'str')) return { kind: 'unknown' };
            const dir = posix.normalize(posix.join(...pre.map((v) => (v.kind === 'cwd' ? '' : v.value))));
            return last.dirKind === 'disk'
              ? inspectReaddirTargetDir(dir, relPath, rootDir, opts.implDirs, opts.implRootFiles, last.filterExt) : { kind: 'unknown' };
          }
          if (!active.every((v) => v.kind === 'cwd' || v.kind === 'str')) return { kind: 'unknown' };
          const joined = posix.normalize(posix.join(...active.map((v) => (v.kind === 'cwd' ? '' : v.value))));
          return {
            kind: 'str', value: joined,
            isAbs: isRes || active[0].kind === 'cwd' || Boolean(active[0].isAbs),
            fromCwd: active[0].kind === 'cwd' || (isRes && lastAbs < 0),
          };
        });
        return out.length === 1 ? out[0] : { kind: 'branch', values: out };
      }
      if (ts.isIdentifier(c) && depth < 4) {
        const lex = scopeIndex.resolveId(c);
        if (lex && localFns.has(lex.decl) && !mutatedDecls.has(lex.decl)) {
          const fn = localFns.get(lex.decl).node, params = fn.parameters;
          const okParams = params.every((pr) =>
            ts.isIdentifier(pr.name) && !pr.dotDotDotToken && !mutatedDecls.has(pr)
            && (!pr.initializer || getStaticStr(ts, pr.initializer) !== null));
          if (okParams && !fnMutatesParamObj(fn, new Set(params)) && n.arguments.length <= params.length
            && params.slice(n.arguments.length).every((pr) => pr.initializer && getStaticStr(ts, pr.initializer) !== null)) {
            const childEnv = new Map();
            params.forEach((pr, i) => {
              const val = i < n.arguments.length ? evalPath(n.arguments[i], env, depth + 1, seen) : evalPath(pr.initializer, new Map(), depth + 1, seen);
              childEnv.set(pr, val);
            });
            if ([...childEnv.values()].some((v) => v.isMutableUrl || flatten(v).some((x) => x.kind === 'file-url' || x.isMutableUrl))) return { kind: 'unknown' };
            if (!ts.isBlock(fn.body)) return evalPath(fn.body, childEnv, depth + 1, seen);
            if (!guaranteesReturn(fn.body)) return { kind: 'unknown' };
            const rets = [];
            collectReturns(fn.body, rets);
            if (rets.length === 0 || rets.some((r) => !r.expression)) return { kind: 'unknown' };
            const vals = rets.flatMap((r) => flatten(evalPath(r.expression, childEnv, depth + 1, seen)));
            return vals.length === 1 ? vals[0] : vals.length <= 16 ? { kind: 'branch', values: vals } : { kind: 'unknown' };
          }
        }
      }
    }
    return { kind: 'unknown' };
  }

  for (const d of letNoInitDecls) {
    const assigns = letSimpleAssigns.get(d);
    if (assigns?.length > 0 && !nonSimpleMutDecls.has(d) && assigns.every((rhs) => evalPath(rhs, new Map(), 0).kind === 'temp-root')) {
      pureMkdtempLetDecls.add(d);
    }
  }

  const classifyEvaluated = (val, argNode, sitePrefix = '', copyDirCheck = false) => {
    let bad = false;
    const line = lineOf(argNode);
    const branches = flatten(val);
    if (copyDirCheck) {
      const readdirDirs = new Set();
      if (val.fromReaddir && val.readdirDirs) val.readdirDirs.forEach((d) => readdirDirs.add(d));
      for (const b of branches) if (b.fromReaddir && b.readdirDirs) b.readdirDirs.forEach((d) => readdirDirs.add(d));
      if (readdirDirs.size > 0) {
        for (const dir of readdirDirs) {
          const dirRes = inspectCopyDirectory({ value: dir, isAbs: false }, relPath, rootDir, opts.implDirs, opts.implRootFiles);
          if (!dirRes) {
            recordEnforced(`unresolved-read:cp-dir:${snippetOf(argNode, sf)}`, argNode, 'unresolved-read', sitePrefix);
            bad = true;
            continue;
          }
          if (dirRes.kind === 'artifact') legitLeads.push({ line, target: dirRes.target });
          else if (dirRes.kind === 'impl-list') { dirRes.targets.forEach((t) => recordEnforced(t, argNode, 'brittle-implementation-grep')); bad = true; }
          else { recordEnforced(`unresolved-read:cp-dir:${snippetOf(argNode, sf)}`, argNode, 'unresolved-read', sitePrefix); bad = true; }
        }
      }
    }
    for (const b of branches) {
      if (b.kind === 'temp-root' || b.kind === 'temp-path') {
        if (fileUsesLinks) { recordEnforced(`unresolved-read:${snippetOf(argNode, sf)}`, argNode, 'unresolved-read', sitePrefix); bad = true; }
        else legitLeads.push({ line, target: 'temp-io' });
      } else if (b.kind === 'artifact-verified') {
        if (!(copyDirCheck && b.fromReaddir)) legitLeads.push({ line, target: b.target });
      } else if (b.kind === 'file-url' || b.kind === 'str') {
        if (copyDirCheck && !b.fromReaddir) {
          const strVal = b.kind === 'file-url' ? { value: posix.normalize(posix.join(b.baseRelDir, b.relUrl)), isAbs: true } : b;
          const dirRes = inspectCopyDirectory(strVal, relPath, rootDir, opts.implDirs, opts.implRootFiles);
          if (dirRes) {
            if (dirRes.kind === 'artifact') legitLeads.push({ line, target: dirRes.target });
            else if (dirRes.kind === 'impl-list') { dirRes.targets.forEach((t) => recordEnforced(t, argNode, 'brittle-implementation-grep')); bad = true; }
            else { recordEnforced(`unresolved-read:cp-dir:${snippetOf(argNode, sf)}`, argNode, 'unresolved-read', sitePrefix); bad = true; }
            continue;
          }
        }
        const res = classifyValStr(b);
        if (res.kind === 'artifact') legitLeads.push({ line, target: res.target });
        else if (res.kind === 'impl') { recordEnforced(res.target, argNode, 'brittle-implementation-grep'); bad = true; }
        else { recordEnforced(`unresolved-read:${snippetOf(argNode, sf)}`, argNode, 'unresolved-read', sitePrefix); bad = true; }
      } else {
        recordEnforced(`unresolved-read:${snippetOf(argNode, sf)}`, argNode, 'unresolved-read', sitePrefix);
        bad = true;
      }
    }
    return bad;
  };
  const findEnclosingFnDecl = (node) => {
    for (let cur = node.parent; cur; cur = cur.parent) {
      if (ts.isFunctionDeclaration(cur) && (cur.name || hasDefaultMod(ts, cur))) return cur;
      if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
        const top = climbParens(ts, cur), p = top.parent;
        if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p;
        if (ts.isExportAssignment(p)) return p;
        return null;
      }
      if (ts.isFunctionLike(cur)) return null;
    }
    return null;
  };
  const exprReferencedParamIndices = (expr, fnNode, seen = new Set()) => {
    const indices = new Set();
    const walk = (n) => {
      if (!n) return;
      if (ts.isIdentifier(n) && isRuntimeIdRef(ts, n)) {
        const lex = scopeIndex.resolveId(n);
        if (lex?.kind === 'param' && lex.fn === fnNode) { indices.add(lex.paramIdx); return; }
        if (lex?.kind === 'var' && ts.isVariableDeclaration(lex.decl) && lex.decl.initializer && !seen.has(lex.decl)) {
          const ns = new Set(seen); ns.add(lex.decl);
          exprReferencedParamIndices(lex.decl.initializer, fnNode, ns).forEach((i) => indices.add(i));
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(expr);
    return indices;
  };
  const addParamIndices = (map, decl, idxSet) => {
    if (!idxSet || idxSet.size === 0) return false;
    const prev = map.get(decl) || new Set();
    let grew = false;
    idxSet.forEach((i) => { if (!prev.has(i)) { prev.add(i); grew = true; } });
    map.set(decl, prev);
    return grew;
  };

  const taintedLocalFns = new Set(), implHardcodedLocalFns = new Set(), paramForwardingLocalFns = new Map();
  for (const call of fsReadCalls) {
    const encDecl = findEnclosingFnDecl(call), encInfo = encDecl ? localFns.get(encDecl) : null;
    const calls = encDecl && encInfo ? (localFnCallSites.get(encDecl) || []) : [];
    if (!call.arguments || call.arguments.length < 1 || ts.isSpreadElement(call.arguments[0])) {
      const target = `unresolved-read:${snippetOf(call, sf)}`;
      if (calls.length > 0) calls.forEach((cs) => recordEnforced(target, call, 'unresolved-read', `${cs.pos}:${cs.end}`));
      else recordEnforced(target, call, 'unresolved-read');
      if (encDecl) {
        taintedLocalFns.add(encDecl);
        if (encInfo && call.arguments?.some((a) => exprReferencedParamIndices(a, encInfo.node).size > 0)) {
          addParamIndices(paramForwardingLocalFns, encDecl, new Set([0]));
        }
      }
      continue;
    }
    const arg0 = call.arguments[0], copyCheck = copyReadCalls.has(call);
    if (encDecl && encInfo) addParamIndices(paramForwardingLocalFns, encDecl, exprReferencedParamIndices(arg0, encInfo.node));
    let inlined = false;
    if (encDecl && encInfo) {
      const params = encInfo.node.parameters;
      const paramSet = new Set(params);
      if (!encInfo.isExported && !mutatedDecls.has(encDecl) && !escapedLocalFns.has(encDecl) && calls.length > 0 && params.length > 0
        && params.every((pr) => ts.isIdentifier(pr.name) && !pr.dotDotDotToken && !pr.initializer && !pr.questionToken && !mutatedDecls.has(pr))
        && !fnMutatesParamObj(encInfo.node, paramSet)
        && calls.every((cs) => cs.arguments.length === params.length && !hasSpread(ts, cs.arguments))) {
        const callEnvs = calls.map((cs) => {
          const m = new Map();
          params.forEach((pr, i) => m.set(pr, evalPath(cs.arguments[i], new Map(), 0)));
          return { cs, env: m };
        });
        const passesMutableUrl = callEnvs.some(({ env: m }) => [...m.values()].some((v) => v.isMutableUrl || flatten(v).some((x) => x.kind === 'file-url' || x.isMutableUrl)));
        if (!passesMutableUrl) {
          inlined = true;
          for (const { cs, env: callEnv } of callEnvs) classifyEvaluated(evalPath(arg0, callEnv, 0), arg0, `${cs.pos}:${cs.end}`, copyCheck);
        }
      }
    }
    if (!inlined) {
      const ev = evalPath(arg0, new Map(), 0);
      let anyBad = false;
      if (calls.length > 0) {
        for (const cs of calls) {
          if (classifyEvaluated(ev, arg0, `${cs.pos}:${cs.end}`, copyCheck)) anyBad = true;
        }
      } else {
        anyBad = classifyEvaluated(ev, arg0, '', copyCheck);
      }
      if (anyBad && encDecl) {
        taintedLocalFns.add(encDecl);
        if (flatten(ev).some((b) => (b.kind === 'str' || b.kind === 'file-url') && classifyValStr(b).kind === 'impl')) {
          implHardcodedLocalFns.add(encDecl);
        }
      }
    }
  }
  const collectArgImpls = (expr, out) => {
    const e = unwrapParens(ts, expr);
    if (ts.isArrayLiteralExpression(e)) { e.elements.forEach((el) => collectArgImpls(el, out)); return; }
    for (const v of flatten(evalPath(e, new Map(), 0))) {
      if (v.kind === 'str' || v.kind === 'file-url') { const r = classifyValStr(v); if (r.kind === 'impl') out.push(r.target); }
    }
  };
  for (const { call, label, prodParams } of helperCalls) {
    const encDecl = findEnclosingFnDecl(call), encInfo = encDecl ? localFns.get(encDecl) : null;
    if (prodParams instanceof Set) {
      // Production param-forwarding function: enforce only arguments supplied at tainted parameter indices (or spread)
      let triggered = false;
      if (hasSpread(ts, call.arguments)) {
        recordEnforced(`unresolved-read:helper-call:${label}`, call, 'unresolved-read');
        triggered = true;
      } else {
        for (const idx of prodParams) {
          if (idx >= call.arguments.length) continue;
          const arg = call.arguments[idx];
          if (encDecl && encInfo) addParamIndices(paramForwardingLocalFns, encDecl, exprReferencedParamIndices(arg, encInfo.node));
          const ev = evalPath(arg, new Map(), 0);
          let argBad = false;
          for (const b of flatten(ev)) {
            if ((b.kind === 'temp-root' || b.kind === 'temp-path') && !fileUsesLinks) continue;
            if (b.kind === 'artifact-verified') continue;
            if (b.kind === 'str' || b.kind === 'file-url') {
              const r = classifyValStr(b);
              if (r.kind === 'artifact') continue;
              if (r.kind === 'impl') { recordEnforced(r.target, call, 'brittle-implementation-grep'); argBad = true; continue; }
            }
            argBad = true;
            recordEnforced(`unresolved-read:helper-call:${label}`, call, 'unresolved-read');
          }
          if (argBad) triggered = true;
        }
      }
      if (triggered && encDecl) taintedLocalFns.add(encDecl);
      continue;
    }
    const impls = [];
    call.arguments.forEach((a) => collectArgImpls(a, impls));
    if (impls.length > 0) impls.forEach((t) => recordEnforced(t, call, 'brittle-implementation-grep'));
    else recordEnforced(`unresolved-read:helper-call:${label}`, call, 'unresolved-read');
    if (encDecl) {
      taintedLocalFns.add(encDecl);
      if (encInfo) call.arguments.forEach((a) => addParamIndices(paramForwardingLocalFns, encDecl, exprReferencedParamIndices(a, encInfo.node)));
    }
  }

  // Propagate taint up the local call graph
  const propagateSet = (seedSet) => {
    for (let grew = true; grew;) {
      grew = false;
      for (const [fnDecl, calls] of localFnCallSites) {
        if (!seedSet.has(fnDecl)) continue;
        for (const cs of calls) {
          const caller = findEnclosingFnDecl(cs);
          if (caller && !seedSet.has(caller)) { seedSet.add(caller); grew = true; }
        }
      }
    }
  };
  if (enforced.size > 0) propagateSet(taintedLocalFns);
  if (implHardcodedLocalFns.size > 0) propagateSet(implHardcodedLocalFns);
  for (let grew = true; grew;) {
    grew = false;
    for (const [fnDecl, pIdxs] of paramForwardingLocalFns) {
      const calls = localFnCallSites.get(fnDecl) || [];
      for (const cs of calls) {
        const caller = findEnclosingFnDecl(cs), callerInfo = caller ? localFns.get(caller) : null;
        if (!caller || !callerInfo) continue;
        for (const idx of pIdxs) {
          if (idx < cs.arguments.length && addParamIndices(paramForwardingLocalFns, caller, exprReferencedParamIndices(cs.arguments[idx], callerInfo.node))) {
            grew = true;
          }
        }
      }
    }
  }

  const collectExportedFromSet = (declSet) => {
    const names = new Set(), localNames = new Set();
    for (const fnDecl of declSet) {
      const info = localFns.get(fnDecl);
      if (!info) continue;
      localNames.add(info.name);
      if (info.isDefault) names.add('default');
      if (info.isExported && info.name !== 'default') names.add(info.name);
    }
    for (const st of sf.statements) {
      if (ts.isExportAssignment(st) && !st.isExportEquals) {
        const e = unwrapParens(ts, st.expression);
        if (ts.isIdentifier(e) && localNames.has(e.text)) names.add('default');
      }
      if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) {
          const orig = el.propertyName ? el.propertyName.text : el.name.text;
          if (localNames.has(orig)) names.add(el.name.text);
        }
      }
    }
    return names;
  };
  if (enforced.size > 0) {
    collectExportedFromSet(taintedLocalFns).forEach((n) => exportedReaderNames.add(n));
    for (const st of sf.statements) if (ts.isExportAssignment(st) && st.isExportEquals) exportsAllReaders = true;
  }
  const prodExportedMap = new Map();
  const paramLocalByName = new Map();
  for (const [fnDecl, pIdxs] of paramForwardingLocalFns) {
    const info = localFns.get(fnDecl);
    if (!info) continue;
    const hasDefaultInit = info.node.parameters.some((pr) => Boolean(pr.initializer));
    const entry = hasDefaultInit ? 'strict' : new Set(pIdxs);
    paramLocalByName.set(info.name, entry);
    if (info.isDefault) prodExportedMap.set('default', entry);
    if (info.isExported && info.name !== 'default') prodExportedMap.set(info.name, entry);
  }
  for (const st of sf.statements) {
    if (ts.isExportAssignment(st) && !st.isExportEquals) {
      const e = unwrapParens(ts, st.expression);
      if (ts.isIdentifier(e) && paramLocalByName.has(e.text)) prodExportedMap.set('default', paramLocalByName.get(e.text));
    }
    if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) {
        const orig = el.propertyName ? el.propertyName.text : el.name.text;
        if (paramLocalByName.has(orig)) prodExportedMap.set(el.name.text, paramLocalByName.get(orig));
      }
    }
  }
  collectExportedFromSet(implHardcodedLocalFns).forEach((n) => prodExportedMap.set(n, 'strict'));
  if ([...enforced.keys()].some((t) => t.startsWith('unresolved-read:fs-reexport:') || t.startsWith('unresolved-read:helper-reexport:'))) {
    exportedReaderNames.forEach((n) => prodExportedMap.set(n, 'strict'));
  }

  const targets = [...enforced.keys()].sort();
  const leads = targets.length > 0
    ? targets.map((t) => ({
      filePath: relPath, lineNumber: enforced.get(t).line, targetSourceFile: t, assertedInvariant: '',
      classification: enforced.get(t).cls,
      replacementCategory: enforced.get(t).cls === 'unresolved-read' ? 'verify-or-replace-dynamic-read' : 'behavioral-test',
      inEstateAuditInline,
    }))
    : legitLeads.map((l) => ({
      filePath: relPath, lineNumber: l.line, targetSourceFile: l.target, assertedInvariant: '',
      classification: 'legitimate-artifact-contract', replacementCategory: 'keep-artifact-contract', inEstateAuditInline,
    }));
  return {
    relPath, inEstateAuditInline,
    hasAnyFsRead: fsReadCalls.length > 0 || helperCalls.length > 0 || enforced.size > 0,
    targets, leads,
    exportedReaders: exportsAllReaders ? '*' : exportedReaderNames.size > 0 ? exportedReaderNames : null,
    prodExportedReaders: exportsAllReaders ? '*' : prodExportedMap.size > 0 ? prodExportedMap : null,
  };
}

export function scanRepository(rootDir = DEFAULT_ROOT, overrides = {}) {
  const absRoot = resolve(rootDir);
  const ts = overrides.ts || loadTypeScript(absRoot);
  const opts = {
    implDirs: overrides.implDirs || IMPL_DIRS, implRootFiles: overrides.implRootFiles || IMPL_ROOT_FILES,
    allowedInfraHelpers: overrides.allowedInfraHelpers || ALLOWED_INFRA_HELPERS,
    skipPathPrefixes: overrides.skipPathPrefixes || SKIP_PATH_PREFIXES,
  };
  const testSet = new Set(), helperSet = new Set(), prodReachableSet = new Set();
  const walk = (dir) => {
    const ents = readdirSync(dir, { withFileTypes: true });
    for (const e of ents) {
      if (e.isSymbolicLink()) continue;
      const full = join(dir, e.name), rel = toPosix(relative(absRoot, full));
      if (opts.skipPathPrefixes.some((p) => rel.startsWith(p))) continue;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(full); }
      else if (e.isFile() && CODE_RE.test(e.name) && !DTS_RE.test(e.name)) {
        if (TEST_FILE_RE.test(e.name)) testSet.add(rel);
        else if (TEST_DIR_RE.test(rel) && !opts.allowedInfraHelpers.has(rel)) helperSet.add(rel);
      }
    }
  };
  walk(absRoot);

  // Reachable cross-file relative import graph using unified scope/static-concat resolver
  const parsedCache = new Map();
  const loadParsed = (rel) => {
    if (!parsedCache.has(rel)) {
      const raw = readFileSync(join(absRoot, rel), 'utf8');
      const sf = parseSourceFile(ts, rel, raw);
      const scopeIndex = buildScopeIndex(ts, sf, rel);
      parsedCache.set(rel, { raw, sf, scopeIndex });
    }
    return parsedCache.get(rel);
  };
  const queue = [...testSet, ...helperSet];
  const visited = new Set(queue);
  while (queue.length > 0) {
    const cur = queue.pop();
    const { sf, scopeIndex } = loadParsed(cur);
    for (const spec of collectRelativeSpecifiers(ts, sf, scopeIndex)) {
      const target = resolveRelImport(spec, cur, absRoot);
      if (!target || visited.has(target) || opts.skipPathPrefixes.some((p) => target.startsWith(p))
        || opts.allowedInfraHelpers.has(target)) continue;
      visited.add(target);
      if (!testSet.has(target)) {
        if (isProdSourceFile(target, opts.implRootFiles)) prodReachableSet.add(target);
        else helperSet.add(target);
        queue.push(target);
      }
    }
  }

  const testFiles = [...testSet].sort();
  const helperFiles = [...helperSet].sort();
  const prodReachable = [...prodReachableSet].sort();
  const taintedHelpers = new Map();
  const sameTaint = (a, b) => {
    if (a === b) return true;
    if (a instanceof Set && b instanceof Set) return a.size === b.size && [...a].every((x) => b.has(x));
    if (a instanceof Map && b instanceof Map) {
      return a.size === b.size && [...a.entries()].every(([k, v]) => {
        if (!b.has(k)) return false;
        const bv = b.get(k);
        return v === bv || (v instanceof Set && bv instanceof Set && v.size === bv.size && [...v].every((i) => bv.has(i)));
      });
    }
    return false;
  };
  const mergeTaint = (prev, next) => {
    if (!next) return prev;
    if (prev === '*' || next === '*') return '*';
    if (next instanceof Map) {
      const out = prev instanceof Map ? new Map(prev) : new Map();
      for (const [k, v] of next) {
        const pv = out.get(k);
        if (pv === 'strict' || v === 'strict') out.set(k, 'strict');
        else out.set(k, new Set([...(pv || []), ...v]));
      }
      return out;
    }
    const out = new Set(prev instanceof Set ? prev : []);
    next.forEach((x) => out.add(x));
    return out;
  };

  let helperResults = [];
  for (let changed = true; changed;) {
    changed = false;
    helperResults = [];
    for (const f of helperFiles) {
      const c = loadParsed(f);
      const r = analyzeFile(ts, f, c.raw, absRoot, taintedHelpers, opts, c);
      helperResults.push(r);
      const next = mergeTaint(taintedHelpers.get(f), r.exportedReaders);
      if (next && !sameTaint(taintedHelpers.get(f), next)) { taintedHelpers.set(f, next); changed = true; }
    }
    for (const f of prodReachable) {
      const c = loadParsed(f);
      const r = analyzeFile(ts, f, c.raw, absRoot, taintedHelpers, opts, c);
      const next = mergeTaint(taintedHelpers.get(f), r.prodExportedReaders);
      if (next && !sameTaint(taintedHelpers.get(f), next)) { taintedHelpers.set(f, next); changed = true; }
    }
  }

  const all = [
    ...helperResults,
    ...testFiles.map((f) => { const c = loadParsed(f); return analyzeFile(ts, f, c.raw, absRoot, taintedHelpers, opts, c); }),
  ].sort((a, b) => a.relPath.localeCompare(b.relPath));

  const files = {}, leads = [];
  let testFilesWithFsRead = 0, estateAuditInlineFiles = 0, estateAuditInlineImplFiles = 0;
  let implOnly = 0, unresolved = 0, legitFiles = 0, legitLeadsCount = 0;
  for (const r of all) {
    if (r.inEstateAuditInline) estateAuditInlineFiles += 1;
    if (r.hasAnyFsRead) testFilesWithFsRead += 1;
    if (r.targets.length > 0) {
      files[r.relPath] = { count: r.targets.length, targets: r.targets, inEstateAuditInline: r.inEstateAuditInline };
      if (r.inEstateAuditInline) estateAuditInlineImplFiles += 1;
      for (const l of r.leads) { leads.push(l); if (l.classification === 'unresolved-read') unresolved += 1; else implOnly += 1; }
    } else if (r.leads.length > 0) {
      legitFiles += 1; legitLeadsCount += r.leads.length; leads.push(...r.leads);
    }
  }
  return {
    summary: {
      totalTestFilesScanned: testFiles.length, totalHelperFilesScanned: helperFiles.length,
      allowedInfraHelpers: [...opts.allowedInfraHelpers.keys()].sort(), testFilesWithFsRead,
      estateAuditInlineFiles, estateAuditInlineImplFiles,
      brittleImplementationGrepFiles: Object.keys(files).length, brittleImplementationGrepLeads: implOnly + unresolved,
      implementationGrepOnlyLeads: implOnly, unresolvedReadLeads: unresolved,
      legitimateArtifactContractFiles: legitFiles, legitimateArtifactContractLeads: legitLeadsCount,
    },
    files, leads,
  };
}

const getBaselineFileMap = (b) => {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const hasF = Object.prototype.hasOwnProperty.call(b, 'files');
  const hasG = Object.prototype.hasOwnProperty.call(b, 'grandfatheredFiles');
  if (hasF === hasG) return null;
  const m = hasF ? b.files : b.grandfatheredFiles;
  return m && typeof m === 'object' && !Array.isArray(m) ? m : null;
};

export function parseBaselineJson(raw, label = 'Baseline') {
  const parsed = JSON.parse(raw, (key, value) => {
    if (UNSAFE_JSON_KEYS.has(key)) throw new Error(`${label} integrity failure: disallowed key "${key}".`);
    return value;
  });
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} integrity failure: baseline JSON must be a plain object.`);
  }
  return parsed;
}

function assertNoSymlinkPath(filePath) {
  const abs = resolve(filePath);
  const st = lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Trusted baseline must be a regular non-symlink file: ${filePath}`);
  const DARWIN_SYS_LINKS = new Set(['/var', '/tmp', '/etc']);
  for (let cur = dirname(abs); cur && cur !== dirname(cur); cur = dirname(cur)) {
    if (process.platform === 'darwin' && DARWIN_SYS_LINKS.has(cur)) continue;
    if (lstatSync(cur).isSymbolicLink()) throw new Error(`Trusted baseline path traverses a symlink directory (${cur}): ${filePath}`);
  }
}

export function loadBaseline(p, { rejectSymlink = false } = {}) {
  const abs = resolve(p);
  if (rejectSymlink) assertNoSymlinkPath(abs);
  return parseBaselineJson(readFileSync(abs, 'utf8'), p);
}

function loadTrustedBaselineFromGit(repoRoot, baselinePath, baseSha) {
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(baseSha)) {
    throw new Error(`Invalid --base-sha (expected full 40- or 64-char hex commit OID): "${baseSha}"`);
  }
  const commitOid = execFileSync('git', ['rev-parse', '--verify', `${baseSha}^{commit}`], {
    cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const relBaseline = toPosix(relative(repoRoot, baselinePath));
  if (!relBaseline || relBaseline.startsWith('..') || isAbsStr(relBaseline)) {
    throw new Error(`Invalid baseline path outside repository root: ${baselinePath}`);
  }
  const treeOut = execFileSync('git', ['ls-tree', '-z', commitOid, '--', relBaseline], {
    cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const m = /^(\d{6}) (blob|tree|commit) ([0-9a-f]{40,64})\t([^\0]+)\0$/.exec(treeOut);
  if (!m || (m[1] !== '100644' && m[1] !== '100755') || m[2] !== 'blob' || m[4] !== relBaseline) {
    throw new Error(`Trusted base baseline ${commitOid}:${relBaseline} must be a regular git blob (100644/100755).`);
  }
  const blobOid = m[3];
  const rawBuf = execFileSync('git', ['cat-file', 'blob', blobOid], {
    cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const computedOid = execFileSync('git', ['hash-object', '-t', 'blob', '--stdin', '--no-filters'], {
    cwd: repoRoot, input: rawBuf, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
  if (computedOid !== blobOid) {
    throw new Error(`Trusted base baseline blob OID mismatch (${computedOid} !== ${blobOid}).`);
  }
  return parseBaselineJson(rawBuf.toString('utf8'), `${commitOid}:${relBaseline}`);
}

export function buildBaselineFromScan(scan, keyName = 'files') {
  const map = {};
  for (const [f, e] of Object.entries(scan.files).sort(([a], [b]) => a.localeCompare(b))) {
    map[f] = { count: e.count, targets: [...e.targets].sort() };
  }
  return {
    schemaVersion: 1, repository: REPOSITORY_NAME,
    description: `Grandfathered implementation-source and unresolved-read baseline for ${REPOSITORY_NAME}. Monotonic ratchet: counts and target sets may only decrease.`,
    maxTotalFiles: Object.keys(map).length,
    maxTotalLeads: Object.values(map).reduce((s, e) => s + e.count, 0),
    maxEstateAuditInlineFiles: scan.summary.estateAuditInlineFiles,
    [keyName]: map,
  };
}

export function validateBaselineIntegrity(baseline, label = 'Baseline') {
  const fileMap = getBaselineFileMap(baseline);
  if (!baseline || baseline.schemaVersion !== 1 || !fileMap) {
    return [`${label} integrity failure: invalid or missing baseline (expected schemaVersion: 1).`];
  }
  const violations = [], entries = Object.entries(fileMap);
  const expected = {
    maxTotalFiles: entries.length,
    maxTotalLeads: entries.reduce((s, [, e]) => s + (Number(e?.count) || 0), 0),
  };
  for (const k of CEILING_KEYS) {
    if (!Number.isSafeInteger(baseline[k]) || baseline[k] < 0) {
      violations.push(`${label} integrity failure: ${k} must be a non-negative safe integer.`);
    } else if (k in expected && baseline[k] !== expected[k]) {
      violations.push(`${label} integrity failure: ${k} (${baseline[k]}) !== expected (${expected[k]}).`);
    }
  }
  for (const [f, e] of entries) {
    if (UNSAFE_JSON_KEYS.has(f)) violations.push(`${label} integrity failure: disallowed file key "${f}".`);
    if (!e || !Number.isSafeInteger(e.count) || e.count <= 0 || !Array.isArray(e.targets)) {
      violations.push(`${label} integrity failure: malformed entry for ${f}.`);
    } else if (e.count !== e.targets.length) {
      violations.push(`${label} integrity failure: ${f} count (${e.count}) !== targets.length (${e.targets.length}).`);
    } else if (new Set(e.targets).size !== e.targets.length) {
      violations.push(`${label} integrity failure: ${f} contains duplicate targets.`);
    }
  }
  return violations;
}

export function compareBaselines(cur, base) {
  const violations = [
    ...validateBaselineIntegrity(cur, 'Checked-in baseline'),
    ...validateBaselineIntegrity(base, 'Trusted base baseline'),
  ];
  if (violations.length > 0) return violations;
  for (const k of CEILING_KEYS) {
    if (cur[k] > base[k]) violations.push(`Baseline tampering: ${k} increased from ${base[k]} (base) to ${cur[k]} (PR).`);
  }
  const cf = getBaselineFileMap(cur), bf = getBaselineFileMap(base);
  for (const [f, ce] of Object.entries(cf)) {
    const be = bf[f];
    if (!be) { violations.push(`Baseline tampering: PR added grandfathered file ${f} (${ce.targets.join(', ')}).`); continue; }
    if (ce.count > be.count) violations.push(`Baseline tampering: ${f} count increased from ${be.count} to ${ce.count}.`);
    const baseTargets = new Set(be.targets);
    const added = ce.targets.filter((t) => !baseTargets.has(t));
    if (added.length > 0) violations.push(`Baseline tampering: ${f} added target(s) [${added.join(', ')}].`);
  }
  return violations;
}
export const compareBaselinesMonotonic = compareBaselines;

function evalSingle(scan, baseline) {
  const violations = validateBaselineIntegrity(baseline, 'Baseline'), tightenable = [];
  if (violations.length > 0) return { violations, tightenable };
  const fm = getBaselineFileMap(baseline);
  for (const [f, actual] of Object.entries(scan.files)) {
    const allowed = fm[f];
    if (!allowed) {
      const label = actual.targets.some((t) => t.startsWith('unresolved-read:'))
        ? 'New unapproved unresolved/dynamic filesystem read' : 'New unapproved implementation-grep test';
      violations.push(`${label}: ${f} reads ${actual.targets.join(', ')}.`);
      continue;
    }
    if (actual.count > allowed.count) violations.push(`Source-grep regression in ${f}: count increased from ${allowed.count} to ${actual.count}.`);
    const allowedTargets = new Set(allowed.targets);
    const added = actual.targets.filter((t) => !allowedTargets.has(t));
    if (added.length > 0) violations.push(`New unapproved implementation target(s) in ${f}: ${added.join(', ')}.`);
    if (actual.count < allowed.count) tightenable.push(`${f} (${allowed.count} -> ${actual.count})`);
  }
  for (const f of Object.keys(fm)) if (!scan.files[f]) tightenable.push(`${f} (migrated/removed -> 0)`);
  const s = scan.summary;
  if (s.brittleImplementationGrepFiles > baseline.maxTotalFiles) violations.push(`Total files (${s.brittleImplementationGrepFiles}) exceeds ceiling (${baseline.maxTotalFiles}).`);
  if (s.brittleImplementationGrepLeads > baseline.maxTotalLeads) violations.push(`Total leads (${s.brittleImplementationGrepLeads}) exceeds ceiling (${baseline.maxTotalLeads}).`);
  if (s.estateAuditInlineFiles > baseline.maxEstateAuditInlineFiles) violations.push(`Estate-audit inline files (${s.estateAuditInlineFiles}) exceeds ceiling (${baseline.maxEstateAuditInlineFiles}).`);
  return { violations, tightenable };
}

export function evaluateRatchet(scan, baseline, opts = {}) {
  const { trustedBaseBaseline = null } = opts, set = new Set(), cur = evalSingle(scan, baseline);
  cur.violations.forEach((v) => set.add(v));
  if (trustedBaseBaseline !== null) {
    compareBaselines(baseline, trustedBaseBaseline).forEach((v) => set.add(v));
    evalSingle(scan, trustedBaseBaseline).violations.forEach((v) => set.add(v));
  }
  return { ok: set.size === 0, violations: [...set], tightenable: cur.tightenable };
}

function main() {
  try {
    const argv = process.argv.slice(2);
    const args = {
      root: DEFAULT_ROOT, baseline: DEFAULT_BASELINE_PATH, baseBaseline: null, baseSha: null,
      requireTrustedBase: false, json: false, tighten: false, initBaseline: false, inventory: false, inventoryPath: null,
    };
    const seen = new Set();
    const takeVal = (flag, idx) => {
      if (seen.has(flag)) throw new Error(`Duplicate flag: ${flag}`);
      if (idx + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      const val = argv[idx + 1];
      if (!val || val.trim() === '' || val.startsWith('--')) throw new Error(`Empty or invalid value for ${flag}: "${val}"`);
      seen.add(flag);
      return val;
    };
    for (let i = 0; i < argv.length; i += 1) {
      const a = argv[i];
      if (a === '--') continue;
      if (a === '--root') { args.root = resolve(takeVal(a, i)); i += 1; }
      else if (a === '--baseline') { args.baseline = resolve(takeVal(a, i)); i += 1; }
      else if (a === '--base-baseline') { args.baseBaseline = resolve(takeVal(a, i)); i += 1; }
      else if (a === '--base-sha') { args.baseSha = takeVal(a, i); i += 1; }
      else if (a === '--require-trusted-base') args.requireTrustedBase = true;
      else if (a === '--json') args.json = true;
      else if (a === '--tighten') args.tighten = true;
      else if (a === '--init-baseline') args.initBaseline = true;
      else if (a === '--inventory') {
        if (seen.has(a)) throw new Error(`Duplicate flag: ${a}`);
        seen.add(a);
        args.inventory = true;
        if (i + 1 < argv.length && argv[i + 1] && !argv[i + 1].startsWith('--')) {
          args.inventoryPath = resolve(argv[++i]);
        }
      } else throw new Error(`Unknown argument: ${a}`);
    }
    if (args.baseBaseline && args.baseSha) throw new Error('Specify at most one of --base-baseline or --base-sha');
    if ((args.inventory || args.initBaseline) && (args.baseBaseline || args.baseSha || args.requireTrustedBase)) {
      throw new Error('Cannot combine --inventory or --init-baseline with --base-sha, --base-baseline, or --require-trusted-base');
    }
    if (args.inventory && args.initBaseline) throw new Error('Cannot combine --inventory and --init-baseline');
    if (args.tighten && (args.inventory || args.initBaseline)) throw new Error('Cannot combine --tighten with --inventory or --init-baseline');
    if (args.requireTrustedBase && !args.baseBaseline && !args.baseSha) {
      throw new Error('--require-trusted-base requires either --base-sha or --base-baseline');
    }

    const scan = scanRepository(args.root);
    if (args.inventory) {
      const payload = {
        generatedAt: new Date().toISOString(), repository: REPOSITORY_NAME,
        summary: scan.summary, files: scan.files, leads: scan.leads,
      };
      if (args.inventoryPath) {
        mkdirSync(dirname(args.inventoryPath), { recursive: true });
        writeFileSync(args.inventoryPath, JSON.stringify(payload, null, 2) + '\n');
        console.log(`Wrote inventory (${scan.leads.length} leads) to ${args.inventoryPath}`);
      } else console.log(JSON.stringify(payload, null, 2));
      return;
    }
    if (args.initBaseline) {
      const next = buildBaselineFromScan(scan);
      mkdirSync(dirname(args.baseline), { recursive: true });
      writeFileSync(args.baseline, JSON.stringify(next, null, 2) + '\n');
      console.log(`Initialized baseline at ${args.baseline} (${next.maxTotalFiles} files, ${next.maxTotalLeads} leads, ${next.maxEstateAuditInlineFiles} inline)`);
      return;
    }
    if (!existsSync(args.baseline)) { console.error(`FAIL: ratchet baseline missing at ${args.baseline}`); process.exit(1); }
    const baseline = loadBaseline(args.baseline);
    let trusted = null;
    if (args.baseBaseline) {
      trusted = loadBaseline(args.baseBaseline, { rejectSymlink: true });
      const s1 = statSync(args.baseBaseline), s2 = statSync(args.baseline);
      if (realpathSync(args.baseBaseline) === realpathSync(args.baseline) || (s1.dev === s2.dev && s1.ino === s2.ino)) {
        throw new Error('--base-baseline must not resolve to the same file or hardlink inode as --baseline');
      }
    } else if (args.baseSha) {
      trusted = loadTrustedBaselineFromGit(args.root, args.baseline, args.baseSha);
    }
    const result = evaluateRatchet(scan, baseline, { trustedBaseBaseline: trusted });
    if (args.tighten) {
      if (!result.ok) {
        console.error('Cannot tighten while violations exist:\n' + result.violations.map((v) => `  - ${v}`).join('\n'));
        process.exit(1);
      }
      const key = Object.prototype.hasOwnProperty.call(baseline, 'grandfatheredFiles') ? 'grandfatheredFiles' : 'files';
      const next = buildBaselineFromScan(scan, key);
      writeFileSync(args.baseline, JSON.stringify(next, null, 2) + '\n');
      console.log(`Tightened baseline: files ${baseline.maxTotalFiles} -> ${next.maxTotalFiles}, leads ${baseline.maxTotalLeads} -> ${next.maxTotalLeads}`);
      return;
    }
    const s = scan.summary;
    if (args.json) {
      console.log(JSON.stringify({
        summary: s,
        baseline: {
          maxTotalFiles: baseline.maxTotalFiles, maxTotalLeads: baseline.maxTotalLeads,
          maxEstateAuditInlineFiles: baseline.maxEstateAuditInlineFiles,
        },
        baseBaselineChecked: trusted !== null, result,
      }, null, 2));
    } else if (result.ok) {
      console.log(
        `PASS source-grep ratchet: ${s.brittleImplementationGrepFiles}/${baseline.maxTotalFiles} files, `
        + `${s.brittleImplementationGrepLeads}/${baseline.maxTotalLeads} leads, `
        + `${s.estateAuditInlineFiles}/${baseline.maxEstateAuditInlineFiles} inline.`,
      );
    } else {
      console.error('FAIL source-grep ratchet:\n' + result.violations.map((v) => `  - ${v}`).join('\n'));
    }
    if (!result.ok) process.exit(1);
  } catch (err) {
    console.error(`ERROR: ${err?.message || err}`);
    process.exit(err?.code === 'TYPESCRIPT_UNAVAILABLE' ? 2 : 1);
  }
}

if (process.argv[1]) {
  const canon = (p) => { try { return pathToFileURL(realpathSync(resolve(p))).href; } catch { return pathToFileURL(resolve(p)).href; } };
  if (canon(fileURLToPath(import.meta.url)) === canon(process.argv[1])) main();
}
