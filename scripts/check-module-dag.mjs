#!/usr/bin/env node

/**
 * scripts/check-module-dag.mjs
 *
 * Architectural Integrity Gate (Acorn AST, `<= 418 NL`):
 *   1. Tarjan SCC verification over ALL `.mjs` modules in `src/`, `scripts/`, `workers/`, `.github/actions/`.
 *   2. Exact Runtime-Only Export Reachability (`0` non-exempt dead exports in `src/`, `scripts/`, `.github/actions/`).
 *   3. Behavioral Testing & Runtime Hygiene:
 *      - `0` `node:fs` / `globalThis['process']` / `getBuiltinModule` fs-read bypasses & `0` public IPv4 dials under `tests/`.
 *      - `0` retired table references, `0` raw/unsafe/concat/double-encoded JSONB violations (`R2-GT-P1-03`).
 *      - `0` Pulse `jsonb_object_agg` + `CROSS JOIN` / multi-lateral Cartesian joins (`R2-GT-P1-02`).
 *      - `0` `x-html`/`innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write` across `src/ui/**` & `public/**` (`R2-GT-P1-04`).
 *      - Dynamic `scripts/migrations/*.sql` parity, contiguous 001..N prefixes, 0 retired V5 files & DDL hygiene (`R2-GT-P0-01`/`R2-GT-P1-01`).
 *      - Permanently locked Wave-4 line caps (`<= 418 NL` prod/scripts/shell & `<= 490 NL` tests), `0` CRLF, `0` BOM (`R2-GT-P1-06`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  collectMjsFiles,
  walkAllTestFiles,
  parseModuleInfo,
  inspectTestFileAstHygiene,
  inspectRuntimeRawJsonbHygiene,
  inspectRuntimeDomXssHygiene
} from './lib/dag-ast-hygiene.mjs';
import { inspectRepositoryFileHygiene, inspectStaticImportClosure } from './lib/dag-file-hygiene.mjs';
import { computeDeadExports } from './lib/dag-dead-exports.mjs';
import { inspectPulseDirectorySqlHygiene, inspectPulseFileSqlHygiene } from './lib/dag-pulse-sql-hygiene.mjs';
import { inspectRepoRegexHygiene } from './lib/dag-regex-hygiene.mjs';
import { CANONICAL_V6_MIGRATIONS, RETIRED_V5_MIGRATION_FILES, getCanonicalV6Migrations } from './lib/migrate-cleanup.mjs';
import { splitSqlStatements, isConcurrentlyStatement } from './lib/migrate-sql-parser.mjs';
import { stripSqlCommentsAndLiterals } from '../src/db/sql-readonly.mjs';

export { inspectStaticImportClosure, inspectPulseFileSqlHygiene };

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_MIGRATIONS_DIR = path.resolve(SELF_DIR, 'migrations');
const STRICT_MIGRATION_RE = /^(\d{3})_([a-z0-9_]+)\.sql$/;
const RETIRED_V5_SET = new Set(RETIRED_V5_MIGRATION_FILES.map((f) => f.toLowerCase()));
const MANUAL_TX_STMT_RE = /^(?:BEGIN(?:\s+(?:WORK|TRANSACTION|ISOLATION|READ|DEFERRABLE|NOT\s+DEFERRABLE)[\s\S]*)?|START\s+TRANSACTION\b[\s\S]*|COMMIT(?:\s+(?:WORK|TRANSACTION)[\s\S]*)?)$/i;
const DELETE_SM_RE = /\bDELETE\s+FROM\s+(?:public\.)?"?schema_migrations"?\b/i;

/**
 * Dynamic `scripts/migrations/*.sql` parity & DDL hygiene verifier (`R2-GT-P0-01` / `R2-GT-P1-01`).
 */
export function verifyMigrationsDirectoryParity(
  migrationsDir = REPO_MIGRATIONS_DIR,
  { checkCanonicalParity = null } = {}
) {
  const absDir = path.resolve(migrationsDir);
  const violations = [];
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    return { ok: false, violations: [`Migrations directory does not exist: ${absDir}`], migrations: [] };
  }

  const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const parsed = [];

  for (const entry of entries) {
    if (!entry.isFile()) {
      violations.push(`Stray non-file / subdirectory in migrations directory: ${entry.name}`);
      continue;
    }
    if (!/\.sql$/i.test(entry.name)) {
      violations.push(`Stray non-.sql file in migrations directory: ${entry.name}`);
      continue;
    }
    if (RETIRED_V5_SET.has(entry.name.toLowerCase())) {
      violations.push(`Retired V5/legacy migration file present on disk: ${entry.name}`);
    }
    const fullPath = path.join(absDir, entry.name);
    const rawBuf = fs.readFileSync(fullPath);
    if (rawBuf.includes(0x0d)) {
      violations.push(`${entry.name}: contains forbidden CR (0x0d) / CRLF line endings (LF-only required)`);
    }
    if (rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf) {
      violations.push(`${entry.name}: contains forbidden UTF-8 BOM (0xEF 0xBB 0xBF)`);
    }
    const sqlText = rawBuf.toString('utf8');
    let hasManualTx = false;
    let hasConcurrently = false;
    let hasDeleteSm = false;
    for (const stmt of splitSqlStatements(sqlText)) {
      if (!hasManualTx) {
        const cleanTx = stripSqlCommentsAndLiterals(stmt, { stripQuotedLiterals: false, stripDollarQuotes: true }).trim();
        if (MANUAL_TX_STMT_RE.test(cleanTx)) hasManualTx = true;
      }
      if (!hasConcurrently && isConcurrentlyStatement(stmt)) hasConcurrently = true;
      if (!hasDeleteSm) {
        const cleanDel = stripSqlCommentsAndLiterals(stmt, { stripQuotedLiterals: false, stripDollarQuotes: false });
        if (DELETE_SM_RE.test(cleanDel)) hasDeleteSm = true;
      }
      if (hasManualTx && hasConcurrently && hasDeleteSm) break;
    }
    if (hasManualTx) violations.push(`${entry.name}: contains forbidden manual BEGIN/COMMIT transaction control`);
    if (hasConcurrently) violations.push(`${entry.name}: contains forbidden CONCURRENTLY DDL statement`);
    if (hasDeleteSm) violations.push(`${entry.name}: contains forbidden DELETE FROM schema_migrations statement`);

    const m = STRICT_MIGRATION_RE.exec(entry.name);
    if (!m) {
      violations.push(`Unparseable or non-canonical migration filename (expected ^(\\d{3})_[a-z0-9_]+\\.sql$): ${entry.name}`);
      continue;
    }
    parsed.push({ filename: entry.name, version: m[1], num: Number(m[1]), name: m[2] });
  }

  parsed.sort((a, b) => (a.num !== b.num ? a.num - b.num : a.filename.localeCompare(b.filename)));
  if (parsed.length === 0) {
    violations.push('Migrations directory contains 0 valid canonical .sql migrations');
  } else {
    if (parsed[0].filename !== '001_clean_schema.sql') {
      violations.push(`First canonical migration must be 001_clean_schema.sql, found ${parsed[0].filename}`);
    }
    const seenPrefixes = new Set();
    const uniqueByPrefix = [];
    for (const item of parsed) {
      if (seenPrefixes.has(item.version)) {
        violations.push(`Duplicate numeric migration prefix ${item.version}: ${item.filename}`);
      } else {
        seenPrefixes.add(item.version);
        uniqueByPrefix.push(item);
      }
    }
    for (let i = 0; i < uniqueByPrefix.length; i++) {
      const expectedNum = i + 1;
      if (uniqueByPrefix[i].num !== expectedNum) {
        const expectedPfx = String(expectedNum).padStart(3, '0');
        violations.push(`Non-contiguous migration prefix: expected ${expectedPfx}_*.sql, found ${uniqueByPrefix[i].filename}`);
        break;
      }
    }
  }

  const isSameDir = process.platform === 'win32'
    ? absDir.toLowerCase() === REPO_MIGRATIONS_DIR.toLowerCase()
    : absDir === REPO_MIGRATIONS_DIR;
  const shouldCheckRepoParity = checkCanonicalParity !== null ? Boolean(checkCanonicalParity) : isSameDir;
  if (shouldCheckRepoParity) {
    const discovered = getCanonicalV6Migrations(absDir);
    const expected = CANONICAL_V6_MIGRATIONS.map((m) => `${m.version}_${m.name}.sql`);
    const actual = parsed.map((m) => m.filename);
    const discoveredNames = discovered.map((m) => `${m.version}_${m.name}.sql`);
    if (actual.length !== expected.length || actual.some((f, i) => f !== expected[i])) {
      violations.push(`Migration parity mismatch: disk=[${actual.join(', ')}] vs CANONICAL_V6_MIGRATIONS=[${expected.join(', ')}]`);
    }
    if (discoveredNames.length !== actual.length || discoveredNames.some((f, i) => f !== actual[i])) {
      violations.push(`Migration discovery mismatch: getCanonicalV6Migrations=[${discoveredNames.join(', ')}] vs disk=[${actual.join(', ')}]`);
    }
  }

  return { ok: violations.length === 0, violations, migrations: parsed.map((m) => m.filename) };
}

function findStronglyConnectedComponents(adj) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];

  const strongConnect = (v) => {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of (adj.get(v) || [])) {
      if (!adj.has(w)) continue;
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      if (component.length > 1 || (adj.get(v) || []).includes(v)) sccs.push(component);
    }
  };

  for (const v of adj.keys()) {
    if (!indices.has(v)) strongConnect(v);
  }
  return sccs;
}

function collectPublicShellJsFiles(absRoot) {
  const out = [];
  const paeShell = path.resolve(absRoot, 'public', 'pae-shell.js');
  if (fs.existsSync(paeShell)) out.push(paeShell);
  const shellDir = path.resolve(absRoot, 'public', 'shell');
  if (fs.existsSync(shellDir)) {
    for (const entry of fs.readdirSync(shellDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.js')) out.push(path.resolve(shellDir, entry.name));
    }
  }
  return out.sort();
}

export function verifyAcyclicModuleDag(
  rootDir = process.cwd(),
  { checkDeadExports = true, maxProdNewlines = null, maxTestNewlines = null, enforceWave4Caps = true } = {}
) {
  const absRoot = path.resolve(rootDir);
  const runtimeFiles = collectMjsFiles(absRoot, ['src', 'scripts', 'workers', '.github/actions']);
  const testFiles = walkAllTestFiles(absRoot);
  const allGraphFiles = [...new Set([...runtimeFiles, ...testFiles])];

  const runtimeSet = new Set(runtimeFiles);
  const adj = new Map();
  const missingImports = [];
  const nonLiteralDynamicImports = [];
  const parsedByFile = new Map();
  const runtimeParsedByFile = new Map();

  const allGraphFileSet = new Set(allGraphFiles);
  for (const filePath of allGraphFiles) {
    const info = parseModuleInfo(filePath, { knownExistingFiles: allGraphFileSet });
    parsedByFile.set(filePath, info);
    const rel = path.relative(absRoot, filePath).replace(/\\/g, '/');
    for (const miss of info.missingImports) missingImports.push(`${rel} -> ${miss}`);
    for (const dyn of info.nonLiteralDynamicImports) nonLiteralDynamicImports.push(`${rel} (${dyn})`);
    if (runtimeSet.has(filePath)) {
      adj.set(filePath, info.deps);
      runtimeParsedByFile.set(filePath, info);
    }
  }

  const sccs = findStronglyConnectedComponents(adj).map((comp) =>
    comp.map((f) => path.relative(absRoot, f).replace(/\\/g, '/')).sort()
  );
  const deadExports = checkDeadExports ? computeDeadExports({ absRoot, runtimeParsedByFile }) : [];

  const testReadFileSyncViolations = [];
  const testPublicIpViolations = [];
  const mockHarnessAbs = path.resolve(absRoot, 'tests', 'helpers', 'mock-harness.mjs');
  for (const tf of testFiles) {
    const parsed = parsedByFile.get(tf) || parseModuleInfo(tf);
    const rel = path.relative(absRoot, tf).replace(/\\/g, '/');
    const isMockHarness = path.resolve(tf) === mockHarnessAbs;
    const { hasFsReadViolation, hasPublicIpViolation } = inspectTestFileAstHygiene(parsed.ast, parsed.code, { isMockHarness });
    if (hasFsReadViolation) testReadFileSyncViolations.push(rel);
    if (hasPublicIpViolation) testPublicIpViolations.push(rel);
  }

  const srcPrefix = path.resolve(absRoot, 'src') + path.sep;
  const uiPrefix = path.resolve(absRoot, 'src', 'ui') + path.sep;
  const scriptsPrefix = path.resolve(absRoot, 'scripts') + path.sep;
  const workersPrefix = path.resolve(absRoot, 'workers') + path.sep;
  const actionsPrefix = path.resolve(absRoot, '.github', 'actions') + path.sep;
  const migrationsPrefix = path.resolve(absRoot, 'scripts', 'migrations') + path.sep;
  const exemptSelfFiles = new Set([
    path.resolve(absRoot, 'scripts', 'check-module-dag.mjs'),
    path.resolve(absRoot, 'scripts', 'lib', 'dag-ast-hygiene.mjs'),
    path.resolve(absRoot, 'scripts', 'lib', 'dag-jsonb-hygiene.mjs'),
    path.resolve(absRoot, 'scripts', 'lib', 'dag-pulse-sql-hygiene.mjs'),
    path.resolve(absRoot, 'scripts', 'lib', 'dag-test-hygiene.mjs'),
    path.resolve(absRoot, 'scripts', 'lib', 'ui-alpine-static-check.mjs')
  ]);

  const anchorTableViolations = [];
  const rawJsonbViolations = [];
  const domXssViolations = [];

  for (const rf of runtimeFiles) {
    if (rf.startsWith(migrationsPrefix) || exemptSelfFiles.has(rf)) continue;
    const parsed = parsedByFile.get(rf) || parseModuleInfo(rf);
    const txt = parsed.code;
    const rel = path.relative(absRoot, rf).replace(/\\/g, '/');
    const stripped = txt
      .replace(/to_regclass\(\s*\\?['"]public\.newborn_daily_anchors\\?['"]\s*\)/gi, '')
      .replace(/to_regclass\(\s*\\?['"]public\.newborn_rule_profiles\\?['"]\s*\)/gi, '');
    if (/\b(?:newborn_daily_anchors|newborn_rule_profiles|newborn_candidates|newborn_rookie_accounts|newborn_candidate_snapshots|keyword_guided_capsules|seed_guided_search_capsules|pa_topic_clusters_page)\b/i.test(stripped)) {
      anchorTableViolations.push(rel);
    }
    if (rf.startsWith(srcPrefix) || rf.startsWith(scriptsPrefix) || rf.startsWith(workersPrefix) || rf.startsWith(actionsPrefix)) {
      rawJsonbViolations.push(...inspectRuntimeRawJsonbHygiene(parsed.ast, txt, rel));
    }
    if (rf.startsWith(uiPrefix)) {
      domXssViolations.push(...inspectRuntimeDomXssHygiene(parsed.ast, rel, { checkHtmlAttr: true, code: txt }));
    }
  }

  const publicShellFiles = collectPublicShellJsFiles(absRoot);
  for (const pubJs of publicShellFiles) {
    const info = parseModuleInfo(pubJs, { sourceType: 'script' });
    parsedByFile.set(pubJs, info);
    const rel = path.relative(absRoot, pubJs).replace(/\\/g, '/');
    domXssViolations.push(...inspectRuntimeDomXssHygiene(info.ast, rel, { checkHtmlAttr: true, code: info.code }));
  }

  const regexReDoSViolations = inspectRepoRegexHygiene(absRoot, [...runtimeFiles, ...publicShellFiles], parsedByFile);
  const pulseSqlViolations = inspectPulseDirectorySqlHygiene(absRoot, runtimeFiles, parsedByFile);
  const fileHygiene = inspectRepositoryFileHygiene(absRoot, { maxProdNewlines, maxTestNewlines, enforceWave4Caps });

  const liveVerifierEntry = path.resolve(absRoot, 'scripts', 'verify-live-readonly.mjs');
  const liveVerifierClosure = fs.existsSync(liveVerifierEntry)
    ? inspectStaticImportClosure(liveVerifierEntry, absRoot, { parsedByFile })
    : null;
  const liveVerifierThirdPartyImports = liveVerifierClosure
    ? [
        ...liveVerifierClosure.bareThirdPartySpecifiers.map((e) => `${e.from} -> ${e.specifier}`),
        ...liveVerifierClosure.dynamicThirdPartySpecifiers.map((e) => `${e.from} -> import(${e.specifier})`)
      ]
    : [];

  const migrationsDir = path.resolve(absRoot, 'scripts', 'migrations');
  const migrationParityViolations = fs.existsSync(migrationsDir)
    ? verifyMigrationsDirectoryParity(migrationsDir).violations
    : [];

  const totalDeadExportCount = deadExports.reduce((sum, entry) => sum + entry.exports.length, 0);
  const ok =
    missingImports.length === 0 &&
    nonLiteralDynamicImports.length === 0 &&
    sccs.length === 0 &&
    totalDeadExportCount === 0 &&
    testReadFileSyncViolations.length === 0 &&
    testPublicIpViolations.length === 0 &&
    anchorTableViolations.length === 0 &&
    rawJsonbViolations.length === 0 &&
    pulseSqlViolations.length === 0 &&
    domXssViolations.length === 0 &&
    regexReDoSViolations.length === 0 &&
    liveVerifierThirdPartyImports.length === 0 &&
    migrationParityViolations.length === 0 &&
    fileHygiene.locViolations.length === 0 &&
    fileHygiene.crlfViolations.length === 0 &&
    fileHygiene.bomViolations.length === 0;

  return {
    ok,
    scannedRuntimeFiles: runtimeFiles.length,
    scannedTestFiles: testFiles.length,
    scannedHygieneFiles: fileHygiene.scannedHygieneFiles,
    missingImports,
    nonLiteralDynamicImports,
    sccs,
    deadExports,
    totalDeadExportCount,
    testReadFileSyncViolations,
    testPublicIpViolations,
    anchorTableViolations,
    rawJsonbViolations,
    pulseSqlViolations,
    domXssViolations,
    regexReDoSViolations,
    liveVerifierThirdPartyImports,
    migrationParityViolations,
    locViolations: fileHygiene.locViolations,
    crlfViolations: fileHygiene.crlfViolations,
    bomViolations: fileHygiene.bomViolations
  };
}

function logViolationGroup(label, items) {
  if (!items || items.length === 0) return;
  console.error(`  - ${label} (${items.length}):`);
  for (const item of items) console.error(`      ${item}`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const startedAt = performance.now();
  const report = verifyAcyclicModuleDag(process.cwd());
  const elapsedMs = (performance.now() - startedAt).toFixed(1);

  if (report.ok) {
    console.log(
      `✅ [DAG & HYGIENE GATE PASSED] ${report.scannedRuntimeFiles} runtime .mjs files, ` +
      `${report.scannedTestFiles} test files, ${report.scannedHygieneFiles} hygiene-checked files, ` +
      `0 SCCs, 0 non-literal dynamic imports, 0 dead exports, 0 fs-read bypasses, 0 public-IP dials, ` +
      `0 retired table refs, 0 raw/unsafe ::jsonb, 0 Pulse jsonb_object_agg/CROSS JOIN, ` +
      `0 DOM XSS sinks, 0 ReDoS regexes, 0 migration violations, 0 LOC/CRLF/BOM (${elapsedMs}ms).`
    );
    process.exit(0);
  }

  console.error('❌ [DAG & HYGIENE GATE FAILED]');
  logViolationGroup('Missing relative imports', report.missingImports);
  logViolationGroup('Non-literal dynamic import() expressions', report.nonLiteralDynamicImports);
  logViolationGroup('Circular Strongly Connected Components', report.sccs.map((c) => `[${c.join(' -> ')}]`));
  logViolationGroup('Dead exports in src/ & scripts/', report.deadExports.map((e) => `${e.file}: ${e.exports.join(', ')}`));
  logViolationGroup('Forbidden fs/readFile usage in tests/', report.testReadFileSyncViolations);
  logViolationGroup('Forbidden public IP dial in tests/', report.testPublicIpViolations);
  logViolationGroup('Forbidden retired table reference', report.anchorTableViolations);
  logViolationGroup('Forbidden raw/unsafe/double-encoded JSONB', report.rawJsonbViolations);
  logViolationGroup('Forbidden Pulse jsonb_object_agg + CROSS JOIN/LATERAL', report.pulseSqlViolations);
  logViolationGroup('Forbidden DOM XSS sinks (x-html/innerHTML/outerHTML/insertAdjacentHTML/document.write)', report.domXssViolations);
  logViolationGroup('Catastrophic backtracking (ReDoS R1-R4) regexes', report.regexReDoSViolations);
  logViolationGroup('Forbidden third-party imports in bare-Node live verifier closure', report.liveVerifierThirdPartyImports);
  logViolationGroup('Migration parity & DDL hygiene violations', report.migrationParityViolations);
  logViolationGroup('File LOC cap violations', report.locViolations);
  logViolationGroup('Forbidden CR (0x0d) / CRLF line endings', report.crlfViolations);
  logViolationGroup('Forbidden UTF-8 BOM (0xEF 0xBB 0xBF)', report.bomViolations);
  process.exit(1);
}
