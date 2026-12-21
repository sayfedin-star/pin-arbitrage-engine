/**
 * tests/helpers/t03-wave2b-watchlist-settings-tests.mjs
 *
 * Pure behavioral Wave 2 Track 2B tests for:
 * 1. Personal Watchlist Vault (`/watchlist`):
 *    - `+ Add Domain` admits any valid external FQDN even with `0` workspace pins, rejects Pinterest/private hosts (`400`)
 *    - Workspace-scoped `DELETE` (`WHERE workspace_id = wid`), zero `full_sweep -> metrics_only` downgrade on upsert
 *    - Manual `Sync Now` (`POST /api/watchlist/:id/sync`) succeeds on paused `full_sweep` creator (`0` false `403`s, preserves `is_paused`)
 *    - Clearing `added_from_folder_id: null` preserves bookmark; `listWatchlist` computes Wave-1 workspace-anchored velocity
 * 2. Workspace Settings SSOT (`/settings`):
 *    - Pin Graph `match_mode` default `'all'` (`All Thresholds (AND)`), `related_pins.enabled = false` gates auto only
 *    - Fresh workspace (`updated_at: null`) clamping, `max_pages`, DB-backed `default_capsule_mode`,
 *      7-Day Empty-Annotation Retry toggle (`ON`) + `[3,7,10,14]` selector contrasted with 60-Day volume cooldown
 *    - Newborn settings collapsed onto `workspace_settings` SSOT + `NewbornCookieRouter` POST `method`/`body` forwarding
 */

import assert from 'node:assert/strict';

import { assertDomainAdmissibleInWorkspace } from '../../src/modules/workspaces/pin-admission-sql.mjs';
import {
  listWatchlist,
  upsertWatchlistItem,
  removeWatchlistItem,
  updateWatchlistItem
} from '../../src/modules/workspaces/watchlist-service.mjs';
import {
  DEFAULT_WORKSPACE_SETTINGS,
  normalizeEmptyAnnotationRetryDays,
  normalizeDefaultCapsuleMode
} from '../../src/modules/workspaces/settings-helpers.mjs';
import { resolveEffectiveNewbornSettings } from '../../src/modules/newborn/settings.mjs';
import { NewbornCookieRouter } from '../../src/modules/newborn/cookie-router.mjs';
import { getSettingsPageHtml } from '../../src/ui/settings/index.mjs';
import { tripPinterestCircuitBreaker } from '../../src/http/security-and-response.mjs';
import { resetPinterestCircuitBreakerForTest } from '../../src/http/circuit-breaker-guard.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export async function runWave2BWatchlistAndSettingsTests() {
  // 1. + Add Domain admits any valid external FQDN with 0 workspace pins; rejects Pinterest/private hosts with 400
  const zeroPinSql = createMockSql(() => []);
  const okDomain = await assertDomainAdmissibleInWorkspace(zeroPinSql, 'https://www.Fresh-Brand.Example.com/shop', 2);
  assert.equal(okDomain.admissible, true);
  assert.equal(okDomain.domain, 'fresh-brand.example.com');
  assert.equal(zeroPinSql.calls.length, 0, 'valid external FQDN must succeed even with 0 workspace pins (no 404 lookup)');

  for (const blockedHost of ['pinterest.com', 'i.pinimg.com', 'pin.it', 'localhost', '127.0.0.1']) {
    await assert.rejects(
      () => assertDomainAdmissibleInWorkspace(zeroPinSql, blockedHost, 2),
      (err) => err?.status === 400,
      `host "${blockedHost}" must be rejected with 400`
    );
  }

  // 2. Watchlist workspace-scoped DELETE, no full_sweep downgrade on upsert, unlink folder preserves bookmark, Wave-1 velocity
  const wlSql = createMockSql((q, vals) => {
    if (q.includes('SELECT id, sweep_mode, is_paused') && q.includes('FROM workspace_watchlist')) {
      return [{ id: 10, sweep_mode: 'full_sweep', is_paused: false }];
    }
    if (q.includes('INSERT INTO workspace_watchlist')) {
      return [{
        id: 10, workspace_id: 2, entity_type: 'creator', entity_key: 'chef_anna',
        sweep_mode: 'full_sweep', is_paused: false, notes: 're-saved', added_from_folder_id: null
      }];
    }
    if (q.includes('DELETE FROM workspace_watchlist')) {
      return vals.includes(2) ? [{ id: 10, workspace_id: 2, entity_type: 'domain', entity_key: 'fresh-brand.example.com' }] : [];
    }
    if (q.includes('UPDATE workspace_watchlist')) {
      return [{
        id: 11, workspace_id: 2, entity_type: 'pin', entity_key: '112233445566',
        sweep_mode: 'metrics_only', is_paused: false, added_from_folder_id: null,
        prev_sweep_mode: 'metrics_only', prev_is_paused: false
      }];
    }
    if (q.includes('FROM workspace_watchlist w')) {
      return [{
        id: 11, workspace_id: 2, entity_type: 'pin', entity_key: '112233445566',
        sweep_mode: 'metrics_only', is_paused: false,
        pin_title: 'Test Pin', pin_save_count: 400, pin_repin_count: 50
      }];
    }
    if (q.includes('WITH wl_pin_ids')) {
      return [{ pin_id: '112233445566', daily_save_velocity: 22.5, daily_repin_velocity: 4.0, delta_saves_24h: 23, delta_repins_24h: 4 }];
    }
    return [];
  });

  const upserted = await upsertWatchlistItem(wlSql, {
    workspaceId: 2,
    entityType: 'creator',
    entityKey: 'chef_anna',
    sweepMode: 'metrics_only'
  });
  assert.equal(upserted.sweep_mode, 'full_sweep', 'upsert must NEVER downgrade existing full_sweep creator to metrics_only');
  const upsertSqlText = wlSql.calls.find((c) => c.sql.includes('INSERT INTO workspace_watchlist'))?.sql || '';
  assert.ok(upsertSqlText.includes("workspace_watchlist.sweep_mode = 'full_sweep'"), 'SQL ON CONFLICT must preserve full_sweep');

  const unlinked = await updateWatchlistItem(wlSql, { workspaceId: 2, id: 11, addedFromFolderId: null });
  assert.equal(unlinked.added_from_folder_id, null);

  await removeWatchlistItem(wlSql, { workspaceId: 2, id: 10 });
  const delCall = wlSql.calls.find((c) => c.sql.includes('DELETE FROM workspace_watchlist'));
  assert.ok(delCall && delCall.sql.includes('workspace_id =') && delCall.values.includes(2), 'DELETE must be workspace-scoped');

  const listed = await listWatchlist(wlSql, { workspaceId: 2, entityType: 'pin' });
  assert.equal(listed.items.length, 1);
  assert.ok(wlSql.calls.some((c) => c.sql.includes('WITH wl_pin_ids') && c.sql.includes('ws_vel')), 'listWatchlist must query Wave-1 workspace-anchored velocity');

  // 3. Manual Sync Now on PAUSED Full Sweep Watchlist creator succeeds (0 false 403s, preserves is_paused=true)
  const syncSql = createMockSql((q) => {
    if (q.includes('SELECT id, workspace_id, entity_type, entity_key, sweep_mode, is_paused')) {
      return [{ id: 42, workspace_id: 1, entity_type: 'creator', entity_key: 'paused_chef', sweep_mode: 'full_sweep', is_paused: true }];
    }
    if (q.includes('FROM workspace_settings')) {
      return [{ workspace_id: 1, updated_at: null }];
    }
    if (q.includes('INSERT INTO competitor_profiles')) {
      return [{ id: 88, username: 'paused_chef' }];
    }
    return [];
  });
  const syncEnv = { GITHUB_PAT: 'ghp_test_token', GITHUB_REPOSITORY: 'owner/repo' };
  const syncApp = await createPooledTestApp({ sql: syncSql, env: syncEnv });
  try {
    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      const syncRes = await syncApp.inject({
        method: 'POST',
        url: '/api/watchlist/42/sync',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { crawl_mode: 'full_sweep', manual_sync: true }
      });
      assert.equal(syncRes.statusCode, 202, 'manual Sync Now on paused Full Sweep Watchlist creator must succeed (202, never 403)');
      const body = syncRes.json();
      assert.equal(body.dispatched, true);
      assert.equal(body.execution_mode, 'fleet');
      assert.equal(body.crawl_mode, 'full_sweep');
      assert.equal(body.is_paused, true, 'manual Sync Now must NOT unpause scheduled sweep state');
    });

    // Option B2 explicit per-request execution_mode='direct' (in NODE_ENV=test) + open 'www' CB -> 429 + X-Circuit-Breaker: OPEN
    await tripPinterestCircuitBreaker(syncEnv, 'test www 429', 90, 'www');
    const cbRes = await syncApp.inject({
      method: 'POST',
      url: '/api/watchlist/42/sync',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: { crawl_mode: 'full_sweep', manual_sync: true, execution_mode: 'direct' }
    });
    assert.equal(cbRes.statusCode, 429, 'direct-mode watchlist sync with open www circuit breaker must return 429 (not 503)');
    assert.equal(cbRes.headers['x-circuit-breaker'], 'OPEN');
    assert.ok(Number(cbRes.headers['retry-after']) >= 1, '429 response must include Retry-After from remaining_seconds');
    await resetPinterestCircuitBreakerForTest('www');

    // Option B2 explicit per-request execution_mode='direct' with closed CB queues direct full sweep for paused creator without requiring GITHUB_PAT
    const directOnlyApp = await createPooledTestApp({ sql: syncSql, env: {} });
    try {
      const directRes = await directOnlyApp.inject({
        method: 'POST',
        url: '/api/watchlist/42/sync',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { crawl_mode: 'full_sweep', manual_sync: true, execution_mode: 'direct' }
      });
      assert.equal(directRes.statusCode, 202, 'direct-mode paused creator Sync Now must succeed without GITHUB_PAT');
      const directBody = directRes.json();
      assert.equal(directBody.execution_mode, 'direct');
      assert.equal(directBody.crawl_mode, 'full_sweep');
      assert.equal(directBody.is_paused, true);
    } finally {
      await directOnlyApp.close();
    }
  } finally {
    await resetPinterestCircuitBreakerForTest('www');
    await syncApp.close();
  }

  // 4. Settings SSOT defaults, fresh workspace (updated_at: NULL), DB-backed default_capsule_mode, 7d retry vs 60d cooldown
  assert.equal(DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules.match_mode, 'all', 'Pin Graph default must be All Thresholds (AND)');
  assert.equal(DEFAULT_WORKSPACE_SETTINGS.empty_annotation_retry_enabled, true);
  assert.equal(DEFAULT_WORKSPACE_SETTINGS.empty_annotation_retry_days, 7);
  assert.equal(normalizeEmptyAnnotationRetryDays(10), 10);
  assert.equal(normalizeEmptyAnnotationRetryDays(99), 7, 'invalid retry interval must fall back to default 7d');
  assert.equal(normalizeDefaultCapsuleMode('raw_capsule'), 'raw_capsule');
  assert.equal(normalizeDefaultCapsuleMode('smart_compound'), 'smart_compound');

  // Newborn settings SSOT reads cleanly from fresh workspace row (updated_at: null)
  const freshNbSql = createMockSql((q) => {
    if (q.includes('FROM workspace_settings')) {
      return [{
        workspace_id: 3,
        max_pin_age_days: 21,
        min_save_count: 40,
        min_repin_count: 10,
        extraction_targets: { max_pages: 4, max_pins_per_board: 65, default_capsule_mode: 'pins_all' },
        last_discovery_run_at: null,
        last_watchlist_poll_at: null,
        updated_at: null
      }];
    }
    return [];
  });
  const effNb = await resolveEffectiveNewbornSettings(freshNbSql, { workspaceId: 3 });
  assert.equal(effNb.settings.qualification.max_age_days, 21);

  // SSR /settings markup verification (Option C1 reactive labels + Permanent Taxonomy Store)
  const settingsHtml = getSettingsPageHtml();
  assert.ok(settingsHtml.includes('Watchlist Seed Pins / Run'), 'Settings must display accurate Watchlist Seed Pins / Run label');
  assert.ok(settingsHtml.includes("form.empty_annotation_retry_days + '-Day Empty-Annotation Retry"), 'Settings must bind reactive Empty-Annotation Retry label');
  assert.ok(settingsHtml.includes("form.taxonomy_annotation_cooldown_days + '-Day cached term volume cooldown"), 'Settings must bind reactive cached term volume cooldown label');
  assert.ok(settingsHtml.includes('Zero-Cookie · Permanent Taxonomy Store'));
  assert.equal(settingsHtml.includes('Execution Mode'), false, 'Retired Execution Mode control must be absent from /settings HTML');
  assert.ok(settingsHtml.includes('[3, 7, 10, 14]'), 'Settings must offer [3d, 7d, 10d, 14d] retry interval selector');

  // 5. NewbornCookieRouter forwards method + body on POST requests (e.g. /term_images/)
  const captured = [];
  const router = new NewbornCookieRouter({
    fetchImpl: async (url, init) => {
      captured.push({ url, method: init?.method, body: init?.body, headers: init?.headers });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  const postRes = await router.requestJson('https://trends.pinterest.com/term_images/', {
    endpointKey: 'trends_api',
    method: 'POST',
    body: JSON.stringify({ terms: ['pasta'] }),
    extraHeaders: { 'content-type': 'application/json' }
  });
  assert.equal(postRes.ok, true);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].method, 'POST', 'NewbornCookieRouter must forward POST method');
  assert.equal(captured[0].body, JSON.stringify({ terms: ['pasta'] }), 'NewbornCookieRouter must forward POST body');
}
