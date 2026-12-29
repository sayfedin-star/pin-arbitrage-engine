/**
 * tests/244-pr06-iron-gates.test.mjs
 *
 * PR-06 Wave 3 Iron Gates Regression & Proof Suite (`<= 490 NL`, 0 `node:fs` reads, 0 public IPs):
 *   - 244.0: Wave 2 Zero-Shim Seam Closure & `verifyMigrationsDirectoryParity` / `resolveStaticString` pre-split
 *   - 244.1: Iron Gate G1 — L0..L6 upward DAG edge ban & strict runtime `dependencies` lock
 *   - 244.2: Iron Gate G2 — AST outer-`sql` transaction leak guard (`.begin`, `.savepoint`, `.transaction`,
 *            `runInTx`, `runInRetryableTx`, `runInSavepoint`, `attachTransactionBridge`, nested closures)
 *   - 244.3: Iron Gate G3 — `scripts/patch-postgres.mjs --check` (strict read-only) & fail-closed apply
 *   - 244.4: Iron Gate G5 — Declarative AST retired-symbol guard (25 V6-001+V6-014 symbols & strict SQL-context AST scoping)
 *   - 244.5: Iron Gate G6 — Zero-heuristic fail-closed SQL `.catch()` guard (positive + negative + cross-file factory)
 *   - 244.6: Full live repository `verifyAcyclicModuleDag(process.cwd())` Iron Gate pass
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import * as acorn from 'acorn';

import * as checkDagMod from '../scripts/check-module-dag.mjs';
import { verifyMigrationsDirectoryParity } from '../scripts/lib/dag-migration-parity.mjs';
import {
  classifyModuleLayerForTest,
  inspectRuntimeDependenciesLock
} from '../scripts/lib/dag-layer-gate.mjs';
import {
  inspectTxLeakHygieneForTest,
  inspectSilentSqlCatchHygieneForTest
} from '../scripts/lib/dag-db-safety-hygiene.mjs';
import {
  getRetiredSymbolRegistryForTest,
  inspectFileRetiredSymbolsForTest
} from '../scripts/lib/dag-retired-symbols.mjs';
import { resolveStaticString } from '../scripts/lib/dag-test-hygiene.mjs';
import { inspectRuntimeRegexHygieneForTest } from '../scripts/lib/dag-regex-hygiene.mjs';
import { patchPostgresFiles } from '../scripts/patch-postgres.mjs';
import * as compHelpersMod from '../src/modules/creators/competitors-crud-helpers.mjs';
import * as folderCreatorsSqlMod from '../src/modules/keywords/folders-creators-sql.mjs';
import {
  normalizeCreatorFilter,
  normalizeCreatorRoleFilter,
  normalizeCreatorSurfaceFilter
} from '../src/lib/validators.mjs';
import { readTempFileText, withTempSyntheticRepo } from './helpers/mock-harness.mjs';

const parseMod = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
const PATCH_SCRIPT = path.resolve(process.cwd(), 'scripts', 'patch-postgres.mjs');

const BASE_PG_CONN = `  function nextWrite(fn) {\n    const x = socket.write(chunk, fn)\n    nextWriteTimer !== null && clearImmediate(nextWriteTimer)\n    chunk = nextWriteTimer = null\n    return x\n  }\n  async function closed(hadError) {\n    incoming = Buffer.alloc(0)\n    remaining = 0\n    incomings = null\n    clearImmediate(nextWriteTimer)\n    socket.removeListener('data', data)\n    socket.removeListener('connect', connected)\n    idleTimer.cancel()\n    lifeTimer.cancel()\n    connectTimer.cancel()\n\n    socket.removeAllListeners()\n    socket = null\n  }\n      type = types[i]\n      parameters[i] = x = type in options.serializers\n        ? options.serializers[type](x)\n        : '' + x`;
const BASE_PG_INDEX = `      } catch (e) {\n        await (name\n          ? sql\`rollback to \${ sql(name) }\`\n          : sql\`rollback\`\n        )\n        throw e instanceof PostgresError && e.code === '25P02' && uncaughtError || e\n      }`;

function runPatchCli(cwd, args = []) {
  try {
    const out = execFileSync(process.execPath, [PATCH_SCRIPT, ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
    return { status: 0, stdout: out, stderr: '' };
  } catch (err) {
    return { status: err.status ?? 1, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
  }
}

describe('244.0 Wave 2 Zero-Shim Closure & Pre-Split Verification', () => {
  it('verifies zero temporary bridge shims remain and verifyMigrationsDirectoryParity / resolveStaticString moved cleanly', () => {
    for (const sym of ['normalizeCreatorFilter', 'normalizeCreatorSurfaceFilter', 'normalizeCreatorRoleFilter']) {
      assert.equal(sym in compHelpersMod, false, `Temporary shim ${sym} must be deleted from competitors-crud-helpers.mjs`);
      assert.equal(sym in folderCreatorsSqlMod, false, `Temporary shim ${sym} must be deleted from folders-creators-sql.mjs`);
    }
    assert.equal(normalizeCreatorFilter('watchlisted'), 'watchlisted');
    assert.equal(normalizeCreatorSurfaceFilter('displaced_vault'), 'displaced_vault');
    assert.equal(normalizeCreatorRoleFilter('origin'), 'origin');

    assert.equal('verifyMigrationsDirectoryParity' in checkDagMod, false, 'check-module-dag.mjs must have 0 forwarding shim');
    const parity = verifyMigrationsDirectoryParity();
    assert.equal(parity.ok, true);
    assert.ok(parity.migrations.length >= 13);

    const ast = parseMod("const parts = ['(a+)+', '$']; const r = new RegExp(parts.join('')); void r;");
    assert.equal(resolveStaticString(parseMod("['a', 'b'].join('-')").body[0].expression), 'a-b');
    assert.ok(inspectRuntimeRegexHygieneForTest(ast, 'src/demo.mjs').length > 0);
  });
});

describe('244.1 Iron Gate G1 — L0..L6 Layer Enforcement & Runtime Dependency Lock', () => {
  it('classifies all L0..L6 boundaries and rejects every upward edge + runtime dependency drift', async () => {
    assert.equal(classifyModuleLayerForTest('src/utils.mjs'), 0);
    assert.equal(classifyModuleLayerForTest('src/lib/validators.mjs'), 0);
    assert.equal(classifyModuleLayerForTest('src/domain/normalizers.mjs'), 0);
    assert.equal(classifyModuleLayerForTest('src/db/client.mjs'), 1);
    assert.equal(classifyModuleLayerForTest('src/http/security-and-response.mjs'), 1);
    assert.equal(classifyModuleLayerForTest('src/core/pinterest/trends-client.mjs'), 2);
    assert.equal(classifyModuleLayerForTest('src/modules/workspaces/context.mjs'), 3);
    assert.equal(classifyModuleLayerForTest('src/modules/pins/dossier-reader.mjs'), 4);
    assert.equal(classifyModuleLayerForTest('src/routes/pins.mjs'), 5);
    assert.equal(classifyModuleLayerForTest('src/ui/dashboard/index.mjs'), 5);
    assert.equal(classifyModuleLayerForTest('src/plugins/api-routes.mjs'), 5);
    assert.equal(classifyModuleLayerForTest('src/server.mjs'), 6);
    assert.equal(classifyModuleLayerForTest('scripts/check-module-dag.mjs'), 6);
    assert.equal(classifyModuleLayerForTest('.github/actions/notify-fanout/main.mjs'), 6);

    const upwardFixtures = [
      ['L0->L1', { 'src/lib/a.mjs': "import { x } from '../db/b.mjs'; export const a = x;\n", 'src/db/b.mjs': 'export const x = 1;\n' }],
      ['L1->L2', { 'src/http/a.mjs': "import { x } from '../core/b.mjs'; export const a = x;\n", 'src/core/b.mjs': 'export const x = 1;\n' }],
      ['L2->L3', { 'src/core/a.mjs': "import { x } from '../modules/workspaces/b.mjs'; export const a = x;\n", 'src/modules/workspaces/b.mjs': 'export const x = 1;\n' }],
      ['L3->L4', { 'src/modules/workspaces/a.mjs': "import { x } from '../pins/b.mjs'; export const a = x;\n", 'src/modules/pins/b.mjs': 'export const x = 1;\n' }],
      ['L4->L5', { 'src/modules/pins/a.mjs': "import { x } from '../../routes/b.mjs'; export const a = x;\n", 'src/routes/b.mjs': 'export const x = 1;\n' }],
      ['L5->L6', { 'src/routes/a.mjs': "import { x } from '../../scripts/b.mjs'; export const a = x;\n", 'scripts/b.mjs': 'export const x = 1;\n' }],
      ['L0->L1 dynamic', { 'src/domain/a.mjs': "export const load = () => import('../db/b.mjs');\n", 'src/db/b.mjs': 'export const x = 1;\n' }]
    ];
    for (const [label, files] of upwardFixtures) {
      await withTempSyntheticRepo('pae-g1-up-', files, (root) => {
        const rep = checkDagMod.verifyAcyclicModuleDag(root, { checkDeadExports: false });
        assert.equal(rep.ok, false, `G1 must reject upward edge ${label}`);
        assert.equal(rep.layerEdgeViolations.length, 1, `Expected 1 upward violation for ${label}`);
      });
    }

    await withTempSyntheticRepo('pae-g1-ok-', {
      'package.json': JSON.stringify({ type: 'module', dependencies: { fastify: '^5.2.1', postgres: '3.4.9', undici: '^8.11.2' } }) + '\n',
      'src/lib/l0.mjs': 'export const l0 = 1;\n',
      'src/db/l1.mjs': "import { l0 } from '../lib/l0.mjs'; export const l1 = l0 + 1;\n",
      'src/core/l2.mjs': "import { l1 } from '../db/l1.mjs'; export const l2 = l1 + 1;\n",
      'src/modules/workspaces/l3.mjs': "import { l2 } from '../../core/l2.mjs'; export const l3 = l2 + 1;\n",
      'src/modules/pins/l4.mjs': "import { l3 } from '../workspaces/l3.mjs'; export const l4 = l3 + 1;\n",
      'src/routes/l5.mjs': "import { l4 } from '../modules/pins/l4.mjs'; export const l5 = l4 + 1;\n",
      'src/server.mjs': "import { l5 } from './routes/l5.mjs'; export const app = l5;\n"
    }, (root) => {
      const rep = checkDagMod.verifyAcyclicModuleDag(root);
      assert.equal(rep.ok, true, `Clean L6->L0 DAG must pass: ${JSON.stringify(rep)}`);
      assert.deepEqual(rep.layerEdgeViolations, []);
      assert.deepEqual(rep.dependencyLockViolations, []);
    });

    await withTempSyntheticRepo('pae-g1-extra-dep-', {
      'package.json': JSON.stringify({ type: 'module', dependencies: { fastify: '^5.2.1', postgres: '3.4.9', undici: '^8.11.2', lodash: '^4.17.21' } }) + '\n',
      'src/server.mjs': 'export const ok = 1;\n'
    }, (root) => {
      const rep = checkDagMod.verifyAcyclicModuleDag(root);
      assert.equal(rep.ok, false);
      assert.ok(rep.dependencyLockViolations.some((v) => v.includes('lodash')));
    });

    await withTempSyntheticRepo('pae-g1-missing-dep-', {
      'package.json': JSON.stringify({ type: 'module', dependencies: { fastify: '^5.2.1', postgres: '3.4.9' } }) + '\n'
    }, (root) => {
      const v = inspectRuntimeDependenciesLock(root, { requirePackageJson: true });
      assert.ok(v.some((m) => m.includes('undici')));
    });
  });
});

describe('244.2 Iron Gate G2 — Outer-sql Transaction Leak Guard', () => {
  it('catches all outer-sql tx leak variants and allows clean tx usage, typeof checks & lexical shadowing', async () => {
    const badTxSnippets = [
      ['.begin tagged template', 'export const f = (sql) => sql.begin(async (tx) => { await sql`SELECT 1`; });'],
      ['.begin function expr + custom param', 'export const f = (db) => db.begin(async function (inner) { return db.unsafe("SELECT 1"); });'],
      ['runInTx jsonbParam(sql)', 'export const f = (sql, x) => runInTx(sql, async (tx) => tx`SELECT ${jsonbParam(sql, x)}`);'],
      ['runInTx execComposedSql(sql)', 'export const f = (sql) => runInTx(sql, async (tx) => execComposedSql(sql, ["SELECT 1"]));'],
      ['runInRetryableTx object arg leak', 'export const f = (sql) => runInRetryableTx(sql, async (tx) => helper({ sql, id: 1 }));'],
      ['nested closure leak', 'export const f = (sql) => runInTx(sql, async (tx) => { const run = () => sql`SELECT 1`; return run(); });'],
      ['.savepoint outer tx leak', 'export const f = (tx) => tx.savepoint("sp1", async (sp) => { await tx`SELECT 1`; });'],
      ['runInSavepoint outer tx leak', 'export const f = (tx) => runInSavepoint(tx, "sp1", async (sp) => helper(tx));'],
      ['attachTransactionBridge chained', 'export const f = (raw) => attachTransactionBridge(raw).begin(async (tx) => { await raw`SELECT 1`; });'],
      ['attachTransactionBridge aliased', 'export const f = (raw) => { const b = attachTransactionBridge(raw); return b.begin(async (tx) => raw`SELECT 1`); };'],
      ['local callback ref leak', 'export const f = (sql) => { const work = async (tx) => sql`SELECT 1`; return runInTx(sql, work); };'],
      ['local alias inside callback', 'export const f = (sql) => runInTx(sql, async (tx) => { const leaked = sql; await leaked`SELECT 1`; });'],
      ['sql.transaction array leak', 'export const f = (sql) => sql.transaction([(tx) => sql`SELECT 1`]);']
    ];
    for (const [label, src] of badTxSnippets) {
      const v = inspectTxLeakHygieneForTest(parseMod(src), src, 'src/modules/pins/bad.mjs');
      assert.ok(v.length > 0, `Gate G2 must reject tx leak: ${label}`);
    }

    const cleanTxSnippets = [
      'export const f = (sql, x) => runInTx(sql, async (tx) => { if (typeof sql === "function" && typeof sql.begin === "function") await tx`SELECT ${jsonbParam(tx, x)}`; });',
      'export const f = (sql) => runInTx(sql, async (tx) => tx.savepoint("sp1", async (sp) => sp`SELECT 1`));',
      'export const f = (sql) => runInTx(sql, async (sql) => sql`SELECT 1`);',
      'export const f = (sql) => runInTx(sql, async (tx) => { const sub = (sql) => sql`SELECT 1`; return sub(tx); });',
      'export const f = (sql, opts) => runInTx(sql, async (tx) => helper({ sql: tx, tag: opts.sql }));'
    ];
    for (const src of cleanTxSnippets) {
      assert.deepEqual(inspectTxLeakHygieneForTest(parseMod(src), src, 'src/modules/pins/ok.mjs'), []);
    }

    await withTempSyntheticRepo('pae-g2-dag-', {
      'src/modules/pins/leak.mjs': 'export const leak = (sql, x) => runInTx(sql, async (tx) => tx`SELECT ${jsonbParam(sql, x)}`);\n',
      'src/server.mjs': "import { leak } from './modules/pins/leak.mjs'; export { leak };\n"
    }, (root) => {
      const rep = checkDagMod.verifyAcyclicModuleDag(root, { checkDeadExports: false });
      assert.equal(rep.ok, false);
      assert.equal(rep.txLeakViolations.length, 1);
    });
  });
});

describe('244.3 Iron Gate G3 — patch-postgres.mjs --check & Fail-Closed Apply', () => {
  it('enforces read-only --check and fail-closed exit 1 on missing/unpatched/upstream-changed files', async () => {
    const liveCheck = runPatchCli(process.cwd(), ['--check']);
    assert.equal(liveCheck.status, 0, `Live repo --check must pass: ${liveCheck.stderr}`);

    let patchedConn = '';
    let patchedIndex = '';
    await withTempSyntheticRepo('pae-g3-ok-', {
      'node_modules/postgres/package.json': JSON.stringify({ name: 'postgres', version: '3.4.9' }),
      'node_modules/postgres/src/connection.js': BASE_PG_CONN,
      'node_modules/postgres/src/index.js': BASE_PG_INDEX
    }, async (root) => {
      const pre = runPatchCli(root, ['--check']);
      assert.equal(pre.status, 1, 'Unpatched repo must fail --check');
      assert.equal(await readTempFileText(path.join(root, 'node_modules/postgres/src/connection.js')), BASE_PG_CONN);

      const applied = runPatchCli(root, []);
      assert.equal(applied.status, 0, `Apply must succeed on postgres@3.4.9: ${applied.stderr}`);

      const post = runPatchCli(root, ['--check']);
      assert.equal(post.status, 0, `Patched repo must pass --check: ${post.stderr}`);
      patchedConn = await readTempFileText(path.join(root, 'node_modules/postgres/src/connection.js'));
      patchedIndex = await readTempFileText(path.join(root, 'node_modules/postgres/src/index.js'));
    });

    await withTempSyntheticRepo('pae-g3-partial-', {
      'node_modules/postgres/package.json': JSON.stringify({ name: 'postgres', version: '3.4.9' }),
      'node_modules/postgres/src/connection.js': patchedConn,
      'node_modules/postgres/src/index.js': BASE_PG_INDEX
    }, (root) => {
      const partial = patchPostgresFiles(root, { check: true });
      assert.equal(partial.ok, false);
      assert.equal(partial.nextWrite, 'already_patched');
      assert.equal(partial.closed, 'already_patched');
      assert.equal(partial.bindNonMutating, 'already_patched');
      assert.equal(partial.rollback, 'unpatched');
      assert.equal(runPatchCli(root, ['--check']).status, 1, 'Partial 3/4 patch must fail --check');
    });

    const tamperedConn = `// [pae-postgres-patch:nextWrite-null-socket]\n${BASE_PG_CONN}`;
    await withTempSyntheticRepo('pae-g3-corrupted-unpatched-body-', {
      'node_modules/postgres/package.json': JSON.stringify({ name: 'postgres', version: '3.4.9' }),
      'node_modules/postgres/src/connection.js': tamperedConn,
      'node_modules/postgres/src/index.js': patchedIndex
    }, async (root) => {
      const checkRes = patchPostgresFiles(root, { check: true });
      assert.equal(checkRes.ok, false);
      assert.equal(checkRes.nextWrite, 'corrupted_patch');
      assert.equal(runPatchCli(root, ['--check']).status, 1, 'Marker-only + unpatched body must fail --check');

      const applyRes = patchPostgresFiles(root, { check: false });
      assert.equal(applyRes.ok, false);
      assert.equal(applyRes.nextWrite, 'corrupted_patch');
      assert.equal(runPatchCli(root, []).status, 1, 'Marker-only + unpatched body must fail apply');
      assert.equal(await readTempFileText(path.join(root, 'node_modules/postgres/src/connection.js')), tamperedConn);
    });

    const markerOnlyConn = '// [pae-postgres-patch:nextWrite-null-socket]\n// [pae-postgres-patch:closed-null-socket]\n// [pae-postgres-patch:bind-non-mutating]\n';
    const tamperedIndex = `// [pae-postgres-patch:rollback-catch]\n${BASE_PG_INDEX}`;
    await withTempSyntheticRepo('pae-g3-corrupted-marker-only-', {
      'node_modules/postgres/package.json': JSON.stringify({ name: 'postgres', version: '3.4.9' }),
      'node_modules/postgres/src/connection.js': markerOnlyConn,
      'node_modules/postgres/src/index.js': tamperedIndex
    }, async (root) => {
      for (const check of [true, false]) {
        const res = patchPostgresFiles(root, { check });
        assert.equal(res.ok, false);
        assert.equal(res.nextWrite, 'corrupted_patch');
        assert.equal(res.closed, 'corrupted_patch');
        assert.equal(res.bindNonMutating, 'corrupted_patch');
        assert.equal(res.rollback, 'corrupted_patch');
      }
      assert.equal(runPatchCli(root, ['--check']).status, 1);
      assert.equal(runPatchCli(root, []).status, 1);
      assert.equal(await readTempFileText(path.join(root, 'node_modules/postgres/src/index.js')), tamperedIndex);
    });

    await withTempSyntheticRepo('pae-g3-missing-', {}, (root) => {
      assert.equal(runPatchCli(root, []).status, 1, 'Apply must fail closed on missing_files');
      assert.equal(runPatchCli(root, ['--check']).status, 1, '--check must fail closed on missing_files');
      assert.equal(patchPostgresFiles(root).ok, false);
    });

    await withTempSyntheticRepo('pae-g3-changed-', {
      'node_modules/postgres/package.json': JSON.stringify({ name: 'postgres', version: '3.5.0' }),
      'node_modules/postgres/src/connection.js': '// upstream rewritten\n',
      'node_modules/postgres/src/index.js': BASE_PG_INDEX
    }, (root) => {
      assert.equal(runPatchCli(root, []).status, 1, 'Apply must fail closed on skipped_upstream_changed');
      assert.equal(runPatchCli(root, ['--check']).status, 1, '--check must fail closed on skipped_upstream_changed');
    });
  });
});

describe('244.4 Iron Gate G5 — Declarative AST Retired-Symbol Guard', () => {
  it('enforces all 61 retired V6-001, V6-014, PR-12/V6-018, PR-13/V6-017 & PR-14 symbols across literals + JS AST identifiers with hygiene drop scoping', async () => {
    const reg = getRetiredSymbolRegistryForTest();
    assert.equal(reg.length, 61);
    const names = reg.map((r) => r.symbol);
    assert.ok(names.includes('pin_visual_search_cache') && names.includes('competitor_seed_pins') && names.includes('STAGE7_CUTOFF_REACHED') && names.includes('idx_ctp_active_mod20') && names.includes('allowCooldownProbe') && names.includes('FLEET_PIDGETS_CONCURRENCY') && names.includes('pidgetsCooldownState') && names.includes('payload_budget') && names.includes('idx_pdm_pin_date_desc_cov') && names.includes('idx_ksp_ws_active_pin'));

    for (const sym of names) {
      const src = `export const q = (sql) => sql\`SELECT ${sym} FROM t\`;`;
      assert.ok(inspectFileRetiredSymbolsForTest(parseMod(src), src, 'src/modules/pins/bad.mjs').some((m) => m.includes(sym)), `G5 must catch ${sym} in SQL`);
    }
    const globalV614 = [
      'cluster_arbitrage_metrics', 'rookie_creators_count', 'auto_watchlisted_count', 'auto_promoted_count',
      'snowball_hops_executed', 'snowball_parent_pin_id', 'snowball_hop', 'individual_prod_score',
      'recgpt_transition_score', 'sequence_role', 'owner_user_id', 'competitor_seed_pins',
      'DEFAULT_OVERNIGHT_TAIL_CUTOFF_UTC', 'parseOvernightTailCutoffUtc', 'evaluateOvernightTailCutoff',
      'STAGE7_CUTOFF_REACHED', 'stage7_cutoff_reached',
      'idx_ksp_hashtext_mod20', 'idx_ctp_active_mod20', 'idx_wnp_active_mod20', 'idx_ww_pin_active_mod20',
      'allowCooldownProbe', 'createFleetPidgetsCooldownState', 'executeFleetCooldownChunkLoop', 'queryDueVelocityMod20Buckets',
      'FLEET_PIDGETS_CONCURRENCY', 'FLEET_PIDGETS_PACE_MIN_MS', 'FLEET_PIDGETS_PACE_MAX_MS',
      'FLEET_PIDGETS_BACKOFF_SCHEDULE_MS', 'FLEET_PIDGETS_MAX_COOLDOWN_BUDGET_MS',
      'fetchCampaignTrackedPinsForWorker', 'fetchWatchlistPinsForWorker', 'fetchNewbornInboxPinsForWorker',
      'fetchCreatorTrackedPinsForWorker', 'fetchFullSweepWatchlistBoardPinsForWorker',
      'resolveSteadyFleetPaceMs', 'resolveFleetCooldownWaitPlan', 'due_mod20_buckets', 'dueMod20Buckets',
      'shard_salt', 'shardSalt', 'pidgetsCooldownRecovery', 'pidgetsCooldownState', 'payload_budget', 'idx_pdm_pin_date_desc_cov', 'idx_ksp_ws_active_pin'
    ];
    for (const sym of globalV614) {
      const nonSql = `export const k = '${sym}';`;
      assert.ok(inspectFileRetiredSymbolsForTest(parseMod(nonSql), nonSql, 'src/bad.mjs').some((m) => m.includes(sym)), `Global retired ${sym} must fail outside SQL`);
    }
    // P1-10 JS AST identifier enforcement: declarations, class methods/fields, property keys, member calls, imports & exports
    const jsAstRetiredSnippets = [
      ['class method def', 'export class CB { allowCooldownProbe() { return true; } }', ['allowCooldownProbe']],
      ['class field def', 'export class CB { pidgetsCooldownState = null; }', ['pidgetsCooldownState']],
      ['member call', 'export const f = (cb) => cb.allowCooldownProbe();', ['allowCooldownProbe']],
      ['object property key', 'export const cfg = { shardSalt: 1, due_mod20_buckets: [] };', ['shardSalt', 'due_mod20_buckets']],
      ['named import list', "import { createFleetPidgetsCooldownState, fetchCampaignTrackedPinsForWorker, FLEET_PIDGETS_CONCURRENCY } from './x.mjs'; export const y = [createFleetPidgetsCooldownState, fetchCampaignTrackedPinsForWorker, FLEET_PIDGETS_CONCURRENCY];", ['createFleetPidgetsCooldownState', 'fetchCampaignTrackedPinsForWorker', 'FLEET_PIDGETS_CONCURRENCY']],
      ['aliased import', "import { resolveSteadyFleetPaceMs as pace } from './x.mjs'; export const p = pace;", ['resolveSteadyFleetPaceMs']],
      ['named export', 'const x = 1; export { x as pidgetsCooldownRecovery };', ['pidgetsCooldownRecovery']]
    ];
    for (const [label, src, expectedSyms] of jsAstRetiredSnippets) {
      const found = inspectFileRetiredSymbolsForTest(parseMod(src), src, 'src/bad.mjs');
      for (const s of expectedSyms) {
        assert.ok(found.some((m) => m.includes(s)), `G5 JS AST must catch ${label} (${s}): ${JSON.stringify(found)}`);
      }
    }
    // P1-11 migrate-data-hygiene.mjs index-drop allowlist (strictly scoped to that single file + kind==='index')
    const hygieneOkSrc = [
      "const DROPS = [{ col: 'has_idx_ksp_hashtext_mod20', name: 'public.idx_ksp_hashtext_mod20', dropConcurrent: (db) => db`DROP INDEX CONCURRENTLY IF EXISTS public.idx_ksp_hashtext_mod20;`, dropTx: (db) => db`DROP INDEX IF EXISTS public.idx_ksp_hashtext_mod20;` }];",
      "export const f = (sql) => sql`SELECT to_regclass('public.idx_ctp_active_mod20') IS NOT NULL AS has_idx_ctp_active_mod20`;",
      'export { DROPS };'
    ].join('\n');
    assert.deepEqual(inspectFileRetiredSymbolsForTest(parseMod(hygieneOkSrc), hygieneOkSrc, 'scripts/lib/migrate-data-hygiene.mjs'), []);
    const hygieneBadCreate = "export const f = (sql) => sql`CREATE INDEX IF NOT EXISTS idx_ksp_hashtext_mod20 ON public.keyword_serp_positions (pin_id)`;";
    assert.ok(inspectFileRetiredSymbolsForTest(parseMod(hygieneBadCreate), hygieneBadCreate, 'scripts/lib/migrate-data-hygiene.mjs').length > 0);
    const otherFileDrop = "export const f = (sql) => sql`DROP INDEX CONCURRENTLY IF EXISTS public.idx_ksp_hashtext_mod20;`;";
    assert.ok(inspectFileRetiredSymbolsForTest(parseMod(otherFileDrop), otherFileDrop, 'scripts/lib/other.mjs').length > 0);
    const sqlOnlyV614 = ['min_save_count', 'watchlist_pins_related_limit', 'newborn_max_daily_campaigns', 'extraction_targets', 'watchlist_pins_auto_related_enabled'];
    for (const sym of sqlOnlyV614) {
      const sqlSnippets = [
        `export const q = (sql) => sql\`SELECT ${sym} FROM workspace_settings\`;`,
        `export const q = (txOrSql) => txOrSql\`SELECT ${sym} FROM workspace_settings\`;`,
        `export const q = (dbSql) => dbSql\`SELECT ${sym} FROM workspace_settings\`;`,
        `export const q = (ctx) => ctx.sql\`SELECT ${sym} FROM workspace_settings\`;`,
        `export const q = (tx) => tx.unsafe('SELECT ${sym} FROM workspace_settings');`,
        `export const q = (tx) => tx.unsafe('SELECT ' + '${sym.slice(0, 6)}' + '${sym.slice(6)}');`,
        `export const q = (tx) => tx.unsafe(\`SELECT \${'${sym.slice(0, 6)}' + '${sym.slice(6)}'}\`);`,
        `export const q = (sql) => makeRawSqlFragment(sql, 'SELECT ${sym}');`,
        `import { makeRawSqlFragment as rawFrag } from '../../lib/sql-guards.mjs'; export const q = (s) => rawFrag(s, 'SELECT ${sym}');`,
        `import * as sg from '../../lib/sql-guards.mjs'; export const q = (s) => sg.makeRawSqlFragment(s, 'SELECT ${sym}');`
      ];
      for (const src of sqlSnippets) {
        assert.ok(inspectFileRetiredSymbolsForTest(parseMod(src), src, 'src/bad.mjs').some((m) => m.includes(sym)), `G5 sqlContextOnly must catch ${sym} in: ${src}`);
      }
    }
    const advBypasses = [
      "export const q = (tx) => { const col = 'min_save_count'; const s = `SELECT ${col}`; return tx.unsafe(s); };",
      "export const q = (tx) => { const a = 'min_'; const b = 'save_count'; const s = 'SELECT ' + a + b; return tx.unsafe(s); };",
      "export const q = (tx) => { const parts = ['SELECT ', 'min_save_count']; return tx.unsafe(parts.join('')); };",
      "export const q = (tx) => { const u = 'unsafe'; return tx[u]('SELECT min_save_count'); };",
      "import * as sg from '../../lib/sql-guards.mjs'; export const q = (s) => { const k = 'makeRawSqlFragment'; return sg[k](s, 'SELECT extraction_targets'); };",
      "export const q = (tx, c) => { const s = 'SELECT min_save_count'; return tx.unsafe(c ? s : 'SELECT 1'); };",
      "export const q = (tx) => { const s = 'SELECT min_save_count'; return tx.unsafe.apply(tx, [s]); };",
      "export const q = (tx) => { const u = tx.unsafe; return u('SELECT extraction_targets'); };",
      "export const q = (tx) => { const { unsafe } = tx; return unsafe('SELECT extraction_targets'); };",
      "export const q = (tx) => tx.unsafe.bind(tx)('SELECT min_save_count');",
      "import { makeRawSqlFragment as rawFrag } from '../../lib/sql-guards.mjs'; export const q = (s) => { const fn = rawFrag.bind(null); return fn(s, 'SELECT min_save_count'); };"
    ];
    for (const src of advBypasses) {
      assert.ok(inspectFileRetiredSymbolsForTest(parseMod(src), src, 'src/bad.mjs').length > 0, `G5 must catch P1-1 bypass: ${src}`);
    }
    const splitSrc = "export const q = 'SELECT * FROM ' + 'app_' + 'settings';";
    assert.ok(inspectFileRetiredSymbolsForTest(parseMod(splitSrc), splitSrc, 'src/bad.mjs').some((m) => m.includes('app_settings')));
    const disallowedRegclass = "export const q = \"SELECT to_regclass('public.app_settings')\";";
    assert.ok(inspectFileRetiredSymbolsForTest(parseMod(disallowedRegclass), disallowedRegclass, 'src/bad.mjs').length > 0);

    const safeNonSql = [
      '/** Retired: pin_visual_search_cache, app_settings, cluster_arbitrage_metrics, extraction_targets */\nexport const ok = 1;\n',
      "export const q = `SELECT to_regclass('public.newborn_daily_anchors'), to_regclass('public.newborn_rule_profiles'), to_regclass('public.competitor_seed_pins'), to_regclass('public.idx_ctp_active_mod20'), to_regclass('public.idx_ksp_hashtext_mod20'), to_regclass('public.idx_wnp_active_mod20'), to_regclass('public.idx_ww_pin_active_mod20'), to_regclass('public.idx_pdm_pin_date_desc_cov'), to_regclass('public.idx_ksp_ws_active_pin')`;",
      "export const RETIRED_WORKSPACE_SETTING_KEYS = new Set(['min_save_count', 'watchlist_pins_related_limit', 'watchlist_pins_auto_related_enabled', 'newborn_max_daily_campaigns', 'extraction_targets']);",
      "export const RETIRED_SETTINGS_WIRE_KEYS = ['min_save_count', 'watchlist_pins_related_limit', 'watchlist_pins_auto_related_enabled', 'newborn_max_daily_campaigns', 'extraction_targets'];",
      "export const f = (searchParams, WORKSPACE_OPERATIONAL_DEFAULTS) => [searchParams.get('min_save_count'), WORKSPACE_OPERATIONAL_DEFAULTS.extraction_targets];"
    ];
    for (const src of safeNonSql) {
      assert.deepEqual(inspectFileRetiredSymbolsForTest(parseMod(src), src, 'src/modules/workspaces/ok.mjs'), []);
    }
    assert.deepEqual(inspectFileRetiredSymbolsForTest(parseMod("const x = 'app_settings';"), "const x = 'app_settings';", 'scripts/migrations/001_clean_schema.sql'), []);

    const pr08Reg = [...reg, Object.freeze({ symbol: 'legacy_future_dropped_table', kind: 'table', retiredIn: 'V6-015', allowRegclassCheck: false })];
    const pr08Bad = 'export const q = (sql) => sql`SELECT * FROM legacy_future_dropped_table`;';
    assert.ok(inspectFileRetiredSymbolsForTest(parseMod(pr08Bad), pr08Bad, 'src/bad.mjs', { registry: pr08Reg }).some((m) => m.includes('legacy_future_dropped_table')));
  });
});

describe('244.5 Iron Gate G6 — Zero-Heuristic Fail-Closed SQL .catch() Guard', () => {
  it('rejects silent/partial/unverified SQL .catch() handlers and allows fatal guards, unconditional throws, teardowns & verified factories', async () => {
    const badCatchSnippets = [
      ['empty sql catch', 'export const f = (sql) => sql`SELECT 1`.catch(() => []);'],
      ['tx.unsafe non-teardown', 'export const f = (tx) => tx.unsafe("DELETE FROM t").catch(() => {});'],
      ['SQL helper log-only', 'export const f = (sql) => loadRows(sql, 1).catch((err) => { console.warn(err); return []; });'],
      ['Debate 2 callback param delegation', 'export const f = (sql, captureDbErr) => loadRows({ sql }).catch((err) => { captureDbErr(err); return []; });'],
      ['unverified callback identifier', 'export const f = (sql, guardQueryTimeout) => loadRows(sql).catch(guardQueryTimeout);'],
      ['comment suppression ignored', 'export const f = (sql) => sql`SELECT 1`.catch((err) => { /* gate-ignore */ return []; });'],
      ['fatal check without throw', 'export const f = (sql) => sql`SELECT 1`.catch((err) => { if (isFatalPgSqlError(err)) console.error(err); return []; });'],
      ['negated fatal check', 'export const f = (sql) => sql`SELECT 1`.catch((err) => { if (!isFatalPgSqlError(err)) throw err; return []; });'],
      ['narrowed && fatal check', 'export const f = (sql) => sql`SELECT 1`.catch((err) => { if (isFatalPgSqlError(err) && err.code === "42P01") throw err; return []; });'],
      ['early return before fatal check', 'export const f = (sql) => sql`SELECT 1`.catch((err) => { if (err.message === "timeout") return []; if (isFatalPgSqlError(err)) throw err; });'],
      ['process.exit(0)', 'export const f = (sql) => sql`SELECT 1`.catch(() => { process.exit(0); });'],
      ['stored SQL promise var', 'export async function f(sql) { const p = sql`SELECT 1`; return p.catch(() => []); }'],
      ['2-arg .then silent SQL', 'export const f = (sql) => sql`SELECT 1`.then((r) => r, () => []);'],
      ['2-arg .then helper log-only', 'export const f = (sql) => loadRows(sql).then((r) => r, (err) => { console.warn(err); return null; });'],
      ['2-arg .then narrowed fatal check', 'export const f = (sql) => sql`SELECT 1`.then((r) => r, (err) => { if (isFatalPgSqlError(err) && err.code === "42P01") throw err; return []; });'],
      ['2-arg .then unguarded envelope', 'export async function f(sql) { const s = sql`SELECT 1`.then(() => ({ ok: true }), (err) => ({ ok: false, err })); return s; }'],
      ['allSettled discarded SQL', 'export async function f(sql) { await Promise.allSettled([sql`SELECT 1`]); }'],
      ['allSettled swallowed SQL filter', 'export async function f(sql) { const res = await Promise.allSettled([loadRows(sql)]); return res.filter((r) => r.status === "fulfilled"); }'],
      ['allSettled narrowed fatal check', 'export async function f(sql) { const res = await Promise.allSettled([loadRows(sql)]); for (const r of res) { if (r.status === "rejected" && isFatalPgSqlError(r.reason) && r.reason.code === "42P01") throw r.reason; } }'],
      ['allSettled 2nd SQL slot unguarded', 'export async function f(sql) { const [a, b] = await Promise.allSettled([loadA(sql), loadB(sql)]); if (a.status === "rejected" && isFatalPgSqlError(a.reason)) throw a.reason; return b; }'],
      ['allSettled pushed SQL opts array', 'export async function f(opts) { const fetchOpts = { sql: opts.sql }; const tasks = []; tasks.push(load(fetchOpts)); const [out] = await Promise.all([Promise.allSettled(tasks)]); return out; }']
    ];
    for (const [label, src] of badCatchSnippets) {
      const v = inspectSilentSqlCatchHygieneForTest(parseMod(src), src, 'src/modules/pins/bad.mjs');
      assert.ok(v.length > 0, `Gate G6 must reject silent SQL catch: ${label}`);
    }

    const cleanCatchSnippets = [
      'export const f = (sql) => sql`SELECT 1`.catch((err) => { if (isFatalPgSqlError(err)) throw err; return []; });',
      'export const f = (sql) => sql`SELECT 1`.catch((err) => { if (isRethrowablePgError(err)) throw err; return []; });',
      'export const f = (sql) => sql`SELECT 1`.catch((err) => { console.error(err); throw err; });',
      'export const f = (sql) => runJob(sql).catch((err) => { console.error(err); process.exit(1); });',
      'export async function f(sql) { let finErr = null; await rel(sql).catch((e) => { if (isFatalPgSqlError(e) && !finErr) finErr = e; }); if (finErr) throw finErr; }',
      'export const f = (sql, tx, reservedConn, n) => [sql.end({ timeout: 2 }).catch(() => {}), reservedConn.release().catch(() => {}), sql.unsafe("ROLLBACK").catch(() => {}), tx.unsafe(`ROLLBACK TO SAVEPOINT ${n}`).catch(() => {}), sql`SELECT pg_advisory_unlock(${n});`.catch(() => {})];',
      'export async function f(sql, req, env) { const body = await req.json().catch(() => ({})); const row = await loadOne(sql); await tripBreaker(env, row.id).catch(() => {}); return body; }',
      'export const f = (sql) => sql`SELECT 1`.then((r) => r, (err) => { if (isFatalPgSqlError(err)) throw err; return []; });',
      'export const f = (sql, u) => [sql`SELECT 1`.then((r) => r, null), sql`SELECT 1`.then((r) => r, undefined), fetchUrl(u).then((r) => r, () => null), sql.end({ timeout: 2 }).then(() => {}, () => {})];',
      'export async function f(sql) { const p = sql`SELECT 1`; const s = p.then(() => ({ ok: true, err: null }), (err) => ({ ok: false, err })); const o = await s; if (o && !o.ok && isFatalPgSqlError(o.err)) throw o.err; }',
      'export async function f(urls) { return await Promise.allSettled(urls.map((u) => fetchUrl(u))); }',
      'export async function f(sql) { const rows = await sql`SELECT url FROM t`; return await Promise.allSettled(rows.map((r) => fetchUrl(r.url))); }',
      'export async function f(sql) { const res = await Promise.allSettled([loadRows(sql)]); for (const r of res) { if (r.status === "rejected" && isFatalPgSqlError(r.reason)) throw r.reason; } return res; }',
      'export async function f(sql) { const res = await Promise.allSettled([loadRows(sql)]); const bad = res.find((r) => r.status === "rejected" && isFatalPgSqlError(r.reason)); if (bad) throw bad.reason; return res; }',
      'export async function f(sql, u) { const [httpRes, dbRes] = await Promise.allSettled([fetchUrl(u), loadRows(sql)]); if (dbRes.status === "rejected" && isFatalPgSqlError(dbRes.reason)) throw dbRes.reason; return [httpRes, dbRes]; }',
      'export async function f(opts) { const fetchOpts = { sql: opts.sql }; const tasks = []; tasks.push(load(fetchOpts)); const [out] = await Promise.all([Promise.allSettled(tasks)]); for (const r of out) { if (r.status === "rejected" && isFatalPgSqlError(r.reason)) throw r.reason; } return out; }'
    ];
    for (const src of cleanCatchSnippets) {
      assert.deepEqual(inspectSilentSqlCatchHygieneForTest(parseMod(src), src, 'src/modules/pins/ok.mjs'), []);
    }

    // Cross-file AST-verified helper factory: passes when fail-closed, rejects when broken
    await withTempSyntheticRepo('pae-g6-factory-ok-', {
      'src/modules/keywords/factory.mjs': 'export function makeHandler(lbl) { return (err) => { if (isFatalPgSqlError(err)) throw err; console.warn(lbl); }; }\n',
      'src/modules/newborn/caller.mjs': "import { makeHandler } from '../keywords/factory.mjs'; export const run = (sql) => sql`SELECT 1`.catch(makeHandler('ok'));\n",
      'src/server.mjs': "import { run } from './modules/newborn/caller.mjs'; export { run };\n"
    }, (root) => {
      const rep = checkDagMod.verifyAcyclicModuleDag(root, { checkDeadExports: false });
      assert.equal(rep.ok, true, `Verified fail-closed factory must pass: ${JSON.stringify(rep.silentCatchViolations)}`);
    });

    await withTempSyntheticRepo('pae-g6-factory-bad-', {
      'src/modules/keywords/factory.mjs': 'export function makeBadHandler(lbl) { return (err) => { console.warn(lbl, err); }; }\n',
      'src/modules/newborn/caller.mjs': "import { makeBadHandler } from '../keywords/factory.mjs'; export const run = (sql) => sql`SELECT 1`.catch(makeBadHandler('bad'));\n",
      'src/server.mjs': "import { run } from './modules/newborn/caller.mjs'; export { run };\n"
    }, (root) => {
      const rep = checkDagMod.verifyAcyclicModuleDag(root, { checkDeadExports: false });
      assert.equal(rep.ok, false);
      assert.equal(rep.silentCatchViolations.length, 1);
    });
  });
});

describe('244.6 Full Live Repository Iron Gate Verification', () => {
  it('passes verifyAcyclicModuleDag(process.cwd()) with 0 G1/G2/G5/G6/dead-export/SCC/LOC/CRLF/BOM violations', () => {
    const rep = checkDagMod.verifyAcyclicModuleDag(process.cwd());
    assert.equal(rep.ok, true, `Live DAG gate failed: ${JSON.stringify(rep, null, 2)}`);
    assert.deepEqual(rep.layerEdgeViolations, []);
    assert.deepEqual(rep.dependencyLockViolations, []);
    assert.deepEqual(rep.txLeakViolations, []);
    assert.deepEqual(rep.silentCatchViolations, []);
    assert.deepEqual(rep.retiredSymbolViolations, []);
    assert.equal(rep.totalDeadExportCount, 0);
  });
});
