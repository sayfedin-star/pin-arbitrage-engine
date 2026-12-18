#!/usr/bin/env node

/**
 * scripts/check-module-dag.mjs
 *
 * Architectural Integrity Gate (Acorn AST):
 *   1. Tarjan Strongly Connected Components (SCC) verification over ALL `.mjs`
 *      modules in `src/`, `scripts/`, and `workers/` -> enforces strictly `0` cycles,
 *      `0` broken relative imports, and `0` non-literal dynamic `import(...)` expressions.
 *   2. Exact Runtime-Only Export Reachability over `src/`, `scripts/`, `workers/`, and
 *      `.github/actions/` (tests/** NEVER keep runtime exports alive) -> enforces `0`
 *      non-exempt dead exports in `src/`, `scripts/`, and `.github/actions/` `.mjs` modules.
 *   3. Behavioral Testing & Runtime Hygiene:
 *      - `0` `readFileSync` / `readFile` / `node:fs` source-regex checks under `tests/`.
 *      - `0` hardcoded `93.184.216.34` or public IPv4 URL/host dials under `tests/`.
 *      - `0` legacy `newborn_daily_anchors` or retired `newborn_rule_profiles` queries anywhere in runtime `src/`, `scripts/`, or `workers/`.
 *      - `0` raw `${...}::jsonb` casts and `0` legacy `(#>> '{}')::jsonb` unwraps in `src/`, `scripts/`, or `workers/`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  collectMjsFiles,
  walkAllTestFiles,
  parseModuleInfo,
  inspectTestFileAstHygiene,
  inspectRuntimeRawJsonbHygiene
} from './lib/dag-ast-hygiene.mjs';
import { inspectRepositoryFileHygiene, inspectStaticImportClosure } from './lib/dag-file-hygiene.mjs';
import { computeDeadExports } from './lib/dag-dead-exports.mjs';
import { CANONICAL_V6_MIGRATIONS, getCanonicalV6Migrations } from './lib/migrate-cleanup.mjs';

export { inspectStaticImportClosure };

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

      if (component.length > 1 || (adj.get(v) || []).includes(v)) {
        sccs.push(component);
      }
    }
  };

  for (const v of adj.keys()) {
    if (!indices.has(v)) {
      strongConnect(v);
    }
  }

  return sccs;
}

export function verifyAcyclicModuleDag(rootDir = process.cwd(), { checkDeadExports = true } = {}) {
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

  for (const filePath of allGraphFiles) {
    const info = parseModuleInfo(filePath);
    parsedByFile.set(filePath, info);
    const rel = path.relative(absRoot, filePath).replace(/\\/g, '/');
    for (const miss of info.missingImports) {
      missingImports.push(`${rel} -> ${miss}`);
    }
    for (const dyn of info.nonLiteralDynamicImports) {
      nonLiteralDynamicImports.push(`${rel} (${dyn})`);
    }
    if (runtimeSet.has(filePath)) {
      adj.set(filePath, info.deps);
      runtimeParsedByFile.set(filePath, info);
    }
  }

  // 1. Tarjan SCC check over src/, scripts/, workers/, .github/actions/
  const rawSccs = findStronglyConnectedComponents(adj);
  const sccs = rawSccs.map((comp) =>
    comp.map((f) => path.relative(absRoot, f).replace(/\\/g, '/')).sort()
  );

  // 2. Strict Prod-Dead Exports check over runtime files ONLY (tests/** excluded)
  const srcPrefix = path.resolve(absRoot, 'src') + path.sep;
  const scriptsPrefix = path.resolve(absRoot, 'scripts') + path.sep;
  const workersPrefix = path.resolve(absRoot, 'workers') + path.sep;
  const actionsPrefix = path.resolve(absRoot, '.github', 'actions') + path.sep;
  const deadExports = checkDeadExports
    ? computeDeadExports({ absRoot, runtimeParsedByFile })
    : [];

  // 3. Test & runtime hygiene checks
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

  const anchorTableViolations = [];
  const rawJsonbViolations = [];
  const migrationsPrefix = path.resolve(absRoot, 'scripts', 'migrations') + path.sep;
  const selfPath = path.resolve(absRoot, 'scripts', 'check-module-dag.mjs');
  const hygieneHelperPath = path.resolve(absRoot, 'scripts', 'lib', 'dag-ast-hygiene.mjs');
  const jsonbHygienePath = path.resolve(absRoot, 'scripts', 'lib', 'dag-jsonb-hygiene.mjs');
  for (const rf of runtimeFiles) {
    if (rf.startsWith(migrationsPrefix) || rf === selfPath || rf === hygieneHelperPath || rf === jsonbHygienePath) continue;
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
  }

  const fileHygiene = inspectRepositoryFileHygiene(absRoot);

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

  const migrationParityViolations = [];
  const migrationsDir = path.resolve(absRoot, 'scripts', 'migrations');
  if (fs.existsSync(migrationsDir)) {
    const rawSqlFiles = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
    const discovered = getCanonicalV6Migrations(migrationsDir);
    if (discovered.length !== 1) {
      migrationParityViolations.push(`Expected strictly 1 canonical migration in scripts/migrations/, found ${discovered.length} [${rawSqlFiles.join(', ')}]`);
    }
    if (rawSqlFiles.length !== discovered.length) {
      migrationParityViolations.push(`Unparseable migration filename(s) in scripts/migrations/: [${rawSqlFiles.join(', ')}]`);
    }
    const repoMigrationsDir = path.resolve(path.dirname(selfPath), 'migrations');
    if (migrationsDir === repoMigrationsDir) {
      const expected = CANONICAL_V6_MIGRATIONS.map((m) => `${m.version}_${m.name}.sql`);
      const actual = discovered.map((m) => `${m.version}_${m.name}.sql`);
      if (actual.length !== expected.length || actual.some((f, i) => f !== expected[i])) {
        migrationParityViolations.push(`Migration parity mismatch: disk=[${actual.join(', ')}] vs CANONICAL_V6_MIGRATIONS=[${expected.join(', ')}]`);
      }
    }
  }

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
    liveVerifierThirdPartyImports,
    migrationParityViolations,
    locViolations: fileHygiene.locViolations,
    crlfViolations: fileHygiene.crlfViolations,
    bomViolations: fileHygiene.bomViolations
  };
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
      `0 SCCs, 0 non-literal dynamic imports, 0 dead exports in src/ & scripts/, ` +
      `0 fs-read checks in tests/, 0 public-IP dials in tests/, 0 retired table refs, ` +
      `0 raw ::jsonb violations, 0 >=500 LOC, 0 CRLF, 0 BOM (${elapsedMs}ms).`
    );
    process.exit(0);
  }

  console.error('❌ [DAG & HYGIENE GATE FAILED]');
  if (report.missingImports.length > 0) {
    console.error(`  - Missing relative imports (${report.missingImports.length}):`);
    for (const m of report.missingImports) console.error(`      ${m}`);
  }
  if (report.nonLiteralDynamicImports.length > 0) {
    console.error(`  - Non-literal dynamic import() expressions (${report.nonLiteralDynamicImports.length}):`);
    for (const d of report.nonLiteralDynamicImports) console.error(`      ${d}`);
  }
  if (report.sccs.length > 0) {
    console.error(`  - Circular Strongly Connected Components (${report.sccs.length}):`);
    for (const comp of report.sccs) console.error(`      [${comp.join(' -> ')}]`);
  }
  if (report.deadExports.length > 0) {
    console.error(`  - Dead exports in src/ & scripts/ (${report.totalDeadExportCount} across ${report.deadExports.length} files):`);
    for (const entry of report.deadExports) {
      console.error(`      ${entry.file}: ${entry.exports.join(', ')}`);
    }
  }
  if (report.testReadFileSyncViolations.length > 0) {
    console.error(`  - Forbidden fs/readFile usage in tests/ (${report.testReadFileSyncViolations.length}):`);
    for (const f of report.testReadFileSyncViolations) console.error(`      ${f}`);
  }
  if (report.testPublicIpViolations.length > 0) {
    console.error(`  - Forbidden public IP dial in tests/ (${report.testPublicIpViolations.length}):`);
    for (const f of report.testPublicIpViolations) console.error(`      ${f}`);
  }
  if (report.anchorTableViolations.length > 0) {
    console.error(`  - Forbidden retired table reference (newborn_daily_anchors / newborn_rule_profiles) (${report.anchorTableViolations.length}):`);
    for (const f of report.anchorTableViolations) console.error(`      ${f}`);
  }
  if (report.rawJsonbViolations.length > 0) {
    console.error(`  - Forbidden raw ::jsonb cast or (#>> '{}')::jsonb unwrap (${report.rawJsonbViolations.length}):`);
    for (const v of report.rawJsonbViolations) console.error(`      ${v}`);
  }
  if (report.liveVerifierThirdPartyImports.length > 0) {
    console.error(`  - Forbidden third-party imports in bare-Node live verifier closure (${report.liveVerifierThirdPartyImports.length}):`);
    for (const v of report.liveVerifierThirdPartyImports) console.error(`      ${v}`);
  }
  if (report.migrationParityViolations.length > 0) {
    console.error(`  - Migration parity violations (${report.migrationParityViolations.length}):`);
    for (const v of report.migrationParityViolations) console.error(`      ${v}`);
  }
  if (report.locViolations.length > 0) {
    console.error(`  - First-party files >= 500 LOC (${report.locViolations.length}):`);
    for (const v of report.locViolations) console.error(`      ${v}`);
  }
  if (report.crlfViolations.length > 0) {
    console.error(`  - Forbidden CR (0x0d) / CRLF line endings (${report.crlfViolations.length}):`);
    for (const v of report.crlfViolations) console.error(`      ${v}`);
  }
  if (report.bomViolations.length > 0) {
    console.error(`  - Forbidden UTF-8 BOM (0xEF 0xBB 0xBF) (${report.bomViolations.length}):`);
    for (const v of report.bomViolations) console.error(`      ${v}`);
  }
  process.exit(1);
}
