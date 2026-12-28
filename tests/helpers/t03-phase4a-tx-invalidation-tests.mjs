/**
 * tests/helpers/t03-phase4a-tx-invalidation-tests.mjs
 *
 * Suite 03: createWorkspace & launchManualRelatedSeedDeep runInTx wrapping and scoped cache invalidation tests.
 */

import assert from 'node:assert/strict';
import {
  DEFAULT_WORKSPACE_SETTINGS,
  createWorkspace
} from '../../src/modules/workspaces/context.mjs';
import { addCampaignTrackedPins } from '../../src/modules/keywords/campaign-tracking-service.mjs';
import { launchManualRelatedSeedDeep } from '../../src/modules/related-pins/seed-deep-dispatch.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  withMockedGlobalFetch
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export async function runWorkspaceTxAndCacheInvalidationTests() {
  // 1. createWorkspace runs INSERT INTO workspaces + INSERT INTO workspace_settings inside sql.begin
  let beganWorkspaceTx = false;
  const txQueries = [];
  const wsTxSql = createMockSql((q) => {
    if (q.includes('INSERT INTO workspaces')) {
      return [{ id: 9, name: 'Tx Studio', slug: 'tx-studio-abcd', icon: 'flame', is_default: false }];
    }
    return [];
  });
  wsTxSql.begin = async (cb) => {
    beganWorkspaceTx = true;
    const tx = async (strings, ...vals) => {
      const q = strings.join('?').replace(/\s+/g, ' ').trim();
      txQueries.push(q);
      return wsTxSql(strings, ...vals);
    };
    tx.json = wsTxSql.json;
    return await cb(tx);
  };
  const newWs = await createWorkspace(wsTxSql, { name: 'Tx Studio', icon: 'flame' });
  assert.equal(beganWorkspaceTx, true, 'createWorkspace must execute inside runInTx/sql.begin');
  assert.equal(newWs.id, 9);
  assert.ok(txQueries.some((q) => q.includes('INSERT INTO workspaces')));
  assert.ok(txQueries.some((q) => q.includes('INSERT INTO workspace_settings')));

  // 2. launchManualRelatedSeedDeep enforces 10..30 digits (400 on invalid), sorts ascending, pre-leases cluster_seeds, and inserts UMP + campaign_pin_graph_seeds in runInTx
  let beganSeedTx = false;
  const seedOps = [];
  const seedSql = createMockSql((q) => {
    if (q.includes('FROM keyword_folders')) {
      return [{ id: 7, name: 'Seeds', workspace_id: 1, serp_top_n: null }];
    }
    if (q.includes('WITH visible_links')) {
      return [{ owned: true, anchor_ts: '2026-12-01T00:00:00Z' }];
    }
    if (q.includes('WITH visible_pins')) {
      return [{ pin_id: '1000000001' }, { pin_id: '2000000002' }];
    }
    return [];
  });
  seedSql.begin = async (cb) => {
    beganSeedTx = true;
    const tx = async (strings, ...vals) => {
      const q = strings.join('?').replace(/\s+/g, ' ').trim();
      seedOps.push({ q, vals });
      if (q.includes('INSERT INTO cluster_seeds')) {
        return [{ pin_id: '1000000001' }, { pin_id: '2000000002' }];
      }
      return [];
    };
    return await cb(tx);
  };
  await assert.rejects(
    () => launchManualRelatedSeedDeep(seedSql, {
      folderId: 7,
      workspaceId: 1,
      pinIds: ['2000000002', '123456789'],
      env: { GITHUB_TOKEN: 'ghp_tx_tok', GITHUB_REPOSITORY: 'owner/repo' }
    }),
    (err) => err?.status === 400
  );
  const seedRes = await withMockedGlobalFetch(
    async () => new Response(null, { status: 204 }),
    () => launchManualRelatedSeedDeep(seedSql, {
      folderId: 7,
      workspaceId: 1,
      pinIds: ['2000000002', '1000000001'],
      env: { GITHUB_TOKEN: 'ghp_tx_tok', GITHUB_REPOSITORY: 'owner/repo' }
    })
  );
  assert.equal(beganSeedTx, true, 'launchManualRelatedSeedDeep must execute inside runInTx');
  assert.equal(seedRes.ok, true);
  assert.deepEqual(seedRes.seed_pin_ids, ['1000000001', '2000000002']);
  assert.ok(seedOps.some((op) => op.q.includes('INSERT INTO cluster_seeds')), 'cluster_seeds pre-lease must execute in tx');
  assert.ok(seedOps.some((op) => op.q.includes('INSERT INTO universal_master_pins')), 'UMP stub pre-insert must execute in tx');
  assert.ok(seedOps.some((op) => op.q.includes('INSERT INTO campaign_pin_graph_seeds')), 'campaign_pin_graph_seeds insert must execute in tx');

  // 2B. P1-4 + Phase A Zero-Oracle: addCampaignTrackedPins validates workspace visibility before runInTx and inserts campaign_tracked_pins
  let beganTrackTx = false;
  const trackOps = [];
  const trackSql = createMockSql((q) => {
    if (q.includes('FROM keyword_folders')) {
      return [{ id: 8, name: 'External Pins', workspace_id: 1, serp_top_n: null }];
    }
    if (q.includes('WITH visible_links')) {
      return [{ owned: true, anchor_ts: '2026-12-01T00:00:00Z' }];
    }
    if (q.includes('WITH visible_pins')) {
      return [{ pin_id: '1000000001' }, { pin_id: '3000000003' }];
    }
    return [];
  });
  trackSql.begin = async (cb) => {
    beganTrackTx = true;
    const tx = async (strings, ...vals) => {
      const q = strings.join('?').replace(/\s+/g, ' ').trim();
      trackOps.push({ q, vals });
      if (q.includes('INSERT INTO campaign_tracked_pins')) {
        return [{ pin_id: '1000000001' }, { pin_id: '3000000003' }];
      }
      return [];
    };
    return await cb(tx);
  };
  const extTrackRes = await addCampaignTrackedPins(trackSql, {
    folderId: 8,
    workspaceId: 1,
    pinIds: ['3000000003', '1000000001'],
    sourceType: 'related',
    sourceRef: 'watchlist'
  });
  assert.equal(beganTrackTx, true, 'addCampaignTrackedPins must execute inside canonical runInTx');
  assert.equal(extTrackRes.added, 2);
  const umpStubIdx = trackOps.findIndex((o) => o.q.includes('INSERT INTO universal_master_pins'));
  const ctpInsertIdx = trackOps.findIndex((o) => o.q.includes('INSERT INTO campaign_tracked_pins'));
  assert.ok(umpStubIdx >= 0 && ctpInsertIdx > umpStubIdx, 'UMP stub pre-insert must run before campaign_tracked_pins insert');
  assert.equal(trackOps[umpStubIdx].vals[0], 'related');
  assert.deepEqual(trackOps[umpStubIdx].vals[1], ['1000000001', '3000000003']);

  // Verify search source maps stubPillar to 'keyword'
  trackOps.length = 0;
  await addCampaignTrackedPins(trackSql, {
    folderId: 8,
    workspaceId: 1,
    pinIds: ['2000000002'],
    sourceType: 'search',
    sourceRef: 'manual'
  });
  const searchStubOp = trackOps.find((o) => o.q.includes('INSERT INTO universal_master_pins'));
  assert.ok(searchStubOp);
  assert.equal(searchStubOp.vals[0], 'keyword');
  assert.deepEqual(searchStubOp.vals[1], ['2000000002']);

  // 3. updateWorkspaceSettings validates canonical fields strictly and rejects retired micro-knobs / execution_mode
  let capturedMaxAge = null;
  let capturedCadenceDays = null;
  const settingsSql = createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) {
      return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }];
    }
    if (q.includes('INSERT INTO workspace_settings')) {
      capturedMaxAge = Number(vals[1]);
      capturedCadenceDays = Number(vals[6]);
      return [{
        workspace_id: 1,
        max_pin_age_days: capturedMaxAge,
        min_repin_count: 1500,
        default_serp_top_n: 20,
        default_newborn_cadence_days: capturedCadenceDays,
        taxonomy_refresh_days: Number(vals[7]),
        taxonomy_scope_include_related: Boolean(vals[8]),
        watchlist_daily_metrics_enabled: Boolean(vals[9]),
        watchlist_full_sweep_enabled: Boolean(vals[10]),
        watchlist_sweep_interval_days: 7,
        pin_graph_rules: DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules,
        updated_at: '2026-12-02T00:00:00.000Z'
      }];
    }
    if (q.includes('FROM workspace_settings')) {
      return [{
        workspace_id: 1,
        max_pin_age_days: 30,
        min_repin_count: 1500,
        default_serp_top_n: 20,
        default_newborn_cadence_days: 10,
        taxonomy_refresh_days: 7,
        taxonomy_scope_include_related: true,
        watchlist_daily_metrics_enabled: true,
        watchlist_full_sweep_enabled: true,
        watchlist_sweep_interval_days: 7,
        pin_graph_rules: DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules,
        updated_at: '2026-12-02T00:00:00.000Z'
      }];
    }
    return [];
  });
  const settingsApp = await createPooledTestApp({ sql: settingsSql });
  try {
    const retiredCapsule = await settingsApp.inject({
      method: 'PATCH',
      url: '/api/workspaces/settings',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: { max_pin_age_days: 45, default_capsule_mode: 'raw_capsule' }
    });
    assert.equal(retiredCapsule.statusCode, 400, 'Retired default_capsule_mode must return 400');

    const canonicalPatch = await settingsApp.inject({
      method: 'PATCH',
      url: '/api/workspaces/settings',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: { max_pin_age_days: 45, default_newborn_cadence_days: 14 }
    });
    assert.equal(canonicalPatch.statusCode, 200);
    assert.equal(capturedMaxAge, 45);
    assert.equal(canonicalPatch.json().settings.max_pin_age_days, 45);
    assert.equal('default_capsule_mode' in canonicalPatch.json().settings, false);
    assert.equal('execution_mode' in canonicalPatch.json().settings, false);
  } finally {
    await settingsApp.close();
  }

  // 4. POST /api/watchlist & PATCH /api/watchlist/:id zero-VPS-egress GitHub dispatch
  const stubInserts = [];
  const dispatchCalls = [];
  const wlSql = createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) {
      return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }];
    }
    if (q.includes('INSERT INTO workspace_watchlist')) {
      return [{
        id: 55,
        workspace_id: 1,
        entity_type: vals[1],
        entity_key: vals[2],
        sweep_mode: vals[3],
        is_paused: Boolean(vals[4]),
        notes: vals[5],
        created_at: '2026-12-02T00:00:00.000Z',
        updated_at: '2026-12-02T00:00:00.000Z'
      }];
    }
    if (q.includes('UPDATE workspace_watchlist')) {
      return [{
        id: 55,
        workspace_id: 1,
        entity_type: 'creator',
        entity_key: 'full_sweep_creator',
        sweep_mode: vals[2] || 'full_sweep',
        is_paused: Boolean(vals[3]),
        prev_sweep_mode: 'metrics_only',
        prev_is_paused: false,
        notes: '',
        created_at: '2026-12-02T00:00:00.000Z',
        updated_at: '2026-12-02T00:00:00.000Z'
      }];
    }
    if (q.includes('INSERT INTO competitor_profiles')) {
      stubInserts.push(vals);
      return [];
    }
    return [];
  });

  await withMockedGlobalFetch(
    async (url, init) => {
      dispatchCalls.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
      return new Response(null, { status: 204 });
    },
    async () => {
      // Without GITHUB_TOKEN -> still upserts atomic competitor_profiles stub in tx, skips dispatch cleanly
      const noTokenApp = await createPooledTestApp({ sql: wlSql, env: { GITHUB_TOKEN: '' } });
      try {
        const rNoTok = await noTokenApp.inject({
          method: 'POST',
          url: '/api/watchlist',
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { entity_type: 'creator', entity_key: '@full_sweep_creator', sweep_mode: 'full_sweep' }
        });
        assert.equal(rNoTok.statusCode, 201);
        assert.equal(rNoTok.json().fleet_dispatched, false);
        assert.equal(dispatchCalls.length, 0);
        assert.equal(stubInserts.length, 1);
      } finally {
        await noTokenApp.close();
      }

      // With GITHUB_TOKEN -> upserts atomic stub + clears profile_pulse_only + dispatches crawler-pipeline.yml (0 Pinterest HTTP calls)
      const withTokenApp = await createPooledTestApp({
        sql: wlSql,
        env: { GITHUB_TOKEN: 'ghp_test_token_123456', GITHUB_REPOSITORY: 'org/repo' }
      });
      try {
        const rPost = await withTokenApp.inject({
          method: 'POST',
          url: '/api/watchlist',
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { entity_type: 'creator', entity_key: '@full_sweep_creator', sweep_mode: 'full_sweep' }
        });
        assert.equal(rPost.statusCode, 201);
        assert.equal(rPost.json().fleet_dispatched, true);
        assert.equal(stubInserts.length, 3);
        assert.equal(dispatchCalls.length, 1);
        assert.match(dispatchCalls[0].url, /\/actions\/workflows\/crawler-pipeline\.yml\/dispatches$/);
        assert.deepEqual(dispatchCalls[0].body.inputs, {
          target_account: 'full_sweep_creator',
          crawl_mode: 'sharded_boards',
          workspace_id: '1'
        });

        const rPatch = await withTokenApp.inject({
          method: 'PATCH',
          url: '/api/watchlist/55',
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { creator_tracking_mode: 'full_sweep', is_paused: false }
        });
        assert.equal(rPatch.statusCode, 200);
        assert.equal(rPatch.json().fleet_dispatched, true);
        assert.equal(rPatch.json().item.sweep_mode, 'full_sweep');
        assert.equal(rPatch.json().item.creator_tracking_mode, 'full_sweep');
        assert.equal(dispatchCalls.length, 2);

        // Paused creator must NOT dispatch GitHub workflow
        const rPaused = await withTokenApp.inject({
          method: 'PATCH',
          url: '/api/watchlist/55',
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { sweep_mode: 'full_sweep', is_paused: true }
        });
        assert.equal(rPaused.statusCode, 200);
        assert.equal(rPaused.json().fleet_dispatched, false);
        assert.equal(dispatchCalls.length, 2);
      } finally {
        await withTokenApp.close();
      }
    }
  );
}
