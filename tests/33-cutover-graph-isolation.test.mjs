/**
 * tests/33-cutover-graph-isolation.test.mjs
 *
 * Pure behavioral cutover regression suite for Cluster A:
 * - P1-02: Sole-owner destructive pin lock cascade protection for queued/failed campaign_pin_graph_seeds
 * - P1-03: Zero-Oracle seed admission, atomic pre-flight on dispatch_now, workspace-scoped 14d reuse
 * - P1-05: Related-graph candidate trajectory anchor using COALESCE(last_crawled_at, created_at)
 * - P2-04: Visual Search candidate_graph_nodes gate strictly requires crawled/last_crawled_at
 * - P2-06: Snowball direct-mode ownership parity via assertPinVisibleWithAnchor
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { TEST_API_KEY, TEST_ENCRYPTION_KEY_HEX, createMockSql, makeTestApp, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { assertPinSoleOwnerForDestructiveOp } from '../src/modules/workspaces/pin-admission-sql.mjs';
import { addCampaignPinGraphSeeds } from '../src/modules/workspaces/pin-graph-seeds-service.mjs';
import { planSeedDedupAndReuse } from '../src/modules/related-pins/rule-evaluator.mjs';
import { evaluateSeedDedupBeforeCrawl } from '../scripts/lib/cluster-intel-campaign.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';
import { fetchVisualSearchLens } from '../src/modules/keywords/serp-visual-lens.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'WS1 Primary', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'WS2 Secondary', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

const WS_HEADERS = (wid) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

describe('33. Cutover P1-02 — Sole-Owner Destructive Lock Cascade Protection', () => {
  it('protects other workspace queued/failed campaign_pin_graph_seeds from ON DELETE CASCADE while keeping candidate_graph_nodes crawled-gated', async () => {
    let globalMasterDeleted = false;
    let ws1Unlinks = 0;
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
      if (/WITH caller_links AS/i.test(q)) return [{ owned: true, other_workspace_count: 1 }];
      if (/DELETE FROM universal_master_pins/i.test(q)) {
        globalMasterDeleted = true;
        return [];
      }
      if (/DELETE FROM /i.test(q)) {
        ws1Unlinks++;
        return [];
      }
      return [];
    });

    const guard = await assertPinSoleOwnerForDestructiveOp(sql, '900000000701', 1);
    assert.equal(guard.owned, true);
    assert.equal(guard.otherWorkspaceCount, 1);
    assert.equal(guard.isSoleOwner, false);

    const soleQuery = sql.calls.find((c) => /WITH caller_links AS/i.test(c.sql))?.sql || '';
    const callerBlock = soleQuery.slice(soleQuery.indexOf('caller_links AS'), soleQuery.indexOf('other_ws_links'));
    const otherBlock = soleQuery.slice(soleQuery.indexOf('other_ws_links'));

    assert.match(callerBlock, /FROM campaign_pin_graph_seeds cpgs[\s\S]*cpgs\.status = 'crawled'/i, 'Caller visibility must stay crawled-gated');
    assert.match(otherBlock, /FROM campaign_pin_graph_seeds cpgs WHERE cpgs\.seed_pin_id = \$\d+ AND cpgs\.workspace_id <> \$\d+\s+UNION/i, 'other_ws_links must protect queued/failed cpgs rows from ON DELETE CASCADE');
    assert.doesNotMatch(otherBlock, /FROM campaign_pin_graph_seeds cpgs WHERE cpgs\.seed_pin_id = \$\d+ AND cpgs\.workspace_id <> \$\d+ AND cpgs\.status = 'crawled'/i);
    assert.match(otherBlock, /JOIN campaign_pin_graph_seeds cpgs ON cpgs\.seed_pin_id = cgn\.seed_pin_id[\s\S]*cpgs\.status = 'crawled'/i, 'candidate_graph_nodes branch in other_ws_links must remain crawled-gated');

    const app = makeTestApp({ sql });
    try {
      const delRes = await app.inject({ method: 'DELETE', url: '/api/pins/900000000701', headers: WS_HEADERS(1) });
      assert.equal(delRes.statusCode, 200, delRes.body);
      assert.equal(globalMasterDeleted, false, 'DELETE /api/pins/:pin_id must NEVER cascade-wipe WS2 queued campaign_pin_graph_seeds');
      assert.ok(ws1Unlinks > 0, 'WS1 local unlink statements must still execute');
    } finally {
      await app.close();
    }
  });
});

describe('33. Cutover P1-03 — Zero-Oracle Seed Admission & Atomic dispatch_now Pre-Flight', () => {
  it('rejects unowned and mixed-ownership pin batches in addCampaignPinGraphSeeds with 404 before runInTx and admits owned batches', async () => {
    const ownedInWs2 = new Set(['900000000801', '900000000802']);
    let txStarted = 0;
    const writeOps = [];
    const sql = createMockSql((q, vals) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 20, workspace_id: 2, name: 'WS2 Camp', metadata: {} }];
      if (/WITH visible_links/i.test(q)) {
        const pid = String(vals.find((v) => /^\d{10,30}$/.test(String(v || ''))) || '');
        return [{ owned: ownedInWs2.has(pid), anchor_ts: ownedInWs2.has(pid) ? '2026-12-01T00:00:00.000Z' : null }];
      }
      if (/WITH visible_pins/i.test(q)) {
        const arr = vals.find((v) => Array.isArray(v)) || [];
        return arr.filter((id) => ownedInWs2.has(String(id))).map((id) => ({ pin_id: String(id) }));
      }
      if (/INSERT INTO (universal_master_pins|cluster_seeds|campaign_pin_graph_seeds)/i.test(q)) {
        writeOps.push(q);
        return [{ seed_pin_id: '900000000801', source_type: 'manual', status: 'queued' }, { seed_pin_id: '900000000802', source_type: 'manual', status: 'queued' }];
      }
      return [];
    });
    sql.begin = async (cb) => {
      txStarted++;
      return await cb(sql);
    };

    await assert.rejects(
      () => addCampaignPinGraphSeeds(sql, { folderId: 20, workspaceId: 2, pinIds: ['999999999901'] }),
      (err) => err?.status === 404 && err?.statusCode === 404
    );
    await assert.rejects(
      () => addCampaignPinGraphSeeds(sql, { folderId: 20, workspaceId: 2, pinIds: ['900000000801', '999999999901'] }),
      (err) => err?.status === 404 && err?.code === 'NOT_FOUND'
    );
    assert.equal(txStarted, 0, 'Rejected seed batches must NEVER open runInTx');
    assert.equal(writeOps.length, 0, 'Rejected seed batches must perform ZERO DB writes');

    const okRes = await addCampaignPinGraphSeeds(sql, { folderId: 20, workspaceId: 2, pinIds: ['900000000802', '900000000801'] });
    assert.equal(txStarted, 1);
    assert.equal(okRes.added, 2);
    assert.equal(writeOps.length, 3);
  });

  it('enforces 400/404/503/502 error propagation and zero orphaned queued rows on POST /api/folders/:id/pin-graph-seeds', async () => {
    const ownedInWs2 = new Set(['900000000811']);
    const writeOps = [];
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) return [{ id: 20, workspace_id: 2, name: 'WS2 Camp', metadata: {} }];
      if (/WITH visible_links/i.test(q)) {
        const pid = String(vals.find((v) => /^\d{10,30}$/.test(String(v || ''))) || '');
        return [{ owned: ownedInWs2.has(pid), anchor_ts: ownedInWs2.has(pid) ? '2026-12-01T00:00:00.000Z' : null }];
      }
      if (/WITH visible_pins/i.test(q)) {
        const arr = vals.find((v) => Array.isArray(v)) || [];
        return arr.filter((id) => ownedInWs2.has(String(id))).map((id) => ({ pin_id: String(id) }));
      }
      if (/SELECT pin_id, title[\s\S]*FROM universal_master_pins/i.test(q)) {
        return [{ pin_id: '900000000811', title: 'Owned Seed' }];
      }
      if (/INSERT INTO (universal_master_pins|cluster_seeds|campaign_pin_graph_seeds)|UPDATE campaign_pin_graph_seeds/i.test(q)) {
        writeOps.push(q);
        return [{ pin_id: '900000000811', seed_pin_id: '900000000811', source_type: 'manual', status: 'queued' }];
      }
      return [];
    });

    // 1. No GITHUB_TOKEN: validates 400 upfront, 404 unowned, and 503 pre-flight with ZERO queued row writes
    const noTokApp = makeTestApp({ sql, env: { GITHUB_TOKEN: '', GITHUB_PAT: '' } });
    let ghDials = 0;
    try {
      await withMockedGlobalFetch(async () => {
        ghDials++;
        return new Response(null, { status: 204 });
      }, async () => {
        for (const badPayload of [
          { pin_ids: [] },
          { pin_ids: ['not-numeric'] },
          { pin_ids: ['900000000811', 'bad'] },
          { pin_ids: [{ toString: 1 }] }
        ]) {
          const r400 = await noTokApp.inject({
            method: 'POST', url: '/api/folders/20/pin-graph-seeds',
            headers: WS_HEADERS(2), payload: JSON.stringify(badPayload)
          });
          assert.equal(r400.statusCode, 400, `Expected 400 for ${JSON.stringify(badPayload)}, got ${r400.statusCode}`);
        }

        const r404Queue = await noTokApp.inject({
          method: 'POST', url: '/api/folders/20/pin-graph-seeds',
          headers: WS_HEADERS(2), payload: JSON.stringify({ pin_ids: ['999999999901'] })
        });
        assert.equal(r404Queue.statusCode, 404);
        assert.equal(r404Queue.json().error, 'NOT_FOUND');

        const r404Dispatch = await noTokApp.inject({
          method: 'POST', url: '/api/folders/20/pin-graph-seeds',
          headers: WS_HEADERS(2), payload: JSON.stringify({ pin_ids: ['999999999901'], dispatch_now: true })
        });
        assert.equal(r404Dispatch.statusCode, 404, 'Unowned pin with dispatch_now: true must fail 404 before token pre-flight');

        const r503 = await noTokApp.inject({
          method: 'POST', url: '/api/folders/20/pin-graph-seeds',
          headers: WS_HEADERS(2), payload: JSON.stringify({ pin_ids: ['900000000811'], dispatch_now: true })
        });
        assert.equal(r503.statusCode, 503, `Expected 503 GITHUB_TOKEN_MISSING, got ${r503.statusCode}: ${r503.body}`);
        assert.equal(r503.json().success, false);
        assert.equal(r503.json().error, 'GITHUB_TOKEN_MISSING');
        assert.equal(writeOps.length, 0, 'Pre-flight 503 must NEVER leave orphaned queued campaign_pin_graph_seeds rows');
        assert.equal(ghDials, 0);
      });
    } finally {
      await noTokApp.close();
    }

    // 2. With GITHUB_TOKEN: GitHub 502 must NOT be swallowed into HTTP 200; GitHub 204 succeeds with dispatch payload
    const tokApp = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_test_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(async () => new Response('Bad Gateway', { status: 502 }), async () => {
        const r502 = await tokApp.inject({
          method: 'POST', url: '/api/folders/20/pin-graph-seeds',
          headers: WS_HEADERS(2), payload: JSON.stringify({ pin_ids: ['900000000811'], dispatch_now: true })
        });
        assert.equal(r502.statusCode, 502, `GitHub dispatch failure must propagate non-200 status, got ${r502.statusCode}`);
        assert.equal(r502.json().success, false);
        assert.equal(r502.json().error, 'DISPATCH_FAILED');
      });

      writeOps.length = 0;
      await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
        const r200 = await tokApp.inject({
          method: 'POST', url: '/api/folders/20/pin-graph-seeds',
          headers: WS_HEADERS(2), payload: JSON.stringify({ pin_ids: ['900000000811'], dispatch_now: true, depth: 2 })
        });
        assert.equal(r200.statusCode, 200, r200.body);
        const body = r200.json();
        assert.equal(body.success, true);
        assert.equal(body.added, 1);
        assert.equal(body.depth, 2);
        assert.equal(body.dispatch?.dispatched, true);
        assert.ok(writeOps.some((q) => /INSERT INTO campaign_pin_graph_seeds/i.test(q)));
      });
    } finally {
      await tokApp.close();
    }
  });
});

describe('33. Cutover P1-03 — Workspace-Scoped 14-Day Seed Reuse Isolation', () => {
  it('scopes planSeedDedupAndReuse seed_history strictly to active workspaceId and refuses cross-workspace reuse in evaluateSeedDedupBeforeCrawl', async () => {
    const crawledByWorkspace = new Map([[1, new Set(['900000000901'])]]);
    const statusUpdates = [];
    const sql = createMockSql((q, vals) => {
      if (/WITH seed_history AS/i.test(q)) {
        const wid = Number(vals[0]);
        const ids = Array.isArray(vals[1]) ? vals[1] : [];
        const wsSet = crawledByWorkspace.get(wid) || new Set();
        return ids.filter((id) => wsSet.has(id)).map((id) => ({ pin_id: id, last_crawled_at: '2026-12-06T00:00:00.000Z' }));
      }
      if (/FROM candidate_graph_nodes cgn/i.test(q)) {
        return [{ seed_pin_id: '900000000901', candidate_pin_id: '900000000999', saves: 400, repins: 250, pin_created_at: new Date().toISOString(), domain: 'blog.example', is_linkless: false }];
      }
      if (/UPDATE campaign_pin_graph_seeds|INSERT INTO campaign_pin_graph_seeds/i.test(q)) {
        statusUpdates.push({ q, vals });
        return [{ pin_id: '900000000901' }];
      }
      return [];
    });

    // WS2 has NOT crawled 900000000901 (only WS1 has) -> MUST NOT reuse WS1's 14d cache
    const ws2Plan = await planSeedDedupAndReuse(sql, {
      workspaceId: 2,
      folderId: 20,
      seedPins: ['900000000901'],
      rules: { auto_trigger_enabled: true, min_saves: 100 },
      linkReusedToCampaign: true
    });
    assert.deepEqual(ws2Plan.fresh_seeds_to_reuse, []);
    assert.deepEqual(ws2Plan.seeds_to_crawl.map((s) => s.pin_id), ['900000000901']);
    assert.equal(ws2Plan.reused_edges_count, 0);
    assert.equal(ws2Plan.linked_campaign_count, 0);

    const histSql = sql.calls.find((c) => /WITH seed_history AS/i.test(c.sql))?.sql || '';
    assert.match(histSql, /FROM campaign_pin_graph_seeds cpgs[\s\S]*cpgs\.workspace_id = \$\d+[\s\S]*cpgs\.status = 'crawled'/i);
    assert.match(histSql, /FROM competitor_seed_pins csp[\s\S]*csp\.workspace_id = \$\d+/i);
    assert.doesNotMatch(histSql, /FROM cluster_seeds cs\b/i, 'seed_history must NEVER read unscoped global cluster_seeds');

    // Explicit null workspaceId fails closed with zero DB queries
    const callCountBeforeNull = sql.calls.length;
    const nullPlan = await planSeedDedupAndReuse(sql, { workspaceId: null, seedPins: ['900000000901'] });
    assert.equal(sql.calls.length, callCountBeforeNull);
    assert.deepEqual(nullPlan.fresh_seeds_to_reuse, []);
    assert.equal(nullPlan.seeds_to_crawl.length, 1);

    // evaluateSeedDedupBeforeCrawl: WS1 link reuses WS1 crawl, WS2 link MUST still crawl, and missing link.workspace_id never borrows WS1's seed.workspace_id
    statusUpdates.length = 0;
    const dedupOutcome = await evaluateSeedDedupBeforeCrawl(sql, {
      pin_id: '900000000901',
      workspace_id: 1,
      campaign_links: [
        { folder_id: 10, workspace_id: 1, pin_id: '900000000901', pin_graph_rules: { auto_trigger_enabled: false } },
        { folder_id: 20, workspace_id: 2, pin_id: '900000000901', pin_graph_rules: { auto_trigger_enabled: false } },
        { folder_id: 30, pin_id: '900000000901', pin_graph_rules: { auto_trigger_enabled: false } }
      ]
    });
    assert.equal(dedupOutcome.skipHttpCrawl, false);
    assert.equal(dedupOutcome.reusedLinksCount, 1);
    assert.deepEqual(dedupOutcome.linksNeedingCrawl.map((l) => l.folder_id), [20, 30]);
    assert.equal(statusUpdates.length, 1, 'Only WS1 reused link may be marked crawled via dedup');
    assert.match(statusUpdates[0].q, /THEN NOW\(\) ELSE/i);

    // WS1 auto-trigger reuse stamps last_crawled_at = NOW() scoped to workspace_id
    statusUpdates.length = 0;
    const ws1Plan = await planSeedDedupAndReuse(sql, {
      workspaceId: 1,
      folderId: 10,
      seedPins: ['900000000901'],
      rules: { auto_trigger_enabled: true, min_saves: 100 },
      linkReusedToCampaign: true
    });
    assert.deepEqual(ws1Plan.fresh_seeds_to_reuse.map((s) => s.pin_id), ['900000000901']);
    const cpgsUpsert = statusUpdates.find((u) => /INSERT INTO campaign_pin_graph_seeds/i.test(u.q));
    assert.ok(cpgsUpsert);
    assert.match(cpgsUpsert.q, /last_crawled_at = NOW\(\)[\s\S]*WHERE campaign_pin_graph_seeds\.workspace_id = \$\d+/i);
  });
});

describe('33. Cutover P1-05 & P2-04 — Related-Graph Trajectory Anchor & Visual Lens Gate', () => {
  it('P1-05: anchors dossier-related ws_pdm velocity on GREATEST(created_at, COALESCE(last_crawled_at, created_at))', async () => {
    const queries = [];
    const sql = createMockSql((q) => {
      queries.push(q);
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-05T00:00:00.000Z' }];
      if (/WITH ws_seeds AS/i.test(q)) {
        return [{
          seed_count: 1,
          has_crawled: true,
          ws_last_crawled_at: '2026-12-05T12:00:00.000Z',
          seed_status: 'crawled',
          total_related_pins: 1,
          nodes_json: [{
            seed_pin_id: '900000000920',
            candidate_pin_id: '900000000921',
            title: 'Delayed Crawl Candidate',
            save_count: 500,
            repin_count: 80,
            daily_save_velocity: null,
            extracted_at: '2026-12-01T12:00:00.000Z'
          }],
          reverse_edges_json: [],
          arbitrage_json: null
        }];
      }
      return [];
    });

    const rel = await loadPinRelatedPinsContext(sql, '900000000920', { workspaceId: 2 });
    assert.equal(rel.nodes.length, 1);
    assert.equal(rel.nodes[0].daily_save_velocity, null, 'Day-1 delayed/reused crawl candidate must return null velocity');

    const cteSql = queries.find((q) => /WITH ws_seeds AS/i.test(q)) || '';
    assert.match(cteSql, /GREATEST\(created_at,\s*COALESCE\(last_crawled_at,\s*created_at\)\)[\s\S]*AS ws_anchor_ts/i);
    assert.match(cteSql, /GREATEST\(\s*COALESCE\(ss\.ws_anchor_ts,\s*cgn\.extracted_at,\s*NOW\(\)\),\s*COALESCE\(cgn\.extracted_at,\s*ss\.ws_anchor_ts,\s*NOW\(\)\)\s*\)/i);
    assert.doesNotMatch(cteSql, /ss\.min_created_at/i);

    const app = makeTestApp({ sql });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/pins/900000000920/related-pins', headers: WS_HEADERS(2) });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().nodes[0].daily_save_velocity, null);
    } finally {
      await app.close();
    }
  });

  it('P2-04: removes cgn.extracted_at >= cpgs.created_at bypass from Visual Search candidate_graph_nodes gate', async () => {
    const cgnQueries = [];
    const sql = createMockSql((q) => {
      if (/FROM candidate_graph_nodes cgn/i.test(q)) {
        cgnQueries.push(q);
        return /COUNT\(\*\)/i.test(q) ? [{ total: 0 }] : [];
      }
      if (/FROM universal_master_pins/i.test(q)) {
        return [{ pin_id: '900000000930', title: 'Queued WS2 Pin', image_url: 'https://i.pinimg.com/ok.jpg', domain: 'shop.example', save_count: 100 }];
      }
      return [];
    });

    const lens = await withMockedGlobalFetch(
      async () => new Response(JSON.stringify({ resource_response: { data: [] } }), { status: 200, headers: { 'content-type': 'application/json' } }),
      () => fetchVisualSearchLens(sql, '900000000930', null, null, { workspaceId: 2 })
    );

    assert.equal(lens.success, true);
    assert.equal(lens.related_graph_count, 0);
    assert.deepEqual(lens.matches, []);
    assert.ok(cgnQueries.length >= 2, 'Visual lens Stage 2 must query candidate_graph_nodes rows and count');
    for (const q of cgnQueries) {
      assert.match(q, /FROM campaign_pin_graph_seeds cpgs[\s\S]*cpgs\.workspace_id = \$\d+[\s\S]*\(cpgs\.status = 'crawled' OR cpgs\.last_crawled_at IS NOT NULL\)/i);
      assert.doesNotMatch(q, /cgn\.extracted_at\s*>=\s*cpgs\.created_at/i, 'Queued cpgs rows must never bypass crawled gate via cgn.extracted_at >= cpgs.created_at');
    }
  });
});

describe('33. Cutover P2-06 — Snowball Direct-Mode Ownership Parity', () => {
  it('enforces assertPinVisibleWithAnchor on POST /api/newborn/snowball execution_mode: direct (404 unowned, 400 malformed, 202 owned)', async () => {
    const ownedInWs2 = new Set(['900000000951']);
    const runInserts = [];
    let outboundCalls = 0;
    const testCookieEnv = { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX };
    const ws2CookieEnc = encryptSecret('_pinterest_sess=ws2_direct_test; _auth=1', {
      aad: buildWorkspaceCookieAad(2),
      env: testCookieEnv
    });

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM workspace_settings/i.test(q)) {
        return [{ workspace_id: 2, execution_mode: 'direct', pinterest_cookie_enc: ws2CookieEnc, cookie_health: 'valid', newborn_settings: {}, pin_graph_rules: {} }];
      }
      if (/WITH visible_links/i.test(q)) {
        const pid = String(vals.find((v) => /^\d{10,30}$/.test(String(v || ''))) || '');
        return [{ owned: ownedInWs2.has(pid), anchor_ts: ownedInWs2.has(pid) ? '2026-12-01T00:00:00.000Z' : null }];
      }
      if (/INSERT INTO newborn_runs/i.test(q)) {
        runInserts.push(vals);
        return [{ id: 777, workspace_id: 2, run_type: 'snowball', status: 'queued', execution_mode: 'direct' }];
      }
      return [];
    });

    const app = makeTestApp({
      sql,
      env: {
        ...testCookieEnv,
        NEWBORN_FETCH_IMPL: async () => {
          outboundCalls++;
          return new Response(JSON.stringify({ resource_response: { data: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
      }
    });
    try {
      // 1. Unowned pin in direct mode -> 404 NOT_FOUND, 0 newborn_runs inserts, 0 outbound calls
      const rUnowned = await app.inject({
        method: 'POST', url: '/api/newborn/snowball',
        headers: WS_HEADERS(2),
        payload: JSON.stringify({ execution_mode: 'direct', seed_pin_ids: ['999999999901'] })
      });
      assert.equal(rUnowned.statusCode, 404, rUnowned.body);
      assert.equal(rUnowned.json().error, 'NOT_FOUND');

      // 2. Mixed batch (1 owned + 1 unowned) in direct mode -> 404 NOT_FOUND
      const rMixed = await app.inject({
        method: 'POST', url: '/api/newborn/snowball',
        headers: WS_HEADERS(2),
        payload: JSON.stringify({ execution_mode: 'direct', seed_pin_ids: ['900000000951', '999999999901'] })
      });
      assert.equal(rMixed.statusCode, 404, rMixed.body);
      assert.equal(rMixed.json().error, 'NOT_FOUND');

      // 3. Malformed pin ID in direct mode -> 400 BAD_REQUEST
      const rBad = await app.inject({
        method: 'POST', url: '/api/newborn/snowball',
        headers: WS_HEADERS(2),
        payload: JSON.stringify({ execution_mode: 'direct', seed_pin_ids: ['bad-pin-id'] })
      });
      assert.equal(rBad.statusCode, 400, rBad.body);
      assert.equal(rBad.json().error, 'BAD_REQUEST');

      assert.equal(runInserts.length, 0, 'Rejected direct snowball requests must NEVER enqueue newborn_runs');
      assert.equal(outboundCalls, 0, 'Rejected direct snowball requests must make ZERO outbound HTTP calls');

      // 4. Owned pin in direct mode -> passes assertPinVisibleWithAnchor and returns 202
      const rOwned = await app.inject({
        method: 'POST', url: '/api/newborn/snowball',
        headers: WS_HEADERS(2),
        payload: JSON.stringify({ execution_mode: 'direct', seed_pin_ids: ['900000000951'] })
      });
      assert.equal(rOwned.statusCode, 202, rOwned.body);
      assert.equal(rOwned.json().success, true);
      assert.equal(runInserts.length, 1);
    } finally {
      await app.close();
    }
  });
});
