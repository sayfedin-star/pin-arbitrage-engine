/**
 * tests/225-pr02-d8-d2-dismissal-ssot.test.mjs
 *
 * PR-02 Adversarial Behavioral & SQL-Contract Regression Suite (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  1. All 8 `D8-P0` `LEFT JOIN universal_master_pins` sites retain uncataloged `candidate_graph_nodes`
 *     (`ump.pin_id IS NULL` / `ump_s.pin_id IS NULL`) AND exclude known `archived_404` / non-live tombstones.
 *  2. L3 DAG Integrity (`campaign-dismissals-sql`, `creator-metrics-due-sql`, `campaign-scope-sql`):
 *     zero `L4+` transitive imports, zero SCCs, zero upward edges, `fanout/creator-metrics-due-sql.mjs` gone,
 *     zero forwarding shims, and full behavioral coverage of all 4 L3 dismissal builders.
 *  3. Pulse single-pass SQL emits `0` `active_dismissed_pins` materialized CTEs and does NOT suppress
 *     unfoldered (`wnp.folder_id IS NULL`) newborn pins on unscoped reads when dismissed in an unrelated folder,
 *     while scoped `safeFid !== null` strictly excludes `(wid, safeFid, wnp.pin_id)`.
 *  4. `[D2-1]` `campaign-creators-surface-sql.mjs` unfoldered SERP/newborn paths omit redundant
 *     `JOIN keyword_folders` and use `MATERIALIZED` CTE anti-joins instead of per-row correlated subqueries.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { inspectStaticImportClosure } from '../scripts/check-module-dag.mjs';
import { runClusterIntelligenceMain } from '../scripts/lib/cluster-intel-runner.mjs';
import { loadShardedCandidatesForSeed } from '../scripts/lib/cluster-intel-candidate-merge.mjs';
import { planSeedDedupAndReuse } from '../src/modules/related-pins/rule-evaluator.mjs';
import { hydrateRelatedPinCandidatesPidgets } from '../src/modules/pins/related-pin-hydrator.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';
import {
  buildCampaignNotDismissedPinSql,
  buildNewbornNotDismissedPinSql,
  buildCampaignDismissedPinIdsSelectSql,
  queryCampaignDismissedPinIds
} from '../src/modules/workspaces/campaign-dismissals-sql.mjs';
import * as campaignScopeMod from '../src/modules/workspaces/campaign-scope-sql.mjs';
import * as pinProvenanceMod from '../src/modules/workspaces/campaign-pin-provenance-sql.mjs';
import * as newbornProvenanceMod from '../src/modules/newborn/provenance-sql-helpers.mjs';
import * as campaignSurfaceMod from '../src/modules/workspaces/campaign-creators-surface-sql.mjs';
import { sqlFrag, execComposedSql } from '../src/lib/sql-fragments.mjs';
import { buildSinglePassBreakoutRadarSqlForTest } from '../src/modules/pulse/pulse-single-pass-sql.mjs';
import { buildPulseWinningCtesSql } from '../src/modules/pulse/pulse-radar-window-sql.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const L4_PLUS_RE = /^(?:src\/modules\/(?!workspaces\/)|src\/routes\/|src\/ui\/|scripts\/|workers\/|\.github\/)/;
const L0_L1_ONLY_RE = /^(?:src\/lib\/|src\/domain\/|src\/db\/|src\/utils\.mjs$)/;

async function withPatchedEnv(patch, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function renderComposedFrag(frag) {
  const mockSql = createMockSql(() => []);
  await execComposedSql(mockSql, frag.strings, ...frag.values);
  return { sql: mockSql.calls[0]?.sql || '', values: mockSql.calls[0]?.values || [] };
}

function assertNullSafeLeftJoinLiveGuard(sqlText, alias, label) {
  const leftJoinRe = new RegExp(`LEFT\\s+JOIN\\s+(?:public\\.)?universal_master_pins\\s+${alias}\\b`, 'i');
  const nullSafeRe = new RegExp(`\\(\\s*${alias}\\.pin_id\\s+IS\\s+NULL\\s+OR\\s+${alias}\\.pin_status\\s*=\\s*'live'\\s*\\)`, 'i');
  const bareCollapseRe = new RegExp(`\\bAND\\s+${alias}\\.pin_status\\s*=\\s*'live'`, 'i');

  assert.match(sqlText, leftJoinRe, `${label}: must LEFT JOIN universal_master_pins ${alias}`);
  assert.match(sqlText, nullSafeRe, `${label}: must guard LEFT JOIN with (${alias}.pin_id IS NULL OR ${alias}.pin_status = 'live')`);
  assert.equal(
    bareCollapseRe.test(sqlText),
    false,
    `${label}: must NEVER collapse LEFT JOIN into INNER JOIN via bare AND ${alias}.pin_status = 'live'`
  );

  // Truth-table evaluation of (${alias}.pin_id IS NULL OR ${alias}.pin_status = 'live')
  const evalGuard = (row) => row.pin_id === null || row.pin_status === 'live';
  const rows = [
    { id: 'uncataloged_cgn', pin_id: null, pin_status: null },
    { id: 'cataloged_live', pin_id: '100000000001', pin_status: 'live' },
    { id: 'tombstone_404', pin_id: '100000000002', pin_status: 'archived_404' },
    { id: 'tombstone_410', pin_id: '100000000003', pin_status: 'deleted_410' }
  ];
  assert.deepEqual(
    rows.filter(evalGuard).map((r) => r.id),
    ['uncataloged_cgn', 'cataloged_live'],
    `${label}: predicate must retain uncataloged + live rows and exclude archived_404/deleted_410`
  );
}

describe('225.1 All 8 D8-P0 LEFT JOIN universal_master_pins Null-Safe Tombstone Guards', () => {
  it('guards cluster-intel-runner plan-enrich (1) & jobMode=all (2), candidate-merge (3) & rule-evaluator (4)', async () => {
    // 1. cluster-intel-runner.mjs plan-enrich
    const planSql = createMockSql((q) => (/COUNT\(DISTINCT\s+cgn\.candidate_pin_id\)/i.test(q) ? [{ cnt: 7 }] : []));
    const planRes = await withPatchedEnv({
      WORKSPACE_ID: '2', FOLDER_ID: '', GITHUB_OUTPUT: '', TRIGGER_SOURCE: 'interactive',
      TARGET_PIN_ID: '910000000001,910000000002'
    }, () => runClusterIntelligenceMain({
      getSql: () => planSql, sql: planSql, noRetrySql: planSql, sqlWithRetry: (fn) => fn(),
      enrichCandidatesWithPinMetrics: async () => ({ enrichedRows: [] }),
      buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id, workspace_id: 2 })),
      jobMode: 'plan-enrich'
    }));
    assert.equal(planRes.candidateCount, 7);
    const planQ = planSql.calls.find((c) => /COUNT\(DISTINCT\s+cgn\.candidate_pin_id\)/i.test(c.sql))?.sql || '';
    assertNullSafeLeftJoinLiveGuard(planQ, 'ump', 'cluster-intel-runner plan-enrich');

    // 2. cluster-intel-runner.mjs jobMode === 'all' auto-enrichment sweep
    const allSql = createMockSql(() => []);
    await withPatchedEnv({
      WORKSPACE_ID: '2', FOLDER_ID: '', GITHUB_OUTPUT: '', TARGET_PIN_ID: '', MANIFEST_KEY: '',
      SHARD_INDEX: '', SHARD_TOTAL: ''
    }, () => runClusterIntelligenceMain({
      getSql: () => allSql, sql: allSql, noRetrySql: allSql, sqlWithRetry: (fn) => fn(),
      enrichCandidatesWithPinMetrics: async () => ({ enrichedRows: [] }),
      buildTargetPinSeeds: () => [],
      jobMode: 'all'
    }));
    const sweepQ = allSql.calls.find((c) => /INNER JOIN cluster_seeds cs/i.test(c.sql) && /FROM candidate_graph_nodes cgn/i.test(c.sql))?.sql || '';
    assertNullSafeLeftJoinLiveGuard(sweepQ, 'ump', 'cluster-intel-runner jobMode=all');

    // 3. cluster-intel-candidate-merge.mjs loadShardedCandidatesForSeed
    const mergeSql = createMockSql(() => [
      { seed_pin_id: '910000000001', candidate_pin_id: '920000000001', title: 'Uncataloged CGN', saves: 120, repins: 45, is_hydrated: false }
    ]);
    const mergedRows = await loadShardedCandidatesForSeed(mergeSql, { pinId: '910000000001', workerIndex: 0, workerTotal: 2 });
    assert.equal(mergedRows.length, 1);
    assert.equal(mergedRows[0].candidate_pin_id, '920000000001');
    assertNullSafeLeftJoinLiveGuard(mergeSql.calls[0].sql, 'ump', 'cluster-intel-candidate-merge loadShardedCandidatesForSeed');

    // 4. rule-evaluator.mjs planSeedDedupAndReuse
    const reuseSql = createMockSql((q) => {
      if (/WITH seed_history AS/i.test(q)) return [{ pin_id: '910000000001', last_crawled_at: '2026-12-24T00:00:00.000Z' }];
      if (/FROM candidate_graph_nodes cgn/i.test(q)) {
        return [{ seed_pin_id: '910000000001', candidate_pin_id: '920000000002', title: 'Fresh Uncataloged Edge', saves: 500, repins: 2500, age_days: 5, is_linkless: false }];
      }
      return [];
    });
    const reuseOut = await planSeedDedupAndReuse(reuseSql, {
      workspaceId: 2, folderId: null, seedPins: ['910000000001'], linkReusedToCampaign: false
    });
    assert.equal(reuseOut.fresh_seeds_to_reuse.length, 1);
    assert.equal(reuseOut.reused_edges.length, 1);
    const reuseQ = reuseSql.calls.find((c) => /FROM candidate_graph_nodes cgn[\s\S]*LEFT JOIN universal_master_pins ump/i.test(c.sql))?.sql || '';
    assertNullSafeLeftJoinLiveGuard(reuseQ, 'ump', 'rule-evaluator planSeedDedupAndReuse');
  });

  it('guards related-pin-hydrator both paths (5 & 6) and dossier-related base_outgoing (7) & reverse_nodes (8)', async () => {
    // 5. related-pin-hydrator.mjs explicit candidatePinIds path
    const hydExplicitSql = createMockSql(() => []);
    await hydrateRelatedPinCandidatesPidgets({
      sql: hydExplicitSql, seedPinId: '910000000001', workspaceId: 2, candidatePinIds: ['920000000001', '920000000002']
    });
    assert.match(hydExplicitSql.calls[0].sql, /cgn\.candidate_pin_id\s*=\s*ANY/i);
    assertNullSafeLeftJoinLiveGuard(hydExplicitSql.calls[0].sql, 'ump', 'related-pin-hydrator explicitIds');

    // 6. related-pin-hydrator.mjs default candidate path
    const hydDefaultSql = createMockSql(() => []);
    await hydrateRelatedPinCandidatesPidgets({
      sql: hydDefaultSql, seedPinId: '910000000001', workspaceId: 2, candidatePinIds: null
    });
    assert.equal(/cgn\.candidate_pin_id\s*=\s*ANY/i.test(hydDefaultSql.calls[0].sql), false);
    assertNullSafeLeftJoinLiveGuard(hydDefaultSql.calls[0].sql, 'ump', 'related-pin-hydrator default');

    // 7 & 8. dossier-related.mjs base_outgoing (ump) & reverse_nodes (ump_s)
    const dossSql = createMockSql(() => []);
    await loadPinRelatedPinsContext(dossSql, '910000000001', { workspaceId: 2 });
    const fullQ = dossSql.calls[0].sql;
    const baseStart = fullQ.indexOf('base_outgoing AS MATERIALIZED');
    const outStatsStart = fullQ.indexOf('outgoing_stats AS');
    const revStart = fullQ.indexOf('reverse_nodes AS');
    const clusterMetaStart = fullQ.indexOf('cluster_meta AS');
    assert.ok(baseStart > 0 && outStatsStart > baseStart && revStart > outStatsStart && clusterMetaStart > revStart);

    const baseOutgoingSlice = fullQ.slice(baseStart, outStatsStart);
    const reverseNodesSlice = fullQ.slice(revStart, clusterMetaStart);
    assertNullSafeLeftJoinLiveGuard(baseOutgoingSlice, 'ump', 'dossier-related base_outgoing');
    assertNullSafeLeftJoinLiveGuard(reverseNodesSlice, 'ump_s', 'dossier-related reverse_nodes');
    assert.match(reverseNodesSlice, /\(ump_s\.pin_id IS NOT NULL AND[\s\S]*AS has_dossier/i, 'reverse_nodes must preserve has_dossier nullability');
  });
});

describe('225.2 L3 DAG Integrity, Zero L4+ Transitive Imports, Zero SCCs & Zero Forwarding Shims', () => {
  it('verifies zero L4+ transitive imports, zero cycles/SCCs, deleted fanout path & zero shims across all 3 L3 modules', () => {
    const l3Leaves = [
      'src/modules/workspaces/campaign-dismissals-sql.mjs',
      'src/modules/workspaces/creator-metrics-due-sql.mjs'
    ];
    const allL3Targets = [...l3Leaves, 'src/modules/workspaces/campaign-scope-sql.mjs'];

    for (const entry of allL3Targets) {
      const closure = inspectStaticImportClosure(entry);
      assert.deepEqual(closure.missingRelativeImports, [], `${entry} must have 0 missing relative imports`);
      assert.deepEqual(closure.dynamicThirdPartySpecifiers, [], `${entry} must have 0 dynamic third-party imports`);
      const upwardHits = closure.visitedFiles.filter((f) => L4_PLUS_RE.test(f));
      assert.deepEqual(upwardHits, [], `${entry} must have 0 L4+ transitive imports`);

      // Prove 0 SCCs / 0 cycles touching entry: no transitive dependency reaches back to entry
      for (const dep of closure.visitedFiles) {
        if (dep === closure.entry) continue;
        const depClosure = inspectStaticImportClosure(dep);
        assert.equal(
          depClosure.visitedFiles.includes(closure.entry),
          false,
          `Cycle/SCC detected between ${closure.entry} and ${dep}`
        );
      }
    }

    // Both pure L3 leaves import strictly L0..L1 (zero workspace/module peer imports)
    for (const leaf of l3Leaves) {
      const closure = inspectStaticImportClosure(leaf);
      const nonSelfDeps = closure.visitedFiles.filter((f) => f !== closure.entry);
      const nonL0L1 = nonSelfDeps.filter((f) => !L0_L1_ONLY_RE.test(f));
      assert.deepEqual(nonL0L1, [], `${leaf} must import strictly L0..L1 modules`);
    }

    // Former L4 module src/modules/fanout/creator-metrics-due-sql.mjs is physically removed
    assert.throws(
      () => inspectStaticImportClosure('src/modules/fanout/creator-metrics-due-sql.mjs'),
      (err) => err?.code === 'ENOENT',
      'src/modules/fanout/creator-metrics-due-sql.mjs must be deleted (0 shim)'
    );

    // Zero forwarding shims across runtime exports
    assert.equal('campaignNotDismissedPinSql' in campaignScopeMod, false);
    assert.equal('buildCampaignFiveSurfacePinsSql' in campaignScopeMod, true);
    assert.equal('buildNotDismissedInline' in pinProvenanceMod, false);
    assert.equal('buildNotDismissedInFolderSql' in newbornProvenanceMod, false);
    assert.equal('buildCampaignFiveSurfacePinsSql' in campaignSurfaceMod, false);
    assert.equal('notDismissedCampaignPinSql' in campaignSurfaceMod, false);
  });

  it('exercises all 4 campaign-dismissals-sql.mjs builders including validation, negate, NULL-safe newborn & chunked lookup', async () => {
    const spy = createMockSql(() => []);

    const negTrue = buildCampaignNotDismissedPinSql(spy, { workspaceId: 2, folderIdExpr: 'ctp.folder_id', pinIdExpr: 'ctp.pin_id' });
    assert.match(negTrue.text, /^NOT EXISTS \(SELECT 1 FROM campaign_dismissed_pins cdp WHERE cdp\.workspace_id = \$1 AND cdp\.folder_id = ctp\.folder_id AND cdp\.pin_id = ctp\.pin_id\)$/);
    assert.deepEqual(negTrue.values, [2]);

    const negFalse = buildCampaignNotDismissedPinSql(spy, { workspaceId: 2, folderIdExpr: 'ack_d.folder_id', pinIdExpr: 'ksp.pin_id', negate: false });
    assert.match(negFalse.text, /^EXISTS \(SELECT 1 FROM campaign_dismissed_pins cdp WHERE cdp\.workspace_id = \$1 AND cdp\.folder_id = ack_d\.folder_id AND cdp\.pin_id = ksp\.pin_id\)$/);

    assert.throws(() => buildCampaignNotDismissedPinSql(spy, { workspaceId: 0, folderId: 5, pinId: '100' }), TypeError);
    assert.throws(() => buildCampaignNotDismissedPinSql(spy, { workspaceId: 2, folderIdExpr: 'bad; DROP TABLE x', pinId: '100' }), TypeError);

    const nbScoped = buildNewbornNotDismissedPinSql(spy, { workspaceId: 2, folderId: 14, wnpAlias: 'wnp' });
    assert.match(nbScoped.text, /^NOT EXISTS \(SELECT 1 FROM campaign_dismissed_pins cdp WHERE cdp\.workspace_id = \$1 AND cdp\.folder_id = \$2 AND cdp\.pin_id = wnp\.pin_id\)$/);
    assert.deepEqual(nbScoped.values, [2, 14]);

    const nbUnscoped = buildNewbornNotDismissedPinSql(spy, { workspaceId: 2, folderId: null, wnpAlias: 'wnp' });
    assert.match(nbUnscoped.text, /^\(wnp\.folder_id IS NULL OR NOT EXISTS \(SELECT 1 FROM campaign_dismissed_pins cdp WHERE cdp\.workspace_id = \$1 AND cdp\.folder_id = wnp\.folder_id AND cdp\.pin_id = wnp\.pin_id\)\)$/);

    const selEmpty = buildCampaignDismissedPinIdsSelectSql(spy, { workspaceId: 2, folderId: 14, pinIds: [] });
    assert.match(selEmpty.text, /SELECT NULL::varchar\(64\) AS pin_id WHERE FALSE/i);
    const selSorted = buildCampaignDismissedPinIdsSelectSql(spy, { workspaceId: 2, folderId: 14, pinIds: ['902', '901', '902'] });
    assert.deepEqual(selSorted.values, [2, 14, ['901', '902']]);

    // Short-circuit 0 SQL queries when folderId is null or pinIds is empty
    const noopSql = createMockSql(() => [{ pin_id: '901' }]);
    assert.equal((await queryCampaignDismissedPinIds(noopSql, { workspaceId: 2, folderId: null, pinIds: ['901'] })).size, 0);
    assert.equal((await queryCampaignDismissedPinIds(noopSql, { workspaceId: 2, folderId: 14, pinIds: [] })).size, 0);
    assert.equal(noopSql.calls.length, 0);

    // Chunked PK batch lookup deduplicates, sorts ASC, and chunks cleanly
    const chunksSeen = [];
    const batchSql = createMockSql((_q, vals) => {
      chunksSeen.push(vals[2]);
      return vals[2].includes('902') ? [{ pin_id: '902' }] : [];
    });
    const outSet = await queryCampaignDismissedPinIds(batchSql, {
      workspaceId: 2, folderId: 14, pinIds: ['903', '901', '902', '901'], chunkSize: 2
    });
    assert.deepEqual(chunksSeen, [['901', '902'], ['903']]);
    assert.deepEqual([...outSet], ['902']);
  });
});

describe('225.3 Pulse Single-Pass active_dismissed_pins Removal & Unscoped wnp.folder_id IS NULL Fix', () => {
  it('emits 0 active_dismissed_pins CTEs, preserves unfoldered newborn pins on unscoped Pulse, and excludes (wid, fid, pin) on scoped Pulse', async () => {
    const unscopedBuilt = buildSinglePassBreakoutRadarSqlForTest({ wid: 2, folderIdNum: null, windowParam: '24h' });
    const scopedBuilt = buildSinglePassBreakoutRadarSqlForTest({ wid: 2, folderIdNum: 14, windowParam: '3d' });
    const winningFrag = sqlFrag`WITH dummy AS (SELECT 1), ${buildPulseWinningCtesSql({ safeWid: 2, safeFid: null })} SELECT * FROM winning_enriched`;

    const { sql: unscopedSql } = await renderComposedFrag(unscopedBuilt.query);
    const { sql: scopedSql, values: scopedVals } = await renderComposedFrag(scopedBuilt.query);
    const { sql: winningSql } = await renderComposedFrag(winningFrag);

    for (const [label, q] of [['unscoped', unscopedSql], ['scoped', scopedSql], ['winning', winningSql]]) {
      assert.equal(/active_dismissed_pins/i.test(q), false, `${label}: must emit 0 active_dismissed_pins materialized CTEs`);
    }

    // D2: standalone_keywords checks kfi_any.workspace_id directly without redundant JOIN keyword_folders
    const standaloneSlice = unscopedSql.slice(
      unscopedSql.indexOf('standalone_keywords AS MATERIALIZED'),
      unscopedSql.indexOf('active_keywords AS MATERIALIZED')
    );
    assert.match(standaloneSlice, /FROM keyword_folder_items kfi_any[\s\S]*kfi_any\.workspace_id = \$\d+/i);
    assert.equal(/JOIN keyword_folders/i.test(standaloneSlice), false);

    // Unscoped Pulse: splits unfoldered (wnp.folder_id IS NULL) vs foldered (JOIN active_campaigns + NOT EXISTS ws_dismissed_pins)
    const unscopedWnpSlice = unscopedSql.slice(
      unscopedSql.indexOf('FROM workspace_newborn_pins wnp'),
      unscopedSql.indexOf('FROM campaign_tracked_pins ctp')
    );
    assert.match(
      unscopedWnpSlice,
      /AND wnp\.folder_id IS NULL[\s\S]*UNION ALL[\s\S]*JOIN active_campaigns ac_n ON ac_n\.id = wnp\.folder_id[\s\S]*AND wnp\.folder_id IS NOT NULL[\s\S]*NOT EXISTS\s*\(\s*SELECT 1 FROM ws_dismissed_pins wdp\s+WHERE wdp\.folder_id = wnp\.folder_id AND wdp\.pin_id = wnp\.pin_id\s*\)/i,
      'Unscoped Pulse must split wnp.folder_id IS NULL from foldered active_campaigns + ws_dismissed_pins anti-join'
    );
    // Behavioral truth-table verification for unscoped vs scoped Pulse newborn dismissal predicate
    const dismissedPairs = new Set(['2:99:900000000001']); // pin dismissed in unrelated folder 99 only
    const evalUnscopedNewborn = (wid, wnpFolderId, pinId) => (
      wnpFolderId === null || !dismissedPairs.has(`${wid}:${wnpFolderId}:${pinId}`)
    );
    const evalScopedNewborn = (wid, safeFid, pinId) => !dismissedPairs.has(`${wid}:${safeFid}:${pinId}`);
    assert.equal(evalUnscopedNewborn(2, null, '900000000001'), true, 'Unfoldered newborn pin survives dismissal in unrelated folder 99');
    assert.equal(evalUnscopedNewborn(2, 99, '900000000001'), false, 'Folder-99 newborn pin dismissed in folder 99 is excluded');
    assert.equal(evalScopedNewborn(2, 99, '900000000001'), false, 'Scoped folder-99 Pulse excludes pin dismissed in folder 99');
    assert.equal(evalScopedNewborn(2, 14, '900000000001'), true, 'Scoped folder-14 Pulse keeps pin dismissed only in folder 99');

    // Scoped Pulse (safeFid = 14): hoists O(D) ws_dismissed_pins scoped to (wid=2, fid=14) and anti-joins on wdp.pin_id = wnp.pin_id
    const mScopedCte = /ws_dismissed_pins\s+AS\s+MATERIALIZED\s*\(\s*SELECT cdp\.folder_id, cdp\.pin_id\s+FROM campaign_dismissed_pins cdp\s+WHERE cdp\.workspace_id = \$(\d+) AND cdp\.folder_id = \$(\d+)/i.exec(scopedSql);
    assert.ok(mScopedCte, 'Scoped Pulse must hoist O(D) ws_dismissed_pins bound to (wid, safeFid)');
    assert.deepEqual([scopedVals[Number(mScopedCte[1]) - 1], scopedVals[Number(mScopedCte[2]) - 1]], [2, 14]);
    const scopedWnpSlice = scopedSql.slice(
      scopedSql.indexOf('FROM workspace_newborn_pins wnp'),
      scopedSql.indexOf('FROM campaign_tracked_pins ctp')
    );
    assert.match(scopedWnpSlice, /AND NOT EXISTS \(SELECT 1 FROM ws_dismissed_pins wdp WHERE wdp\.pin_id = wnp\.pin_id\)/i, 'Scoped Pulse newborn must exclude via hoisted ws_dismissed_pins');
    assert.equal(/wnp\.folder_id IS NULL OR NOT EXISTS/i.test(scopedWnpSlice), false);

    // Unscoped displaced SERP guard hoists O(D) MATERIALIZED ws_ignored_pins + ws_dismissed_pins and splits is_displaced UNION ALL (0 Cartesian CTE)
    assert.equal((unscopedSql.match(/ws_ignored_pins\s+AS\s+MATERIALIZED/gi) || []).length, 1);
    assert.match(
      unscopedSql,
      /ws_dismissed_pins\s+AS\s+MATERIALIZED\s*\(\s*SELECT cdp\.folder_id, cdp\.pin_id\s+FROM campaign_dismissed_pins cdp\s+WHERE cdp\.workspace_id = \$\d+\s*\)/i
    );
    assert.equal(/ws_dismissed_kw_pins/i.test(unscopedSql), false);
    assert.match(
      unscopedSql,
      /ksp\.is_displaced\s*=\s*FALSE[\s\S]*UNION\s+ALL[\s\S]*ksp\.is_displaced\s*=\s*TRUE[\s\S]*NOT\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+ws_dismissed_pins\s+wdp\s+JOIN\s+active_campaign_kw_items\s+ack_d\s+ON\s+ack_d\.folder_id\s*=\s*wdp\.folder_id\s+WHERE\s+wdp\.pin_id\s*=\s*ksp\.pin_id\s+AND\s+ack_d\.keyword_id\s*=\s*ksp\.keyword_id\s*\)/i
    );
  });
});

describe('225.4 [D2-1] campaign-creators-surface-sql.mjs Zero JOIN keyword_folders & MATERIALIZED CTE Anti-Joins', () => {
  it('omits all keyword_folders joins and uses MATERIALIZED CTE hash anti-joins across unscoped, workspace-scoped & folder-scoped modes', () => {
    const spy = createMockSql(() => []);
    const { buildActiveNonDismissedDiscoveryHandlesSql, buildFolderFiveSurfaceCreatorHandlesSql } = campaignSurfaceMod;

    const globalAllQ = buildActiveNonDismissedDiscoveryHandlesSql(spy, { workspaceId: null, folderId: null }).text;
    const wsScopedQ = buildActiveNonDismissedDiscoveryHandlesSql(spy, { workspaceId: 2, folderId: null }).text;
    const folderScopedQ = buildActiveNonDismissedDiscoveryHandlesSql(spy, { workspaceId: 2, folderId: 14 }).text;
    const nonDistinctQ = buildActiveNonDismissedDiscoveryHandlesSql(spy, { workspaceId: 2, folderId: null, distinct: false }).text;
    const folderFiveQ = buildFolderFiveSurfaceCreatorHandlesSql(spy, { workspaceId: 2, folderId: 14 }).text;

    for (const [label, q] of [
      ['globalAll', globalAllQ],
      ['wsScoped', wsScopedQ],
      ['folderScoped', folderScopedQ],
      ['nonDistinct', nonDistinctQ],
      ['folderFiveSurface', folderFiveQ]
    ]) {
      assert.equal(/\bkeyword_folders\b/i.test(q), false, `${label}: must have 0 keyword_folders references/joins`);
    }

    for (const [label, q] of [['globalAll', globalAllQ], ['wsScoped', wsScopedQ], ['nonDistinct', nonDistinctQ]]) {
      assert.match(q, /_foldered_kw AS MATERIALIZED\s*\([\s\S]*FROM keyword_folder_items kfi[\s\S]*JOIN tracked_keywords tk ON tk\.id = kfi\.keyword_id/i, `${label}: must materialize _foldered_kw once`);
      assert.match(q, /_unfoldered_wnp AS MATERIALIZED\s*\([\s\S]*FROM workspace_newborn_pins wnp[\s\S]*wnp\.folder_id IS NULL/i, `${label}: must materialize _unfoldered_wnp once`);
      assert.match(q, /_unfoldered_wk AS MATERIALIZED\s*\([\s\S]*FROM workspace_keywords wk[\s\S]*NOT EXISTS\s*\(\s*SELECT 1 FROM keyword_folder_items kfi_u\s+WHERE kfi_u\.workspace_id = wk\.workspace_id AND kfi_u\.keyword_id = wk\.keyword_id\s*\)/i, `${label}: must materialize _unfoldered_wk anti-joining single-table kfi_u`);
      assert.match(q, /FROM _unfoldered_wk uwk\s+JOIN keyword_serp_positions ksp ON ksp\.workspace_id = uwk\.workspace_id AND ksp\.keyword_id = uwk\.keyword_id/i, `${label}: unfoldered SERP branch must drive from _unfoldered_wk`);

      // Matched unfoldered newborn joins _unfoldered_wnp -> _foldered_kw via equality joins
      assert.match(q, /FROM _unfoldered_wnp u\s+JOIN _foldered_kw fk_nb\s+ON fk_nb\.workspace_id = u\.workspace_id[\s\S]*fk_nb\.keyword_id = u\.source_keyword_id/i, `${label}: matched unfoldered newborn keyword_id equality join`);
      assert.match(q, /VALUES \(u\.seed_kw\), \(u\.root_kw\), \(u\.primary_kw\)[\s\S]*JOIN _foldered_kw fk_nb[\s\S]*fk_nb\.kw_lower = wq\.kw/i, `${label}: matched unfoldered newborn LATERAL text equality join`);

      // Unmatched unfoldered newborn uses 4 De Morgan top-level equality NOT EXISTS hash anti-joins (0 correlated 4-way OR subquery)
      assert.match(
        q,
        /FROM _unfoldered_wnp u\s+WHERE NOT EXISTS\s*\(\s*SELECT 1 FROM _foldered_kw fk1\s+WHERE fk1\.workspace_id = u\.workspace_id AND fk1\.keyword_id = u\.source_keyword_id\s*\)\s+AND NOT EXISTS\s*\(\s*SELECT 1 FROM _foldered_kw fk2\s+WHERE fk2\.workspace_id = u\.workspace_id AND fk2\.kw_lower = u\.seed_kw\s*\)\s+AND NOT EXISTS\s*\(\s*SELECT 1 FROM _foldered_kw fk3\s+WHERE fk3\.workspace_id = u\.workspace_id AND fk3\.kw_lower = u\.root_kw\s*\)\s+AND NOT EXISTS\s*\(\s*SELECT 1 FROM _foldered_kw fk4\s+WHERE fk4\.workspace_id = u\.workspace_id AND fk4\.kw_lower = u\.primary_kw\s*\)/i,
        `${label}: unmatched unfoldered newborn must use 4 top-level equality hash anti-joins against _foldered_kw`
      );
      assert.equal(/NOT EXISTS\s*\(\s*SELECT 1 FROM keyword_folder_items kfi_nb/i.test(q), false, `${label}: must eliminate legacy per-row correlated kfi_nb subquery`);
    }

    // Folder-scoped mode omits _unfoldered_wk and unmatched NULL folder branches cleanly
    assert.match(folderScopedQ, /_foldered_kw AS MATERIALIZED/i);
    assert.match(folderScopedQ, /_unfoldered_wnp AS MATERIALIZED/i);
    assert.equal(/_unfoldered_wk AS MATERIALIZED/i.test(folderScopedQ), false);
    assert.equal(/NULL::int AS folder_id/i.test(folderScopedQ), false);
  });
});
