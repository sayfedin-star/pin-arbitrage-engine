/**
 * tests/helpers/t03-phase4a-watchlist-tests.mjs
 *
 * Suite 03: Watchlist sweep_mode/is_paused/entity-delete, HTML creator name decoding, and tracking/cache tests.
 */

import assert from 'node:assert/strict';
import {
  normalizeWatchlistEntityKey,
  listWatchlist,
  upsertWatchlistItem,
  updateWatchlistItem,
  removeWatchlistItemByEntity
} from '../../src/modules/workspaces/watchlist-service.mjs';
import { crossoverCache, pulseMemoryCache } from '../../src/lib/cache-registry.mjs';
import { tripPinterestCircuitBreaker } from '../../src/http/security-and-response.mjs';
import { resetPinterestCircuitBreakerForTest } from '../../src/http/circuit-breaker-guard.mjs';
import { TEST_API_KEY, createMockSql } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export async function runWatchlistSweepModeAndDecodeTests() {
  let watchlistRow = {
    id: 41,
    workspace_id: 1,
    entity_type: 'creator',
    entity_key: 'chef_baker',
    sweep_mode: 'full_sweep',
    is_paused: false,
    last_swept_at: null,
    next_sweep_at: null,
    notes: 'top creator',
    added_from_folder_id: null,
    created_at: '2026-12-02T00:00:00.000Z',
    updated_at: '2026-12-02T00:00:00.000Z'
  };

  const sql = createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) {
      return [
        { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'WS 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (q.includes('INSERT INTO workspace_watchlist')) {
      watchlistRow = {
        ...watchlistRow,
        entity_type: vals[1],
        entity_key: vals[2],
        sweep_mode: vals[3],
        is_paused: Boolean(vals[4]),
        notes: vals[5]
      };
      return [watchlistRow];
    }
    if (q.includes('UPDATE workspace_watchlist')) {
      watchlistRow = {
        ...watchlistRow,
        sweep_mode: vals[2] || watchlistRow.sweep_mode,
        is_paused: vals[3] !== null && vals[3] !== undefined ? Boolean(vals[3]) : watchlistRow.is_paused,
        notes: vals[4] !== null && vals[4] !== undefined ? vals[4] : watchlistRow.notes
      };
      return [watchlistRow];
    }
    if (q.includes('DELETE FROM workspace_watchlist') && q.includes('entity_type')) {
      const match = watchlistRow && watchlistRow.entity_type === vals[1] && watchlistRow.entity_key === vals[2];
      if (!match) return [];
      const deleted = { id: watchlistRow.id, entity_type: watchlistRow.entity_type, entity_key: watchlistRow.entity_key };
      watchlistRow = null;
      return [deleted];
    }
    if (q.includes('WITH creator_workspaces')) return [{ owned: true, other_workspace_count: 0 }];
    if (q.includes('FROM competitor_profiles')) return [{ id: 1, username: 'chef_baker', direct_owned: true, has_full_sweep: true }];
    if (q.includes('FROM workspace_watchlist w')) {
      return watchlistRow
        ? [{
            ...watchlistRow,
            creator_display_name: 'Chef &amp; Baker&#39;s Kitchen',
            pin_title: null
          }]
        : [];
    }
    if (q.includes('FROM workspace_watchlist') && q.includes('GROUP BY entity_type')) {
      return watchlistRow ? [{ entity_type: watchlistRow.entity_type, cnt: 1 }] : [];
    }
    return [];
  });

  assert.equal(normalizeWatchlistEntityKey('creator', '@Chef_Baker'), 'chef_baker');
  assert.equal(normalizeWatchlistEntityKey('pin', '1234567890'), '1234567890');
  assert.equal(normalizeWatchlistEntityKey('pin', 'https://www.pinterest.com/pin/123456789012345678/?x=1'), '123456789012345678');
  assert.equal(normalizeWatchlistEntityKey('pin', '123456789'), '');
  assert.equal(normalizeWatchlistEntityKey('pin', '1234567890123456789012345678901'), '');
  const created = await upsertWatchlistItem(sql, {
    workspaceId: 1,
    entityType: 'creator',
    entityKey: '@Chef_Baker',
    creatorTrackingMode: 'full_sweep',
    isPaused: false
  });
  assert.equal(created.sweep_mode, 'full_sweep');
  assert.equal(created.creator_tracking_mode, 'full_sweep');
  assert.equal(created.is_paused, false);

  const listedFull = await listWatchlist(sql, { workspaceId: 1 });
  assert.equal(listedFull.items[0].sweep_mode, 'full_sweep');
  assert.equal(listedFull.items[0].creator_tracking_mode, 'full_sweep');

  const updated = await updateWatchlistItem(sql, {
    workspaceId: 1,
    id: 41,
    sweepMode: 'metrics_only',
    isPaused: true
  });
  assert.equal(updated.sweep_mode, 'metrics_only');
  assert.equal(updated.creator_tracking_mode, 'metrics_only');
  assert.equal(updated.is_paused, true);
  assert.equal(updated.is_active, false);
  assert.equal(
    sql.calls.some((c) => /UPDATE\s+competitor_profiles/i.test(c.sql)),
    false,
    'updateWatchlistItem must never mutate global competitor_profiles across tenants'
  );

  const listedDirect = await listWatchlist(sql, { workspaceId: 1 });
  assert.equal(listedDirect.items[0].creator_display_name, "Chef & Baker's Kitchen");
  assert.equal(listedDirect.items[0].display_label, "Chef & Baker's Kitchen");

  const app = await createPooledTestApp({ sql });
  try {
    const getWl = await app.inject({
      method: 'GET',
      url: '/api/watchlist',
      headers: { 'x-api-key': TEST_API_KEY }
    });
    assert.equal(getWl.statusCode, 200);
    const wlBody = getWl.json();
    assert.deepEqual(wlBody.valid_sweep_modes, ['metrics_only', 'full_sweep']);
    assert.equal(wlBody.items[0].sweep_mode, 'metrics_only');
    assert.equal(wlBody.items[0].is_paused, true);
    assert.equal(wlBody.items[0].last_swept_at, null);
    assert.equal(wlBody.items[0].next_sweep_at, null);

    // Idempotent DELETE /api/watchlist by query params
    const del1 = await app.inject({
      method: 'DELETE',
      url: '/api/watchlist?entity_type=creator&entity_key=@Chef_Baker',
      headers: { 'x-api-key': TEST_API_KEY }
    });
    assert.equal(del1.statusCode, 200);
    assert.equal(del1.json().removed, true);
    assert.equal(del1.json().entity_key, 'chef_baker');

    // Second DELETE is idempotent 200 with removed: false
    const del2 = await app.inject({
      method: 'DELETE',
      url: '/api/watchlist',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: { entity_type: 'creator', entity_key: 'chef_baker' }
    });
    assert.equal(del2.statusCode, 200);
    assert.equal(del2.json().removed, false);

    // Direct helper check
    const delHelper = await removeWatchlistItemByEntity(sql, { workspaceId: 1, entityType: 'domain', entityKey: 'https://www.Example.com/page' });
    assert.equal(delHelper.removed, false);
    assert.equal(delHelper.entity_key, 'example.com');

    // POST /api/cache/invalidate scopes to active workspaceId unless scope === 'global'
    crossoverCache.set('ws:1:folder:10', { ok: 1 });
    crossoverCache.set('ws:2:folder:20', { ok: 2 });
    pulseMemoryCache.set('ws:1:pulse:all:default', { ok: 1 });
    pulseMemoryCache.set('ws:2:pulse:all:default', { ok: 2 });

    const wsInv = await app.inject({
      method: 'POST',
      url: '/api/cache/invalidate',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
      payload: { scope: 'workspace' }
    });
    assert.equal(wsInv.statusCode, 200);
    assert.equal(crossoverCache.get('ws:1:folder:10'), undefined);
    assert.deepEqual(crossoverCache.get('ws:2:folder:20'), { ok: 2 });
    assert.equal(pulseMemoryCache.get('ws:1:pulse:all:default'), undefined);
    assert.deepEqual(pulseMemoryCache.get('ws:2:pulse:all:default'), { ok: 2 });

    const globalInv = await app.inject({
      method: 'POST',
      url: '/api/cache/invalidate',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
      payload: { scope: 'global' }
    });
    assert.equal(globalInv.statusCode, 200);
    assert.equal(crossoverCache.get('ws:2:folder:20'), undefined);
    assert.equal(pulseMemoryCache.get('ws:2:pulse:all:default'), undefined);

    // Zero-VPS-Egress CB scoping: fleet-default /api/creators/dispatch-crawl is NOT blocked by local Pinterest CB,
    // while direct mode (after 400/404 validation) returns 429 + X-Circuit-Breaker: OPEN
    await tripPinterestCircuitBreaker({}, 'Test CB Open', 60);
    try {
      const fleetNoCbRes = await app.inject({
        method: 'POST',
        url: '/api/creators/dispatch-crawl',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: {}
      });
      assert.equal(fleetNoCbRes.statusCode, 400);
      const sweepCbRes = await app.inject({
        method: 'POST',
        url: '/api/creators/dispatch-crawl',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { username: 'chef_baker', crawl_mode: 'full_sweep', execution_mode: 'direct' }
      });
      assert.equal(sweepCbRes.statusCode, 429);
      assert.equal(sweepCbRes.headers['x-circuit-breaker'], 'OPEN');
    } finally {
      resetPinterestCircuitBreakerForTest();
    }
  } finally {
    await app.close();
  }
}
