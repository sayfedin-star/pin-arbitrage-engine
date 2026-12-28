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

import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { assertPinSoleOwnerForDestructiveOp } from '../src/modules/workspaces/pin-admission-sql.mjs';
import { launchManualRelatedSeedDeep } from '../src/modules/related-pins/seed-deep-dispatch.mjs';
import { planSeedDedupAndReuse } from '../src/modules/related-pins/rule-evaluator.mjs';
import { evaluateSeedDedupBeforeCrawl } from '../scripts/lib/cluster-intel-campaign.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'WS1 Primary', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'WS2 Secondary', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

const WS_HEADERS = (wid) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });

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

    const app = await createPooledTestApp({ sql });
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

describe('33. Cutover P1-03 — Zero-Oracle Seed Admission & Atomic Extract Pre-Flight', () => {
  it('rejects unowned/mixed standalone batches & foreign folders with 404 before runInTx while admitting owned-folder Option B external seeds', async () => {
    const ownedInWs2 = new Set(['900000000801', '900000000802']);
    let txStarted = 0;
    const writeOps = [];
    const sql = createMockSql((q, vals) => {
      if (/FROM keyword_folders/i.test(q)) return vals.some((v) => Number(v) === 20) ? [{ id: 20, workspace_id: 2, name: 'WS2 Camp', metadata: {} }] : [];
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
        const arr = vals.find((v) => Array.isArray(v)) || [];
        return arr.map((id) => ({ pin_id: String(id), seed_pin_id: String(id) }));
      }
      return [];
    });
    sql.begin = async (cb) => {
      txStarted++;
      return await cb(sql);
    };
    const ghEnv = { GITHUB_TOKEN: 'ghp_test_token_123456', GITHUB_REPOSITORY: 'owner/repo' };

    // Standalone (folderId: null) strictly rejects unowned and mixed batches with 404 before runInTx
    await assert.rejects(
      () => launchManualRelatedSeedDeep(sql, { folderId: null, workspaceId: 2, pinIds: ['999999999901'], env: ghEnv }),
      (err) => err?.status === 404 && err?.statusCode === 404
    );
    await assert.rejects(
      () => launchManualRelatedSeedDeep(sql, { folderId: null, workspaceId: 2, pinIds: ['900000000801', '999999999901'], env: ghEnv }),
      (err) => err?.status === 404 && err?.code === 'NOT_FOUND'
    );
    // Foreign folder_id strictly rejects with 404 before runInTx
    await assert.rejects(
      () => launchManualRelatedSeedDeep(sql, { folderId: 999, workspaceId: 2, pinIds: ['999999999901'], env: ghEnv }),
      (err) => err?.status === 404
    );
    assert.equal(txStarted, 0, 'Rejected seed batches must NEVER open runInTx');
    assert.equal(writeOps.length, 0, 'Rejected seed batches must perform ZERO DB writes');

    const okRes = await withMockedGlobalFetch(
      async () => new Response(null, { status: 204 }),
      () => launchManualRelatedSeedDeep(sql, { folderId: 20, workspaceId: 2, pinIds: ['900000000802', '900000000801'], env: ghEnv })
    );
    assert.equal(txStarted, 1);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.seed_count, 2);
    assert.equal(writeOps.length, 3);

    // Owned folder_id admits external numeric Pin IDs under Option B (UMP ON CONFLICT DO NOTHING + Zero-IDOR)
    const extRes = await withMockedGlobalFetch(
      async () => new Response(null, { status: 204 }),
      () => launchManualRelatedSeedDeep(sql, { folderId: 20, workspaceId: 2, pinIds: ['999999999901'], env: ghEnv })
    );
    assert.equal(txStarted, 2);
    assert.equal(extRes.ok, true);
    assert.equal(extRes.seed_count, 1);
  });

  it('enforces 405 on retired POST /api/folders/:id/pin-graph-seeds and 400/404/503/502/202 on canonical POST /api/related-pins/extract', async () => {
    const ownedInWs2 = new Set(['900000000811']);
    const writeOps = [];
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) return vals.some((v) => Number(v) === 20) ? [{ id: 20, workspace_id: 2, name: 'WS2 Camp', metadata: {} }] : [];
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
        const arr = vals.find((v) => Array.isArray(v)) || ['900000000811'];
        return arr.map((id) => ({ pin_id: String(id), seed_pin_id: String(id), source_type: 'manual', status: 'queued' }));
      }
      return [];
    });

    // 1. No GITHUB_TOKEN: retired route returns 405; canonical route validates 400 upfront, 404 standalone/foreign-folder, and 503 pre-flight with ZERO queued row writes
    const noTokApp = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: '', GITHUB_PAT: '' } });
    let ghDials = 0;
    try {
      await withMockedGlobalFetch(async () => {
        ghDials++;
        return new Response(null, { status: 204 });
      }, async () => {
        const r405 = await noTokApp.inject({ method: 'POST', url: '/api/folders/20/pin-graph-seeds', headers: WS_HEADERS(2), payload: JSON.stringify({ pin_ids: ['900000000811'] }) });
        assert.equal(r405.statusCode, 405, 'Retired POST /api/folders/:id/pin-graph-seeds must return 405');

        for (const badPayload of [{ folder_id: 20, pin_ids: [] }, { folder_id: 20, pin_ids: ['not-numeric'] }, { folder_id: 20, pin_ids: ['900000000811', 'bad'] }, { folder_id: 20, pin_ids: [{ toString: 1 }] }]) {
          const r400 = await noTokApp.inject({ method: 'POST', url: '/api/related-pins/extract', headers: WS_HEADERS(2), payload: JSON.stringify(badPayload) });
          assert.equal(r400.statusCode, 400, `Expected 400 for ${JSON.stringify(badPayload)}, got ${r400.statusCode}`);
        }

        const r404Standalone = await noTokApp.inject({ method: 'POST', url: '/api/related-pins/extract', headers: WS_HEADERS(2), payload: JSON.stringify({ pin_ids: ['999999999901'] }) });
        assert.equal(r404Standalone.statusCode, 404, 'Standalone unowned pin (folder_id: null) must fail 404 before token pre-flight');
        assert.equal(r404Standalone.json().error, 'NOT_FOUND');

        const r404ForeignFolder = await noTokApp.inject({ method: 'POST', url: '/api/related-pins/extract', headers: WS_HEADERS(2), payload: JSON.stringify({ folder_id: 999, pin_ids: ['999999999901'] }) });
        assert.equal(r404ForeignFolder.statusCode, 404, 'Foreign folder_id must fail 404 before token pre-flight');
        assert.equal(r404ForeignFolder.json().error, 'NOT_FOUND');

        const r503ExtOwned = await noTokApp.inject({ method: 'POST', url: '/api/related-pins/extract', headers: WS_HEADERS(2), payload: JSON.stringify({ folder_id: 20, pin_ids: ['999999999901'] }) });
        assert.equal(r503ExtOwned.statusCode, 503, 'Owned folder external pin passes Option B admission and hits 503 GITHUB_TOKEN_MISSING');

        const r503 = await noTokApp.inject({ method: 'POST', url: '/api/related-pins/extract', headers: WS_HEADERS(2), payload: JSON.stringify({ folder_id: 20, pin_ids: ['900000000811'] }) });
        assert.equal(r503.statusCode, 503, `Expected 503 GITHUB_TOKEN_MISSING, got ${r503.statusCode}: ${r503.body}`);
        assert.deepEqual([r503.json().success, r503.json().error, writeOps.length, ghDials], [false, 'GITHUB_TOKEN_MISSING', 0, 0]);
      });
    } finally {
      await noTokApp.close();
    }

    // 2. With GITHUB_TOKEN: GitHub 502 propagates non-200 status + rollback; GitHub 204 returns HTTP 202 for owned & Option B external folder seeds
    const tokApp = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_test_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(async () => new Response('Bad Gateway', { status: 502 }), async () => {
        const r502 = await tokApp.inject({
          method: 'POST', url: '/api/related-pins/extract',
          headers: WS_HEADERS(2), payload: JSON.stringify({ folder_id: 20, pin_ids: ['900000000811'] })
        });
        assert.equal(r502.statusCode, 502, `GitHub dispatch failure must propagate non-200 status, got ${r502.statusCode}`);
        assert.equal(r502.json().success, false);
        assert.equal(r502.json().error, 'DISPATCH_FAILED');
      });

      writeOps.length = 0;
      await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
        const r202 = await tokApp.inject({
          method: 'POST', url: '/api/related-pins/extract',
          headers: WS_HEADERS(2), payload: JSON.stringify({ folder_id: 20, pin_ids: ['900000000811'], max_pages: 15 })
        });
        assert.equal(r202.statusCode, 202, r202.body);
        const body = r202.json();
        assert.equal(body.success, true);
        assert.equal(body.dispatched, true);
        assert.equal(body.seed_count, 1);
        assert.equal(body.max_pages, 15);
        assert.ok(writeOps.some((q) => /INSERT INTO campaign_pin_graph_seeds/i.test(q)));

        const r202Ext = await tokApp.inject({
          method: 'POST', url: '/api/related-pins/extract',
          headers: WS_HEADERS(2), payload: JSON.stringify({ folder_id: 20, pin_ids: ['999999999901'] })
        });
        assert.equal(r202Ext.statusCode, 202, r202Ext.body);
        assert.equal(r202Ext.json().seed_count, 1);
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
      rules: { min_saves: 100 },
      linkReusedToCampaign: true
    });
    assert.deepEqual(ws2Plan.fresh_seeds_to_reuse, []);
    assert.deepEqual(ws2Plan.seeds_to_crawl.map((s) => s.pin_id), ['900000000901']);
    assert.equal(ws2Plan.reused_edges_count, 0);
    assert.equal(ws2Plan.linked_campaign_count, 0);

    const histSql = sql.calls.find((c) => /WITH seed_history AS/i.test(c.sql))?.sql || '';
    assert.match(histSql, /FROM campaign_pin_graph_seeds cpgs[\s\S]*cpgs\.workspace_id = \$\d+[\s\S]*cpgs\.status = 'crawled'/i);
    assert.match(histSql, /FROM workspace_creator_tracked_pins wctp_d[\s\S]*wctp_d\.workspace_id = \$\d+/i);
    assert.doesNotMatch(histSql, /competitor_seed_pins/i, 'seed_history must emit 0 retired competitor_seed_pins SQL');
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
        { folder_id: 10, workspace_id: 1, pin_id: '900000000901', pin_graph_rules: { min_saves: 100 } },
        { folder_id: 20, workspace_id: 2, pin_id: '900000000901', pin_graph_rules: { min_saves: 100 } },
        { folder_id: 30, pin_id: '900000000901', pin_graph_rules: { min_saves: 100 } }
      ]
    });
    assert.equal(dedupOutcome.skipHttpCrawl, false);
    assert.equal(dedupOutcome.reusedLinksCount, 1);
    assert.deepEqual(dedupOutcome.linksNeedingCrawl.map((l) => l.folder_id), [20, 30]);
    assert.equal(statusUpdates.length, 1, 'Only WS1 reused link may be marked crawled via dedup');
    assert.match(statusUpdates[0].q, /INSERT INTO campaign_pin_graph_seeds[\s\S]*last_crawled_at = NOW\(\)[\s\S]*WHERE campaign_pin_graph_seeds\.workspace_id = \$\d+/i);

    // WS1 auto-trigger reuse stamps last_crawled_at = NOW() scoped to workspace_id
    statusUpdates.length = 0;
    const ws1Plan = await planSeedDedupAndReuse(sql, {
      workspaceId: 1,
      folderId: 10,
      seedPins: ['900000000901'],
      rules: { min_saves: 100 },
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
    assert.match(cteSql, /ws_rel_anchors AS/i, 'dossier-related must anchor via Wave-1 buildWorkspacePinAdmissionAnchorsCteSql');
    assert.match(cteSql, /GREATEST\(cpgs_va\.created_at,\s*COALESCE\(cpgs_va\.last_crawled_at,\s*cpgs_va\.created_at\)\)/i);
    assert.match(cteSql, /ws_vel\.daily_save_velocity/i);
    assert.doesNotMatch(cteSql, /ss\.min_created_at/i);

    const app = await createPooledTestApp({ sql });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/pins/900000000920/related-pins', headers: WS_HEADERS(2) });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().nodes[0].daily_save_velocity, null);
    } finally {
      await app.close();
    }
  });

  it('P2-04: retired GET /api/keywords/visual-search returns 404 and ?preview=true on GET /related-pins performs 0 VPS egress fetches', async () => {
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-05T00:00:00.000Z' }];
      return [];
    });

    const app = await createPooledTestApp({ sql });
    let outboundCalls = 0;
    try {
      await withMockedGlobalFetch(async () => {
        outboundCalls++;
        return new Response('{}', { status: 200 });
      }, async () => {
        const res = await app.inject({ method: 'GET', url: '/api/keywords/visual-search?pin_id=900000000930', headers: WS_HEADERS(2) });
        assert.equal(res.statusCode, 404);
        const relPrev = await app.inject({ method: 'GET', url: '/api/pins/900000000930/related-pins?preview=true', headers: WS_HEADERS(2) });
        assert.equal(relPrev.statusCode, 200);
        assert.equal(relPrev.json().live_preview, undefined);
      });
      assert.equal(outboundCalls, 0, 'Zero-VPS-Egress related-pins GET must perform 0 outbound HTTP calls');
    } finally {
      await app.close();
    }
  });
});

describe('33. Cutover P2-06 — Retired POST /api/newborn/snowball Endpoint Closure', () => {
  it('returns 404 NOT_FOUND on retired POST /api/newborn/snowball with 0 DB inserts and 0 outbound HTTP calls', async () => {
    const runInserts = [];
    let outboundCalls = 0;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/INSERT INTO newborn_runs/i.test(q)) {
        runInserts.push(vals);
        return [{ id: 777 }];
      }
      return [];
    });

    const app = await createPooledTestApp({
      sql,
      env: {
        NEWBORN_FETCH_IMPL: async () => {
          outboundCalls++;
          return new Response('{}', { status: 200 });
        }
      }
    });
    try {
      for (const payload of [
        { execution_mode: 'direct', seed_pin_ids: ['999999999901'] },
        { execution_mode: 'direct', seed_pin_ids: ['900000000951', '999999999901'] },
        { execution_mode: 'direct', seed_pin_ids: ['bad-pin-id'] },
        { execution_mode: 'direct', seed_pin_ids: ['900000000951'] }
      ]) {
        const res = await app.inject({ method: 'POST', url: '/api/newborn/snowball', headers: WS_HEADERS(2), payload: JSON.stringify(payload) });
        assert.deepEqual([res.statusCode, res.json().error], [404, 'NOT_FOUND']);
      }
      assert.equal(runInserts.length, 0, 'Retired /api/newborn/snowball must NEVER enqueue newborn_runs');
      assert.equal(outboundCalls, 0, 'Retired /api/newborn/snowball must make ZERO outbound HTTP calls');
    } finally {
      await app.close();
    }
  });
});
