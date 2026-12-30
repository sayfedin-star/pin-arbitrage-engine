/**
 * tests/276-pr16c-sql-hotspots-and-domain-manifest-ssot.test.mjs
 *
 * PR-16C Lane A Offline Behavioral & SQL-Contract Suite (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. Contract #1: L0 `creatorPositiveTelemetrySql` (`src/lib/sql-guards.mjs`) + wiring into
 *     `folders-crossover-enrichment.mjs` and `domain-official-owners-pure.mjs`.
 *  2. Autolink Zero-DDL Hotspot: `unlinked_targets` short-circuit, `ORDER BY sp.pin_id ASC`,
 *     `NULLIF`-deduplicated 4-row `VALUES` + pushed `ANY($...::text[])` in `linkSpecificCreatorsToEligibleFoldersSql`.
 *  3. Contract #2: `OFFSET 0` in scalar `creatorAttributionFlagsSql`, set-based
 *     `buildCreatorAttributionBatchSql`, and nested `winning_creator_attr` in Pulse 24h/3d.
 *  4. Taxonomy & Cache `'6 days'` write-amp relief (`trends-cache.mjs`, `taxonomy-harvester-sync.mjs`,
 *     `taxonomy-knowledge-ssot.mjs`).
 *  5. Stage 5 Domain Discovery SSOT (`enrichment-due-sql.mjs`, `enrichment-scope-sql.mjs`,
 *     `domain-enrich-manifest.mjs` re-export parity).
 *  6. Unified Manifest Persistence & Contract #5 (`trends-cache-manifest-ssot.mjs`,
 *     `taxonomy-manifest-planner.mjs`, `taxonomy-harvester.mjs`, `domain-enrich-manifest.mjs`,
 *     `creator-profile-metrics-manifest.mjs`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { creatorPositiveTelemetrySql } from '../src/lib/sql-guards.mjs';
import { fetchCreatorEnrichment } from '../src/modules/keywords/folders-crossover-enrichment.mjs';
import { loadWorkspaceCreatorStatuses } from '../src/modules/domains/domain-official-owners-pure.mjs';
import {
  buildEligibleAutolinkCtesSqlForTest,
  linkSpecificCreatorsToEligibleFoldersSql
} from '../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import {
  creatorAttributionFlagsSql,
  buildCreatorAttributionBatchSql
} from '../src/modules/workspaces/entity-status-sql.mjs';
import { buildSinglePassBreakoutRadarSqlForTest } from '../src/modules/pulse/pulse-single-pass-sql.mjs';
import { fragSqlAdapter, execComposedSql } from '../src/lib/sql-fragments.mjs';
import {
  setTrendsCacheEntry,
  setInterestTaxonomyCacheEntry,
  setInterestTaxonomyCacheBatch
} from '../src/modules/keywords/trends-cache.mjs';
import { flushDomainSyncItems } from '../src/modules/keywords/taxonomy-harvester-sync.mjs';
import { persistTermKnowledgeWriteThrough } from '../src/modules/keywords/taxonomy-knowledge-ssot.mjs';
import {
  buildScopedPinBackedExternalDomainsSql,
  checkPinBackedRollupDue as checkPinBackedRollupDueSsot
} from '../src/modules/domains/enrichment-due-sql.mjs';
import { buildWorkspaceExternalDomainsCteSql } from '../src/modules/domains/enrichment-scope-sql.mjs';
import { inspectStaticImportClosure } from '../scripts/check-module-dag.mjs';
import {
  TRANSIENT_MANIFEST_TTL_SECONDS,
  buildTrendsCacheManifestKey,
  saveTrendsCacheManifestSnapshot,
  loadTrendsCacheManifestSnapshot,
  deleteTrendsCacheManifestSnapshot
} from '../scripts/lib/trends-cache-manifest-ssot.mjs';
import {
  buildHarvestManifestSnapshotKey,
  saveHarvestManifestSnapshot,
  recordHarvestManifestShardSignal,
  loadHarvestManifestSnapshot,
  deleteHarvestManifestSnapshot
} from '../scripts/lib/taxonomy-manifest-planner.mjs';
import { runFromManifestForTest } from '../scripts/taxonomy-harvester.mjs';
import {
  checkPinBackedRollupDue,
  buildDomainManifestKey,
  saveDomainManifestSnapshot,
  loadDomainManifestSnapshot
} from '../scripts/lib/domain-enrich-manifest.mjs';
import {
  buildCreatorMetricsManifestKey,
  saveCreatorMetricsManifestSnapshot,
  loadCreatorMetricsManifestSnapshot
} from '../scripts/lib/creator-profile-metrics-manifest.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

async function renderFrag(frag) {
  const spy = createMockSql(() => []);
  await execComposedSql(spy, frag.strings, ...frag.values);
  return { sql: spy.calls[0]?.sql || '', values: spy.calls[0]?.values || [] };
}

function unwrapJsonVal(v) {
  const raw = v && typeof v === 'object' && 'value' in v ? v.value : v;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

describe('276.1 Contract #1 — L0 creatorPositiveTelemetrySql & Domain/Crossover Wiring', () => {
  it('emits exact coalesce/non-coalesce/allowUnsynced SQL, supports EXCLUDED & rejects unsafe aliases', async () => {
    const def = creatorPositiveTelemetrySql(null);
    assert.equal(
      def.text,
      '((COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0) AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1))'
    );
    const excl = creatorPositiveTelemetrySql(null, 'EXCLUDED', { coalesce: false });
    assert.equal(
      excl.text,
      '((EXCLUDED.monthly_reach > 0 OR EXCLUDED.profile_views > 0) AND NOT (EXCLUDED.monthly_reach = 1 AND EXCLUDED.profile_views = 1))'
    );
    const unsynced = creatorPositiveTelemetrySql(null, 'cp', { allowUnsynced: true });
    assert.equal(
      unsynced.text,
      '(cp.last_synced_at IS NULL OR ((COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0) AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)))'
    );
    const unsyncedRaw = creatorPositiveTelemetrySql(null, 'EXCLUDED', { coalesce: false, allowUnsynced: true });
    assert.equal(
      unsyncedRaw.text,
      '(EXCLUDED.last_synced_at IS NULL OR ((EXCLUDED.monthly_reach > 0 OR EXCLUDED.profile_views > 0) AND NOT (EXCLUDED.monthly_reach = 1 AND EXCLUDED.profile_views = 1)))'
    );

    const unsafeCalls = [];
    const liveMock = { unsafe: (txt) => { unsafeCalls.push(txt); return { __liveUnsafe: txt }; } };
    assert.deepEqual(creatorPositiveTelemetrySql(liveMock, 'EXCLUDED', { coalesce: false }), { __liveUnsafe: excl.text });
    assert.deepEqual(unsafeCalls, [excl.text]);

    for (const bad of ['', '   ', 'cp; DROP TABLE x', '1cp', 'cp.sub']) {
      assert.throws(() => creatorPositiveTelemetrySql(null, bad), TypeError, `Must reject invalid alias ${JSON.stringify(bad)}`);
    }

    const crossSql = createMockSql(() => []);
    await fetchCreatorEnrichment(crossSql, { creatorHandles: ['chef_a'], effectiveFolderId: 12, effectiveWorkspaceId: 2 });
    const cpQ = crossSql.calls.find((c) => /FROM competitor_profiles cp/i.test(c.sql))?.sql || '';
    assert.ok(cpQ.includes(unsynced.text), 'folders-crossover-enrichment must wire creatorPositiveTelemetrySql');

    const domSql = createMockSql(() => []);
    await loadWorkspaceCreatorStatuses(domSql, 2, ['chef_a']);
    assert.ok(domSql.calls[0].sql.includes(unsynced.text), 'domain-official-owners-pure must wire creatorPositiveTelemetrySql');
  });
});

describe('276.2 Autolink Zero-DDL Hotspot (unlinked_targets, pin_id ASC, 4-row NULLIF VALUES)', () => {
  it('short-circuits already-linked batches via unlinked_targets and pushes cleanUsernames into pin_handles', async () => {
    const specSql = createMockSql((q) => (/SELECT DISTINCT ef\.workspace_id/i.test(q) ? [{ workspace_id: 2 }] : []));
    await linkSpecificCreatorsToEligibleFoldersSql(specSql, [
      { competitor_id: 41, username: '@Alpha_Chef' },
      { competitor_id: 42, username: 'beta_maker' }
    ]);
    const insCall = specSql.calls.find((c) => /INSERT INTO folder_competitor_items/i.test(c.sql));
    assert.ok(insCall);
    const q = insCall.sql;

    assert.match(q, /raw_eligible_folders AS MATERIALIZED \(/i);
    assert.match(
      q,
      /unlinked_targets AS MATERIALIZED \(\s*SELECT ef\.folder_id, ef\.workspace_id, ef\.folder_name, inc\.competitor_id, inc\.username\s+FROM raw_eligible_folders ef\s+CROSS JOIN eligible_incoming inc\s+LEFT JOIN folder_competitor_items fci_ex\s+ON fci_ex\.folder_id = ef\.folder_id AND fci_ex\.competitor_id = inc\.competitor_id\s+WHERE fci_ex\.id IS NULL/i
    );
    assert.match(q, /eligible_folders AS MATERIALIZED \(\s*SELECT DISTINCT folder_id, workspace_id, folder_name FROM unlinked_targets\s*\)/i);
    assert.match(q, /distinct_surface_pins AS MATERIALIZED \(\s*SELECT DISTINCT sp\.pin_id FROM surface_folder_pins sp ORDER BY sp\.pin_id ASC\s*\)/i);
    assert.match(
      q,
      /pin_handles AS MATERIALIZED \([\s\S]*VALUES\s*\(ump\.creator_username\),\s*\(NULLIF\(ump\.origin_creator_username, COALESCE\(ump\.creator_username, ''\)\)\),\s*\(NULLIF\(NULLIF\(ump\.pinner_username, COALESCE\(ump\.creator_username, ''\)\), COALESCE\(ump\.origin_creator_username, ''\)\)\),\s*\(NULLIF\(ump\.domain_official_username, COALESCE\(ump\.creator_username, ''\)\)\)[\s\S]*AND h_norm\.username = ANY\(\$\d+::text\[\]\)\s*\)/i
    );
    assert.equal(/UNNEST\(ARRAY\[/i.test(q), false, 'linkSpecificCreatorsToEligibleFoldersSql must replace UNNEST(ARRAY[...]) with 4-row NULLIF VALUES');
    assert.match(q, /candidate_links AS \([\s\S]*JOIN unlinked_targets ut\s+ON ut\.folder_id = sfp\.folder_id AND ut\.workspace_id = sfp\.workspace_id AND ut\.competitor_id = mpc\.competitor_id/i);

    const spy = createMockSql(() => []);
    const batchCtes = buildEligibleAutolinkCtesSqlForTest(spy, { workspaceId: 2, folderId: 9 }).text;
    assert.match(batchCtes, /ump\.creator_username, ump\.origin_creator_username, ump\.pinner_username, ump\.domain_official_username/i);
  });
});

describe('276.3 Contract #2 — OFFSET 0 Scalar Flags & Set-Based winning_creator_attr in Pulse 24h/3d', () => {
  it('adds OFFSET 0 to creatorAttributionFlagsSql and wires set-based buildCreatorAttributionBatchSql inside winning_creator_attr', async () => {
    const spy = createMockSql(() => []);
    const { sql: cpFrag } = await renderFrag(creatorAttributionFlagsSql(fragSqlAdapter, { workspaceId: 2, cpAlias: 'cp' }));
    const { sql: handleFrag } = await renderFrag(creatorAttributionFlagsSql(fragSqlAdapter, { workspaceId: 2, cpAlias: null, usernameExpr: 'u.handle' }));
    assert.match(cpFrag, /AS profile_status OFFSET 0\)\s+st/i);
    assert.match(handleFrag, /AS profile_status\s+OFFSET 0\s*\)\s+st/i);

    assert.throws(() => buildCreatorAttributionBatchSql(spy, { handlesCte: 'bad; DROP', workspaceId: 2 }), TypeError);
    assert.throws(() => buildCreatorAttributionBatchSql(spy, { handlesCte: 'wch', handleCol: 'a.b', workspaceId: 2 }), TypeError);

    const batchFrag = buildCreatorAttributionBatchSql(fragSqlAdapter, { handlesCte: 'wch', handleCol: 'clean_handle', workspaceId: 7 });
    const { sql: batchSql, values: batchVals } = await renderFrag(batchFrag);
    assert.deepEqual(batchVals, [7, 7]);
    assert.match(batchSql, /LEFT JOIN competitor_profiles cp ON cp\.username = h\.clean_handle/i);
    assert.match(batchSql, /LEFT JOIN trends_cache tc_np[\s\S]*tc_np\.filter_key = h\.clean_handle/i);
    assert.match(batchSql, /JOIN folder_competitor_items fci[\s\S]*GROUP BY fci\.competitor_id/i);
    assert.match(batchSql, /JOIN workspace_watchlist ww[\s\S]*GROUP BY ww\.entity_key/i);
    assert.equal(/\bEXISTS\s*\(/i.test(batchSql), false, 'buildCreatorAttributionBatchSql must have 0 EXISTS SubPlans');
    for (const col of ['clean_handle', 'has_creator_studio', 'creator_is_personal', 'creator_is_removed_404', 'creator_profile_status']) {
      assert.ok(batchSql.includes(col), `buildCreatorAttributionBatchSql must project ${col}`);
    }

    for (const win of ['24h', '3d']) {
      const built = buildSinglePassBreakoutRadarSqlForTest({ wid: 3, folderIdNum: null, windowParam: win });
      const { sql: pulseSql } = await renderFrag(built.query);
      const attrIdx = pulseSql.indexOf('winning_creator_attr');
      assert.ok(attrIdx > 0, `${win}: expected winning_creator_attr CTE`);
      const beforeAttr = pulseSql.slice(0, attrIdx);
      assert.equal(/\bcompetitor_profiles\b|\bworkspace_watchlist\b/i.test(beforeAttr), false, `${win}: 0 competitor_profiles/workspace_watchlist tokens before winning_creator_attr`);
      const enrichedIdx = pulseSql.indexOf('winning_enriched AS');
      const attrBody = pulseSql.slice(attrIdx, enrichedIdx);
      assert.match(attrBody, /winning_creator_attr AS MATERIALIZED \(\s*WITH wch AS MATERIALIZED/i);
      assert.equal(/\bEXISTS\s*\(/i.test(attrBody), false, `${win}: 0 EXISTS SubPlans inside winning_creator_attr`);
      assert.equal(/attr_json/i.test(pulseSql), false, `${win}: legacy scalar attr_json must be replaced by set-based columns`);
      assert.match(pulseSql.slice(enrichedIdx), /COALESCE\(wca\.has_creator_studio, FALSE\) AS has_creator_studio[\s\S]*wca\.creator_profile_status AS profile_status/i);
      assert.match(pulseSql.slice(enrichedIdx), /LEFT JOIN winning_creator_attr wca\s+ON wca\.clean_handle =/i);
    }
  });
});

describe('276.4 Taxonomy & Cache 6-Day Write-Amp Relief (0 legacy 15-minute clauses)', () => {
  it('replaces 15-minute guards with 6 days across trends-cache, taxonomy-harvester-sync, and taxonomy-knowledge-ssot', async () => {
    const tcSql = createMockSql(() => []);
    await setTrendsCacheEntry(tcSql, { cacheKind: 'top_trends', country: 'US', filterKey: 'k1', payload: { ok: true }, ttlSeconds: 21600 });
    await setInterestTaxonomyCacheEntry(tcSql, 'linen-sofa', { mapped: true, interest_id: '123456', name: 'Linen Sofa' }, { country: 'US' });
    await setInterestTaxonomyCacheBatch(tcSql, [{ slug: 'oak-desk', payload: { mapped: true, interest_id: '654321', name: 'Oak Desk' } }], { country: 'US' });

    const [setTcQ, singleTaxQ, batchTaxQ] = tcSql.calls.map((c) => c.sql);
    assert.equal(/15 minutes/i.test(setTcQ), false, 'setTrendsCacheEntry must drop 15-minute churn clause');
    assert.match(setTcQ, /trends_cache\.updated_at IS NULL/i);
    assert.match(setTcQ, /MAKE_INTERVAL\(secs =>/i);
    for (const [label, q] of [['single taxonomy', singleTaxQ], ['batch taxonomy', batchTaxQ]]) {
      assert.match(q, /pinterest_interest_taxonomy\.updated_at <= NOW\(\) - INTERVAL '6 days'/i, label);
      assert.equal(/15 minutes/i.test(q), false, label);
    }

    const sync1Sql = createMockSql(() => []);
    await flushDomainSyncItems(sync1Sql, [{ slug: 'oak-desk', term: 'oak desk', mappedData: { interest_id: '654321', search_volume: 1000 } }], { batchSize: 100, workspaceId: 2 });
    const sync2Sql = createMockSql(() => []);
    await flushDomainSyncItems(sync2Sql, [
      { slug: 'oak-desk', term: 'oak desk', mappedData: { interest_id: '654321', search_volume: 1000 } },
      { slug: 'linen-sofa', term: 'linen sofa', mappedData: { interest_id: '123456', search_volume: 2000 } }
    ], { batchSize: 100, workspaceId: 2 });
    for (const s of [sync1Sql, sync2Sql]) {
      const tkCall = s.calls.find((c) => /UPDATE tracked_keywords/i.test(c.sql));
      assert.match(tkCall.sql, /taxonomy_checked_at <= NOW\(\) - INTERVAL '6 days'/i);
      assert.equal(/15 minutes/i.test(tkCall.sql), false);
    }

    const knowSql = createMockSql(() => []);
    await persistTermKnowledgeWriteThrough(knowSql, [{ keyword: 'oak desk', mapped: true, interest_id: '654321', search_volume: 1000 }], { country: 'US' });
    const knowTk = knowSql.calls.find((c) => /UPDATE tracked_keywords/i.test(c.sql));
    assert.match(knowTk.sql, /tk\.taxonomy_checked_at <= NOW\(\) - INTERVAL '6 days'/i);
    assert.equal(/15 minutes/i.test(knowTk.sql), false);
  });
});

describe('276.5 Stage 5 Unified Domain Discovery SSOT (Global, Workspace, Folder & Rollup Due)', () => {
  it('unifies all 3 scopes & checkPinBackedRollupDue onto enrichment-due-sql with 100% standalone & related parity', async () => {
    assert.equal(checkPinBackedRollupDue, checkPinBackedRollupDueSsot, 'domain-enrich-manifest must re-export SSOT checkPinBackedRollupDue');

    const { sql: wsSql } = await renderFrag(buildWorkspaceExternalDomainsCteSql(4));
    const { sql: glSql } = await renderFrag(buildWorkspaceExternalDomainsCteSql(null));
    const { sql: fldSql } = await renderFrag(buildWorkspaceExternalDomainsCteSql(4, { folderId: 9 }));
    const { sql: rollSql } = await renderFrag(buildWorkspaceExternalDomainsCteSql(4, { useRollupSource: true }));

    assert.match(wsSql, /WITH ws_pin_universe AS MATERIALIZED/i);
    assert.match(glSql, /WITH global_pin_universe AS MATERIALIZED/i);
    assert.match(fldSql, /WITH folder_pin_universe AS MATERIALIZED/i);
    assert.match(rollSql, /FROM public\.domain_intelligence_rollup/i);

    for (const [label, q] of [['workspace', wsSql], ['global', glSql]]) {
      for (const tok of ['workspace_keywords', 'keyword_folder_items', 'campaign_tracked_pins', 'workspace_newborn_pins', 'campaign_pin_graph_seeds', 'candidate_graph_nodes', 'workspace_creator_tracked_pins', 'workspace_watchlist', 'folder_pinned_domains']) {
        assert.ok(q.includes(tok), `${label} domain discovery must include ${tok}`);
      }
      assert.match(q, /entity_type = 'pin'/i, label);
      assert.match(q, /entity_type = 'domain'/i, label);
      assert.match(q, /pinterest/i, `${label} must exclude Pinterest internal hosts`);
    }

    const { sql: pinOnlySql } = await renderFrag(buildScopedPinBackedExternalDomainsSql({ workspaceId: 4, includeDirectDomains: false, includeWorkspaceId: true }));
    assert.match(pinOnlySql, /WITH surface_pins AS MATERIALIZED/i);
    assert.equal(/folder_pinned_domains|entity_type = 'domain'/i.test(pinOnlySql), false, 'Pin-backed due probe must strictly exclude direct pin-less tables');

    const dueSql = createMockSql(() => [{ needs_rollup: true }]);
    assert.equal(await checkPinBackedRollupDue(dueSql, { workspaceId: 4 }), true);
    assert.match(dueSql.calls[0].sql, /surface_pins AS MATERIALIZED[\s\S]*campaign_pin_graph_seeds[\s\S]*AS needs_rollup/i);
  });
});

describe('276.6 Unified Manifest Persistence & Contract #5 (harvest_manifest_sig Per-Shard Upsert)', () => {
  it('retains 0 third-party imports, delegates all 3 manifests, aggregates :s0..:s19 signals, cleans up & forwards workerIndex', async () => {
    for (const rel of ['scripts/lib/trends-cache-manifest-ssot.mjs', 'scripts/lib/taxonomy-manifest-planner.mjs']) {
      const closure = inspectStaticImportClosure(rel, process.cwd());
      assert.equal(closure.ok, true, `${rel} import closure failed: ${JSON.stringify(closure)}`);
      assert.deepEqual(closure.bareThirdPartySpecifiers, [], `${rel} must have 0 third-party imports`);
      assert.deepEqual(closure.dynamicThirdPartySpecifiers, [], `${rel} must have 0 dynamic third-party imports`);
    }

    assert.equal(TRANSIENT_MANIFEST_TTL_SECONDS, 7200);
    assert.match(buildTrendsCacheManifestKey({ prefix: 'custom', mode: 'sync', scopeTag: 'w3', country: 'fr' }), /^custom:sync:w3:FR:\d+:[a-f0-9]{12}$/);
    assert.match(buildDomainManifestKey({ mode: 'all', workspaceId: 2 }), /^domain-manifest:all:w2:\d+:[a-f0-9]{12}$/);
    assert.match(buildCreatorMetricsManifestKey({ mode: 'due_only', folderId: 9 }), /^creator-metrics-manifest:due_only:f9:\d+:[a-f0-9]{12}$/);
    assert.match(buildHarvestManifestSnapshotKey({ mode: 'scheduled_due', country: 'de' }), /^manifest:scheduled_due:all:DE:\d+:[a-f0-9]{12}$/);

    // Stateful in-memory trends_cache mock verifying Contract #5 + domain + creator manifests
    const table = new Map();
    const storeSql = createMockSql((q, vals) => {
      if (/INSERT INTO trends_cache/i.test(q)) {
        const [kind, cc, fk, payloadVal, ttl] = vals;
        table.set(`${kind}|${cc}|${fk}`, { payload: unwrapJsonVal(payloadVal), ttl });
        return [];
      }
      if (/SELECT payload FROM trends_cache/i.test(q) && /filter_key = ANY/i.test(q)) {
        const [kind, cc, keys] = vals;
        return keys.map((k) => table.get(`${kind}|${cc}|${k}`)).filter(Boolean).map((e) => ({ payload: structuredClone(e.payload) }));
      }
      if (/SELECT payload FROM trends_cache/i.test(q)) {
        const [kind, cc, fk] = vals;
        const hit = table.get(`${kind}|${cc}|${fk}`);
        return hit ? [{ payload: structuredClone(hit.payload) }] : [];
      }
      if (/DELETE FROM trends_cache/i.test(q)) {
        const deleted = [];
        if (/filter_key = ANY/i.test(q)) {
          const [kind, cc, fks] = vals;
          for (const fk of fks) if (table.delete(`${kind}|${cc}|${fk}`)) deleted.push({ filter_key: fk });
        } else {
          const [kind, cc, fk] = vals;
          if (table.delete(`${kind}|${cc}|${fk}`)) deleted.push({ filter_key: fk });
        }
        return deleted;
      }
      return [];
    });

    // 1. Contract #5: long key (>245 chars) + per-shard upserts + zero UPDATE trends_cache + :s0..:s19 aggregation + full delete
    const longKey = `manifest:scheduled_due:all:US:${'x'.repeat(230)}`;
    const saved = await saveHarvestManifestSnapshot(storeSql, {
      key: longKey,
      country: 'US',
      items: [{ slug: 'oak-desk', term: 'Oak Desk' }, { slug: 'linen-sofa', term: 'Linen Sofa' }]
    });
    assert.deepEqual([saved.saved, saved.count], [true, 2]);
    assert.equal(storeSql.calls[0].paramOids[3], 3802);

    await recordHarvestManifestShardSignal(storeSql, {
      key: longKey, country: 'US', workerIndex: 0, softWallClockHit: true, transientErrors: 3, remainingUnprocessed: 50
    });
    await recordHarvestManifestShardSignal(storeSql, {
      key: longKey, country: 'US', workerIndex: 99, rateLimited: true, transientErrors: 9_999_999_999, remainingUnprocessed: -7, nowMs: Number.NaN
    });
    await recordHarvestManifestShardSignal(storeSql, {
      key: longKey, country: 'US', workerIndex: -5, aborted: true, transientErrors: 2, remainingUnprocessed: 10
    });
    assert.equal(storeSql.calls.some((c) => /^\s*UPDATE\s+trends_cache/i.test(c.sql)), false, 'Contract #5 must emit 0 UPDATE trends_cache statements');

    // workerIndex=-5 clamps to :s0 (overwriting previous :s0 row cleanly), workerIndex=99 clamps to :s19
    const prefix = longKey.slice(0, 245);
    assert.ok(table.has(`harvest_manifest_sig|US|${prefix}:s0`) && `${prefix}:s0`.length <= 255);
    assert.ok(table.has(`harvest_manifest_sig|US|${prefix}:s19`) && `${prefix}:s19`.length <= 255);
    assert.equal(table.get(`harvest_manifest_sig|US|${prefix}:s19`).ttl, 7200);
    assert.equal(table.get(`harvest_manifest_sig|US|${prefix}:s19`).payload.transient_errors, 100_000_000);
    assert.equal(table.get(`harvest_manifest_sig|US|${prefix}:s19`).payload.remaining_unprocessed, 0);

    // includeMeta: false performs strictly 1 SELECT (no signal query)
    const callsBeforeNoMeta = storeSql.calls.length;
    const itemsOnly = await loadHarvestManifestSnapshot(storeSql, { key: longKey, country: 'US', required: true, includeMeta: false });
    assert.equal(itemsOnly.length, 2);
    assert.equal(storeSql.calls.length - callsBeforeNoMeta, 1);

    // includeMeta: true aggregates :s0 + :s19 cleanly via filter_key = ANY(...)
    const withMeta = await loadHarvestManifestSnapshot(storeSql, { key: longKey, country: 'US', required: true, includeMeta: true });
    assert.deepEqual(withMeta.signals, {
      softWallClockHit: false,
      rateLimited: true,
      aborted: true,
      transientErrors: 100_000_002,
      remainingUnprocessed: 10
    });

    const delCount = await deleteHarvestManifestSnapshot(storeSql, { key: longKey, country: 'US' });
    assert.equal(delCount, 3, 'Must delete base harvest_manifest row + both :s0 and :s19 signal rows');
    assert.equal(table.size, 0);

    // 2. taxonomy-harvester.mjs runFromManifest forwards workerIndex to recordSignalFn
    let capturedSig = null;
    await runFromManifestForTest({
      manifestKey: 'manifest:scheduled_due:all:US:1:abc',
      concurrency: 2,
      partition: { workerIndex: 7, workerTotal: 10 },
      mode: 'scheduled_due',
      workspaceId: null, folderId: null, clusterId: null, country: 'US',
      withShortManagedSqlFn: async (_name, cb) => cb(storeSql),
      loadManifestFn: async () => [{ slug: 'oak-desk', term: 'Oak Desk' }],
      harvestFn: async () => ({
        shard_due_count: 1, manifest_total: 1, processed: 1, mapped: 1, unmapped: 0,
        transient_errors: 1, cache_written: 1, flushed_batches: 1, predicted_peaks_written: 0,
        soft_wall_clock_hit: true, rate_limited: false, aborted: false, remaining_unprocessed: 4, duration_ms: 100
      }),
      recordSignalFn: async (_sql, opts) => { capturedSig = opts; return true; },
      appendSummaryFn: () => {},
      overnightHeartbeatOptions: { disabled: true }
    });
    assert.equal(capturedSig?.workerIndex, 7, 'taxonomy-harvester runFromManifest must forward workerIndex to recordHarvestManifestShardSignal');

    // 3. Domain & Creator manifests delegate through trends-cache-manifest-ssot cleanly
    const dmSave = await saveDomainManifestSnapshot(storeSql, { key: 'dm-ssot-1', whoisDomains: ['alpha.com'], adsDomains: ['beta.com'] });
    assert.deepEqual(dmSave, { saved: true, key: 'dm-ssot-1', whoisCount: 1, adsCount: 1 });
    assert.deepEqual(await loadDomainManifestSnapshot(storeSql, { key: 'dm-ssot-1' }), { whoisDomains: ['alpha.com'], adsDomains: ['beta.com'] });

    const cmSave = await saveCreatorMetricsManifestSnapshot(storeSql, { key: 'cm-ssot-1', usernames: ['@Maker_One', 'maker_two'] });
    assert.deepEqual(cmSave, { saved: true, key: 'cm-ssot-1', count: 2 });
    assert.deepEqual(await loadCreatorMetricsManifestSnapshot(storeSql, { key: 'cm-ssot-1' }), ['maker_one', 'maker_two']);

    await saveTrendsCacheManifestSnapshot(storeSql, { cacheKind: 'custom_k', country: 'GL', key: 'ck-main', payload: { ok: 1 } });
    await saveTrendsCacheManifestSnapshot(storeSql, { cacheKind: 'custom_k', country: 'GL', key: 'ck-ext', payload: { ok: 2 } });
    assert.deepEqual(await loadTrendsCacheManifestSnapshot(storeSql, { cacheKind: 'custom_k', country: 'GL', key: 'ck-main' }), { ok: 1 });
    assert.equal(await deleteTrendsCacheManifestSnapshot(storeSql, { cacheKind: 'custom_k', country: 'GL', key: 'ck-main', extraKeys: ['ck-ext'] }), 2);
  });
});
