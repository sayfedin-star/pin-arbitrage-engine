/**
 * tests/pg16/helpers/pr41-system-settings-rollup-and-perf-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Proof Suite for PR #41 (`<= 490 NL`, 0 `node:fs`):
 *  1. Pillar 1+5 DB: `007_system_settings.sql` x2 `--force` + no-op idempotency, 45/0/4/4/7 sacred
 *     counts, `system_settings` singleton `id=1` (`fillfactor=80`, `23514` CHECK proofs on `id=2` &
 *     non-object JSONB), PK-only `domain_intelligence_rollup` (0 secondary indexes), store round-trip,
 *     `runOvernightPreflight` 4-stage outputs, and Stage 6 `runMaintenanceRetention` rollup fallback.
 *  2. Pillar 2: `listKeywords` workspace-wide + folder-scoped + multi-folder `top_n`/`is_active`
 *     parity, `keywordsScopeKpisCache` hit/bypass/epoch invalidation, and `EXPLAIN (FORMAT JSON)`
 *     proving 0 correlated `SubPlan` / lateral scan on `keyword_folder_items`.
 *  3. Pillar 3: `runDomainEnrichPlan` Rollup-First refresh before manifest collection & fresh
 *     `visibility_score DESC, total_saves DESC` manifest ordering.
 *  4. Pillar 4: `prunePinsDailyMetricsBatch` global orphan pruning (`retention_days=180` & `30`,
 *     hard 95d orphan floor, `gm.min_date` + Day-100 re-admission anchor, `retention_enabled=FALSE`,
 *     manual workspace orphan isolation).
 *  5. Pillar 6: `deletePinAtomicallyInWorkspace` preserving caller & sibling workspace tombstones in
 *     `keyword_ignored_pins` & `campaign_dismissed_pins` while purging UMP & `keyword_serp_daily_history`.
 *  6. Pillar 7: Natural PG16 `EXPLAIN (FORMAT JSON)` (0 `enable_seqscan=off`) proving
 *     `idx_ksdh_sig_entity_key` index scans & 0 Seq Scans on `keyword_serp_daily_history` across
 *     all 3 `LIKE 'sig:%'` queries (`batch-writer-joins.mjs:330`, `batch-writer-promotion-sql.mjs:188,211`).
 */

import assert from 'node:assert/strict';
import path from 'node:path';

import { runInSavepoint } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import { DEFAULT_OVERNIGHT_STAGES, OVERNIGHT_STAGE_KEYS, getSystemSettings, updateSystemSettings } from '../../../src/modules/system/system-settings-store.mjs';
import { keywordsScopeKpisCache, invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { listKeywords } from '../../../src/modules/keywords/serp-dossier-list.mjs';
import { runOvernightPreflight } from '../../../scripts/overnight-preflight.mjs';
import { runMaintenanceRetention } from '../../../scripts/maintenance-retention.mjs';
import { parseDomainEnrichArgs, runDomainEnrichPlan } from '../../../scripts/domain-enrich.mjs';
import { loadDomainManifestSnapshot } from '../../../scripts/lib/domain-enrich-manifest.mjs';
import { runTelemetryRetentionPruner } from '../../../src/modules/system/retention-pruner.mjs';
import { prunePinsDailyMetricsBatch } from '../../../src/modules/system/retention-pruner-pdm-queries.mjs';
import { deletePinAtomicallyInWorkspace } from '../../../src/routes/pins-helpers.mjs';
import { promoteUnresolvedGuestPinsBatch } from '../../../src/modules/pins/batch-writer-joins.mjs';
import { readTempFileText, withTempSyntheticRepo } from '../../helpers/mock-harness.mjs';
import { EXPECTED_V6_BASE_TABLE_COUNT, analyzeExplainPlan, createExplainRecorder } from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr41_rollback__');
const SP_ROLLBACK = new Error('__pg16_pr41_sp_rollback__');

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

async function withRolledBackSavepoint(tx, name, fn) {
  try {
    await runInSavepoint(tx, name, async (sp) => { await fn(sp); throw SP_ROLLBACK; });
  } catch (err) {
    if (err !== SP_ROLLBACK) throw err;
  }
}

async function createIsolatedWs(tx, slug, { retentionEnabled = false, retentionDays = 95 } = {}) {
  const [ws] = await tx`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`PG16 PR41 ${slug}`}, ${slug}, 'shield', FALSE) RETURNING id;`;
  await tx`INSERT INTO public.workspace_settings (workspace_id, retention_enabled, retention_days) VALUES (${ws.id}, ${retentionEnabled}, ${retentionDays});`;
  return Number(ws.id);
}

function parseKvLines(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const idx = line.indexOf('=');
    if (idx > 0) out[line.slice(0, idx)] = line.slice(idx + 1).replace(/\r$/, '');
  }
  return out;
}

function explainCaptured(tx, entry) {
  assert.ok(entry && Array.isArray(entry.strings), 'explainCaptured: missing captured SQL query');
  const head = `EXPLAIN (FORMAT JSON)\n${entry.strings[0]}`;
  const expTpl = Object.assign([head, ...entry.strings.slice(1)], { raw: [head, ...entry.strings.raw.slice(1)] });
  return tx(expTpl, ...entry.values);
}

function extractRootPlan(planRows) {
  const first = Array.isArray(planRows) ? planRows[0] : planRows;
  const root = Array.isArray(first?.['QUERY PLAN']) ? first['QUERY PLAN'][0] : first;
  assert.ok(root?.Plan, 'Expected valid PG16 EXPLAIN (FORMAT JSON) Plan root');
  return root.Plan;
}

function subtreeReferencesRelation(node, relName) {
  if (!node || typeof node !== 'object') return false;
  if (node['Relation Name'] === relName) return true;
  return Array.isArray(node.Plans) && node.Plans.some((c) => subtreeReferencesRelation(c, relName));
}

function assertNoCorrelatedKfiPlan(planRows, sqlText, label) {
  assert.equal(/LEFT\s+JOIN\s+LATERAL[\s\S]{0,400}keyword_folder_items/i.test(sqlText), false, `${label}: SQL must not use LEFT JOIN LATERAL on keyword_folder_items`);
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node['Parent Relationship'] === 'SubPlan' && subtreeReferencesRelation(node, 'keyword_folder_items')) {
      assert.fail(`${label}: forbidden correlated SubPlan scanning keyword_folder_items`);
    }
    if (node['Node Type'] === 'Nested Loop' && node['Join Type'] === 'Left' && Array.isArray(node.Plans) && node.Plans.length >= 2) {
      const inner = node.Plans[1];
      if (inner?.['Node Type'] === 'Aggregate' && subtreeReferencesRelation(inner, 'keyword_folder_items')) {
        assert.fail(`${label}: forbidden lateral Left Nested Loop Aggregate on keyword_folder_items`);
      }
    }
    if (Array.isArray(node.Plans)) for (const c of node.Plans) visit(c);
  };
  visit(extractRootPlan(planRows));
}

function countPlanIndexUses(planRows, indexName) {
  let count = 0;
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node['Index Name'] === indexName) count += 1;
    if (Array.isArray(node.Plans)) for (const c of node.Plans) visit(c);
  };
  visit(extractRootPlan(planRows));
  return count;
}

async function provePillar1And5SystemSettingsPreflightAndStage6(sql) {
  const force1 = await runMigrations({ sqlClient: sql, force: true });
  const force2 = await runMigrations({ sqlClient: sql, force: true });
  const noop = await runMigrations({ sqlClient: sql });
  const expectedMigCount = CANONICAL_V6_MIGRATIONS.length;
  assert.deepEqual([force1.applied, force2.applied, noop.applied, expectedMigCount], [expectedMigCount, expectedMigCount, 0, expectedMigCount], '007_system_settings.sql must replay idempotently across x2 --force + no-op');

  const [inv] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM pg_tables WHERE schemaname = 'public') AS tables,
      (SELECT COUNT(*)::int FROM pg_matviews WHERE schemaname = 'public') AS matviews,
      (SELECT COUNT(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.classid = 'pg_proc'::regclass AND d.deptype = 'e')) AS funcs,
      (SELECT COUNT(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT t.tgisinternal) AS triggers,
      (SELECT COUNT(*)::int FROM public.schema_migrations) AS migrations,
      (SELECT name FROM public.schema_migrations WHERE version = '007') AS mig007,
      (SELECT c.reloptions FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'system_settings') AS ss_opts,
      (SELECT ARRAY_AGG(indexname ORDER BY indexname) FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'domain_intelligence_rollup') AS dir_indexes;
  `;
  assert.deepEqual([inv.tables, inv.matviews, inv.funcs, inv.triggers, inv.migrations, inv.mig007], [EXPECTED_V6_BASE_TABLE_COUNT, 0, 4, 4, expectedMigCount, 'system_settings']);
  assert.ok((inv.ss_opts || []).includes('fillfactor=80'), 'system_settings must keep fillfactor=80');
  assert.deepEqual(inv.dir_indexes, ['domain_intelligence_rollup_pkey'], 'domain_intelligence_rollup must stay strictly PK-only (0 secondary indexes)');

  // Negative CHECK 23514 proofs on singleton id=1 and non-object JSONB
  await withRolledBackTx(sql, async (tx) => {
    await assert.rejects(() => runInSavepoint(tx, 'sp_pr41_ss_id2', (sp) => sp`INSERT INTO public.system_settings (id) VALUES (2);`), (e) => String(e?.code || '') === '23514');
    await assert.rejects(() => runInSavepoint(tx, 'sp_pr41_ss_arr', (sp) => sp`UPDATE public.system_settings SET overnight_stages = '[]'::jsonb WHERE id = 1;`), (e) => String(e?.code || '') === '23514');
  });

  // getSystemSettings / updateSystemSettings live round-trip + 4-way concurrent atomic merge (0 lost updates; always restored in finally)
  assert.deepEqual((await getSystemSettings(sql)).overnight_stages, { ...DEFAULT_OVERNIGHT_STAGES });
  try {
    await Promise.all(OVERNIGHT_STAGE_KEYS.map((k) => updateSystemSettings(sql, { [k]: false })));
    const allOff = await getSystemSettings(sql);
    assert.deepEqual(allOff.overnight_stages, { stage2_creator_sync: false, stage3_taxonomy: false, stage4_creator_metrics: false, stage5_domain_intel: false }, '4-way concurrent updateSystemSettings must preserve every toggle (0 lost updates)');
    const patched = await updateSystemSettings(sql, { stage2_creator_sync: true, stage4_creator_metrics: true });
    assert.deepEqual(patched.overnight_stages, { stage2_creator_sync: true, stage3_taxonomy: false, stage4_creator_metrics: true, stage5_domain_intel: false });
    assert.equal(typeof patched.updated_at, 'string');
    assert.deepEqual((await getSystemSettings(sql)).overnight_stages, patched.overnight_stages);
  } finally {
    await updateSystemSettings(sql, { ...DEFAULT_OVERNIGHT_STAGES });
  }
  const restored = await getSystemSettings(sql);
  for (const k of OVERNIGHT_STAGE_KEYS) assert.equal(restored.overnight_stages[k], true);

  // Stage 0 runOvernightPreflight 4-flag emission & Stage 6 runMaintenanceRetention rollup fallback
  await withTempSyntheticRepo('pae-pg16-pr41-p15-', { 'pre1.txt': '', 'pre2.txt': '', 'm1.txt': '', 'm2.txt': '', 'm3.txt': '', 'm4.txt': '' }, async (dir) => {
    const [pre1, pre2, m1, m2, m3, m4] = ['pre1.txt', 'pre2.txt', 'm1.txt', 'm2.txt', 'm3.txt', 'm4.txt'].map((f) => path.join(dir, f));
    await withRolledBackTx(sql, async (tx) => {
      await tx`DELETE FROM public.trends_cache WHERE cache_kind = 'overnight_state' AND filter_key IN ('active_stage', 'run_guard:2026-12-23');`;
      await updateSystemSettings(tx, { stage2_creator_sync: false, stage3_taxonomy: true, stage4_creator_metrics: false, stage5_domain_intel: false });
      const nowPrimary = Date.parse('2026-12-23T01:17:04.000Z');
      await runOvernightPreflight({
        sql: tx, nowMs: nowPrimary,
        env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'wake_shield_cron', INPUT_SCHEDULED_FOR_UTC: '2026-12-23T01:17:00.000Z', WORKSPACE_ID: 'all', GITHUB_RUN_ID: 'pg16_pr41_pre1', GITHUB_OUTPUT: pre1 }
      });
      const o1 = parseKvLines(await readTempFileText(pre1));
      assert.deepEqual([o1.should_run, o1.run_stage2_creator_sync, o1.run_stage3_taxonomy, o1.run_stage4_creator_metrics, o1.run_stage5_domain_intel], ['true', 'false', 'true', 'false', 'false']);

      await runOvernightPreflight({
        sql: tx, nowMs: nowPrimary + 7_200_000,
        env: { GITHUB_EVENT_NAME: 'schedule', WORKSPACE_ID: 'all', GITHUB_RUN_ID: 'pg16_pr41_pre2', GITHUB_OUTPUT: pre2 }
      });
      const o2 = parseKvLines(await readTempFileText(pre2));
      assert.deepEqual([o2.should_run, o2.run_stage2_creator_sync, o2.run_stage3_taxonomy, o2.run_stage4_creator_metrics, o2.run_stage5_domain_intel], ['false', 'false', 'true', 'false', 'false']);

      const wid = await createIsolatedWs(tx, `s6-${Date.now().toString(36)}`);
      try {
        const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('pr41 stage6 kw', 'pr41-stage6-kw') RETURNING id;`;
        await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;
        await tx`INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, domain, destination_url, save_count, is_hydrated, is_linkless) VALUES ('999841100000000001', 'PR41 Stage6 Pin', 'pr41-stage6-fallback.com', 'pr41-stage6-fallback.com', 'https://pr41-stage6-fallback.com/a', 320, TRUE, FALSE);`;
        await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wid}, ${kw.id}, '999841100000000001', 2, FALSE);`;

        await runMaintenanceRetention({ sql: tx, argv: [`--workspace-id=${wid}`], env: { STAGE5_RESULT: 'skipped', STAGE5_ENABLED: 'false', GITHUB_OUTPUT: m1 } });
        assert.equal(parseKvLines(await readTempFileText(m1)).rollup_refreshed, 'true');
        const [rRow] = await tx`SELECT domain, total_pins FROM public.domain_intelligence_rollup WHERE workspace_id = ${wid};`;
        assert.deepEqual([rRow?.domain, Number(rRow?.total_pins)], ['pr41-stage6-fallback.com', 1]);

        await tx`DELETE FROM public.domain_intelligence_rollup WHERE workspace_id = ${wid};`;
        await runMaintenanceRetention({ sql: tx, argv: [`--workspace-id=${wid}`], env: { STAGE5_RESULT: 'success', STAGE5_ENABLED: 'true', STAGE5_ROLLUP_RAN: 'true', GITHUB_OUTPUT: m2 } });
        assert.equal(parseKvLines(await readTempFileText(m2)).rollup_refreshed, 'false');
        const [rAbsent] = await tx`SELECT COUNT(*)::int AS cnt FROM public.domain_intelligence_rollup WHERE workspace_id = ${wid};`;
        assert.equal(rAbsent.cnt, 0);

        await runMaintenanceRetention({ sql: tx, argv: [`--workspace-id=${wid}`], env: { STAGE5_RESULT: 'success', STAGE5_ENABLED: 'true', STAGE5_ROLLUP_RAN: 'false', GITHUB_OUTPUT: m3 } });
        assert.equal(parseKvLines(await readTempFileText(m3)).rollup_refreshed, 'true');
        const [rLockCatchup] = await tx`SELECT COUNT(*)::int AS cnt FROM public.domain_intelligence_rollup WHERE workspace_id = ${wid};`;
        assert.equal(rLockCatchup.cnt, 1);

        await tx`DELETE FROM public.domain_intelligence_rollup WHERE workspace_id = ${wid};`;
        await runMaintenanceRetention({ sql: tx, argv: [`--workspace-id=${wid}`], env: { STAGE5_RESULT: 'failure', STAGE5_ENABLED: 'true', STAGE5_ROLLUP_RAN: '', GITHUB_OUTPUT: m4 } });
        assert.equal(parseKvLines(await readTempFileText(m4)).rollup_refreshed, 'true');
        const [rFailCatchup] = await tx`SELECT COUNT(*)::int AS cnt FROM public.domain_intelligence_rollup WHERE workspace_id = ${wid};`;
        assert.equal(rFailCatchup.cnt, 1);
      } finally {
        invalidateWorkspaceCaches(wid);
      }
    });
  });
}

async function provePillar2ListKeywordsSetBasedAndKpiCache(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const wid = await createIsolatedWs(tx, `p2-kw-${suffix}`);
    invalidateWorkspaceCaches(wid);
    try {
      const [fA] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id, serp_top_n) VALUES (${wid}, 'PR41 Camp A', 'default', 30) RETURNING id;`;
      const [fB] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id, serp_top_n) VALUES (${wid}, 'PR41 Camp B', 'default', 50) RETURNING id;`;
      const [kwMulti] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr41 multi ${suffix}`}, ${`pr41-multi-${suffix}`}) RETURNING id;`;
      const [kwPaused] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr41 paused ${suffix}`}, ${`pr41-paused-${suffix}`}) RETURNING id;`;
      const [kwWsOnly] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr41 wsonly ${suffix}`}, ${`pr41-wsonly-${suffix}`}) RETURNING id;`;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kwMulti.id}, TRUE), (${wid}, ${kwPaused.id}, TRUE), (${wid}, ${kwWsOnly.id}, TRUE);`;
      await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, serp_top_n, is_active) VALUES (${fA.id}, ${wid}, ${kwMulti.id}, NULL, FALSE), (${fB.id}, ${wid}, ${kwMulti.id}, 45, TRUE), (${fA.id}, ${wid}, ${kwPaused.id}, 15, FALSE);`;
      await tx`WITH ins AS (INSERT INTO public.tracked_keywords (keyword, canonical_keyword) SELECT 'pr41 fill ' || ${suffix}::text || ' ' || g::text, 'pr41-fill-' || ${suffix}::text || '-' || g::text FROM generate_series(1, 60) AS g RETURNING id) INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) SELECT ${fB.id}::int, ${wid}::int, id, TRUE FROM ins;`;

      const pinIds = Array.from({ length: 8 }, (_, i) => `99984120000000000${i + 1}`);
      for (const pid of pinIds) await tx`INSERT INTO public.universal_master_pins (pin_id, title, pin_status) VALUES (${pid}, 'PR41 P2 Pin', 'live');`;
      await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced) VALUES (${wid}, ${kwMulti.id}, ${pinIds[0]}, 1, 1, FALSE), (${wid}, ${kwMulti.id}, ${pinIds[1]}, 2, 2, FALSE), (${wid}, ${kwMulti.id}, ${pinIds[2]}, NULL, 3, TRUE), (${wid}, ${kwMulti.id}, ${pinIds[3]}, 4, 4, FALSE), (${wid}, ${kwPaused.id}, ${pinIds[4]}, 1, 1, FALSE), (${wid}, ${kwWsOnly.id}, ${pinIds[5]}, NULL, 6, TRUE);`;
      await tx`INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id) VALUES (${wid}, ${kwMulti.id}, ${pinIds[3]});`;
      await tx`ANALYZE public.tracked_keywords, public.workspace_keywords, public.keyword_folder_items, public.keyword_folders, public.keyword_serp_positions, public.keyword_ignored_pins;`;

      const captured = [];
      const recTx = createExplainRecorder(tx, captured);

      // 1. Cold folder-scoped call (2 queries: main + KPI) & multi-folder top_n/is_active parity
      const res1 = await listKeywords(recTx, { workspaceId: wid, folderId: fA.id, includeMeta: true });
      assert.equal(captured.length, 2, 'Cold folder-scoped listKeywords(includeMeta) must execute main + KPI queries');
      assert.deepEqual([res1.total, res1.active_count, res1.paused_count, res1.total_active_pins, res1.total_displaced_pins, res1.total_monitored_pins], [2, 1, 1, 3, 1, 4]);
      const rowMulti = res1.keywords.find((k) => Number(k.id) === Number(kwMulti.id));
      const rowPaused = res1.keywords.find((k) => Number(k.id) === Number(kwPaused.id));
      assert.deepEqual([Number(rowMulti?.target_pin_count), rowMulti?.is_active, Number(rowPaused?.target_pin_count), rowPaused?.is_active], [45, true, 15, false]);
      assert.ok(keywordsScopeKpisCache.store.size >= 1, 'keywordsScopeKpisCache must store scoped KPI entry');

      // 2. Warm hit on same recTx -> ONLY 1 query (0 KPI DB query)
      const q2Start = captured.length;
      const res2 = await listKeywords(recTx, { workspaceId: wid, folderId: fA.id, includeMeta: true });
      assert.deepEqual([captured.length - q2Start, res2.total_active_pins], [1, 3]);

      // 3. Mutate underlying pins: cached read stays 3, bypassCache: true refreshes to 4
      await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wid}, ${kwMulti.id}, ${pinIds[6]}, 5, FALSE);`;
      const q3Start = captured.length;
      assert.deepEqual([(await listKeywords(recTx, { workspaceId: wid, folderId: fA.id, includeMeta: true })).total_active_pins, captured.length - q3Start], [3, 1]);
      const q4Start = captured.length;
      assert.deepEqual([(await listKeywords(recTx, { workspaceId: wid, folderId: fA.id, includeMeta: true, bypassCache: true })).total_active_pins, captured.length - q4Start], [4, 2]);

      // 4. Epoch invalidation via scopes:['pins'] busts keywordsScopeKpisCache cleanly -> refreshes to 5
      await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wid}, ${kwMulti.id}, ${pinIds[7]}, 6, FALSE);`;
      invalidateWorkspaceCaches(wid, { scopes: ['pins'] });
      const q5Start = captured.length;
      assert.deepEqual([(await listKeywords(recTx, { workspaceId: wid, folderId: fA.id, includeMeta: true })).total_active_pins, captured.length - q5Start], [5, 2]);

      // 5. Workspace-wide call: includes kwWsOnly (default_serp_top_n=25) & multi-folder parity
      const qWsStart = captured.length;
      const resWs = await listKeywords(recTx, { workspaceId: wid, includeMeta: true, limit: 100 });
      assert.deepEqual([captured.length - qWsStart, resWs.total, resWs.total_active_pins, resWs.total_displaced_pins, resWs.total_monitored_pins], [2, 63, 5, 2, 7]);
      const wsMulti = resWs.keywords.find((k) => Number(k.id) === Number(kwMulti.id));
      const wsOnly = resWs.keywords.find((k) => Number(k.id) === Number(kwWsOnly.id));
      assert.deepEqual([Number(wsMulti?.target_pin_count), wsMulti?.is_active, Number(wsOnly?.target_pin_count)], [45, true, 25]);

      // 6. EXPLAIN (FORMAT JSON) proving 0 correlated SubPlan / lateral scan on keyword_folder_items
      for (const [label, entry] of [['folder.main', captured[0]], ['folder.kpi', captured[1]], ['ws.main', captured[qWsStart]], ['ws.kpi', captured[qWsStart + 1]]]) {
        assertNoCorrelatedKfiPlan(await explainCaptured(tx, entry), entry.strings.join(' '), `Pillar2.${label}`);
      }
    } finally {
      invalidateWorkspaceCaches(wid);
    }
  });
}

async function provePillar3RollupFirstDomainEnrichPlan(sql) {
  await withTempSyntheticRepo('pae-pg16-pr41-p3-', { 'out.txt': '' }, async (dir) => {
    const outPath = path.join(dir, 'out.txt');
    const prevGhOut = process.env.GITHUB_OUTPUT;
    process.env.GITHUB_OUTPUT = outPath;
    try {
      await withRolledBackTx(sql, async (tx) => {
        const wid = await createIsolatedWs(tx, `p3-rf-${Date.now().toString(36)}`);
        try {
          const [kw1] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('pr41 rf kw one', 'pr41-rf-kw-one') RETURNING id;`;
          const [kw2] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('pr41 rf kw two', 'pr41-rf-kw-two') RETURNING id;`;
          await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw1.id}, TRUE), (${wid}, ${kw2.id}, TRUE);`;

          for (const [pid, dom, saves, kid, rank] of [
            ['999841300000000001', 'pr41-dom-low.com', 50, kw1.id, 45],
            ['999841300000000002', 'pr41-dom-mid.com', 400, kw1.id, 10],
            ['999841300000000003', 'pr41-dom-high.com', 3000, kw1.id, 1],
            ['999841300000000004', 'pr41-dom-high.com', 2000, kw2.id, 1]
          ]) {
            await tx`INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, domain, destination_url, save_count, is_hydrated, is_linkless) VALUES (${pid}, 'PR41 RF Pin', ${dom}, ${dom}, ${`https://${dom}/p/${pid}`}, ${saves}, TRUE, FALSE);`;
            await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wid}, ${kid}, ${pid}, ${rank}, FALSE);`;
          }
          // Inflated stale rollup for pr41-dom-low.com proves Rollup-First refreshes BEFORE manifest ordering
          await tx`INSERT INTO public.domain_intelligence_rollup (workspace_id, domain, total_pins, visibility_score, total_saves, refreshed_at) VALUES (${wid}, 'pr41-dom-low.com', 1, 99999, 999999, NOW() - INTERVAL '3 hours');`;

          const parsed = parseDomainEnrichArgs(['--plan', '--mode=all', '--trigger-source=overnight', `--workspace-id=${wid}`], { GITHUB_OUTPUT: outPath });
          const plan = await runDomainEnrichPlan(tx, parsed);
          assert.equal(Boolean(plan.rollupRan ?? plan.rollup_ran), true, 'Rollup-First planner must report rollupRan=true');
          assert.deepEqual([plan.hasWork, plan.dueCount, plan.whoisDue, plan.adsDue], [true, 3, 3, 3]);
          assert.ok(plan.manifestKey, 'Rollup-First planner must persist manifestKey');
          assert.equal(parseKvLines(await readTempFileText(outPath)).rollup_ran, 'true');

          const rollupRows = await tx`SELECT domain, visibility_score::numeric AS vis FROM public.domain_intelligence_rollup WHERE workspace_id = ${wid} ORDER BY visibility_score DESC, total_saves DESC, domain ASC;`;
          const expectedOrder = ['pr41-dom-high.com', 'pr41-dom-mid.com', 'pr41-dom-low.com'];
          assert.deepEqual(rollupRows.map((r) => r.domain), expectedOrder);
          assert.ok(Number(rollupRows[2].vis) < 1000, 'Stale inflated visibility_score=99999 on pr41-dom-low.com must be overwritten before manifest collection');

          const snap = await loadDomainManifestSnapshot(tx, { key: plan.manifestKey });
          assert.deepEqual([snap?.whoisDomains, snap?.adsDomains], [expectedOrder, expectedOrder]);
        } finally {
          invalidateWorkspaceCaches(wid);
        }
      });
    } finally {
      if (prevGhOut === undefined) delete process.env.GITHUB_OUTPUT;
      else process.env.GITHUB_OUTPUT = prevGhOut;
    }
  });
}

async function provePillar4PdmOrphanPruningAndAnchors(sql) {
  await withRolledBackTx(sql, async (tx) => {
    await tx`UPDATE public.workspace_settings SET retention_enabled = FALSE;`;
    const wid = await createIsolatedWs(tx, `p4-pdm-${Date.now().toString(36)}`, { retentionEnabled: false, retentionDays: 95 });
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('pr41 pdm kw', 'pr41-pdm-kw') RETURNING id;`;
    const [orphanPin, ownedPin, readmitPin] = ['999841400000000001', '999841400000000002', '999841400000000003'];
    for (const pid of [orphanPin, ownedPin, readmitPin]) await tx`INSERT INTO public.universal_master_pins (pin_id, title, is_linkless, pin_status) VALUES (${pid}, 'PR41 PDM Pin', TRUE, 'live');`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, first_seen_at) VALUES (${wid}, ${kw.id}, ${ownedPin}, 1, ((NOW() AT TIME ZONE 'UTC')::date - 200)::timestamptz), (${wid}, ${kw.id}, ${readmitPin}, 2, ((NOW() AT TIME ZONE 'UTC')::date - 100)::timestamptz);`;
    const seedPdm = async (pinId, ages) => {
      for (const d of ages) await tx`INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count) VALUES (${pinId}, ((NOW() AT TIME ZONE 'UTC')::date - ${d}::int), ${500 - d});`;
    };
    await seedPdm(orphanPin, [200, 150, 110, 80, 40, 10]);
    await seedPdm(ownedPin, [200, 190, 150, 60, 10]);
    await seedPdm(readmitPin, [220, 160, 100, 50, 10]);
    const readAges = async (db, pinId) => (await db`SELECT ((NOW() AT TIME ZONE 'UTC')::date - recorded_date)::int AS age_days FROM public.pins_daily_metrics WHERE pin_id = ${pinId} ORDER BY age_days DESC;`).map((r) => r.age_days);

    // 4A. retention_enabled=FALSE lock: 0 deletes on owned AND orphan pins
    assert.equal((await runTelemetryRetentionPruner(tx, { batchSize: 500 })).pins_daily_metrics, 0);
    assert.deepEqual(await readAges(tx, orphanPin), [200, 150, 110, 80, 40, 10]);

    // 4B. Manual workspace prune NEVER touches unowned orphans, while preserving Day-100 re-admission anchor
    await withRolledBackSavepoint(tx, 'sp_pr41_p4_manual', async (sp) => {
      await runTelemetryRetentionPruner(sp, { workspaceId: wid, retentionDays: 30, dryRun: false, batchSize: 500 });
      assert.deepEqual(await readAges(sp, orphanPin), [200, 150, 110, 80, 40, 10], 'Manual WS prune must never touch unowned orphans');
      assert.deepEqual(await readAges(sp, ownedPin), [200, 10]);
      assert.deepEqual(await readAges(sp, readmitPin), [220, 100, 10], 'Manual WS prune must preserve Day-100 re-admission anchor');
    });

    // 4C. Global sweep retention_days=180: candidateCutoffDays=Math.min(180,95) prunes 110d & 150d orphans while preserving gm.min_date=200d
    await withRolledBackSavepoint(tx, 'sp_pr41_p4_180', async (sp) => {
      await sp`UPDATE public.workspace_settings SET retention_enabled = TRUE, retention_days = 180 WHERE workspace_id = ${wid};`;
      assert.ok((await runTelemetryRetentionPruner(sp, { batchSize: 500 })).pins_daily_metrics >= 3);
      assert.deepEqual(await readAges(sp, orphanPin), [200, 80, 40, 10]);
      assert.deepEqual(await readAges(sp, ownedPin), [200, 150, 60, 10]);
      assert.deepEqual(await readAges(sp, readmitPin), [220, 160, 100, 50, 10]);
    });

    // 4D. Global sweep retention_days=30: hard 95d orphan floor + Day-100 re-admission zero-bleed anchor isolation
    await withRolledBackSavepoint(tx, 'sp_pr41_p4_30', async (sp) => {
      await sp`UPDATE public.workspace_settings SET retention_enabled = TRUE, retention_days = 30 WHERE workspace_id = ${wid};`;
      await runTelemetryRetentionPruner(sp, { batchSize: 500 });
      assert.deepEqual(await readAges(sp, orphanPin), [200, 80, 40, 10]);
      assert.deepEqual(await readAges(sp, ownedPin), [200, 10]);
      assert.deepEqual(await readAges(sp, readmitPin), [220, 100, 10]);
      const [floorCheck] = await prunePinsDailyMetricsBatch(sp, { minCutoffDays: 30, workspaceId: null, retentionDays: 30, orphanCutoffDays: 30, lim: 500, dryRun: false });
      assert.equal(Number(floorCheck?.affected_count || 0), 0, 'Direct orphanCutoffDays=30 must clamp to Math.max(95, ...)');
      assert.deepEqual(await readAges(sp, orphanPin), [200, 80, 40, 10]);
    });
  });
}

async function provePillar6TombstonePreservation(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const wid1 = await createIsolatedWs(tx, `p6-a-${suffix}`);
    const wid2 = await createIsolatedWs(tx, `p6-b-${suffix}`);
    const [f1] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid1}, 'PR41 P6 F1', 'default') RETURNING id;`;
    const [f2] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid2}, 'PR41 P6 F2', 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr41 p6 ${suffix}`}, ${`pr41-p6-${suffix}`}) RETURNING id;`;

    const [pinSole, pinShared] = ['999841600000000001', '999841600000000002'];
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, pin_status) VALUES (${pinSole}, 'PR41 Tombstone Pin', 'live'), (${pinShared}, 'PR41 Tombstone Pin', 'live');`;
    await tx`INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id) VALUES (${wid1}, ${kw.id}, ${pinSole}), (${wid1}, ${kw.id}, ${pinShared}), (${wid2}, ${kw.id}, ${pinShared});`;
    await tx`INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id) VALUES (${wid1}, ${f1.id}, ${pinSole}), (${wid1}, ${f1.id}, ${pinShared}), (${wid2}, ${f2.id}, ${pinShared});`;
    await tx`INSERT INTO public.keyword_serp_daily_history (workspace_id, keyword_id, recorded_date, entity_key, pin_id, auth_rank) VALUES (${wid1}, ${kw.id}, CURRENT_DATE, ${pinSole}, ${pinSole}, 1), (${wid1}, ${kw.id}, CURRENT_DATE, ${pinShared}, ${pinShared}, 1), (${wid2}, ${kw.id}, CURRENT_DATE - 1, ${pinShared}, ${pinShared}, 3);`;
    await tx`INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active) VALUES (${f1.id}, ${wid1}, ${pinSole}, 'search', TRUE), (${f1.id}, ${wid1}, ${pinShared}, 'search', TRUE), (${f2.id}, ${wid2}, ${pinShared}, 'search', TRUE);`;

    assert.equal((await deletePinAtomicallyInWorkspace(tx, pinSole, wid1)).isSoleOwner, true);
    const [sole] = await tx`SELECT (SELECT COUNT(*)::int FROM public.universal_master_pins WHERE pin_id = ${pinSole}) AS ump, (SELECT COUNT(*)::int FROM public.keyword_serp_daily_history WHERE pin_id = ${pinSole}) AS ksdh, (SELECT ARRAY_AGG(workspace_id ORDER BY workspace_id) FROM public.keyword_ignored_pins WHERE pin_id = ${pinSole}) AS kip_ws, (SELECT ARRAY_AGG(workspace_id ORDER BY workspace_id) FROM public.campaign_dismissed_pins WHERE pin_id = ${pinSole}) AS cdp_ws;`;
    assert.deepEqual([sole.ump, sole.ksdh, (sole.kip_ws || []).map(Number), (sole.cdp_ws || []).map(Number)], [0, 0, [wid1], [wid1]]);

    assert.equal((await deletePinAtomicallyInWorkspace(tx, pinShared, wid1)).isSoleOwner, false);
    const [shared] = await tx`SELECT (SELECT COUNT(*)::int FROM public.universal_master_pins WHERE pin_id = ${pinShared}) AS ump, (SELECT COUNT(*)::int FROM public.keyword_serp_daily_history WHERE workspace_id = ${wid1} AND pin_id = ${pinShared}) AS ksdh_ws1, (SELECT COUNT(*)::int FROM public.keyword_serp_daily_history WHERE workspace_id = ${wid2} AND pin_id = ${pinShared}) AS ksdh_ws2, (SELECT ARRAY_AGG(workspace_id ORDER BY workspace_id) FROM public.keyword_ignored_pins WHERE pin_id = ${pinShared}) AS kip_ws, (SELECT ARRAY_AGG(workspace_id ORDER BY workspace_id) FROM public.campaign_dismissed_pins WHERE pin_id = ${pinShared}) AS cdp_ws;`;
    assert.deepEqual([shared.ump, shared.ksdh_ws1, shared.ksdh_ws2, (shared.kip_ws || []).map(Number), (shared.cdp_ws || []).map(Number)], [1, 0, 1, [wid1, wid2], [wid1, wid2]]);
  });
}

async function provePillar7SigPartialIndexPlans(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const wid = await createIsolatedWs(tx, `p7-sig-${Date.now().toString(36)}`);
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('pr41 p7 sig kw', 'pr41-p7-sig-kw') RETURNING id;`;

    // Seed 4,000 realistic non-sig numeric rows (non-null image_signature keeps idx_ksdh_pin_null_sig empty)
    await tx`
      INSERT INTO public.keyword_serp_daily_history (workspace_id, keyword_id, recorded_date, entity_key, pin_id, image_signature, auth_rank)
      SELECT ${wid}::int, ${kw.id}::int, (CURRENT_DATE - ((g - 1) / 20))::date,
        '99984170000000' || lpad((((g - 1) % 20) + 1)::text, 4, '0'),
        '99984170000000' || lpad((((g - 1) % 20) + 1)::text, 4, '0'),
        md5('pr41-ksdh-fill-' || g::text), (((g - 1) % 20) + 1)::smallint
      FROM generate_series(1, 4000) AS g;
    `;
    const [sigStranded, sigLive] = ['41414141414141414141414141414101', '41414141414141414141414141414102'];
    const [pinStranded, pinLive] = ['999841799900000001', '999841799900000002'];
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, image_signature, save_count, is_hydrated, pin_status) VALUES (${pinStranded}, 'PR41 Stranded Pin', ${sigStranded}, 200, TRUE, 'live'), (${pinLive}, 'PR41 Live Guest Pin', ${sigLive}, 250, TRUE, 'live');`;
    await tx`INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position, last_known_guest_rank, is_displaced, first_seen_at, last_seen_at) VALUES (${wid}, ${kw.id}, ${sigLive}, 3, 3, FALSE, NOW() - INTERVAL '2 days', NOW());`;
    await tx`INSERT INTO public.keyword_serp_daily_history (workspace_id, keyword_id, recorded_date, entity_key, pin_id, image_signature, guest_rank) VALUES (${wid}, ${kw.id}, CURRENT_DATE - 30, ${`sig:${sigStranded}`}, NULL, ${sigStranded}, 5), (${wid}, ${kw.id}, CURRENT_DATE - 1, ${`sig:${sigLive}`}, NULL, ${sigLive}, 3);`;
    await tx`ANALYZE public.keyword_serp_daily_history, public.keyword_serp_guest_unresolved, public.universal_master_pins, public.keyword_serp_positions, public.keyword_ignored_pins, public.keyword_popular_pins_history, public.keyword_serp_promoted_pins;`;

    // Capture the exact production pre-check & 4-table promotion queries inside a rolled-back savepoint
    const captured = [];
    await withRolledBackSavepoint(tx, 'sp_pr41_p7_cap', async (sp) => {
      await promoteUnresolvedGuestPinsBatch(createExplainRecorder(sp, captured), [
        { pin_id: pinStranded, image_signature: sigStranded, save_count: 200, is_hydrated: true },
        { pin_id: pinLive, image_signature: sigLive, save_count: 250, is_hydrated: true }
      ]);
      const promoted = await sp`SELECT DISTINCT entity_key, pin_id FROM public.keyword_serp_daily_history WHERE workspace_id = ${wid} AND keyword_id = ${kw.id} AND entity_key IN (${pinStranded}, ${pinLive}) ORDER BY entity_key ASC;`;
      assert.deepEqual(promoted.map((r) => [r.entity_key, r.pin_id]), [[pinStranded, pinStranded], [pinLive, pinLive]]);
      const [remSig] = await sp`SELECT COUNT(*)::int AS cnt FROM public.keyword_serp_daily_history WHERE workspace_id = ${wid} AND keyword_id = ${kw.id} AND entity_key LIKE 'sig:%';`;
      assert.equal(remSig.cnt, 0, 'All sig:% history rows must be rewritten to numeric pin_id');
    });

    const preCheckEntry = captured.find((c) => /FROM keyword_serp_daily_history h[\s\S]*LIKE 'sig:%'/i.test(c.strings.join(' ')) && /UNION ALL/i.test(c.strings.join(' ')));
    const promoCteEntry = captured.find((c) => /stranded_sig_history/i.test(c.strings.join(' ')) && /deleted_sig_history/i.test(c.strings.join(' ')));
    assert.ok(preCheckEntry, 'Must capture batch-writer-joins.mjs pre-check query with LIKE sig:%');
    assert.ok(promoCteEntry, 'Must capture batch-writer-promotion-sql.mjs 4-table promotion CTE');
    assert.ok((promoCteEntry.strings.join(' ').match(/LIKE\s+'sig:%'/gi) || []).length >= 2, '4-table promotion CTE must contain LIKE sig:% in both stranded_sig_history and deleted_sig_history');

    // Natural PG16 planner proofs (enable_seqscan stays ON!)
    const prePlan = await explainCaptured(tx, preCheckEntry);
    const preAnalysis = analyzeExplainPlan(prePlan);
    assert.ok(countPlanIndexUses(prePlan, 'idx_ksdh_sig_entity_key') >= 1, `Pre-check must use idx_ksdh_sig_entity_key, saw [${preAnalysis.indexNames.join(', ')}]`);
    assert.equal(preAnalysis.seqScanRelations.includes('keyword_serp_daily_history'), false, 'Pre-check must have 0 Seq Scans on keyword_serp_daily_history');

    const promoPlan = await explainCaptured(tx, promoCteEntry);
    const promoAnalysis = analyzeExplainPlan(promoPlan);
    const promoSigIdxUses = countPlanIndexUses(promoPlan, 'idx_ksdh_sig_entity_key');
    assert.ok(promoSigIdxUses >= 2, `Promotion CTE must use idx_ksdh_sig_entity_key for BOTH stranded_sig_history & deleted_sig_history (saw ${promoSigIdxUses}, indexes=[${promoAnalysis.indexNames.join(', ')}])`);
    assert.equal(promoAnalysis.seqScanRelations.includes('keyword_serp_daily_history'), false, 'Promotion CTE must have 0 Seq Scans on keyword_serp_daily_history');
  });
}

export async function runPr41SystemSettingsRollupAndPerfPg16Tests(sql) {
  await provePillar1And5SystemSettingsPreflightAndStage6(sql);
  await provePillar2ListKeywordsSetBasedAndKpiCache(sql);
  await provePillar3RollupFirstDomainEnrichPlan(sql);
  await provePillar4PdmOrphanPruningAndAnchors(sql);
  await provePillar6TombstonePreservation(sql);
  await provePillar7SigPartialIndexPlans(sql);
}
