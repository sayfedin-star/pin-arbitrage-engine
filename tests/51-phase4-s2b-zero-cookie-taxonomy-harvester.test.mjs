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
} from '../scripts/lib/taxonomy-harvester-queries.mjs';
import { harvestTaxonomyForScope } from '../scripts/lib/taxonomy-harvester-core.mjs';
import {
  computeDynamicShardPlan,
  encodeHarvestManifestBounded
} from '../scripts/lib/taxonomy-manifest-planner.mjs';
import { createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { registerPhase4S2bTaxonomyFleetTests } from './helpers/phase4-s2b-taxonomy-pg16-tests.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});

describe('51A. github-workflow.mjs taxonomy-harvester.yml 6-Input Contract', () => {
  it('validates all 6 declared inputs, enforces mode choices, and rejects undeclared inputs with 0 HTTP calls', async () => {
    for (const mode of ['scheduled_due', 'campaign_sync', 'keyword_sync', 'workspace_sync']) {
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
      assert.deepEqual(Object.keys(parsed.inputs).sort(), [
        'folder_id', 'force_refresh', 'keyword_id', 'max_terms', 'mode', 'workspace_id'
      ]);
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
          max_terms: '500'
        }
      });
      assert.equal(okRes.ok, true);
      assert.equal(outbound, 1);

      // Undeclared 7th input -> rejected client-side (0 extra HTTP calls)
      const undeclaredRes = await dispatchGitHubWorkflow(env, {
        workflowFile: 'taxonomy-harvester.yml',
        inputs: { mode: 'campaign_sync', secret_cookie: 'nope' }
      });
      assert.equal(undeclaredRes.ok, false);
      assert.match(String(undeclaredRes.error || undeclaredRes.message || ''), /Undeclared workflow_dispatch input/i);
      assert.equal(outbound, 1);

      // Invalid choice -> rejected client-side (0 extra HTTP calls)
      const badChoiceRes = await dispatchGitHubWorkflow(env, {
        workflowFile: 'taxonomy-harvester.yml',
        inputs: { mode: 'not_a_mode' }
      });
      assert.equal(badChoiceRes.ok, false);
      assert.equal(outbound, 1);
    });
  });
});

describe('51B. 4-Tier Priority Queue Ordering & Manual (0) Cadence Scope Semantics', () => {
  it('orders candidates strictly Tier 1 (keywords) -> Tier 2 (expansions) -> Tier 3 (multi-pin) -> Tier 4 (1-pin) with slug dedup and zero cached snowball explosion', async () => {
    const sql = createMockSql((q, vals) => {
      if (/FROM keyword_folders kf/i.test(q)) {
        return [{ folder_id: 12, workspace_id: 1, name: 'Tier Camp', metadata: {}, ws_targets: { taxonomy_refresh_days: 7 } }];
      }
      if (/FROM keyword_folder_items kfi JOIN tracked_keywords tk/i.test(q)) {
        return [
          { id: 1, term: 'Easy Lunch Ideas' },
          { id: 2, term: 'Bento Box' }
        ];
      }
      if (/FROM keyword_expansions/i.test(q)) {
        return [
          { term: 'Easy Lunch Ideas' }, // Duplicate of Tier 1 -> must stay Tier 1!
          { term: 'Work Lunch Prep' }
        ];
      }
      if (/FROM pin_tags WHERE slug_val/i.test(q)) {
        return [
          { slug: 'work-lunch-prep', term: 'Work Lunch Prep', pin_count: 9, velocity_sum: 90, max_saves: 5000 }, // Dup of Tier 2
          { slug: 'protein-bowl', term: 'Protein Bowl', pin_count: 6, velocity_sum: 75, max_saves: 2000 },
          { slug: 'cold-lunch', term: 'Cold Lunch', pin_count: 3, velocity_sum: 20, max_saves: 1500 },
          { slug: 'mason-jar-salad', term: 'Mason Jar Salad', pin_count: 1, velocity_sum: 5, max_saves: 900 }
        ];
      }
      if (/FROM trends_cache/i.test(q) && /cache_kind\s*=\s*'interest_taxonomy'/i.test(q)) {
        const keys = Array.isArray(vals[1]) ? vals[1] : [];
        if (keys.includes('easy-lunch-ideas')) {
          return [{
            filter_key: 'easy-lunch-ideas',
            updated_at: new Date().toISOString(),
            payload: {
              mapped: true,
              ideas_pivots: [{ full_name: 'Healthy School Lunch', label: 'School' }],
              related_interests: [{ name: 'Meal Prep Containers' }]
            }
          }];
        }
        return [];
      }
      return [];
    });

    const res = await collectShardedGlobalDueTerms(
      sql,
      { mode: 'campaign_sync', workspaceId: 1, folderId: 12, forceRefresh: true, maxTerms: 50 }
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
          { folder_id: 10, workspace_id: 1, name: 'Manual Override Campaign', metadata: { taxonomy_refresh_days: 0 }, ws_targets: { taxonomy_refresh_days: 7 } },
          { folder_id: 11, workspace_id: 1, name: 'Inherited 7d Campaign', metadata: {}, ws_targets: { taxonomy_refresh_days: 7 } },
          { folder_id: 12, workspace_id: 2, name: 'Inherited Manual WS2 Campaign', metadata: {}, ws_targets: { taxonomy_refresh_days: 0 } },
          { folder_id: 13, workspace_id: 2, name: 'Explicit 14d Override on Manual WS2', metadata: { taxonomy_refresh_days: 14 }, ws_targets: { taxonomy_refresh_days: 0 } }
        ];
      }
      if (/FROM workspaces w/i.test(q)) {
        return [
          { workspace_id: 1, ws_targets: { taxonomy_refresh_days: 7 } },
          { workspace_id: 2, ws_targets: { taxonomy_refresh_days: 0 } }
        ];
      }
      if (/FROM keyword_folders kf/i.test(q) && /WHERE kf\.id =/i.test(q)) {
        return [{ folder_id: 10, workspace_id: 1, name: 'Manual Override Campaign', metadata: { taxonomy_refresh_days: 0 }, ws_targets: { taxonomy_refresh_days: 7 } }];
      }
      if (/FROM keyword_folder_items kfi JOIN tracked_keywords tk/i.test(q)) {
        return [
          { id: 1, term: 'Fresh Term' },
          { id: 2, term: 'Missing Term' }
        ];
      }
      if (/FROM trends_cache/i.test(q) && /cache_kind\s*=\s*'interest_taxonomy'/i.test(q)) {
        return [{
          filter_key: 'fresh-term',
          updated_at: '2025-01-01T00:00:00Z', // 1+ year old, still permanently fresh for Manual (0)
          payload: { mapped: true, interest_id: '9001', search_volume: 10000 }
        }];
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
        return [{ folder_id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: {}, ws_targets: { taxonomy_refresh_days: 7 } }];
      }
      if (/FROM keyword_folder_items kfi JOIN tracked_keywords tk/i.test(q)) {
        return [
          { id: 101, term: 'Sheet Pan Dinner' },
          { id: 102, term: 'Nonexistent Obscure Term' },
          { id: 103, term: 'Server Glitch Term' }
        ];
      }
      if (/INSERT INTO trends_cache/i.test(q)) {
        assert.match(q, /INTERVAL '100 years'/i, 'interest_taxonomy writes must use 100-year retention');
        assert.match(q, /ON CONFLICT\s*\(cache_kind,\s*country,\s*filter_key\)\s*DO UPDATE/i, 'interest_taxonomy writes must upsert via ON CONFLICT DO UPDATE');
        assert.match(q, /trends_cache\.expires_at\s*>\s*NOW\(\)\s*\+\s*INTERVAL\s*'50 years'/i, 'interest_taxonomy upserts must preserve HOT-friendly expires_at');
        if (/jsonb_to_recordset/i.test(q)) {
          const rawBatch = vals[1]?.value ?? vals[1];
          const batchRows = typeof rawBatch === 'string' ? JSON.parse(rawBatch) : rawBatch;
          for (const row of (Array.isArray(batchRows) ? batchRows : [])) {
            cacheWrites.push({
              slug: row.filter_key ?? row.slug,
              payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload
            });
          }
        } else {
          const raw = vals[2]?.value ?? vals[2];
          cacheWrites.push({ slug: vals[1], payload: typeof raw === 'string' ? JSON.parse(raw) : raw });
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
        return [{ folder_id: 12, workspace_id: 1, name: 'RL Test', metadata: {}, ws_targets: { taxonomy_refresh_days: 7 } }];
      }
      if (/FROM keyword_folder_items kfi JOIN tracked_keywords tk/i.test(q)) {
        return Array.from({ length: 8 }, (_, i) => ({ id: i + 1, term: `Rate Limit Term ${i + 1}` }));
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

  it('bounds Stage-0 manifest output below 220 KB with DB fallback and scales TRIGGER_SOURCE=fanout dynamically up to 20 shards', () => {
    const small = encodeHarvestManifestBounded([{ slug: 'pasta-bake', term: 'Pasta Bake' }], { maxBytes: 4096 });
    assert.equal(small.dbFallback, false);
    assert.ok(small.manifestGzB64.length > 0 && small.bytes < 4096);

    const overflow = encodeHarvestManifestBounded(
      Array.from({ length: 60 }, (_, i) => ({ slug: `term-slug-${i}-${'x'.repeat(24)}`, term: `Term ${i}` })),
      { maxBytes: 64 }
    );
    assert.equal(overflow.dbFallback, true);
    assert.equal(overflow.manifestGzB64, '');
    assert.ok(overflow.bytes >= 64);

    assert.equal(computeDynamicShardPlan(150, { env: { TRIGGER_SOURCE: 'fanout' } }).shardCount, 20);
    assert.equal(computeDynamicShardPlan(1, { env: { TRIGGER_SOURCE: 'fanout' } }).shardCount, 1);
    assert.equal(computeDynamicShardPlan(150, { env: {} }).shardCount, 20);
  });
});

registerPhase4S2bTaxonomyFleetTests();
