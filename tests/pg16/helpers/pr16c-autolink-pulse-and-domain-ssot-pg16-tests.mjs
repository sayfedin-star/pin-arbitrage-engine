/**
 * tests/pg16/helpers/pr16c-autolink-pulse-and-domain-ssot-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Verification Suite for PR-16C Lane A (`<= 460 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  (1) Autolink Zero-DDL Hotspot: bidirectional `EXCEPT ALL` 4-col parity, already-linked `0`-UMP-read
 *      short-circuit (`Actual Loops === 0`), and warmed `EXPLAIN` lock.
 *  (2) Contract #2 Pulse `winning_creator_attr`: exact parity vs scalar `creatorAttributionFlagsSql`,
 *      `0` correlated SubPlans/InitPlans inside `winning_creator_attr`, `0` Seq Scans, `0` temp spills.
 *  (3) `'6 days'` Taxonomy & `trends_cache` write-amp relief: physical `ctid` preservation within
 *      6 days / 50% TTL and clean refresh past 6 days.
 *  (4) Contract #5 `harvest_manifest_sig`: `0` base-row `ctid` mutations, `trends_cache_pkey` EXPLAIN
 *      aggregation across `:s0..:s19`, and atomic base + signal cleanup.
 *  (5) Stage 5 Domain Discovery SSOT: 7-surface standalone-entity parity, Pinterest host exclusion,
 *      and pin-backed `checkPinBackedRollupDue` parity.
 */

import assert from 'node:assert/strict';

import { execComposedSql } from '../../../src/lib/sql-fragments.mjs';
import { linkSpecificCreatorsToEligibleFoldersSql } from '../../../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import { creatorAttributionFlagsSql, buildCreatorAttributionBatchSql } from '../../../src/modules/workspaces/entity-status-sql.mjs';
import { buildSinglePassBreakoutRadarSqlForTest, querySinglePassBreakoutRadar } from '../../../src/modules/pulse/pulse-single-pass-sql.mjs';
import { setTrendsCacheEntry, setInterestTaxonomyCacheEntry, setInterestTaxonomyCacheBatch } from '../../../src/modules/keywords/trends-cache.mjs';
import { flushDomainSyncItems } from '../../../src/modules/keywords/taxonomy-harvester-sync.mjs';
import { persistTermKnowledgeWriteThrough } from '../../../src/modules/keywords/taxonomy-knowledge-ssot.mjs';
import { buildWorkspaceExternalDomainsCteSql } from '../../../src/modules/domains/enrichment-scope-sql.mjs';
import { checkPinBackedRollupDue } from '../../../src/modules/domains/enrichment-due-sql.mjs';
import {
  saveHarvestManifestSnapshot,
  recordHarvestManifestShardSignal,
  loadHarvestManifestSnapshot,
  deleteHarvestManifestSnapshot
} from '../../../scripts/lib/taxonomy-manifest-planner.mjs';
import {
  measurePg16CpuScale,
  assertExplainPerfLock,
  createExplainRecorder,
  runWarmedCapturedExplain,
  runWarmedExplain
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr16c_rollback__');

async function withRolledBackTx(sql, fn) {
  try { await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; }); }
  catch (err) { if (err !== ROLLBACK_SENTINEL) throw err; }
}

async function createIsoWs(db, slug) {
  const [ws] = await db`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`PR16C ${slug}`}, ${slug}, 'zap', FALSE) RETURNING id;`;
  await db`INSERT INTO public.workspace_settings (workspace_id, auto_track_serp_creators) VALUES (${ws.id}, TRUE);`;
  return Number(ws.id);
}

function collectNodes(root) {
  const out = [];
  const visit = (n) => {
    if (!n || typeof n !== 'object') return;
    out.push(n);
    if (Array.isArray(n.Plans)) for (const c of n.Plans) visit(c);
  };
  visit(root);
  return out;
}

function findCteSubplan(planNode, cteName) {
  if (!planNode || typeof planNode !== 'object') return null;
  if (planNode['Subplan Name'] === `CTE ${cteName}`) return planNode;
  if (Array.isArray(planNode.Plans)) {
    for (const c of planNode.Plans) { const hit = findCteSubplan(c, cteName); if (hit) return hit; }
  }
  return null;
}

async function proveAutolinkParityAndShortCircuit(sql, cpuScale, sfx) {
  const pinPrefix = `99163${String(Date.now()).slice(-7)}`;
  const [p1, p2, p3, p4, p5, p6] = Array.from({ length: 6 }, (_, i) => `${pinPrefix}${String(i).padStart(4, '0')}`);
  const handles = [`pr16c_col1_${sfx}`, `pr16c_col2_${sfx}`, `pr16c_col3_${sfx}`, `pr16c_col4_${sfx}`, `pr16c_dup4_${sfx}`, `pr16c_nonbiz_${sfx}`];
  const wsIds = [];
  let kwIds = [];

  try {
    const [wsId, bgWsId] = [await createIsoWs(sql, `al-${sfx}`), await createIsoWs(sql, `albg-${sfx}`)];
    wsIds.push(wsId, bgWsId);
    const [folder] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${wsId}, 'PR16C Autolink Camp', 'default', TRUE) RETURNING id;`;
    const [kw] = await sql`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr16c al kw ${sfx}`}, ${`pr16c-al-kw-${sfx}`}) RETURNING id;`;
    const [bgKw] = await sql`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr16c al bg ${sfx}`}, ${`pr16c-al-bg-${sfx}`}) RETURNING id;`;
    const kwId = Number(kw.id);
    kwIds = [kwId, Number(bgKw.id)];
    await sql`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsId}, ${kwId}, TRUE);`;
    await sql`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${wsId}, ${kwId}, TRUE);`;
    const cpRows = await sql`
      INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, profile_status, last_synced_at)
      SELECT u, 'C ' || u, 50000, 90000, 'active', NOW() FROM UNNEST(${handles}::text[]) AS u RETURNING id, username;
    `;
    await sql`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES ('creator_non_business', 'GL', ${handles[5]}, '{"classification":"dead_shell"}'::jsonb, NOW() + INTERVAL '7 days', NOW())
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at;
    `;
    await sql`
      INSERT INTO public.universal_master_pins (pin_id, creator_username, origin_creator_username, pinner_username, domain_official_username, title, save_count, is_hydrated, pin_status) VALUES
        (${p1}, ${'@' + handles[0].toUpperCase()}, NULL, NULL, NULL, 'Col1', 100, TRUE, 'live'),
        (${p2}, 'other_cr', ${handles[1]}, NULL, NULL, 'Col2', 100, TRUE, 'live'),
        (${p3}, 'other_cr', 'other_cr', ${' @' + handles[2] + ' '}, NULL, 'Col3', 100, TRUE, 'live'),
        (${p4}, 'other_cr', NULL, NULL, ${handles[3]}, 'Col4', 100, TRUE, 'live'),
        (${p5}, ${handles[4]}, ${handles[4]}, ${handles[4]}, ${handles[4]}, 'Dup4', 100, TRUE, 'live'),
        (${p6}, ${handles[5]}, ${handles[5]}, NULL, NULL, 'NonBiz', 100, TRUE, 'live');
    `;
    await sql`
      INSERT INTO public.universal_master_pins (pin_id, title, save_count, is_hydrated, pin_status)
      SELECT ${pinPrefix} || lpad((100 + g)::text, 4, '0'), 'PR16C Bg ' || g || ' ' || REPEAT('x', 400), 50, TRUE, 'live' FROM generate_series(1, 7000) g;
    `;
    await sql`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced)
      SELECT ${wsId}, ${kwId}, p, ord::int, FALSE FROM UNNEST(${[p1, p2, p3, p4, p5, p6]}::text[]) WITH ORDINALITY AS t(p, ord);
    `;
    await sql`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced)
      SELECT ${bgWsId}, ${bgKw.id}, ${pinPrefix} || lpad((100 + g)::text, 4, '0'), g, FALSE FROM generate_series(1, 1500) g;
    `;
    await sql`VACUUM ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.competitor_profiles, public.folder_competitor_items, public.trends_cache;`;

    // 1a. Bidirectional EXCEPT ALL parity: UNNEST(ARRAY[...]) === NULLIF-deduped 4-row VALUES
    const parityPins = [p1, p2, p3, p4, p5, p6];
    const diffRows = await sql`
      WITH old_set AS (
        SELECT DISTINCT ump.pin_id, LOWER(TRIM(BOTH FROM REPLACE(COALESCE(h.raw_username, ''), '@', ''))) AS username
        FROM public.universal_master_pins ump
        CROSS JOIN LATERAL UNNEST(ARRAY[ump.creator_username, ump.origin_creator_username, ump.pinner_username, ump.domain_official_username]) AS h(raw_username)
        WHERE ump.pin_id = ANY(${parityPins}::text[]) AND h.raw_username IS NOT NULL AND BTRIM(h.raw_username) <> ''
      ),
      new_set AS (
        SELECT DISTINCT ump.pin_id, h_norm.username
        FROM public.universal_master_pins ump
        CROSS JOIN LATERAL (
          VALUES
            (ump.creator_username),
            (NULLIF(ump.origin_creator_username, COALESCE(ump.creator_username, ''))),
            (NULLIF(NULLIF(ump.pinner_username, COALESCE(ump.creator_username, '')), COALESCE(ump.origin_creator_username, ''))),
            (NULLIF(ump.domain_official_username, COALESCE(ump.creator_username, '')))
        ) AS h(raw_username)
        CROSS JOIN LATERAL (SELECT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(h.raw_username, ''), '@', ''))) AS username) h_norm
        WHERE ump.pin_id = ANY(${parityPins}::text[]) AND h.raw_username IS NOT NULL AND BTRIM(h.raw_username) <> '' AND h_norm.username <> ''
      )
      SELECT 'old_only' AS side, pin_id, username FROM (SELECT pin_id, username FROM old_set EXCEPT ALL SELECT pin_id, username FROM new_set) a
      UNION ALL
      SELECT 'new_only' AS side, pin_id, username FROM (SELECT pin_id, username FROM new_set EXCEPT ALL SELECT pin_id, username FROM old_set) b;
    `;
    assert.deepEqual([...diffRows], [], '4-column NULLIF VALUES must have 0 EXCEPT ALL diff vs UNNEST(ARRAY[...])');

    // 1b. Unlinked pass links all 5 eligible creators across all 4 columns (excludes non-biz) + warmed EXPLAIN lock
    const batch = cpRows.map((r) => ({ competitor_id: Number(r.id), username: r.username }));
    await withRolledBackTx(sql, async (tx) => {
      const cap1 = [];
      const linked1 = await linkSpecificCreatorsToEligibleFoldersSql(createExplainRecorder(tx, cap1), batch, { workspaceId: wsId, folderId: Number(folder.id) });
      assert.equal(linked1, 5, 'Must link all 4 single-column creators + dup4 creator (excluding non-biz)');
      const ins1 = cap1.find((e) => e.strings.some((s) => /INSERT\s+INTO\s+folder_competitor_items/i.test(s)));
      assert.ok(ins1, 'Expected captured INSERT INTO folder_competitor_items query');

      // 1c. Already-linked pass short-circuits with 0 universal_master_pins reads (Actual Loops === 0!)
      const cap2 = [];
      const linked2 = await linkSpecificCreatorsToEligibleFoldersSql(createExplainRecorder(tx, cap2), batch, { workspaceId: wsId, folderId: Number(folder.id) });
      assert.equal(linked2, 0, 'Already-linked batch must insert 0 rows');
      const ins2 = cap2.find((e) => e.strings.some((s) => /INSERT\s+INTO\s+folder_competitor_items/i.test(s)));
      assert.ok(ins2, 'Expected captured already-linked INSERT query');
      const exp2 = await runWarmedCapturedExplain(tx, ins2, { warmup: 1, samples: 3 });
      assertExplainPerfLock(exp2, {
        label: 'PR16C autolink already-linked short-circuit', cpuScale, maxBaseMs: 30, maxTempWrittenBlocks: 0,
        forbidSubPlans: true, forbidSeqScanTables: ['universal_master_pins', 'keyword_serp_positions']
      });
      for (const uNode of collectNodes(exp2.bestPlan.Plan).filter((n) => n['Relation Name'] === 'universal_master_pins')) {
        assert.equal(Number(uNode['Actual Loops'] || 0), 0, 'Already-linked autolink must execute 0 universal_master_pins loops');
      }

      // Now clear links inside tx and run warmed EXPLAIN on the unlinked 4-column VALUES pass
      await tx`DELETE FROM public.folder_competitor_items WHERE folder_id = ${folder.id};`;
      const exp1 = await runWarmedCapturedExplain(tx, ins1, { warmup: 1, samples: 3 });
      assertExplainPerfLock(exp1, {
        label: 'PR16C autolink unlinked 4-col VALUES', cpuScale, maxBaseMs: 60, maxTempWrittenBlocks: 0,
        forbidSubPlans: true, forbidSeqScanTables: ['universal_master_pins', 'keyword_serp_positions']
      });
    });
  } finally {
    if (wsIds.length > 0) await sql`DELETE FROM public.workspaces WHERE id = ANY(${wsIds}::int[]);`.catch(() => {});
    if (kwIds.length > 0) await sql`DELETE FROM public.tracked_keywords WHERE id = ANY(${kwIds}::int[]);`.catch(() => {});
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id >= ${`${pinPrefix}0000`} AND pin_id <= ${`${pinPrefix}9999`};`.catch(() => {});
    await sql`DELETE FROM public.competitor_profiles WHERE username = ANY(${handles}::text[]);`.catch(() => {});
    await sql`DELETE FROM public.trends_cache WHERE cache_kind = 'creator_non_business' AND country = 'GL' AND filter_key = ${handles[5]};`.catch(() => {});
  }
}

async function provePulseWinningCreatorAttrZeroSubplans(sql, cpuScale, sfx) {
  const pinPrefix = `99164${String(Date.now()).slice(-7)}`;
  const handles = [
    `pr16c_p_act_${sfx}`, `pr16c_p_wl_${sfx}`, `pr16c_p_pers_${sfx}`,
    `pr16c_p_tc_pers_${sfx}`, `pr16c_p_404_${sfx}`, `pr16c_p_dead_${sfx}`, `pr16c_p_otherws_${sfx}`
  ];
  const pins = handles.map((_, i) => `${pinPrefix}${String(i).padStart(4, '0')}`);
  const wsIds = [];
  let kwId = null;

  try {
    const [wsA, wsB] = [await createIsoWs(sql, `pa-${sfx}`), await createIsoWs(sql, `pb-${sfx}`)];
    wsIds.push(wsA, wsB);
    const [fA] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wsA}, 'PR16C Pulse A', 'default') RETURNING id;`;
    const [fB] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wsB}, 'PR16C Pulse B', 'default') RETURNING id;`;
    const [kw] = await sql`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr16c pulse ${sfx}`}, ${`pr16c-pulse-${sfx}`}) RETURNING id;`;
    kwId = Number(kw.id);
    await sql`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsA}, ${kwId}, TRUE);`;
    await sql`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fA.id}, ${wsA}, ${kwId}, TRUE);`;

    const cpRows = await sql`
      INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, profile_status, deleted_at, last_synced_at) VALUES
        (${handles[0]}, 'Act', 50000, 90000, 'active', NULL, NOW()),
        (${handles[1]}, 'WL', 50000, 90000, 'active', NULL, NOW()),
        (${handles[2]}, 'Pers', 0, 0, 'personal', NULL, NOW()),
        (${handles[3]}, 'TcPers', 50000, 90000, 'active', NULL, NOW()),
        (${handles[4]}, 'Rem404', 50000, 90000, 'removed_404', NOW(), NOW()),
        (${handles[5]}, 'DeadAct', 50000, 90000, 'active', NULL, NOW()),
        (${handles[6]}, 'OtherWs', 50000, 90000, 'active', NULL, NOW())
      RETURNING id, username;
    `;
    const byU = new Map(cpRows.map((r) => [r.username, Number(r.id)]));
    const bgCp = await sql`
      INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, profile_status, last_synced_at)
      SELECT ${`pr16c_pbg_${sfx}_`} || g, 'Bg ' || repeat('x', 80) || g, 10000, 20000, 'active', NOW() FROM generate_series(1, 3000) g RETURNING id, username;
    `;
    const bgSample = bgCp.slice(0, 1000);
    await sql`
      INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active) VALUES
        (${fA.id}, ${wsA}, ${byU.get(handles[0])}, TRUE), (${fA.id}, ${wsA}, ${byU.get(handles[2])}, TRUE),
        (${fA.id}, ${wsA}, ${byU.get(handles[3])}, TRUE), (${fA.id}, ${wsA}, ${byU.get(handles[4])}, TRUE),
        (${fA.id}, ${wsA}, ${byU.get(handles[5])}, TRUE), (${fB.id}, ${wsB}, ${byU.get(handles[6])}, TRUE);
    `;
    await sql`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active) SELECT ${fB.id}, ${wsB}, id, TRUE FROM UNNEST(${bgSample.map((r) => Number(r.id))}::int[]) AS id;`;
    await sql`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${wsA}, 'creator', ${handles[1]});`;
    await sql`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) SELECT ${wsB}, 'creator', u FROM UNNEST(${bgSample.map((r) => r.username)}::text[]) AS u;`;
    await sql`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at) VALUES
        ('creator_non_business', 'GL', ${handles[3]}, '{"classification":"personal","is_personal_account":true}'::jsonb, NOW() + INTERVAL '7 days', NOW()),
        ('creator_non_business', 'GL', ${handles[5]}, '{"classification":"dead_shell","is_personal_account":false}'::jsonb, NOW() + INTERVAL '7 days', NOW())
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at;
    `;
    await sql`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      SELECT 'pinterest_trends', 'US', ${`pr16c_pbg_tc_${sfx}_`} || g, '{"ok":true}'::jsonb, NOW() + INTERVAL '7 days', NOW()
      FROM generate_series(1, 1000) g ON CONFLICT (cache_kind, country, filter_key) DO NOTHING;
    `;
    await sql`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, creator_username, save_count, repin_count, is_hydrated,
        daily_save_velocity, delta_saves_24h, first_discovered_at, last_scraped_at, pin_status
      )
      SELECT p, 'Pulse Pin ' || ord, 'pr16c-pulse.com', h, 500 + ord * 10, 20, TRUE,
             30 + ord, 30 + ord, NOW() - INTERVAL '10 days', NOW(), 'live'
      FROM UNNEST(${pins}::text[], ${handles}::text[]) WITH ORDINALITY AS t(p, h, ord);
    `;
    await sql`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at)
      SELECT ${wsA}, ${kwId}, p, ord::int, FALSE, NOW() - INTERVAL '9 days' FROM UNNEST(${pins}::text[]) WITH ORDINALITY AS t(p, ord);
    `;
    await sql`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
      SELECT p, (NOW() AT TIME ZONE 'UTC')::date - d, TRUE, 500 - d * 25, 20 FROM UNNEST(${pins}::text[]) AS p CROSS JOIN generate_series(0, 3) d;
    `;
    await sql`VACUUM ANALYZE public.competitor_profiles, public.folder_competitor_items, public.workspace_watchlist, public.trends_cache, public.universal_master_pins, public.keyword_serp_positions, public.pins_daily_metrics;`;

    // 2a. Exact field-for-field parity: buildCreatorAttributionBatchSql === scalar creatorAttributionFlagsSql
    const scalarFrag = creatorAttributionFlagsSql(sql, { workspaceId: wsA, cpAlias: null, usernameExpr: 'h.clean_handle' });
    const batchFrag = buildCreatorAttributionBatchSql(sql, { handlesCte: 'in_handles', handleCol: 'clean_handle', workspaceId: wsA });
    const parityRows = await sql`
      WITH in_handles AS MATERIALIZED (SELECT UNNEST(${[...handles, `pr16c_unknown_${sfx}`]}::text[]) AS clean_handle),
      batch_res AS (${batchFrag}),
      scalar_res AS (SELECT h.clean_handle, ${scalarFrag} AS flags FROM in_handles h)
      SELECT s.clean_handle,
        b.has_creator_studio AS b_studio, (s.flags->>'has_creator_studio')::boolean AS s_studio,
        b.creator_is_personal AS b_pers, (s.flags->>'profile_status' = 'personal') AS s_pers,
        b.creator_is_removed_404 AS b_404, (s.flags->>'profile_status' = 'removed_404') AS s_404,
        b.creator_profile_status AS b_status, (s.flags->>'profile_status') AS s_status
      FROM scalar_res s JOIN batch_res b ON b.clean_handle = s.clean_handle ORDER BY s.clean_handle ASC;
    `;
    assert.equal(parityRows.length, handles.length + 1);
    for (const r of parityRows) {
      assert.deepEqual([r.b_studio, r.b_pers, r.b_404, r.b_status], [r.s_studio, r.s_pers, r.s_404, r.s_status], `Parity mismatch for ${r.clean_handle}`);
    }

    // 2b. Full Pulse 24h & 3d EXPLAIN: 0 InitPlans/SubPlans inside winning_creator_attr, 0 temp spills, exact output
    for (const win of ['24h', '3d']) {
      const { query } = buildSinglePassBreakoutRadarSqlForTest({ wid: wsA, folderIdNum: null, windowParam: win });
      const exp = await runWarmedExplain((opts) => execComposedSql(sql, [`EXPLAIN (${opts}) ${query.strings[0]}`, ...query.strings.slice(1)], ...query.values), { warmup: 1, samples: 3 });
      assertExplainPerfLock(exp, { label: `PR16C Pulse ${win}`, cpuScale, maxBaseMs: 80, maxTempWrittenBlocks: 0 });
      const wcaNode = findCteSubplan(exp.bestPlan.Plan, 'winning_creator_attr');
      assert.ok(wcaNode, `Pulse ${win}: expected materialized CTE winning_creator_attr`);
      const wcaSubNodes = collectNodes(wcaNode);
      const subPlansInWca = wcaSubNodes.filter((n) => n !== wcaNode && (n['Parent Relationship'] === 'SubPlan' || (typeof n['Subplan Name'] === 'string' && /^(?:SubPlan|InitPlan)\b/.test(n['Subplan Name']))));
      assert.equal(subPlansInWca.length, 0, `Pulse ${win}: winning_creator_attr must contain 0 SubPlans/InitPlans`);
      for (const rel of ['competitor_profiles', 'trends_cache', 'folder_competitor_items', 'workspace_watchlist']) {
        assert.equal(wcaSubNodes.some((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === rel), false, `Pulse ${win}: winning_creator_attr must have 0 Seq Scan on ${rel}`);
      }
      const res = await querySinglePassBreakoutRadar(sql, { wid: wsA, folderIdNum: null, windowParam: win });
      const byCr = new Map(res.winningPins.map((p) => [p.creator_username, p]));
      const expected = [[0, true, 'active'], [1, true, 'active'], [2, false, 'personal'], [3, false, 'personal'], [4, false, 'removed_404'], [5, true, 'active'], [6, false, 'active']];
      for (const [idx, expStudio, expStatus] of expected) {
        assert.deepEqual([byCr.get(handles[idx])?.has_creator_studio, byCr.get(handles[idx])?.profile_status], [expStudio, expStatus], `${win} handle[${idx}]`);
      }
    }
  } finally {
    if (wsIds.length > 0) await sql`DELETE FROM public.workspaces WHERE id = ANY(${wsIds}::int[]);`.catch(() => {});
    if (kwId) await sql`DELETE FROM public.tracked_keywords WHERE id = ${kwId};`.catch(() => {});
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id >= ${`${pinPrefix}0000`} AND pin_id <= ${`${pinPrefix}9999`};`.catch(() => {});
    await sql`DELETE FROM public.competitor_profiles WHERE username = ANY(${handles}::text[]) OR username LIKE ${`pr16c_pbg_${sfx}_%`};`.catch(() => {});
    await sql`DELETE FROM public.trends_cache WHERE filter_key = ANY(${[handles[3], handles[5]]}::text[]) OR filter_key LIKE ${`pr16c_pbg_tc_${sfx}_%`};`.catch(() => {});
  }
}

async function proveSixDayCtidNoopAndContract5Signals(sql, cpuScale, sfx) {
  await withRolledBackTx(sql, async (tx) => {
    // 3. '6 days' taxonomy & trends_cache ctid preservation (0 dead-tuple churn on no-op re-writes)
    const slug = `pr16c-tax-${sfx}`;
    const kwText = `pr16c tax ${sfx}`;
    const taxPayload = { mapped: true, interest_id: '916001', name: 'PR16C Tax', search_volume: 4200, has_explicit_volume: true };
    await setInterestTaxonomyCacheEntry(tx, slug, taxPayload, { country: 'US' });
    await tx`UPDATE public.pinterest_interest_taxonomy SET updated_at = NOW() - INTERVAL '30 minutes' WHERE country = 'US' AND slug = ${slug};`;
    const [pitBefore] = await tx`SELECT ctid::text AS ctid FROM public.pinterest_interest_taxonomy WHERE country = 'US' AND slug = ${slug};`;
    await setInterestTaxonomyCacheEntry(tx, slug, taxPayload, { country: 'US' });
    await setInterestTaxonomyCacheBatch(tx, [{ slug, payload: taxPayload }], { country: 'US' });
    const [pitAfterNoop] = await tx`SELECT ctid::text AS ctid FROM public.pinterest_interest_taxonomy WHERE country = 'US' AND slug = ${slug};`;
    assert.equal(pitAfterNoop.ctid, pitBefore.ctid, 'Taxonomy identical re-upsert at 30m must preserve physical ctid');

    await tx`UPDATE public.pinterest_interest_taxonomy SET updated_at = NOW() - INTERVAL '6 days 1 hour' WHERE country = 'US' AND slug = ${slug};`;
    const [pitStale] = await tx`SELECT ctid::text AS ctid FROM public.pinterest_interest_taxonomy WHERE country = 'US' AND slug = ${slug};`;
    await setInterestTaxonomyCacheEntry(tx, slug, taxPayload, { country: 'US' });
    const [pitRefreshed] = await tx`SELECT ctid::text AS ctid FROM public.pinterest_interest_taxonomy WHERE country = 'US' AND slug = ${slug};`;
    assert.notEqual(pitRefreshed.ctid, pitStale.ctid, 'Taxonomy re-upsert past 6 days must refresh updated_at');

    const [kwRow] = await tx`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword, interest_id, search_volume, seo_breadcrumbs, taxonomy_checked_at)
      VALUES (${kwText}, ${slug}, '916001', 4200, '[]'::jsonb, NOW() - INTERVAL '30 minutes') RETURNING id, ctid::text AS ctid;
    `;
    const syncRes1 = await flushDomainSyncItems(tx, [{ slug, term: kwText, mappedData: taxPayload }], { batchSize: 10, workspaceId: null });
    const knowRes1 = await persistTermKnowledgeWriteThrough(tx, [{ keyword: kwText, mapped: true, interest_id: '916001', search_volume: 4200 }], { country: 'US' });
    const [kwAfterNoop] = await tx`SELECT ctid::text AS ctid FROM public.tracked_keywords WHERE id = ${kwRow.id};`;
    assert.deepEqual([syncRes1.keywordsSynced, knowRes1.trackedUpdated, kwAfterNoop.ctid], [0, 0, kwRow.ctid], 'tracked_keywords must preserve ctid within 6 days');

    await setTrendsCacheEntry(tx, { cacheKind: 'top_trends', country: 'US', filterKey: slug, payload: { v: 1 }, ttlSeconds: 21600 });
    await tx`UPDATE public.trends_cache SET updated_at = NOW() - INTERVAL '30 minutes' WHERE cache_kind = 'top_trends' AND country = 'US' AND filter_key = ${slug};`;
    const [tcBefore] = await tx`SELECT ctid::text AS ctid FROM public.trends_cache WHERE cache_kind = 'top_trends' AND country = 'US' AND filter_key = ${slug};`;
    await setTrendsCacheEntry(tx, { cacheKind: 'top_trends', country: 'US', filterKey: slug, payload: { v: 1 }, ttlSeconds: 21600 });
    const [tcAfter] = await tx`SELECT ctid::text AS ctid FROM public.trends_cache WHERE cache_kind = 'top_trends' AND country = 'US' AND filter_key = ${slug};`;
    assert.equal(tcAfter.ctid, tcBefore.ctid, 'setTrendsCacheEntry must preserve ctid when >50% TTL remains even past 15m');

    // 4. Contract #5 harvest_manifest_sig: 0 base-row ctid writes + trends_cache_pkey EXPLAIN + cleanup
    const mKey = `manifest:scheduled_due:all:US:pr16c:${sfx}`;
    await saveHarvestManifestSnapshot(tx, { key: mKey, country: 'US', items: [{ slug, term: kwText }] });
    const [baseBefore] = await tx`SELECT ctid::text AS ctid FROM public.trends_cache WHERE cache_kind = 'harvest_manifest' AND country = 'US' AND filter_key = ${mKey};`;

    await recordHarvestManifestShardSignal(tx, { key: mKey, country: 'US', workerIndex: 0, softWallClockHit: true, transientErrors: 2, remainingUnprocessed: 30 });
    await recordHarvestManifestShardSignal(tx, { key: mKey, country: 'US', workerIndex: 7, rateLimited: true, transientErrors: 4, remainingUnprocessed: 15 });
    await recordHarvestManifestShardSignal(tx, { key: mKey, country: 'US', workerIndex: 19, aborted: true, transientErrors: 1, remainingUnprocessed: 5 });
    const [baseAfter] = await tx`SELECT ctid::text AS ctid FROM public.trends_cache WHERE cache_kind = 'harvest_manifest' AND country = 'US' AND filter_key = ${mKey};`;
    assert.equal(baseAfter.ctid, baseBefore.ctid, 'Contract #5 shard signals must NEVER rewrite base harvest_manifest row');

    const sigCap = [];
    const snap = await loadHarvestManifestSnapshot(createExplainRecorder(tx, sigCap), { key: mKey, country: 'US', required: true, includeMeta: true });
    assert.deepEqual(snap.signals, { softWallClockHit: true, rateLimited: true, aborted: true, transientErrors: 7, remainingUnprocessed: 50 });
    const sigSelect = sigCap.find((e) => e.strings.some((s) => /filter_key = ANY/i.test(s)));
    assert.ok(sigSelect, 'Expected trends_cache_pkey filter_key = ANY(...) signal lookup');
    assertExplainPerfLock(await runWarmedCapturedExplain(tx, sigSelect, { warmup: 1, samples: 3 }), {
      label: 'PR16C harvest_manifest_sig PK lookup', cpuScale, maxBaseMs: 25, maxTempWrittenBlocks: 0, requiredIndex: ['trends_cache_pkey']
    });

    const deleted = await deleteHarvestManifestSnapshot(tx, { key: mKey, country: 'US' });
    assert.equal(deleted, 4, 'deleteHarvestManifestSnapshot must delete base row + all 3 shard signal rows');
    const [leftover] = await tx`SELECT COUNT(*)::int AS cnt FROM public.trends_cache WHERE country = 'US' AND (filter_key = ${mKey} OR filter_key LIKE ${`${mKey}:s%`});`;
    assert.equal(leftover.cnt, 0);
  });
}

async function proveStage5DomainSsotStandaloneParity(sql, sfx) {
  await withRolledBackTx(sql, async (tx) => {
    const wsId = await createIsoWs(tx, `dom-${sfx}`);
    const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wsId}, 'PR16C Dom Camp', 'default') RETURNING id;`;
    const [kwSolo] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr16c solo ${sfx}`}, ${`pr16c-solo-${sfx}`}) RETURNING id;`;
    const [kwFold] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr16c fold ${sfx}`}, ${`pr16c-fold-${sfx}`}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsId}, ${kwSolo.id}, TRUE), (${wsId}, ${kwFold.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${wsId}, ${kwFold.id}, TRUE);`;
    const [cp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, profile_status, last_synced_at) VALUES (${`pr16c_dom_cr_${sfx}`}, 'Dom Creator', 80000, 120000, 'active', NOW()) RETURNING id;`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active) VALUES (${folder.id}, ${wsId}, ${cp.id}, TRUE);`;

    const pfx = `99165${String(Date.now()).slice(-7)}`;
    const [pSolo, pFold, pSeed, pRel, pRelDism, pWctp, pWlPin, pPint, pPinimg, pPinit] = Array.from({ length: 10 }, (_, i) => `${pfx}${String(i).padStart(3, '0')}`);
    const doms = [`solo-kw-${sfx}.com`, `fold-serp-${sfx}.com`, `rel-graph-${sfx}.com`, `cr-track-${sfx}.com`, `wl-pin-${sfx}.com`, `wl-dom-${sfx}.com`, `pin-dom-${sfx}.com`];
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, save_count, is_hydrated, pin_status) VALUES
        (${pSolo}, 'Solo', ${doms[0]}, 100, TRUE, 'live'), (${pFold}, 'Fold', ${doms[1]}, 200, TRUE, 'live'),
        (${pSeed}, 'Seed', 'pinterest.com', 50, TRUE, 'live'), (${pRel}, 'Rel', ${doms[2]}, 300, TRUE, 'live'),
        (${pRelDism}, 'RelDism', ${`dism-rel-${sfx}.com`}, 300, TRUE, 'live'), (${pWctp}, 'Wctp', ${doms[3]}, 400, TRUE, 'live'),
        (${pWlPin}, 'WlPin', ${doms[4]}, 500, TRUE, 'live'), (${pPint}, 'Pint', 'pinterest.com', 100, TRUE, 'live'),
        (${pPinimg}, 'Pinimg', 'i.pinimg.com', 100, TRUE, 'live'), (${pPinit}, 'Pinit', 'pin.it', 100, TRUE, 'live');
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES
        (${wsId}, ${kwSolo.id}, ${pSolo}, 1, FALSE), (${wsId}, ${kwFold.id}, ${pFold}, 1, FALSE),
        (${wsId}, ${kwFold.id}, ${pPint}, 2, FALSE), (${wsId}, ${kwFold.id}, ${pPinimg}, 3, FALSE), (${wsId}, ${kwFold.id}, ${pPinit}, 4, FALSE);
    `;
    await tx`INSERT INTO public.campaign_pin_graph_seeds (workspace_id, folder_id, seed_pin_id, status, last_crawled_at) VALUES (${wsId}, ${folder.id}, ${pSeed}, 'crawled', NOW());`;
    await tx`INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title) VALUES (${pSeed}, ${pRel}, 'Rel Edge'), (${pSeed}, ${pRelDism}, 'Dism Edge');`;
    await tx`INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id) VALUES (${wsId}, ${folder.id}, ${pRelDism});`;
    await tx`INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, source_folder_id, pin_id, is_active) VALUES (${wsId}, ${cp.id}, ${folder.id}, ${pWctp}, TRUE);`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${wsId}, 'pin', ${pWlPin}), (${wsId}, 'domain', ${doms[5]});`;
    await tx`INSERT INTO public.folder_pinned_domains (folder_id, workspace_id, domain) VALUES (${folder.id}, ${wsId}, ${doms[6]});`;

    const wsRows = await execComposedSql(tx, ['', ' SELECT domain FROM scoped_external_domains ORDER BY domain ASC;'], buildWorkspaceExternalDomainsCteSql(wsId));
    assert.deepEqual(wsRows.map((r) => r.domain), [...doms].sort(), 'Workspace SSOT must discover all 7 standalone/related/direct external domains');

    const glRows = await execComposedSql(tx, ['', ' SELECT domain FROM scoped_external_domains WHERE domain = ANY(', '::text[]) ORDER BY domain ASC;'], buildWorkspaceExternalDomainsCteSql(null), [...doms, 'pinterest.com', 'i.pinimg.com', 'pin.it', `dism-rel-${sfx}.com`]);
    assert.deepEqual(glRows.map((r) => r.domain), [...doms].sort(), 'Global SSOT must match all 7 external domains with 0 internal/dismissed bleed');

    assert.equal(await checkPinBackedRollupDue(tx, { workspaceId: wsId }), true);
    await tx`INSERT INTO public.domain_intelligence_rollup (workspace_id, domain, refreshed_at) SELECT ${wsId}, d, NOW() FROM UNNEST(${doms.slice(0, 5)}::text[]) AS d;`;
    assert.equal(await checkPinBackedRollupDue(tx, { workspaceId: wsId }), false, 'Pin-less wl-domain & folder_pinned_domains must not trigger pin-backed rollup due');
  });
}

export async function runPr16cAutolinkPulseAndDomainSsotPg16Tests(sql) {
  const sfx = Date.now().toString(36);
  const { cpuScale } = await measurePg16CpuScale(sql);
  await proveAutolinkParityAndShortCircuit(sql, cpuScale, sfx);
  await provePulseWinningCreatorAttrZeroSubplans(sql, cpuScale, sfx);
  await proveSixDayCtidNoopAndContract5Signals(sql, cpuScale, sfx);
  await proveStage5DomainSsotStandaloneParity(sql, sfx);
}
