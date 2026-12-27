/**
 * tests/51-phase4-s2b-zero-cookie-taxonomy-harvester.test.mjs
 *
 * PAE V6 Phase 4 Session 2B — Zero-Cookie GitHub Actions Taxonomy Harvester Suite:
 * 1. `github-workflow.mjs` `'taxonomy-harvester.yml'` 6-input contract & rejection of undeclared/invalid inputs
 * 2. 4-Tier priority queue ordering (Tracked Keywords -> Expansions -> Multi-Pin -> 1-Pin, zero snowball)
 * 3. `scheduled_due` Manual (`0`) strict skip vs explicit `campaign_sync` missing-slug harvest & `forceRefresh`
 * 4. Zero-Cookie purity (`0` `pinterest_cookie_enc` SQL, `0` user cookies), anti-poisoning on 429/403/5xx,
 *    consecutive rate-limit early stop, 100-year mapped/unmapped `trends_cache` persistence & domain back-sync
 * (< 445 LOC, 0 node:fs).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  validateWorkflowChoiceInputs,
  dispatchGitHubWorkflow
} from '../src/http/github-workflow.mjs';
import { clearInterestVolumeCachesForTest } from '../src/modules/keywords/trends-interest.mjs';
import {
  resolveHarvestScopes,
  collectShardedGlobalDueTerms
} from '../src/modules/keywords/taxonomy-harvester-queries.mjs';
import { harvestTaxonomyForScope } from '../src/modules/keywords/taxonomy-harvester-core.mjs';
import {
  computeDynamicShardPlan,
  buildHarvestManifestSnapshotKey,
  saveHarvestManifestSnapshot,
  loadHarvestManifestSnapshot
} from '../scripts/lib/taxonomy-manifest-planner.mjs';
import { createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { registerPhase4S2bTaxonomyFleetTests } from './helpers/phase4-s2b-taxonomy-pg16-tests.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});

describe('51A. github-workflow.mjs taxonomy-harvester.yml 6-Input Contract', () => {
  it('validates all 6 declared inputs, enforces mode choices, and rejects undeclared inputs with 0 HTTP calls', async () => {
    for (const mode of ['scheduled_due', 'campaign_sync', 'keyword_sync', 'workspace_sync', 'cluster_sync']) {
      assert.equal(validateWorkflowChoiceInputs('taxonomy-harvester.yml', { mode }).ok, true);
    }
    const badMode = validateWorkflowChoiceInputs('taxonomy-harvester.yml', { mode: 'drop_all' });
    assert.equal(badMode.ok, false);
    assert.equal(badMode.status, 400);

    let outbound = 0;
    const env = { GITHUB_TOKEN: 'ghp_test_tok', GITHUB_REPOSITORY: 'owner/repo' };
    await withMockedGlobalFetch(async (_url, init) => {
      outbound++;
      const parsed = JSON.parse(init.body);
      if (parsed.inputs.mode === 'cluster_sync') {
        assert.deepEqual(Object.keys(parsed.inputs).sort(), ['cluster_id', 'country', 'mode', 'workspace_id']);
      } else {
        assert.deepEqual(Object.keys(parsed.inputs).sort(), [
          'cluster_id', 'folder_id', 'force_refresh', 'keyword_id', 'mode', 'workspace_id'
        ]);
      }
      return new Response(null, { status: 204 });
    }, async () => {
      // Valid 6-input dispatch -> 204 ok
      const okRes = await dispatchGitHubWorkflow(env, {
        workflowFile: 'taxonomy-harvester.yml',
        inputs: {
          mode: 'campaign_sync',
          workspace_id: '1',
          folder_id: '12',
          keyword_id: '',
          force_refresh: 'false',
          cluster_id: ''
        }
      });
      assert.equal(okRes.ok, true);
      assert.equal(outbound, 1);

      const csRes = await dispatchGitHubWorkflow(env, {
        workflowFile: 'taxonomy-harvester.yml',
        inputs: { mode: 'cluster_sync', workspace_id: '1', cluster_id: '42', country: 'GB' }
      });
      assert.equal(csRes.ok, true);
      assert.equal(outbound, 2);

      // Undeclared 7th input -> rejected client-side (0 extra HTTP calls)
      const undeclaredRes = await dispatchGitHubWorkflow(env, {
        workflowFile: 'taxonomy-harvester.yml',
        inputs: { mode: 'campaign_sync', secret_cookie: 'nope' }
      });
      assert.equal(undeclaredRes.ok, false);
      assert.match(String(undeclaredRes.error || undeclaredRes.message || ''), /Undeclared workflow_dispatch input/i);
      assert.equal(outbound, 2);

      // Invalid choice -> rejected client-side (0 extra HTTP calls)
      const badChoiceRes = await dispatchGitHubWorkflow(env, {
        workflowFile: 'taxonomy-harvester.yml',
        inputs: { mode: 'not_a_mode' }
      });
      assert.equal(badChoiceRes.ok, false);
      assert.equal(outbound, 2);
    });
  });
});

describe('51B. 4-Tier Priority Queue Ordering & Manual (0) Cadence Scope Semantics', () => {
  it('orders candidates strictly Tier 1 (keywords) -> Tier 2 (expansions) -> Tier 3 (multi-pin) -> Tier 4 (1-pin) with slug dedup and zero cached snowball explosion', async () => {
    const mkSetRow = (o) => ({
      total_candidates: 6, workspace_id: 1, folder_ids: [12], keyword_id: null,
      refresh_days: 7, ann_mapped_days: 60, annotation_cooldown_days: 60, unmapped_retry_days: 30,
      pin_count: 0, velocity_sum: 0, max_saves: 0, pit_mapped: null, pit_updated_at: null, ...o
    });
    const sql = createMockSql((q) => {
      if (/FROM keyword_folders kf/i.test(q) && !/FROM candidate_totals ct/i.test(q)) {
        return [{ folder_id: 12, workspace_id: 1, name: 'Tier Camp', metadata: {}, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
      }
      if (/FROM candidate_totals ct/i.test(q)) {
        return [
          mkSetRow({ slug: 'easy-lunch-ideas', term: 'Easy Lunch Ideas', tier: 1, keyword_id: 1, pit_mapped: true, pit_updated_at: new Date().toISOString() }),
          mkSetRow({ slug: 'bento-box', term: 'Bento Box', tier: 1, keyword_id: 2 }),
          mkSetRow({ slug: 'work-lunch-prep', term: 'Work Lunch Prep', tier: 2 }),
          mkSetRow({ slug: 'protein-bowl', term: 'Protein Bowl', tier: 3, pin_count: 6, velocity_sum: 75, max_saves: 2000 }),
          mkSetRow({ slug: 'cold-lunch', term: 'Cold Lunch', tier: 3, pin_count: 3, velocity_sum: 20, max_saves: 1500 }),
          mkSetRow({ slug: 'mason-jar-salad', term: 'Mason Jar Salad', tier: 4, pin_count: 1, velocity_sum: 5, max_saves: 900 })
        ];
      }
      return [];
    });

    const res = await collectShardedGlobalDueTerms(
      sql,
      { mode: 'campaign_sync', workspaceId: 1, folderId: 12, forceRefresh: true }
    );

    assert.deepEqual(
      res.shardDue.map((c) => [c.tier, c.slug]),
      [
        [1, 'bento-box'],
        [1, 'easy-lunch-ideas'],
        [2, 'work-lunch-prep'],
        [3, 'protein-bowl'],
        [3, 'cold-lunch'],
        [4, 'mason-jar-salad']
      ]
    );
    assert.equal(res.shardDue.some((c) => c.slug === 'healthy-school-lunch'), false, 'Choice 3A: cached ideas_pivots must NOT snowball into candidates');
    assert.equal(res.shardDue.some((c) => c.slug === 'meal-prep-containers'), false, 'Choice 3A: cached related_interests must NOT snowball into candidates');
    assert.equal(res.shardDue.some((c) => c.slug === 'school'), false, 'Cached ideas_pivots must never leak truncated labels');
  });

  it('skips Manual (effective_taxonomy_refresh_days === 0) in scheduled_due, while campaign_sync harvests missing slugs and forceRefresh re-harvests fresh slugs', async () => {
    const scopeSql = createMockSql((q) => {
      if (/FROM keyword_folders kf/i.test(q) && /ORDER BY kf\.workspace_id ASC/i.test(q)) {
        return [
          { folder_id: 10, workspace_id: 1, name: 'Manual Override Campaign', metadata: { taxonomy_refresh_days: 0 }, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true },
          { folder_id: 11, workspace_id: 1, name: 'Inherited 7d Campaign', metadata: {}, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true },
          { folder_id: 12, workspace_id: 2, name: 'Inherited Manual WS2 Campaign', metadata: {}, taxonomy_refresh_days: 0, taxonomy_scope_include_related: true },
          { folder_id: 13, workspace_id: 2, name: 'Explicit 14d Override on Manual WS2', metadata: { taxonomy_refresh_days: 14 }, taxonomy_refresh_days: 0, taxonomy_scope_include_related: true }
        ];
      }
      if (/FROM workspaces w/i.test(q)) {
        return [
          { workspace_id: 1, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true },
          { workspace_id: 2, taxonomy_refresh_days: 0, taxonomy_scope_include_related: true }
        ];
      }
      if (/FROM keyword_folders kf/i.test(q) && /WHERE kf\.id =/i.test(q)) {
        return [{ folder_id: 10, workspace_id: 1, name: 'Manual Override Campaign', metadata: { taxonomy_refresh_days: 0 }, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
      }
      if (/FROM candidate_totals ct/i.test(q)) {
        return [
          { total_candidates: 2, slug: 'fresh-term', term: 'Fresh Term', tier: 1, workspace_id: 1, folder_ids: [10], keyword_id: 1, refresh_days: 0, ann_mapped_days: 0, annotation_cooldown_days: 60, unmapped_retry_days: 30, pin_count: 0, velocity_sum: 0, max_saves: 0, pit_mapped: true, pit_updated_at: '2025-01-01T00:00:00Z' },
          { total_candidates: 2, slug: 'missing-term', term: 'Missing Term', tier: 1, workspace_id: 1, folder_ids: [10], keyword_id: 2, refresh_days: 0, ann_mapped_days: 0, annotation_cooldown_days: 60, unmapped_retry_days: 30, pin_count: 0, velocity_sum: 0, max_saves: 0, pit_mapped: null, pit_updated_at: null }
        ];
      }
      return [];
    });

    // 1. scheduled_due skips folder 10 (explicit 0), folder 12 (inherited 0), and ws 2 standalone (0) => 3 skipped!
    const sched = await resolveHarvestScopes(scopeSql, { mode: 'scheduled_due' });
    assert.equal(sched.skippedManual, 3);
    assert.deepEqual(sched.scopes.map((s) => s.label), ['folder:11', 'folder:13', 'ws:1:standalone']);

    // 2. Explicit campaign_sync on Manual folder 10 harvests ONLY missing-term (skips fresh-term)
    const campScope = await resolveHarvestScopes(scopeSql, { mode: 'campaign_sync', workspaceId: 1, folderId: 10 });
    assert.equal(campScope.scopes.length, 1);
    assert.equal(campScope.scopes[0].refreshDays, 0);

    const normalCollect = await collectShardedGlobalDueTerms(scopeSql, { mode: 'campaign_sync', workspaceId: 1, folderId: 10, forceRefresh: false });
    assert.deepEqual(normalCollect.shardDue.map((d) => d.slug), ['missing-term']);
    assert.equal(normalCollect.freshSkipped, 1);

    // 3. Explicit campaign_sync with forceRefresh: true re-harvests BOTH fresh-term and missing-term
    const forcedCollect = await collectShardedGlobalDueTerms(scopeSql, { mode: 'campaign_sync', workspaceId: 1, folderId: 10, forceRefresh: true });
    assert.deepEqual(forcedCollect.shardDue.map((d) => d.slug), ['fresh-term', 'missing-term']);
    assert.equal(forcedCollect.freshSkipped, 0);
  });
});

describe('51C. Zero-Cookie Purity, Anti-Poisoning, Rate-Limit Early Stop & Domain Back-Sync', () => {
  it('enforces 0 cookie reads/headers, persists 100-year mapped & unmapped rows, back-syncs tables & folder metadata, and never poisons cache on 429/403/5xx', async () => {
    clearInterestVolumeCachesForTest();
    const cacheWrites = [];
    const kwSyncs = [];
    const expSyncs = [];
    let folderStamped = null;

    const sql = createMockSql((q, vals) => {
      assert.equal(/pinterest_cookie_enc/i.test(q), false, 'Harvester must NEVER query pinterest_cookie_enc');
      if (/FROM keyword_folders kf/i.test(q) && /WHERE kf\.id =/i.test(q)) {
        return [{ folder_id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: {}, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
      }
      if (/FROM candidate_totals ct/i.test(q)) {
        return [
          { total_candidates: 3, slug: 'sheet-pan-dinner', term: 'Sheet Pan Dinner', tier: 1, workspace_id: 1, folder_ids: [12], keyword_id: 101, refresh_days: 7, ann_mapped_days: 60, annotation_cooldown_days: 60, unmapped_retry_days: 30, pin_count: 0, velocity_sum: 0, max_saves: 0, pit_mapped: null, pit_updated_at: null },
          { total_candidates: 3, slug: 'nonexistent-obscure-term', term: 'Nonexistent Obscure Term', tier: 1, workspace_id: 1, folder_ids: [12], keyword_id: 102, refresh_days: 7, ann_mapped_days: 60, annotation_cooldown_days: 60, unmapped_retry_days: 30, pin_count: 0, velocity_sum: 0, max_saves: 0, pit_mapped: null, pit_updated_at: null },
          { total_candidates: 3, slug: 'server-glitch-term', term: 'Server Glitch Term', tier: 1, workspace_id: 1, folder_ids: [12], keyword_id: 103, refresh_days: 7, ann_mapped_days: 60, annotation_cooldown_days: 60, unmapped_retry_days: 30, pin_count: 0, velocity_sum: 0, max_saves: 0, pit_mapped: null, pit_updated_at: null }
        ];
      }
      if (/INSERT INTO pinterest_interest_taxonomy/i.test(q)) {
        assert.match(q, /INTERVAL '100 years'/i, 'interest_taxonomy writes must use 100-year retention');
        assert.match(q, /ON CONFLICT\s*\(country,\s*slug\)\s*DO UPDATE/i, 'interest_taxonomy writes must upsert via ON CONFLICT DO UPDATE');
        assert.match(q, /pinterest_interest_taxonomy\.expires_at\s*>\s*NOW\(\)\s*\+\s*INTERVAL\s*'50 years'/i, 'interest_taxonomy upserts must preserve HOT-friendly expires_at');
        if (/jsonb_to_recordset/i.test(q)) {
          const rawBatch = vals[1]?.value ?? vals[1];
          const batchRows = typeof rawBatch === 'string' ? JSON.parse(rawBatch) : rawBatch;
          for (const row of (Array.isArray(batchRows) ? batchRows : [])) {
            cacheWrites.push({ slug: row.slug, payload: row });
          }
        } else {
          cacheWrites.push({
            slug: vals[1],
            payload: { mapped: vals[2], interest_id: vals[3], name: vals[4], url_name: vals[5], canonical_url: vals[6], search_volume: vals[7], has_explicit_volume: vals[8] }
          });
        }
        return [];
      }
      if (/UPDATE tracked_keywords/i.test(q)) {
        kwSyncs.push({ vol: vals[0], interestId: vals[1], slug: vals[vals.length - 1] });
        return [{ id: 101 }];
      }
      if (/UPDATE keyword_expansions/i.test(q)) {
        expSyncs.push({ vol: vals[0], interestId: vals[1], ideaUrl: vals[2] });
        return [{ id: 201 }];
      }
      if (/UPDATE keyword_folders/i.test(q)) {
        const raw = vals[0]?.value ?? vals[0];
        folderStamped = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return [];
      }
      return [];
    });

    const seenHeaders = [];
    const summary = await harvestTaxonomyForScope(sql, {
      mode: 'campaign_sync',
      workspaceId: 1,
      folderId: 12,
      forceRefresh: true,
      concurrency: 1,
      jitterMinMs: 0,
      jitterMaxMs: 0,
      fetchImpl: async (url, init = {}) => {
        const hdrs = init.headers || {};
        seenHeaders.push(hdrs);
        assert.equal(Object.keys(hdrs).some((k) => k.toLowerCase() === 'cookie' || k.toLowerCase() === 'x-csrftoken'), false, 'Zero-Cookie InterestResource must send 0 Cookie/CSRF headers');
        const u = String(url);
        if (u.includes('sheet-pan-dinner')) {
          return okJson({
            resource_response: {
              data: {
                id: '910055', name: 'Sheet Pan Dinner', key: 'Sheet Pan Dinner', url_name: 'sheet-pan-dinner',
                internal_search_count: 245000,
                seo_breadcrumbs: [{ name: 'Food', id: '9001', url: '/ideas/food/9001/' }, { name: 'Dinner', id: '9002', url: '/ideas/dinner/9002/' }]
              }
            }
          });
        }
        if (u.includes('nonexistent-obscure-term')) {
          return okJson({ resource_response: { data: { id: '0' } } }); // Genuine 200 unmapped
        }
        return new Response('upstream error', { status: 503 }); // Transient 5xx -> MUST NOT write to cache!
      }
    });

    assert.equal(summary.processed, 3);
    assert.equal(summary.mapped, 1);
    assert.equal(summary.unmapped, 1);
    assert.equal(summary.transient_errors, 1);
    assert.equal(summary.keywords_synced, 1);
    assert.equal(summary.expansions_synced, 1);
    assert.equal(summary.rate_limited, false);
    assert.equal(seenHeaders.length, 3);

    // Anti-poisoning: strictly 2 cache writes (mapped + genuine unmapped), ZERO write for 503 transient error!
    assert.equal(cacheWrites.length, 2);
    const mappedW = cacheWrites.find((w) => w.slug === 'sheet-pan-dinner');
    const unmappedW = cacheWrites.find((w) => w.slug === 'nonexistent-obscure-term');
    assert.equal(mappedW?.payload?.mapped, true);
    assert.equal(mappedW?.payload?.search_volume, 245000);
    assert.equal(mappedW?.payload?.interest_id, '910055');
    assert.equal(unmappedW?.payload?.mapped, false);
    assert.equal(cacheWrites.some((w) => w.slug === 'server-glitch-term'), false, '5xx transient error must NEVER poison trends_cache');

    // Back-syncs & folder metadata stamp
    assert.equal(kwSyncs[0].vol, 245000);
    assert.equal(kwSyncs[0].interestId, '910055');
    assert.equal(expSyncs[0].vol, 245000);
    assert.ok(folderStamped?.taxonomy_last_synced_at, 'Folder metadata must be stamped with taxonomy_last_synced_at');
    assert.equal(folderStamped?.taxonomy_sync_summary?.mapped, 1);

    // Early stop after consecutive 429/403 rate limits with ZERO cache writes
    const rlWrites = [];
    const rlSql = createMockSql((q) => {
      if (/FROM keyword_folders kf/i.test(q) && /WHERE kf\.id =/i.test(q)) {
        return [{ folder_id: 12, workspace_id: 1, name: 'RL Test', metadata: {}, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
      }
      if (/FROM candidate_totals ct/i.test(q)) {
        return Array.from({ length: 8 }, (_, i) => ({
          total_candidates: 8, slug: `rate-limit-term-${i + 1}`, term: `Rate Limit Term ${i + 1}`, tier: 1,
          workspace_id: 1, folder_ids: [12], keyword_id: i + 1, refresh_days: 7, ann_mapped_days: 60,
          annotation_cooldown_days: 60, unmapped_retry_days: 30, pin_count: 0, velocity_sum: 0, max_saves: 0,
          pit_mapped: null, pit_updated_at: null
        }));
      }
      if (/INSERT INTO trends_cache/i.test(q)) { rlWrites.push(q); return []; }
      return [];
    });

    const rlSummary = await harvestTaxonomyForScope(rlSql, {
      mode: 'campaign_sync',
      workspaceId: 1,
      folderId: 12,
      forceRefresh: true,
      concurrency: 1,
      jitterMinMs: 0,
      jitterMaxMs: 0,
      maxConsecutiveRateLimits: 2,
      fetchOutcomeFn: async (_term, _opts) => ({ outcome: 'transient_error', found: false, transient_error: true, http_status: 429, reason: 'http_429' }),
      logger: { warn() {} }
    });
    assert.equal(rlSummary.rate_limited, true, 'Consecutive 429s must trip rate_limited guard');
    assert.equal(rlSummary.processed, 2, 'Harvester must stop early immediately after maxConsecutiveRateLimits');
    assert.equal(rlSummary.transient_errors, 2);
    assert.equal(rlWrites.length, 0, '429 rate limits must write 0 rows to trends_cache');
  });

  it('persists unified DB MANIFEST_KEY snapshots (fail-closed when missing) and scales TRIGGER_SOURCE=fanout dynamically', async () => {
    let stored = null;
    const snapSql = createMockSql((q, vals) => {
      if (/INSERT INTO trends_cache/i.test(q)) {
        const raw = vals[3]?.value ?? vals[3];
        stored = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return [];
      }
      if (/FROM trends_cache/i.test(q)) return stored ? [{ payload: stored }] : [];
      return [];
    });
    const key = buildHarvestManifestSnapshotKey({ mode: 'scheduled_due', country: 'US' });
    const saved = await saveHarvestManifestSnapshot(snapSql, { key, items: [{ slug: 'pasta-bake', term: 'Pasta Bake' }], country: 'US' });
    assert.deepEqual([saved.saved, saved.count], [true, 1]);
    assert.deepEqual(await loadHarvestManifestSnapshot(snapSql, { key, country: 'US', required: true }), [{ slug: 'pasta-bake', term: 'Pasta Bake' }]);
    await assert.rejects(() => loadHarvestManifestSnapshot(createMockSql(() => []), { key, country: 'US', required: true }), /missing, expired, or empty/i);

    assert.equal(computeDynamicShardPlan(150, { env: { TRIGGER_SOURCE: 'fanout' } }).shardCount, 2);
    assert.equal(computeDynamicShardPlan(1000, { env: { TRIGGER_SOURCE: 'fanout' } }).shardCount, 6);
    assert.equal(computeDynamicShardPlan(1, { env: { TRIGGER_SOURCE: 'fanout' } }).shardCount, 1);
    assert.equal(computeDynamicShardPlan(1200, { env: {} }).shardCount, 12);
  });

  it('executes cluster_sync mode with non-US country, predicted_peaks_90d metrics, uncapped >5000 terms & trends_cache manifest snapshots', async () => {
    clearInterestVolumeCachesForTest();
    const seenCountries = [];
    const peakCacheWrites = [];
    let clusterKeywordsUpdated = false;
    let clusterCountsUpdated = false;
    const csSql = createMockSql((q, vals) => {
      if (/FROM newborn_keyword_clusters\b/i.test(q)) {
        return [{ id: 42, cluster_id: 42, workspace_id: 1, folder_id: 12, seed_keyword: 'autumn porch', country: 'GB', idea_page: { found: true }, metadata: {}, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
      }
      if (/FROM newborn_cluster_keywords nck/i.test(q) && /LEFT JOIN trends_cache/i.test(q)) {
        seenCountries.push(vals[0]);
        return [
          { normalized_keyword: 'autumn porch', keyword: 'Autumn Porch', slug: 'autumn-porch', volume_error: false, predicted_90d_growth: null, sort_score: 100, pit_mapped: null, pit_updated_at: null, peak_key: null },
          { normalized_keyword: 'cosy porch lights', keyword: 'Cosy Porch Lights', slug: 'cosy-porch-lights', volume_error: true, predicted_90d_growth: null, sort_score: 80, pit_mapped: true, pit_updated_at: new Date().toISOString(), peak_key: 'cosy porch lights' }
        ];
      }
      if (/INSERT INTO trends_cache/i.test(q)) { peakCacheWrites.push({ q, vals }); return [{ filter_key: 'autumn porch' }]; }
      if (/UPDATE newborn_cluster_keywords/i.test(q)) { clusterKeywordsUpdated = true; return []; }
      if (/UPDATE newborn_keyword_clusters/i.test(q)) { clusterCountsUpdated = true; return []; }
      if (/FROM newborn_cluster_keywords\b/i.test(q) && /COUNT\(\*\)/i.test(q)) return [{ total: 2, enriched: 2, failed: 0, remaining: 0 }];
      return [];
    });

    const summary = await harvestTaxonomyForScope(csSql, {
      mode: 'cluster_sync', workspaceId: 1, clusterId: 42, country: 'GB',
      concurrency: 1, jitterMinMs: 0, jitterMaxMs: 0,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('trends.pinterest.com/latest_available_date/')) return okJson({ date: '2026-09-08' });
        if (u.includes('trends.pinterest.com/metrics/')) {
          assert.ok(u.includes('country=GB') && !u.includes('predicted_days='), 'cluster_sync metrics fetch must propagate non-US country and omit US-only predicted_days');
          return okJson({
            'autumn porch': {
              normalized_trends: { '2026-08-01': 20, '2026-09-01': 60, '2026-09-08': 80 },
              predicted_trends: { '2026-10-15': 100, '2026-11-01': 140 }
            }
          });
        }
        return okJson({ resource_response: { data: { id: '99501', name: 'Autumn Porch', internal_search_count: 84000, seo_breadcrumbs: ['Home Decor', 'Porch'] } } });
      }
    });
    assert.deepEqual([summary.mode, summary.country, summary.processed, summary.mapped], ['cluster_sync', 'GB', 2, 2]);
    assert.ok(seenCountries.includes('GB'));
    assert.ok(summary.predicted_peaks_written >= 1 && peakCacheWrites.length >= 1);
    assert.equal(clusterKeywordsUpdated && clusterCountsUpdated, true);

    // Deterministic trends_cache harvest_manifest snapshot round-trip (0 racy live re-query)
    let storedSnap = null;
    const snapSql = createMockSql((q, vals) => {
      if (/INSERT INTO trends_cache/i.test(q)) {
        const raw = vals[3]?.value ?? vals[3];
        storedSnap = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return [];
      }
      if (/FROM trends_cache/i.test(q)) return storedSnap ? [{ payload: storedSnap }] : [];
      return [];
    });
    const snapKey = buildHarvestManifestSnapshotKey({ mode: 'cluster_sync', country: 'GB', clusterId: 42 });
    const bigList = Array.from({ length: 5200 }, (_, i) => ({ slug: `uncapped-term-${i}`, term: `Uncapped Term ${i}` }));
    const saved = await saveHarvestManifestSnapshot(snapSql, { key: snapKey, items: bigList, country: 'GB', mode: 'cluster_sync', clusterId: 42 });
    assert.equal(saved.count, 5200);
    const loaded = await loadHarvestManifestSnapshot(snapSql, { key: snapKey, country: 'GB' });
    assert.deepEqual([loaded.length, loaded[0].slug, loaded[5199].slug], [5200, 'uncapped-term-0', 'uncapped-term-5199']);
  });
});

registerPhase4S2bTaxonomyFleetTests();
