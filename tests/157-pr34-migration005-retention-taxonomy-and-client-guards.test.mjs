/**
 * tests/157-pr34-migration005-retention-taxonomy-and-client-guards.test.mjs
 *
 * PR #34 Worker 1 Behavioral & Contract Suite (<= 490 NL, 0 fs reads):
 *  1. Migration 005 LF-only / 0-BOM / validateMigrationContent / 0 new tables/functions/triggers
 *     + all 18 index DDL tokens incl. idx_cp_verified_website_domain LEFT(..., 255) parity across
 *     domain-official-owners-cache.mjs & dossier-domain-summary.mjs.
 *  2. P1-07 SARGable retention queries (Class B + Class A + keyword-fleet-gains intake pruning).
 *  3. P2-20 interestSlugPgExprSql / interestSlugNoAmpPgExprSql parity with Migration 005,
 *     split-predicate UNION ALL SQL, and 57014 / fatal PG error propagation in taxonomy-harvester-sync.
 *  4. P2-26 client-config default lock_timeout (8000 local / 15000 CI / explicit 0 & overrides).
 *  5. P2-26 <= 500-row batch chunking across all 3 bulk writers:
 *     domain-official-owners-cache, taxonomy-harvester-sync, and taxonomy-knowledge-ssot.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { validateMigrationContent, splitSqlStatements } from '../scripts/migrate.mjs';
import { buildPostgresClientOptions } from '../src/db/client-config.mjs';
import { canonicalExternalDomainSqlExpr } from '../src/domain/pin-intelligence-domain.mjs';
import { interestSlugPgExprSql, interestSlugNoAmpPgExprSql } from '../src/domain/interest-slug.mjs';
import {
  buildRollupOwnerSignalsCtesFrag,
  persistWorkspaceDomainOwnersTx,
  warmWorkspaceDomainOwnersCache,
  readDossierDomainOwnerSignals
} from '../src/modules/domains/domain-official-owners-cache.mjs';
import { loadPinMasterAndDomainSummary } from '../src/modules/pins/dossier-domain-summary.mjs';
import { persistTermKnowledgeWriteThrough, hydrateTermsFromGlobalKnowledge } from '../src/modules/keywords/taxonomy-knowledge-ssot.mjs';
import { flushDomainSyncItems, finalizeTaxonomyHarvest } from '../src/modules/keywords/taxonomy-harvester-sync.mjs';
import {
  deleteStaleKeywordExpansionsBatch,
  deleteDisplacedSerpPositionsBatch,
  nullifyPrunableNewbornPinLastRunBatch
} from '../src/modules/system/retention-pruner-queries.mjs';
import {
  deleteDisplacedGuestUnresolvedBatch,
  deleteInactivePromotedPinsBatch,
  pruneWorkspaceKeywordIntakeBatches,
  pruneTrackedKeywordIntakeMetaBatch
} from '../src/modules/system/retention-pruner-class-a-queries.mjs';
import { pruneKeywordPopularPinsHistoryBatch } from '../src/modules/system/retention-pruner-shared-queries.mjs';
import { pruneConsumedAndExpiredIntakeMetadata } from '../scripts/lib/keyword-fleet-gains.mjs';
import { createMockSql, loadMigrationBytes } from './helpers/mock-harness.mjs';

function flattenFrag(frag) {
  const parts = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object' || !Array.isArray(node.strings)) return;
    parts.push(node.strings[0] || '');
    const vals = node.values || [];
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (v && typeof v === 'object' && Array.isArray(v.strings)) walk(v);
      else parts.push('$?');
      parts.push(node.strings[i + 1] || '');
    }
  };
  walk(frag);
  return parts.join('');
}

function unwrapJsonbArray(val) {
  const raw = val && typeof val === 'object' && 'value' in val ? val.value : val;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  }
  return [];
}

function withEnv(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('157.1 Migration 005 DDL Hygiene, Index Coverage & Verified Website Domain Alignment', () => {
  it('validates 005 LF-only / 0-BOM / pure idempotent DDL and aligns LEFT(..., 255) across all callers', async () => {
    const raw = await loadMigrationBytes('005_pg16_scaling_indexes_and_btree_hygiene.sql');
    assert.equal(raw.filter((b) => b === 13).length, 0, '005 must have 0 CR bytes');
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, '005 must have 0 UTF-8 BOM');

    const text = raw.toString('utf8');
    const val = validateMigrationContent(
      { version: '005', filename: '005_pg16_scaling_indexes_and_btree_hygiene.sql', numericPrefix: 5 },
      text
    );
    assert.equal(val.valid, true);
    assert.equal(val.hasConcurrently, false);
    assert.equal(val.skippedStrict, false);

    const stmts = splitSqlStatements(text.replace(/^\s*--.*$/gm, ''));
    const joined = stmts.join('\n');
    assert.equal(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|FUNCTION|TRIGGER|MATERIALIZED\s+VIEW|VIEW)\b/i.test(joined), false, '005 must add 0 tables, functions, triggers, or views');
    assert.equal(/\bCONCURRENTLY\b/i.test(joined), false, '005 must contain 0 CONCURRENTLY statements');

    const expectedCpExpr = `LEFT(${canonicalExternalDomainSqlExpr('website_url')}, 255)`;
    assert.ok(joined.includes('DROP INDEX IF EXISTS public.idx_cp_verified_website_domain'), '005 must drop old unbounded idx_cp_verified_website_domain');
    assert.ok(joined.includes(expectedCpExpr), '005 idx_cp_verified_website_domain must wrap canonical domain expr in LEFT(..., 255)');

    for (const idxName of [
      'idx_cp_verified_website_domain',
      'idx_kip_ws_pin', 'idx_kip_pin_id', 'idx_kspp_pin_ws', 'idx_ksdh_pin_id', 'idx_cdp_pin_id',
      'idx_kpph_recorded_date_keyset', 'idx_wnp_ws_last_run',
      'idx_ksp_displaced_retention', 'idx_ksgu_displaced_retention',
      'idx_kspp_inactive_retention', 'idx_ke_stale_retention',
      'idx_wk_intake_batches_present', 'idx_tk_intake_meta_present',
      'idx_tk_interest_slug', 'idx_tk_keyword_has_amp',
      'idx_ke_interest_slug', 'idx_ke_expanded_has_amp',
      'idx_nrwi_workspace_id'
    ]) {
      assert.ok(joined.includes(`CREATE INDEX IF NOT EXISTS ${idxName}`), `005 missing index ${idxName}`);
    }

    // Verify all 4 verified-website-domain SQL callers emit exact LEFT(..., 255) alignment
    const cpLeftExpr = `LEFT(${canonicalExternalDomainSqlExpr('cp.website_url')}, 255)`;
    const cteSql = flattenFrag(buildRollupOwnerSignalsCtesFrag({ sourceCteName: 'enriched' }));
    assert.ok(cteSql.includes(cpLeftExpr), 'buildRollupOwnerSignalsCtesFrag must wrap cp.website_url in LEFT(..., 255)');

    const warmSql = createMockSql(() => []);
    await warmWorkspaceDomainOwnersCache(warmSql, 2);
    assert.ok(warmSql.calls[0].sql.includes(cpLeftExpr), 'warmWorkspaceDomainOwnersCache must wrap cp.website_url in LEFT(..., 255)');

    const dossierSql = createMockSql(() => []);
    await readDossierDomainOwnerSignals(dossierSql, { workspaceId: 2, cleanDomain: 'brand.com' });
    const profCall = dossierSql.calls.find((c) => /FROM competitor_profiles cp/i.test(c.sql));
    assert.ok(profCall && profCall.sql.includes(cpLeftExpr), 'readDossierDomainOwnerSignals must wrap cp.website_url in LEFT(..., 255)');

    const pinDossierSql = createMockSql(() => []);
    await loadPinMasterAndDomainSummary(pinDossierSql, '900000000001', 2);
    const domOwnerLeftExpr = `LEFT(${canonicalExternalDomainSqlExpr('dom_owner_prof.website_url')}, 255)`;
    assert.ok(pinDossierSql.calls[0].sql.includes(domOwnerLeftExpr), 'loadPinMasterAndDomainSummary must wrap dom_owner_prof.website_url in LEFT(..., 255)');
  });
});

describe('157.2 P1-07 SARGable Retention Queries & Class A Partial Index Predicates', () => {
  it('rewrites COALESCE predicates to SARGable clauses and aligns Class A & fleet-gains intake predicates', async () => {
    for (const dryRun of [true, false]) {
      const sql = createMockSql(() => []);
      await deleteDisplacedSerpPositionsBatch(sql, { workspaceId: 1, retentionDays: 95, lim: 500, dryRun });
      await deleteDisplacedGuestUnresolvedBatch(sql, { ttlDays: 30, lim: 500, dryRun });
      await deleteStaleKeywordExpansionsBatch(sql, { workspaceId: 1, retentionDays: 95, lim: 500, dryRun });
      await deleteInactivePromotedPinsBatch(sql, { ttlDays: 30, lim: 500, dryRun });
      await nullifyPrunableNewbornPinLastRunBatch(sql, { workspaceId: 1, retentionDays: 95, lim: 500, dryRun });

      const kspQ = sql.calls[0].sql;
      assert.equal(/COALESCE\(ksp\.displaced_date/i.test(kspQ), false, 'ksp retention must not wrap displaced_date in COALESCE');
      assert.match(kspQ, /ksp\.is_displaced = TRUE[\s\S]*ksp\.displaced_date <[\s\S]*ksp\.displaced_date IS NULL AND ksp\.updated_at </i);

      const ksguQ = sql.calls[1].sql;
      assert.equal(/COALESCE\(ksgu\.displaced_date/i.test(ksguQ), false, 'ksgu retention must not wrap displaced_date in COALESCE');
      assert.match(ksguQ, /ksgu\.is_displaced = TRUE[\s\S]*ksgu\.displaced_date <[\s\S]*ksgu\.displaced_date IS NULL[\s\S]*AND ksgu\.last_seen_at </i);

      const keQ = sql.calls[2].sql;
      assert.equal(/COALESCE\(ke\.updated_at/i.test(keQ), false, 'ke retention must not wrap NOT NULL updated_at in COALESCE');
      assert.match(keQ, /ke\.routing_status IN \('suggested', 'dismissed'\)[\s\S]*ke\.updated_at </i);

      const ksppQ = sql.calls[3].sql;
      assert.match(ksppQ, /kspp\.is_active_latest = FALSE[\s\S]*kspp\.last_seen_at </i);

      const wnpQ = sql.calls[4].sql;
      assert.match(wnpQ, /wnp\.last_run_id IS NOT NULL/i);
    }

    const kpphSql = createMockSql(() => []);
    await pruneKeywordPopularPinsHistoryBatch(kpphSql, { minCutoffDays: 95, lim: 500, cursorDate: '2026-01-01', cursorKeywordId: 10, cursorCountry: 'US', cursorSlotRank: 1 });
    assert.match(kpphSql.calls[0].sql, /ORDER BY kpph\.recorded_date ASC, kpph\.keyword_id ASC, kpph\.country ASC, kpph\.slot_rank ASC/i);

    const classASql = createMockSql(() => []);
    await pruneWorkspaceKeywordIntakeBatches(classASql, { intakeBatchDays: 7, maxIntakeBatches: 12, lim: 500 });
    await pruneTrackedKeywordIntakeMetaBatch(classASql, { intakeBatchDays: 7, lim: 500 });
    assert.ok(classASql.calls[0].sql.includes("wk.metadata ?| ARRAY['intake_batches', 'intake_batch_id']"), 'Class A wk prune must match idx_wk_intake_batches_present');
    assert.ok(classASql.calls[1].sql.includes("tk.metadata <> '{}'::jsonb"), 'Class A tk prune must match idx_tk_intake_meta_present');

    const fleetSql = createMockSql(() => []);
    await pruneConsumedAndExpiredIntakeMetadata(fleetSql, { intakeBatchId: 'batch-1', workspaceId: 1, isGlobalSweep: true, ttlDays: 7 });
    const wkCalls = fleetSql.calls.filter((c) => /UPDATE workspace_keywords wk/i.test(c.sql));
    assert.equal(wkCalls.length, 2, 'Both targeted and global workspace_keywords intake prunes must execute');
    for (const c of wkCalls) {
      assert.ok(c.sql.includes("wk.metadata ?| ARRAY['intake_batches', 'intake_batch_id']"), 'keyword-fleet-gains wk prune must match idx_wk_intake_batches_present');
    }
    const tkCall = fleetSql.calls.find((c) => /FROM tracked_keywords tk/i.test(c.sql));
    assert.ok(tkCall && tkCall.sql.includes("tk.metadata <> '{}'::jsonb"), 'keyword-fleet-gains tk prune must match idx_tk_intake_meta_present');
  });
});

describe('157.3 P2-20 interestSlugPgExprSql Parity with Migration 005 & 57014 Propagation', () => {
  it('matches Migration 005 functional index expressions verbatim and rethrows 57014 / fatal errors in taxonomy-harvester-sync', async () => {
    const mig005Text = (await loadMigrationBytes('005_pg16_scaling_indexes_and_btree_hygiene.sql')).toString('utf8');
    const mockSql = createMockSql(() => []);

    const fullStr = interestSlugPgExprSql(mockSql, 'tk.keyword');
    const fullFrag = interestSlugPgExprSql(mockSql, mockSql`tk.keyword`);
    const fullNull = interestSlugPgExprSql(null, 'tk.keyword');
    assert.equal(fullStr.text, fullFrag.text, 'Full slug SQL must match across string & fragment');
    assert.equal(fullStr.text, fullNull.toString());
    assert.ok(fullStr.text.startsWith('LEFT((') && fullStr.text.endsWith('), 255)'), 'interestSlugPgExprSql must bound output to LEFT(..., 255)');

    const tkIdxExpr = interestSlugNoAmpPgExprSql(mockSql, 'keyword').text;
    const keIdxExpr = interestSlugNoAmpPgExprSql(mockSql, 'expanded_term').text;
    assert.equal(tkIdxExpr.includes('SELECT'), false, 'Index expression must contain 0 subqueries');
    assert.ok(tkIdxExpr.startsWith('LEFT(') && tkIdxExpr.endsWith(', 255)'), 'No-amp index expr must be LEFT(..., 255)');
    assert.ok(mig005Text.includes(tkIdxExpr), 'Migration 005 idx_tk_interest_slug must match interestSlugNoAmpPgExprSql(keyword) verbatim');
    assert.ok(mig005Text.includes(keIdxExpr), 'Migration 005 idx_ke_interest_slug must match interestSlugNoAmpPgExprSql(expanded_term) verbatim');

    // Verify single-item and multi-item flushDomainSyncItems emit split-predicate indexable SQL
    const singleSql = createMockSql(() => [{ id: 1 }]);
    const singleRes = await flushDomainSyncItems(singleSql, [
      { slug: 'autumn-porch', term: 'autumn porch', mappedData: { interest_id: '9001', search_volume: 12000 } }
    ], { batchSize: 100, workspaceId: 1 });
    assert.deepEqual(singleRes, { keywordsSynced: 1, expansionsSynced: 1 });
    assert.ok(singleSql.calls[0].sql.includes("POSITION('&' IN COALESCE(keyword, '')) = 0"));
    assert.ok(singleSql.calls[0].sql.includes("POSITION('&' IN COALESCE(keyword, '')) > 0"));

    const multiSql = createMockSql(() => [{ id: 1 }, { id: 2 }]);
    await flushDomainSyncItems(multiSql, [
      { slug: 'autumn-porch', term: 'autumn porch', mappedData: { interest_id: '9001', search_volume: 12000 } },
      { slug: 'food-drink', term: 'food & drink', mappedData: { interest_id: '9002', search_volume: 8000 } }
    ], { batchSize: 100, workspaceId: 1 });
    assert.match(multiSql.calls[0].sql, /matched AS \([\s\S]*POSITION\('&' IN COALESCE\(tk\.keyword, ''\)\) = 0[\s\S]*UNION ALL[\s\S]*POSITION\('&' IN COALESCE\(tk\.keyword, ''\)\) > 0/i);
    assert.match(multiSql.calls[1].sql, /WHERE ke\.interest_slug = inc\.slug/i);
    assert.equal(/POSITION\('&' IN COALESCE\(ke\.expanded_term/i.test(multiSql.calls[1].sql), false, 'keyword_expansions sync must use stored interest_slug with 0 & branches');

    // 57014 statement_timeout, 55P03 lock_timeout & 42703 fatal PG errors MUST propagate (never silently return 0/0)
    for (const [code, message] of [
      ['57014', 'canceling statement due to statement timeout'],
      ['55P03', 'canceling statement due to lock timeout'],
      ['42703', 'column "bogus" does not exist']
    ]) {
      const failSql = createMockSql((q) => {
        if (/UPDATE tracked_keywords/i.test(q)) throw Object.assign(new Error(message), { code, sqlState: code });
        return [];
      });
      await assert.rejects(
        () => flushDomainSyncItems(failSql, [
          { slug: 'autumn-porch', term: 'autumn porch', mappedData: { interest_id: '9001', search_volume: 1000 } }
        ], { batchSize: 100, workspaceId: 1 }),
        (err) => err?.code === code,
        `flushDomainSyncItems must propagate SQLSTATE ${code}`
      );
    }

    // finalizeTaxonomyHarvest must propagate 57014 across domain sync, cluster_sync, folder stamp & autoResume
    const mkTimeoutErr = () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014', sqlState: '57014' });
    const fin57014Sql = createMockSql((q) => {
      if (/FROM pinterest_interest_taxonomy/i.test(q)) {
        return [{ slug: 'autumn-porch', mapped: true, interest_id: '9001', name: 'Autumn Porch', search_volume: 5000, has_explicit_volume: true, breadcrumbs: [], updated_at: new Date().toISOString() }];
      }
      if (/UPDATE tracked_keywords/i.test(q)) throw mkTimeoutErr();
      return [];
    });
    await assert.rejects(
      () => finalizeTaxonomyHarvest(fin57014Sql, { slugs: ['autumn-porch'], mode: 'scheduled_due', workspaceId: 1 }),
      (err) => err?.code === '57014'
    );

    const cluster57014Sql = createMockSql((q) => {
      if (/FROM newborn_keyword_clusters nkc/i.test(q)) {
        return [{ cluster_id: 77, workspace_id: 1, folder_id: null, seed_keyword: 'seed', country: 'US', taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
      }
      if (/UPDATE newborn_cluster_keywords nck/i.test(q)) throw mkTimeoutErr();
      return [];
    });
    await assert.rejects(
      () => finalizeTaxonomyHarvest(cluster57014Sql, { slugs: ['autumn-porch'], mode: 'cluster_sync', workspaceId: 1, clusterId: 77, logger: { log() {}, warn() {} } }),
      (err) => err?.code === '57014',
      'finalizeClusterSyncScope must propagate 57014'
    );

    const folder57014Sql = createMockSql((q) => {
      if (/FROM keyword_folders kf/i.test(q)) {
        return [{ folder_id: 12, workspace_id: 1, name: 'F12', metadata: {}, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
      }
      if (/FROM classified/i.test(q)) throw mkTimeoutErr();
      return [];
    });
    await assert.rejects(
      () => finalizeTaxonomyHarvest(folder57014Sql, { slugs: ['autumn-porch'], mode: 'campaign_sync', workspaceId: 1, folderId: 12, logger: { log() {}, warn() {} } }),
      (err) => err?.code === '57014',
      'campaign_sync folder stamp must propagate 57014'
    );

    const autoResume57014Sql = createMockSql((q) => {
      if (/AS remaining_due/i.test(q)) throw mkTimeoutErr();
      return [];
    });
    await assert.rejects(
      () => finalizeTaxonomyHarvest(autoResume57014Sql, { slugs: ['autumn-porch'], mode: 'scheduled_due', workspaceId: 1, autoResume: true, logger: { log() {}, warn() {} } }),
      (err) => err?.code === '57014',
      'evaluateTaxonomyAutoResume (autoResume: true) must propagate 57014'
    );
  });
});

describe('157.4 P2-26 client-config Default lock_timeout & Explicit Overrides', () => {
  it('defaults lock_timeout to 8000ms locally and 15000ms in CI while honoring explicit 0, numeric, interval & env overrides', () => {
    withEnv({ GITHUB_ACTIONS: undefined, PG_LOCK_TIMEOUT: undefined }, () => {
      const localOpts = buildPostgresClientOptions('postgres://u:p@127.0.0.1:5432/pae');
      assert.equal(localOpts.connection.lock_timeout, 8000);
      assert.equal(localOpts.connection.statement_timeout, 15000);

      assert.equal(buildPostgresClientOptions('postgres://u:p@127.0.0.1:5432/pae', { connection: { lock_timeout: 0 } }).connection.lock_timeout, 0);
      assert.equal(buildPostgresClientOptions('postgres://u:p@127.0.0.1:5432/pae', { connection: { lock_timeout: '0' } }).connection.lock_timeout, 0);
      assert.equal(buildPostgresClientOptions('postgres://u:p@127.0.0.1:5432/pae', { connection: { lock_timeout: 30000 } }).connection.lock_timeout, 30000);
      assert.equal(buildPostgresClientOptions('postgres://u:p@127.0.0.1:5432/pae', { connection: { lock_timeout: '12s' } }).connection.lock_timeout, '12s');
      assert.equal(buildPostgresClientOptions('postgres://u:p@127.0.0.1:5432/pae', { connection: { lock_timeout: -5 } }).connection.lock_timeout, 8000);
      assert.equal(buildPostgresClientOptions('postgres://u:p@127.0.0.1:5432/pae', { connection: { lock_timeout: 'bogus' } }).connection.lock_timeout, 8000);
    });

    withEnv({ GITHUB_ACTIONS: 'true', PG_LOCK_TIMEOUT: undefined }, () => {
      const ciOpts = buildPostgresClientOptions('postgres://u:p@127.0.0.1:5432/pae');
      assert.equal(ciOpts.connection.lock_timeout, 15000);
      assert.equal(ciOpts.connection.statement_timeout, 45000);
      assert.equal(buildPostgresClientOptions('postgres://u:p@127.0.0.1:5432/pae', { connection: { lock_timeout: 0 } }).connection.lock_timeout, 0);
    });

    withEnv({ GITHUB_ACTIONS: undefined, PG_LOCK_TIMEOUT: '11000' }, () => {
      assert.equal(buildPostgresClientOptions('postgres://u:p@127.0.0.1:5432/pae').connection.lock_timeout, 11000);
      assert.equal(buildPostgresClientOptions('postgres://u:p@127.0.0.1:5432/pae', { connection: { lock_timeout: 4500 } }).connection.lock_timeout, 4500);
    });
  });
});

describe('157.5 P2-26 <= 500-Row Chunking Across All 3 Bulk Writers', () => {
  it('chunks ownerPairs in domain-official-owners-cache, touchedSlugs & scoreUpdates in taxonomy-harvester-sync, and entries in taxonomy-knowledge-ssot', async () => {
    // 1. domain-official-owners-cache.mjs (1,200 verified domains -> [500, 500, 200])
    const ownerChunkSizes = [];
    const ownerSql = createMockSql((q, vals) => {
      if (/UPDATE domain_intelligence_rollup dir/i.test(q)) {
        const arr = unwrapJsonbArray(vals[0]);
        ownerChunkSizes.push(arr.length);
      }
      return [];
    });
    const rollupRows = Array.from({ length: 1200 }, (_, i) => ({
      domain: `brand-${String(i).padStart(4, '0')}.com`,
      pin_official_users: [{ username: `owner_${i}`, domain_verified: true }],
      profile_verified_owners: []
    }));
    await persistWorkspaceDomainOwnersTx(ownerSql, 1, rollupRows);
    assert.deepEqual(ownerChunkSizes, [500, 500, 200], 'persistWorkspaceDomainOwnersTx must chunk ownerPairs at <= 500 rows');

    // 2. taxonomy-harvester-sync.mjs finalizeClusterSyncScope (1,150 touchedSlugs & 1,150 scoreUpdates -> [500, 500, 150])
    const touchedChunkSizes = [];
    const clusterScoreChunkSizes = [];
    let touchedPassIdx = 0;
    const clusterSql = createMockSql((q, vals) => {
      if (/FROM newborn_keyword_clusters nkc/i.test(q)) {
        return [{ cluster_id: 77, workspace_id: 1, folder_id: null, seed_keyword: 'seed', country: 'US', taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
      }
      if (/FROM newborn_keyword_clusters\b/i.test(q) && /SELECT id, workspace_id/i.test(q)) {
        return [{ id: 77, workspace_id: 1, seed_keyword: 'seed', country: 'US', idea_page: {}, metadata: {} }];
      }
      if (/UPDATE newborn_cluster_keywords nck[\s\S]*FROM pinterest_interest_taxonomy pit/i.test(q)) {
        const arrArg = vals.find((v) => Array.isArray(v)) || [];
        touchedChunkSizes.push(arrArg.length);
        const batchIdx = touchedPassIdx++;
        if (batchIdx < 2) {
          assert.equal(/nck\.volume_error = TRUE/i.test(q), false, 'Non-final touched chunk should filter strictly by ANY(slugChunk)');
        } else {
          assert.match(q, /nck\.volume_error = TRUE/i, 'Final touched chunk must include cluster reconciliation OR clauses');
        }
        return arrArg.map((slug) => ({
          normalized_keyword: slug.replace(/-/g, ' '),
          interest_id: '5001',
          sources: ['seed'],
          sort_score: 0,
          metadata: { has_taxonomy: true, volume: 10000 },
          pit_search_volume: 10000
        }));
      }
      if (/UPDATE newborn_cluster_keywords nck[\s\S]*SET sort_score = inc\.sort_score/i.test(q)) {
        const arr = unwrapJsonbArray(vals[0]);
        clusterScoreChunkSizes.push(arr.length);
      }
      if (/COUNT\(\*\)::int AS total/i.test(q)) {
        return [{ total: 1150, enriched: 1150, failed: 0, last_enriched_at: null }];
      }
      return [];
    });
    const manySlugs = Array.from({ length: 1150 }, (_, i) => `slug-${String(i).padStart(4, '0')}`);
    await finalizeTaxonomyHarvest(clusterSql, {
      slugs: manySlugs,
      mode: 'cluster_sync',
      workspaceId: 1,
      clusterId: 77,
      country: 'US',
      logger: { log() {}, warn() {} }
    });
    assert.deepEqual(touchedChunkSizes, [500, 500, 150], 'finalizeClusterSyncScope must chunk touchedArr at <= 500');
    assert.deepEqual(clusterScoreChunkSizes, [500, 500, 150], 'finalizeClusterSyncScope must chunk scoreUpdates at <= 500');

    // 3. taxonomy-knowledge-ssot.mjs (1,120 entries -> [500, 500, 120] across tk, trends_cache, nck & scoreUpdates)
    const tkChunks = [];
    const peakChunks = [];
    const nckChunks = [];
    const nckScoreChunks = [];
    const ssotSql = createMockSql((q, vals) => {
      if (/UPDATE tracked_keywords tk/i.test(q)) {
        const arr = unwrapJsonbArray(vals[0]);
        tkChunks.push(arr.length);
        return arr.map((_, idx) => ({ id: idx + 1 }));
      }
      if (/INSERT INTO trends_cache/i.test(q)) {
        const arr = unwrapJsonbArray(vals[2]);
        peakChunks.push(arr.length);
        return arr.map((r) => ({ filter_key: r.filter_key }));
      }
      if (/UPDATE newborn_cluster_keywords nck[\s\S]*FROM matched m/i.test(q)) {
        const arr = unwrapJsonbArray(vals[3]);
        nckChunks.push(arr.length);
        return arr.map((r) => ({
          cluster_id: 77,
          normalized_keyword: r.keyword,
          interest_id: r.interest_id,
          sources: ['seed'],
          weekly_change: 25,
          sort_score: 0,
          metadata: { has_taxonomy: true, volume: 12000 },
          incoming_volume: 12000,
          pit_search_volume: 12000
        }));
      }
      if (/UPDATE newborn_cluster_keywords nck[\s\S]*SET sort_score = inc\.sort_score/i.test(q)) {
        const arr = unwrapJsonbArray(vals[0]);
        nckScoreChunks.push(arr.length);
      }
      return [];
    });
    const manyEntries = Array.from({ length: 1120 }, (_, i) => ({
      keyword: `kw term ${String(i).padStart(4, '0')}`,
      interest_id: String(10000 + i),
      search_volume: 12000,
      weekly_change: 25,
      predicted_90d_growth: 45,
      predicted_peak_date: '2026-11-15'
    }));
    const wtRes = await persistTermKnowledgeWriteThrough(ssotSql, manyEntries, { country: 'US', workspaceId: 1, clusterId: 77 });
    assert.deepEqual(tkChunks, [500, 500, 120], 'tracked_keywords write-through must chunk at <= 500');
    assert.deepEqual(peakChunks, [500, 500, 120], 'trends_cache predicted_peaks write-through must chunk at <= 500');
    assert.deepEqual(nckChunks, [500, 500, 120], 'newborn_cluster_keywords write-through must chunk at <= 500');
    assert.deepEqual(nckScoreChunks, [500, 500, 120], 'newborn_cluster_keywords scoreUpdates must chunk at <= 500');
    assert.deepEqual([wtRes.trackedUpdated, wtRes.predictedPeaksUpdated, wtRes.clusterKeywordsUpdated], [1120, 1120, 1120]);

    // Also verify hydrateTermsFromGlobalKnowledge chunks reads at <= 500
    const hydrateReadChunks = [];
    const hydSql = createMockSql((_q, vals) => {
      if (Array.isArray(vals[0])) hydrateReadChunks.push(vals[0].length);
      return [];
    });
    await hydrateTermsFromGlobalKnowledge(hydSql, manyEntries.map((e) => e.keyword), { country: 'US' });
    assert.deepEqual(hydrateReadChunks, [500, 500, 120], 'hydrateTermsFromGlobalKnowledge must chunk UNNEST reads at <= 500');
  });
});
