/**
 * tests/40-phase15-pure-guest-and-e1-resolver.test.mjs
 *
 * Pure-Behavioral Phase 1.5 Suite Part 2 (Zero `node:fs`, Zero network, Zero DB):
 * 1. `Pure Guest Discovery (Zero-Cookie)` + `Related Pins Engine` across `/settings`,
 *    Fastify `hot-responses.mjs` wire schema, Alpine UI bindings, Launchpad per-run override,
 *    Preflight, and Harvester with 100% Vault cookie preservation.
 * 2. Zero-Cookie deterministic `e1_*` -> numeric `pin_id` de-obfuscation across Tier 1
 *    (rejecting `videos.id`/`board.id`/`pinner.id`), Tier 2 (UMP `image_signature` batch),
 *    Tier 3 (bounded deduplicated Pidgets creator feed), age pre-filtering & unresolved drop.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_WORKSPACE_SETTINGS,
  VALID_RELATED_PIN_ENGINE_MODES
} from '../src/modules/workspaces/context.mjs';
import { NewbornCookieRouter } from '../src/modules/newborn/cookie-router.mjs';
import { resolveGuestE1CandidatesZeroCookie } from '../src/modules/newborn/surface-normalizers.mjs';
import { harvestPinSerpWithCapsulesSurface } from '../src/modules/newborn/surface-search-boards.mjs';
import { validateNewbornPreflightSurfaces } from '../src/modules/newborn/preflight-surfaces.mjs';
import { executeNewbornHarvestPipeline } from '../src/modules/newborn/harvester-pipeline.mjs';
import { sanitizeFolderPinGraphRules } from '../src/modules/keywords/folders-crud-helpers.mjs';
import { formatPin } from '../src/core/pinterest/pin-formatter.mjs';
import { resolveCanonicalPinTitle } from '../src/domain/pin-intelligence-titles.mjs';
import { buildHuntOverridesFromBody } from '../src/routes/newborn-helpers.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import { getNewbornPageHtml } from '../src/ui/newborn/index.mjs';
import { getCampaignSettingsPageHtml } from '../src/ui/folders/index.mjs';
import { TEST_API_KEY, TEST_ENCRYPTION_KEY_HEX, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import {
  assertAlpineTemplateBindings,
  instantiateStudioWithShell
} from './helpers/ui-shell-alpine-audit.mjs';

function okJson(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function makeSilentBreaker() {
  return {
    host: 'www.pinterest.com',
    failures: 0,
    isOpen: () => false,
    canExecute: () => true,
    recordSuccess() {},
    recordFailure() { this.failures++; },
    releaseProbe() {}
  };
}

describe('40. Phase 1.5 Part 2 — Pure Guest Discovery, Vault Preservation & Zero-Cookie e1_* De-Obfuscation', () => {
  it('persists Pure Guest Discovery + Related Engine Mode across /settings, Fastify wire schemas, Launchpad & Campaign Room 5 without mutating the Vault cookie', async () => {
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.guest_only_discovery, false);
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules.engine_mode, 'seo_pure');
    assert.deepEqual(VALID_RELATED_PIN_ENGINE_MODES, ['seo_pure', 'personalized']);
    assert.deepEqual(sanitizeFolderPinGraphRules({ engine_mode: 'personalized' }), { engine_mode: 'personalized' });
    assert.throws(() => sanitizeFolderPinGraphRules({ engine_mode: 'both' }), /engine_mode/);
    assert.throws(() => sanitizeFolderPinGraphRules({ engine_mode: 'invalid' }), /engine_mode/);

    // Verify Alpine bindings on /settings, /discover, and /campaigns
    const cmdCode = getClientJsAsset('command-palette').code;
    for (const [label, html, assetKey, factoryExpr, pathname] of [
      ['settings', getSettingsPageHtml(), 'settings', 'window.settingsApp()', '/settings'],
      ['newborn', getNewbornPageHtml(), 'newborn', "newbornStudioApp('', 'trends')", '/discover'],
      ['folders', getCampaignSettingsPageHtml('1'), 'folders', "foldersApp('1', 'settings')", '/campaigns/1/settings']
    ]) {
      const rig = instantiateStudioWithShell({
        shellCode: PAE_SHELL_TEXT,
        cmdCode,
        studioCode: getClientJsAsset(assetKey).code,
        factoryExpr,
        pathname
      });
      assertAlpineTemplateBindings({
        html,
        appInstance: rig.appInstance,
        win: rig.win,
        doc: rig.doc,
        storage: rig.storage,
        extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
        label: `phase15-${label}`
      });
    }

    const settingsHtml = getSettingsPageHtml();
    assert.ok(settingsHtml.includes('id="set-guest-only-discovery"'));
    assert.ok(settingsHtml.includes('id="pg-engine-mode"'));
    assert.ok(settingsHtml.includes('SEO Pure Match (RelatedPinFeed)'));
    assert.equal(settingsHtml.includes('Auto-pivots when Search ON'), false, 'Retired extraction_targets matrix copy must be absent from /settings');
    assert.ok(getNewbornPageHtml().includes('guestOnlyDiscovery'));
    assert.equal(getCampaignSettingsPageHtml('1').includes('id="room5-pg-engine-mode"'), false, 'Pure 3-switch Campaign Settings removes duplicate Related Pins engine_mode override');

    // Fastify hot-responses wire schema + 400 validation + Vault cookie preservation
    let storedGuestOnly = false;
    let storedEngineMode = 'seo_pure';
    const fakeVaultCipher = encryptSecret('_pinterest_sess=preservedWs1Secret_123456; _auth=1', {
      aad: buildWorkspaceCookieAad(1),
      env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
    });
    const apiSql = createMockSql((q, vals) => {
      if (q.includes('INSERT INTO workspace_settings')) {
        const pgRaw = vals[16]?.value ?? vals[16];
        storedEngineMode = (typeof pgRaw === 'string' ? JSON.parse(pgRaw) : pgRaw).engine_mode;
        storedGuestOnly = Boolean(vals[5]);
      }
      if (q.includes('FROM workspace_cookie_pool')) {
        return [{ id: 1, workspace_id: 1, label: 'Primary', cookie_enc: fakeVaultCipher, is_enabled: true, cookie_health: 'valid', updated_at: '2026-12-08T00:00:00.000Z' }];
      }
      if (q.includes('FROM workspace_settings') || q.includes('INSERT INTO workspace_settings')) {
        return [{
          ...DEFAULT_WORKSPACE_SETTINGS,
          workspace_id: 1,
          guest_only_discovery: storedGuestOnly,
          pin_graph_rules: { ...DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules, engine_mode: storedEngineMode },
          updated_at: '2026-12-08T00:00:00.000Z'
        }];
      }
      return [];
    });

    const app = makeTestApp({ sql: apiSql });
    try {
      const patchRes = await app.inject({
        method: 'PATCH',
        url: '/api/workspaces/settings',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { guest_only_discovery: true, pin_graph_rules: { engine_mode: 'personalized' } }
      });
      assert.equal(patchRes.statusCode, 200);
      const body = patchRes.json();
      assert.deepEqual(Object.keys(body).sort(), ['cookie_status', 'settings', 'success', 'workspace_id', 'zone_a_guard']);
      assert.equal(body.settings.guest_only_discovery, true);
      assert.equal(body.settings.pin_graph_rules.engine_mode, 'personalized');
      assert.equal('valid_related_pin_engine_modes' in body, false);
      assert.equal(body.cookie_status.cookie_health, 'valid', 'Toggling Pure Guest must NOT invalidate Vault cookie');

      const badGuest = await app.inject({
        method: 'PATCH',
        url: '/api/workspaces/settings',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { guest_only_discovery: 'yes' }
      });
      assert.equal(badGuest.statusCode, 400);

      for (const badMode of ['bogus', 'both']) {
        const badEngine = await app.inject({
          method: 'PATCH',
          url: '/api/workspaces/settings',
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { pin_graph_rules: { engine_mode: badMode } }
        });
        assert.equal(badEngine.statusCode, 400);
      }
    } finally {
      await app.close();
    }

    // Per-run Launchpad override + strict 400 validation + Preflight + Harvester (wsSettings-only without updated_at!)
    const ov = buildHuntOverridesFromBody({
      guest_only_discovery: true,
      related_engine_mode: 'personalized',
      max_pin_hydrations_per_run: 50,
      paths: { boards: { enabled: true, max_boards_per_keyword: 7, max_boards: 2 } }
    });
    assert.equal(ov.discovery.guest_only_discovery, true);
    assert.equal('related_engine_mode' in ov.discovery, false, 'Deleted related_engine_mode must not be emitted into Newborn overrides');
    assert.equal(ov.discovery.hydration, undefined, 'Dead max_pin_hydrations_per_run must not be emitted');
    assert.equal(ov.discovery.surfaces.fresh_boards.max_boards_per_keyword, 7);
    assert.equal('max_boards' in ov.discovery.surfaces.fresh_boards, false);
    assert.throws(() => buildHuntOverridesFromBody({ guest_only_discovery: 'yes' }), (e) => e.status === 400);
    assert.throws(() => buildHuntOverridesFromBody({ capsule_mode: 'bogus' }), (e) => e.status === 400);

    const preflight = await validateNewbornPreflightSurfaces(null, {
      workspaceId: 1,
      settingsOverrides: { discovery: { guest_only_discovery: true, surfaces: { pin_serp_capsules: { enabled: true }, home_feed: { enabled: true } } } },
      wsSettings: { cookie_health: 'valid', guest_only_discovery: false },
      resolvedCookie: { rawCookie: '_pinterest_sess=liveVault; _auth=1', source: 'workspace:1' }
    });
    assert.equal(preflight.ok, true);
    assert.equal(preflight.has_cookie, false);
    assert.equal(preflight.guest_only_discovery, true);
    assert.deepEqual(preflight.stripped_surfaces, ['board_more_ideas', 'home_feed']);

    const sentHeaders = [];
    const vaultTouched = [];
    const harvestSql = createMockSql((q) => {
      if (q.includes('pinterest_cookie_enc') || q.includes('cookie_health =')) vaultTouched.push(q);
      if (q.includes('INSERT INTO newborn_runs')) return [{ id: 77 }];
      return [];
    });
    await executeNewbornHarvestPipeline(harvestSql, {
      workspaceId: 1,
      seedQueries: ['meal prep'],
      settingsOverrides: {
        discovery: {
          surfaces: {
            pin_serp_capsules: { enabled: true, target_pins: 25, max_pages: 1 },
            ideas_feeds: { enabled: false },
            fresh_boards: { enabled: false },
            board_more_ideas: { enabled: false },
            board_feed: { enabled: false },
            home_feed: { enabled: false },
            growing_trends: { enabled: false },
            zero_query_popular: { enabled: false }
          }
        }
      },
      wsSettings: { workspace_id: 1, guest_only_discovery: true, cookie_health: 'valid', pinterest_cookie_enc: fakeVaultCipher },
      resolvedCookie: { rawCookie: '_pinterest_sess=liveVault; _auth=1', source: 'workspace:1' },
      preloadedRow: null,
      routerOptions: {
        discoveryBreaker: makeSilentBreaker(),
        pidgetsBreaker: makeSilentBreaker(),
        aimdController: null,
        fetchImpl: async (_url, opts) => {
          sentHeaders.push(opts?.headers || {});
          return okJson({ resource_response: { data: { results: [] }, bookmark: '-end-' } });
        }
      }
    });
    assert.equal(vaultTouched.length, 0, 'Pure Guest Discovery must NEVER update Vault cookie columns');
    for (const h of sentHeaders) {
      const lowerKeys = Object.keys(h).map((k) => k.toLowerCase());
      assert.equal(lowerKeys.includes('cookie'), false, 'Pure Guest Discovery must send ZERO Cookie headers');
    }
  });

  it('de-obfuscates fresh Guest e1_* pins deterministically across Tier 1, Tier 2 (UMP), and Tier 3 (bounded Pidgets), rejects non-pin IDs, filters stale age, and extracts grid_title/seo_alt_text', async () => {
    const nowMs = Date.parse('2026-12-08T12:00:00Z');
    const freshDate = 'Mon, 07 Dec 2026 10:00:00 +0000';
    const staleDate = 'Mon, 01 Jan 2024 10:00:00 +0000';
    const sigTier2 = '11111111111111111111111111111111';
    const sigTier3A = '22222222222222222222222222222222';
    const sigTier3B = '33333333333333333333333333333333';
    const sigUnresolved = '44444444444444444444444444444444';

    // Ungated grid_title & seo_alt_text extraction + single-pass entity decode (zero double-decoding)
    const fmt = formatPin({ id: '888888888801', title: '', grid_title: '', seo_alt_text: 'Creamy Garlic Pasta' });
    assert.equal(fmt.title, 'Creamy Garlic Pasta');
    const fmtSafe = formatPin({ id: '888888888801', title: '', grid_title: '', seo_alt_text: '&amp;lt;img src=x&amp;gt;' });
    assert.equal(fmtSafe.title, '&lt;img src=x&gt;', 'seo_alt_text must be decoded strictly once');
    assert.equal(resolveCanonicalPinTitle({ pin_id: '888888888801', title: '', grid_title: 'Crispy Potatoes' }), 'Crispy Potatoes');
    assert.equal(resolveCanonicalPinTitle({ pin_id: '888888888801', title: '', seo_alt_text: 'Autumn Wreath DIY' }), 'Autumn Wreath DIY');

    // End-to-end 3-tier Zero-Cookie resolution (with creator deduplication & cap)
    const pidgetsCalls = [];
    const mockSql = createMockSql((q) => (
      q.includes('FROM jsonb_to_recordset') ? [{ image_signature: sigTier2, pin_id: '888888888802' }] : []
    ));
    const zeroRouter = new NewbornCookieRouter({
      rawCookie: '',
      pidgetsBreaker: makeSilentBreaker(),
      aimdController: null,
      fetchImpl: async (url, opts) => {
        pidgetsCalls.push({ url: String(url), headers: opts?.headers || {} });
        return okJson({
          status: 'success',
          data: {
            pins: [
              { id: '888888888803', repin_count: 2100, images: { '736x': { url: `https://i.pinimg.com/736x/22/22/22/${sigTier3A}.jpg` } }, pinner: { follower_count: 1200, pin_count: 90 } },
              { id: '888888888804', repin_count: 1950, images: { '736x': { url: `https://i.pinimg.com/736x/33/33/33/${sigTier3B}.jpg` } }, pinner: { follower_count: 1200, pin_count: 90 } }
            ]
          }
        });
      }
    });

    const entries = [
      { surface: 'ideas_feeds', seed_query: 'pasta', rawPin: { type: 'pin', id: 'e1_t1', title: '', grid_title: 'Tier 1 Pin', created_at: freshDate, videos: { id: '999999999901' }, board: { id: '999999999902' }, pinner: { id: '999999999903' }, story_pin_data: { parent_pin: { id: '888888888801' } } } },
      { surface: 'ideas_feeds', seed_query: 'pasta', rawPin: { type: 'pin', id: 'e1_t1_blocked', created_at: freshDate, videos: { id: '999999999901' }, board: { id: '999999999902' }, pinner: { id: '999999999903' }, story_pin_data: { parent_pin: { id: '999999999902' } } } },
      { surface: 'pin_serp_capsules', seed_query: 'pasta', rawPin: { type: 'pin', id: 'e1_stale', created_at: staleDate, image_signature: '55555555555555555555555555555555', pinner: { username: 'stalecreator' } } },
      { surface: 'pin_serp_capsules', seed_query: 'pasta', rawPin: { type: 'pin', id: 'e1_t2', title: '', seo_alt_text: 'Tier 2 Pin', created_at: freshDate, image_signature: sigTier2, pinner: { username: 'umpcreator' } } },
      { surface: 'pin_serp_capsules', seed_query: 'pasta', rawPin: { type: 'pin', id: 'e1_t3a', title: '', grid_title: 'Tier 3 A', created_at: freshDate, image_signature: sigTier3A, pinner: { username: 'freshchef' } } },
      { surface: 'pin_serp_capsules', seed_query: 'pasta', rawPin: { type: 'pin', id: 'e1_t3b', title: '', seo_alt_text: 'Tier 3 B', created_at: freshDate, image_signature: sigTier3B, pinner: { username: 'freshchef' } } },
      { surface: 'pin_serp_capsules', seed_query: 'pasta', rawPin: { type: 'pin', id: 'e1_drop', created_at: freshDate, image_signature: sigUnresolved, pinner: { username: 'freshchef' } } }
    ];

    const e1Res = await resolveGuestE1CandidatesZeroCookie(entries, {
      sql: mockSql,
      router: zeroRouter,
      maxAgeDays: 30,
      nowMs
    });

    assert.equal(e1Res.stats.stale_skipped, 1);
    assert.equal(e1Res.stats.tier1_nested_resolved, 1);
    assert.equal(e1Res.stats.tier2_ump_sig_resolved, 1);
    assert.equal(e1Res.stats.tier3_pidgets_resolved, 2);
    assert.equal(e1Res.stats.pidgets_creators_queried, 1);
    assert.equal(e1Res.stats.unresolved_dropped, 2);
    assert.equal(e1Res.resolvedPins.some((p) => ['999999999901', '999999999902', '999999999903'].includes(p.pin_id)), false);
    assert.equal(pidgetsCalls.length, 1);
    assert.equal(pidgetsCalls[0].url, 'https://widgets.pinterest.com/v3/pidgets/users/freshchef/pins/');
    assert.equal(Object.keys(pidgetsCalls[0].headers).some((k) => k.toLowerCase() === 'cookie'), false);
    assert.deepEqual(
      e1Res.resolvedPins.map((p) => p.pin_id).sort(),
      ['888888888801', '888888888802', '888888888803', '888888888804']
    );
    assert.equal(e1Res.resolvedPins.every((p) => /^\d{10,30}$/.test(p.pin_id)), true);
    assert.equal(e1Res.resolvedPins.find((p) => p.pin_id === '888888888803').repin_count, 2100);

    // Audit regressions: path-traversal '..' & reserved creator blocked, maxPidgetsCreators: 0 honored, shared guestE1Queue never starves Query 2
    let blockedPidgetsCalls = 0;
    const guardRouter = new NewbornCookieRouter({
      rawCookie: '',
      pidgetsBreaker: makeSilentBreaker(),
      aimdController: null,
      fetchImpl: async () => { blockedPidgetsCalls++; return okJson({ status: 'success', data: { pins: [] } }); }
    });
    const traversalRes = await resolveGuestE1CandidatesZeroCookie([
      { surface: 'pin_serp_capsules', rawPin: { type: 'pin', id: 'e1_trav', created_at: freshDate, image_signature: sigTier3A, pinner: { username: '..' } } },
      { surface: 'pin_serp_capsules', rawPin: { type: 'pin', id: 'e1_resv', created_at: freshDate, image_signature: sigTier3B, pinner: { username: 'pin' } } }
    ], { sql: createMockSql(() => []), router: guardRouter, maxAgeDays: 30, nowMs });
    assert.equal(blockedPidgetsCalls, 0, 'Path traversal & reserved creator names must never dial Pidgets');
    assert.equal(traversalRes.stats.unresolved_dropped, 2);

    await resolveGuestE1CandidatesZeroCookie([
      { surface: 'pin_serp_capsules', rawPin: { type: 'pin', id: 'e1_cap0', created_at: freshDate, image_signature: sigTier3A, pinner: { username: 'validcreator' } } }
    ], { sql: createMockSql(() => []), router: guardRouter, maxAgeDays: 30, maxPidgetsCreators: 0, nowMs });
    assert.equal(blockedPidgetsCalls, 0, 'maxPidgetsCreators: 0 must strictly disable Tier 3');

    const sharedQueue = Array.from({ length: 25 }, (_, i) => ({ rawPin: { id: `e1_prev_${i}` } }));
    let q2Pages = 0;
    const q2Router = new NewbornCookieRouter({
      rawCookie: '',
      discoveryBreaker: makeSilentBreaker(),
      aimdController: null,
      fetchImpl: async () => {
        q2Pages++;
        return okJson({ resource_response: { data: { results: [{ type: 'pin', id: 'e1_q2_pin', created_at: freshDate }] }, bookmark: '-end-' } });
      }
    });
    const q2Res = await harvestPinSerpWithCapsulesSurface(q2Router, 'second query', {
      targetPins: 25,
      collectGuestE1: sharedQueue
    });
    assert.equal(q2Pages, 1, 'Pre-populated shared guestE1Queue must NOT starve Query 2');
    assert.equal(q2Res.guest_e1_items.length, 1);
    assert.equal(sharedQueue.length, 26);
  });
});
