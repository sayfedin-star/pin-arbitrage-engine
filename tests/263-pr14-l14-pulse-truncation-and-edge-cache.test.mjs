/**
 * tests/263-pr14-l14-pulse-truncation-and-edge-cache.test.mjs
 *
 * PR-14 Pillar D (L14) Behavioral Regression Suite (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. Non-null typed `PULSE_24H_200_SCHEMA.properties.truncation` (2 BOOL + 9 INT), retired
 *     `payload_budget`, surrogate-safe UTF-16 slicing (formatPinSummary + stripVerbosePinFields +
 *     live Fastify `/api/pulse/24h` & `/api/pulse/3d`), and `/radar` UI truncation banner
 *  2. `enforcePulsePayloadByteBudgetForTest`: `maxBytes` edge fuzz, 4096-byte floor, multi-digit
 *     KPI empty envelope `< 4096`, giant-filter overflow (`is_truncated: true`), verbose strip,
 *     boundary push, UTF-8 multibyte, and multi-round slicing
 *  3. Workspace-partitioned epoch fencing (`EpochFenceBook`) + scaled `edgeCache` (`2048` entries,
 *     `2048` `maxKeyEpochs`, `4096` `maxPrefixEpochs`) + 40x16 (`640 > 512`) cross-workspace
 *     prefix-epoch stress proving 0 dropped singleflight or SWR writes in Workspace 1
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PULSE_24H_200_SCHEMA } from '../src/routes/schemas/domains-pulse-schema.mjs';
import {
  assemblePulsePayload,
  buildBreakoutAndSurgeFeeds,
  enforcePulsePayloadByteBudgetForTest
} from '../src/modules/pulse/pulse-payload-builder.mjs';
import { TtlSingleflightCache } from '../src/lib/ttl-cache.mjs';
import { PULSE_MAX_PAYLOAD_BYTES, getWorkspaceCacheRegistryStats, invalidateGlobalPulseCache } from '../src/lib/cache-registry.mjs';
import { getCachedOrFetch, invalidateEdgeCache, invalidateWorkspaceEdgeCache } from '../src/http/security-and-response.mjs';
import { getRadarPageHtml } from '../src/ui/radar/index.mjs';
import { getRadarClientAppScript } from '../src/ui/radar/radar-client-app.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { TEST_API_KEY, createMockSql } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const TRUNCATION_INT_KEYS = Object.freeze([
  'trim_rounds', 'payload_bytes', 'max_bytes',
  'breakout_pins_total', 'breakout_pins_returned',
  'fresh_rocket_pins_total', 'fresh_rocket_pins_returned',
  'vault_surge_pins_total', 'vault_surge_pins_returned'
]);
const ALL_TRUNCATION_KEYS = Object.freeze(['is_truncated', 'stripped_verbose_fields', ...TRUNCATION_INT_KEYS]);
const WORKSPACES = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
const utf8Bytes = (obj) => Buffer.byteLength(JSON.stringify(obj), 'utf8');
const hasLoneSurrogateEscape = (raw) => /\\ud[89ab][0-9a-f]{2}/i.test(raw);
const mkDeferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

function assertExactTruncationBytes(payload, { expectUnderLimit = true } = {}) {
  assert.ok(payload?.truncation && typeof payload.truncation === 'object', 'payload.truncation must exist');
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'payload_budget'), false, 'payload_budget must not be emitted');
  for (const key of ALL_TRUNCATION_KEYS) assert.equal(Object.prototype.hasOwnProperty.call(payload.truncation, key), true, `truncation.${key} missing`);
  assert.deepEqual([typeof payload.truncation.is_truncated, typeof payload.truncation.stripped_verbose_fields], ['boolean', 'boolean']);
  for (const key of TRUNCATION_INT_KEYS) assert.equal(Number.isInteger(payload.truncation[key]), true, `truncation.${key} must be an integer`);
  assert.equal(payload.truncation.payload_bytes, utf8Bytes(payload), 'payload_bytes must equal exact UTF-8 JSON byteLength');
  if (expectUnderLimit) assert.ok(payload.truncation.payload_bytes < payload.truncation.max_bytes, 'payload_bytes must be strictly < max_bytes');
}

const makeCompactPin = (id, pad = '') => ({ pin_id: String(id), title: `Pin ${id}${pad}`, clean_domain: 'example.test', save_count: 120, daily_save_velocity: 24 });
const makeVerbosePin = (id, descLen = 320, titleOverride = null) => ({
  pin_id: String(id), title: titleOverride ?? `Verbose Pin ${id} ${'T'.repeat(130)}`,
  description: 'D'.repeat(descLen), alt_text: 'A'.repeat(120),
  annotations: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'], visual_annotations: ['v1', 'v2', 'v3', 'v4', 'v5'],
  keywords: [{ keyword_id: 1 }, { keyword_id: 2 }, { keyword_id: 3 }],
  campaigns: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }],
  clean_domain: 'verbose.example', save_count: 250, daily_save_velocity: 42
});
const makeBasePulsePayload = ({ slots = 120, breakout = [], fresh = [], vault = [], filters = null } = {}) => ({
  success: true, generated_at: '2026-12-29T00:00:00.000Z',
  filters: filters || { folder_id: 'all', window: '24h' },
  kpis: { window: '24h', total_active_serp_slots: slots },
  breakout_pins: breakout, fresh_rocket_pins: fresh, vault_surge_pins: vault
});

describe('263.1 Tight PULSE_24H_200_SCHEMA, Surrogate-Safe Slicing & /radar Truncation Banner', () => {
  it('locks non-null INT truncation schema, surrogate-safe formatPinSummary, and live Fastify /api/pulse/24h & 3d wire', async () => {
    assert.equal(PULSE_24H_200_SCHEMA.properties.payload_budget, undefined);
    const truncSchema = PULSE_24H_200_SCHEMA.properties.truncation;
    assert.deepEqual([truncSchema.type, truncSchema.additionalProperties], ['object', true]);
    assert.deepEqual(Object.keys(truncSchema.properties).sort(), [...ALL_TRUNCATION_KEYS].sort());
    assert.deepEqual([truncSchema.properties.is_truncated, truncSchema.properties.stripped_verbose_fields], [{ type: 'boolean' }, { type: 'boolean' }]);
    for (const key of TRUNCATION_INT_KEYS) assert.deepEqual(truncSchema.properties[key], { type: 'integer' }, `Schema mismatch on ${key}`);

    const [straddle104, straddle105, straddleBoard47, straddleBoard48] = [`${'A'.repeat(103)}🚀Z`, `${'A'.repeat(104)}🚀Z`, `${'B'.repeat(46)}🚀Z`, `${'B'.repeat(47)}🚀Z`];
    const { breakoutPinsTop250: formattedPins } = buildBreakoutAndSurgeFeeds({
      allActivePins: [
        { pin_id: '901', title: straddle104, board_name: straddleBoard47, is_hydrated_int: 1, effective_24h_gain: 25, save_count: 100, sources: ['active_serp'] },
        { pin_id: '902', title: straddle105, board_name: straddleBoard48, is_hydrated_int: 1, effective_24h_gain: 20, save_count: 90, sources: ['active_serp'] }
      ],
      paPinsList: []
    });
    assert.equal(formattedPins.length, 2);
    for (const fp of formattedPins) {
      assert.deepEqual([fp.title.isWellFormed(), fp.board_name.isWellFormed()], [true, true]);
      assert.ok(fp.title.length <= 105 && fp.title.endsWith('…') && fp.board_name.length <= 48 && fp.board_name.endsWith('…'));
    }
    assert.equal(hasLoneSurrogateEscape(JSON.stringify(formattedPins)), false);

    const assembled = assemblePulsePayload({
      folderId: 'all', windowParam: '24h', totalActivePinsCount: 4, totalActiveSerpSlots: 4,
      pinsGainingCount: 1, totalSavesVelocity: 40, totalRepinsDelta: 5, freshRocketCount: 1,
      freshRocket14dCount: 1, domainlessViralTotalCount: 0, vaultSurgeTotalCount: 1,
      liveDomainCount: 1, activeCreatorsCount: 1, matviewKpis: null,
      breakoutPinsTop250: [makeCompactPin('1001')], freshRocketPinsTop100: [makeCompactPin('1002')],
      vaultSurgePinsFormatted: [makeCompactPin('1003')], generatedAt: '2026-12-29T01:00:00.000Z'
    });
    assert.equal('payload_budget' in assembled, false);
    assertExactTruncationBytes(assembled);
    assert.deepEqual(assembled.truncation, {
      is_truncated: false, stripped_verbose_fields: false, trim_rounds: 0,
      payload_bytes: utf8Bytes(assembled), max_bytes: PULSE_MAX_PAYLOAD_BYTES,
      breakout_pins_total: 1, breakout_pins_returned: 1, fresh_rocket_pins_total: 1, fresh_rocket_pins_returned: 1,
      vault_surge_pins_total: 1, vault_surge_pins_returned: 1
    });

    let mockedSlots = 180;
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES;
      if (/base_serp_and_tracked AS MATERIALIZED/i.test(q)) {
        return [{
          total_active_serp_pins: 180, total_active_serp_slots: mockedSlots, pins_gaining_in_window: 2,
          total_window_saves_gain: 90, total_24h_saves_velocity: 90, fresh_rocket_pins_30d_count: 1,
          vault_surge_pins_count: 1, active_domains_24h: 2,
          winning_pins: [
            {
              pin_id: '263000000001', has_active_serp: true, is_fresh_30d: true, is_hydrated: true,
              title: straddle104, board_name: straddleBoard47, clean_domain: 'pulse.example', domain: 'pulse.example',
              save_count: 120, daily_save_velocity: 50, delta_saves_24h: 50, gains_3d: 50, ws_win_gain: 50,
              serp_keywords: [{ keyword_id: 1, keyword_text: 'decor', keyword_slug: 'decor', rank_position: 1, is_displaced: false }]
            },
            {
              pin_id: '263000000002', has_active_serp: false, has_displaced_serp: true, is_vault_only: true, is_hydrated: true,
              title: straddle105, board_name: straddleBoard48, clean_domain: 'vault.example', domain: 'vault.example',
              save_count: 200, daily_save_velocity: 40, delta_saves_24h: 40, gains_3d: 40, ws_win_gain: 40,
              serp_keywords: [{ keyword_id: 2, keyword_text: 'craft', keyword_slug: 'craft', last_known_rank: 5, is_displaced: true }]
            }
          ]
        }];
      }
      return [];
    });

    const app = await createPooledTestApp({ sql });
    try {
      const headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' };
      await invalidateGlobalPulseCache(2);
      const res24 = await app.inject({ method: 'GET', url: '/api/pulse/24h?bypass_cache=1', headers });
      assert.equal(res24.statusCode, 200);
      assert.equal(hasLoneSurrogateEscape(res24.body), false, 'Live /api/pulse/24h wire must contain 0 lone surrogate escapes');
      const body24 = res24.json();
      assertExactTruncationBytes(body24);
      for (const p of body24.breakout_pins) assert.deepEqual([p.title.isWellFormed(), p.board_name.isWellFormed()], [true, true]);
      assert.deepEqual(
        [body24.truncation.is_truncated, body24.truncation.stripped_verbose_fields, body24.truncation.trim_rounds, body24.truncation.max_bytes],
        [false, false, 0, PULSE_MAX_PAYLOAD_BYTES]
      );

      mockedSlots = 2501;
      const res3d = await app.inject({ method: 'GET', url: '/api/pulse/3d?bypass_cache=1', headers });
      assert.equal(res3d.statusCode, 200);
      const body3d = res3d.json();
      assertExactTruncationBytes(body3d);
      assert.deepEqual([body3d.truncation.is_truncated, body3d.truncation.stripped_verbose_fields, body3d.truncation.trim_rounds], [true, false, 0]);
    } finally {
      await invalidateGlobalPulseCache(2);
      await app.close();
    }
  });

  it('wires /radar SSR HTML and radar client app reactive isPulseTruncated & pulseTruncationSummary banner', async () => {
    const html = getRadarPageHtml('pulse', '');
    const clientJs = getRadarClientAppScript();
    assert.ok(html.includes('x-if="isPulseTruncated"') && html.includes('x-text="pulseTruncationSummary"'));
    assert.equal(html.includes('x-html'), false, '/radar SSR HTML must have 0 x-html');
    assert.ok(clientJs.includes('isPulseTruncated') && clientJs.includes('pulseTruncationSummary'));

    let nextBody = {
      success: true, kpis: { total_active_serp_slots: 3200 },
      breakout_pins: [makeCompactPin('701')], fresh_rocket_pins: [], vault_surge_pins: [],
      truncation: {
        is_truncated: true, stripped_verbose_fields: false, trim_rounds: 2,
        payload_bytes: 800_000, max_bytes: PULSE_MAX_PAYLOAD_BYTES,
        breakout_pins_total: 250, breakout_pins_returned: 90,
        fresh_rocket_pins_total: 40, fresh_rocket_pins_returned: 40,
        vault_surge_pins_total: 20, vault_surge_pins_returned: 12
      }
    };
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('radar').code, factoryExpr: 'window.radarApp()',
      pathname: '/radar', pageData: { initialTab: 'pulse', folderId: '' },
      fetchImpl: async () => new Response(JSON.stringify(nextBody), { status: 200, headers: { 'content-type': 'application/json' } })
    });
    const vm = rig.appInstance;
    await vm.init();
    assert.equal(vm.isPulseTruncated, true);
    assert.match(vm.pulseTruncationSummary, /Breakouts 90\/250.*Vault Surges 12\/20.*2,500/);

    nextBody = { ...nextBody, kpis: { total_active_serp_slots: 100 }, truncation: { ...nextBody.truncation, is_truncated: false } };
    await vm.loadPulse(true);
    assert.deepEqual([vm.isPulseTruncated, vm.pulseTruncationSummary], [false, '']);
  });
});

describe('263.2 enforcePulsePayloadByteBudgetForTest Fuzz, Surrogate Safety & Boundary Invariants', () => {
  it('handles untrimmed, SERP-slot-capped (2500 vs 2501), maxBytes fuzz, multi-digit empty envelope & giant-filter overflow', () => {
    const untrimmed = makeBasePulsePayload({
      slots: 2500, breakout: [makeVerbosePin('1', 60), makeVerbosePin('2', 60)], fresh: [makeCompactPin('3')], vault: [makeCompactPin('4')]
    });
    enforcePulsePayloadByteBudgetForTest(untrimmed, 16_384);
    assertExactTruncationBytes(untrimmed);
    assert.deepEqual([untrimmed.truncation.is_truncated, untrimmed.truncation.stripped_verbose_fields, untrimmed.truncation.trim_rounds], [false, false, 0]);
    assert.equal(typeof untrimmed.breakout_pins[0].description, 'string');

    const serpCapped = makeBasePulsePayload({ slots: 2501, breakout: [makeCompactPin('10')], fresh: [makeCompactPin('11')] });
    enforcePulsePayloadByteBudgetForTest(serpCapped, 16_384);
    assertExactTruncationBytes(serpCapped);
    assert.deepEqual([serpCapped.truncation.is_truncated, serpCapped.truncation.stripped_verbose_fields, serpCapped.truncation.trim_rounds], [true, false, 0]);

    for (const badLimit of [true, false, NaN, -1, 0, Infinity, null, '2048']) {
      const p = makeBasePulsePayload({ slots: 50, breakout: [makeCompactPin('fuzz')] });
      enforcePulsePayloadByteBudgetForTest(p, badLimit);
      assertExactTruncationBytes(p);
      assert.equal(p.truncation.max_bytes, PULSE_MAX_PAYLOAD_BYTES, `maxBytes=${String(badLimit)} must fall back to default`);
    }
    for (const smallLimit of [500, 1024, 4095, 4096]) {
      const p = makeBasePulsePayload({ slots: 50, breakout: [makeCompactPin('floor')] });
      enforcePulsePayloadByteBudgetForTest(p, smallLimit);
      assertExactTruncationBytes(p);
      assert.equal(p.truncation.max_bytes, 4096, `maxBytes=${smallLimit} must clamp to 4096 floor`);
    }

    const realisticEmpty = assemblePulsePayload({
      folderId: 'all', windowParam: '24h', totalActivePinsCount: 12_345_678, totalActiveSerpSlots: 2500,
      pinsGainingCount: 987_654, totalSavesVelocity: 98_765_432.55, totalRepinsDelta: 4_321_987,
      freshRocketCount: 123_456, freshRocket14dCount: 65_432, domainlessViralTotalCount: 345_678,
      vaultSurgeTotalCount: 234_567, liveDomainCount: 54_321, activeCreatorsCount: 19_876, matviewKpis: null,
      breakoutPinsTop250: [], freshRocketPinsTop100: [], vaultSurgePinsFormatted: [], generatedAt: '2026-12-29T01:00:00.000Z'
    });
    enforcePulsePayloadByteBudgetForTest(realisticEmpty, 4096);
    assertExactTruncationBytes(realisticEmpty);
    assert.deepEqual([realisticEmpty.truncation.is_truncated, realisticEmpty.truncation.payload_bytes < 4096], [false, true]);

    const giantFilter = makeBasePulsePayload({ slots: 10, filters: { folder_id: 'f'.repeat(5000), window: '24h' } });
    enforcePulsePayloadByteBudgetForTest(giantFilter, 4096);
    assertExactTruncationBytes(giantFilter, { expectUnderLimit: false });
    assert.ok(giantFilter.truncation.payload_bytes >= 4096);
    assert.deepEqual([giantFilter.truncation.is_truncated, giantFilter.truncation.trim_rounds], [true, 0]);
  });

  it('strips verbose fields surrogate-safely, triggers boundary trim, and handles UTF-8 multibyte multi-round slicing', () => {
    const straddle105 = `${'A'.repeat(104)}🚀Z`;
    const verboseOnly = makeBasePulsePayload({
      slots: 50,
      breakout: [makeVerbosePin('21', 480, straddle105), makeVerbosePin('22', 480), makeVerbosePin('23', 480), makeVerbosePin('24', 480)],
      fresh: [makeVerbosePin('25', 480), makeVerbosePin('26', 480)]
    });
    enforcePulsePayloadByteBudgetForTest(verboseOnly, Math.max(4096, utf8Bytes(verboseOnly) - 600));
    assertExactTruncationBytes(verboseOnly);
    assert.deepEqual([verboseOnly.truncation.is_truncated, verboseOnly.truncation.stripped_verbose_fields, verboseOnly.truncation.trim_rounds], [true, true, 0]);
    const [p0, p1] = [verboseOnly.breakout_pins[0], verboseOnly.breakout_pins[1]];
    assert.deepEqual([p0.title.isWellFormed(), p0.title.length, hasLoneSurrogateEscape(JSON.stringify(verboseOnly))], [true, 104, false]);
    assert.deepEqual(
      ['description' in p1, 'alt_text' in p1, p1.title.length, p1.annotations.length, p1.visual_annotations.length, p1.keywords.length, p1.campaigns.length],
      [false, false, 105, 4, 4, 2, 3]
    );

    const boundarySlice = makeBasePulsePayload({
      slots: 80, breakout: Array.from({ length: 35 }, (_, i) => makeCompactPin(`b${i}`, ` ${'🚀'.repeat(12)}`))
    });
    const preTruncBytes = utf8Bytes(boundarySlice);
    assert.ok(preTruncBytes > 4096);
    enforcePulsePayloadByteBudgetForTest(boundarySlice, preTruncBytes + 120);
    assertExactTruncationBytes(boundarySlice);
    assert.deepEqual([boundarySlice.truncation.is_truncated, boundarySlice.truncation.stripped_verbose_fields], [true, false]);
    assert.ok(boundarySlice.truncation.trim_rounds >= 1 && boundarySlice.truncation.breakout_pins_returned < 35);

    const multiRound = makeBasePulsePayload({
      slots: 300,
      breakout: Array.from({ length: 40 }, (_, i) => makeVerbosePin(`mb${i}`, 200)),
      fresh: Array.from({ length: 25 }, (_, i) => makeVerbosePin(`mf${i}`, 180)),
      vault: Array.from({ length: 30 }, (_, i) => ({ ...makeCompactPin(`mv${i}`, ' 日本語✨'), description: 'Z'.repeat(160) }))
    });
    enforcePulsePayloadByteBudgetForTest(multiRound, 4096);
    assertExactTruncationBytes(multiRound);
    assert.deepEqual([multiRound.truncation.is_truncated, multiRound.truncation.stripped_verbose_fields, multiRound.truncation.trim_rounds >= 2], [true, true, true]);
    assert.deepEqual(
      [multiRound.breakout_pins.length, multiRound.fresh_rocket_pins.length, multiRound.vault_surge_pins.length],
      [multiRound.truncation.breakout_pins_returned, multiRound.truncation.fresh_rocket_pins_returned, multiRound.truncation.vault_surge_pins_returned]
    );
  });
});

describe('263.3 Workspace-Partitioned Epoch Fencing & Scaled edgeCache (2048 / 2048 / 4096)', () => {
  it('holds >1500 multi-WS keys at 2048 capacity / 64MiB and isolates ws:${wid}: invalidation', async () => {
    await invalidateEdgeCache();
    try {
      const stats0 = getWorkspaceCacheRegistryStats().caches.edgeCache;
      assert.deepEqual([stats0.max_entries, stats0.max_bytes, stats0.workspace_scoped], [2048, 64 * 1024 * 1024, true]);

      const fetchCounts = new Map();
      const loadKey = (key) => getCachedOrFetch(key, async () => {
        const next = (fetchCounts.get(key) || 0) + 1;
        fetchCounts.set(key, next);
        return { success: true, key, v: next };
      }, 60_000, 60_000);

      const [ws101Keys, ws102DomainKeys, ws102SettingsKeys] = [[], [], []];
      for (let i = 0; i < 400; i += 1) {
        ws101Keys.push(`ws:101:domains?p=${i}`, `ws:101:workspace_settings?p=${i}`);
        ws102DomainKeys.push(`ws:102:domains?p=${i}`);
        ws102SettingsKeys.push(`ws:102:workspace_settings?p=${i}`);
      }
      for (const k of [...ws101Keys, ...ws102DomainKeys, ...ws102SettingsKeys]) await loadKey(k);
      assert.equal(getWorkspaceCacheRegistryStats().caches.edgeCache.entries, 1600);

      await invalidateEdgeCache('ws:101:');
      assert.equal(getWorkspaceCacheRegistryStats().caches.edgeCache.entries, 800);
      for (const k of [...ws102DomainKeys, ...ws102SettingsKeys]) assert.equal((await loadKey(k)).v, 1);
      for (const k of [ws101Keys[0], ws101Keys[799]]) assert.equal((await loadKey(k)).v, 2);

      await invalidateWorkspaceEdgeCache(102, 'workspace_settings');
      for (const k of ws102DomainKeys) assert.equal((await loadKey(k)).v, 1);
      assert.deepEqual([(await loadKey(ws102SettingsKeys[0])).v, (await loadKey(ws102SettingsKeys[399])).v], [2, 2]);
    } finally {
      await invalidateEdgeCache();
    }
  });

  it('proves exact maxEntries=2048, maxKeyEpochs=2048, and maxPrefixEpochs=4096 with zero cross-workspace collateral drop', async () => {
    const probeKeyEpoch = async (count, probeKey, churnPrefix) => {
      await invalidateEdgeCache();
      const gate = mkDeferred();
      let fetches = 0;
      const pending = getCachedOrFetch(probeKey, async () => { fetches += 1; await gate.promise; return { success: true, v: fetches }; }, 60_000, 60_000);
      for (let i = 0; i < count; i += 1) await getCachedOrFetch(`${churnPrefix}${i}`, async () => ({ success: true, i }), 60_000, 60_000, { forceRefresh: true });
      gate.resolve();
      assert.equal((await pending).v, 1);
      const followUp = await getCachedOrFetch(probeKey, async () => ({ success: true, v: ++fetches }), 60_000, 60_000);
      return { fetches, followUpVersion: followUp.v };
    };

    await invalidateEdgeCache();
    try {
      let k0Fetches = 0;
      await getCachedOrFetch('ws:905:domains?k=0', async () => ({ success: true, k: ++k0Fetches }), 60_000, 60_000);
      for (let i = 1; i < 2048; i += 1) await getCachedOrFetch(`ws:905:domains?k=${i}`, async () => ({ success: true, k: i }), 60_000, 60_000);
      assert.equal(getWorkspaceCacheRegistryStats().caches.edgeCache.entries, 2048);
      await getCachedOrFetch('ws:905:domains?k=0', async () => ({ success: true, k: ++k0Fetches }), 60_000, 60_000);
      assert.equal(k0Fetches, 1);
      await getCachedOrFetch('ws:905:domains?k=2048', async () => ({ success: true, k: 2048 }), 60_000, 60_000);
      let k1Refetched = false;
      await getCachedOrFetch('ws:905:domains?k=1', async () => { k1Refetched = true; return { success: true, k: 1 }; }, 60_000, 60_000);
      assert.equal(k1Refetched, true);

      assert.deepEqual(await probeKeyEpoch(2048, 'ws:910:domains?probe=eq', 'ws:910:domains?k='), { fetches: 1, followUpVersion: 1 });
      assert.deepEqual(await probeKeyEpoch(2049, 'ws:910:domains?probe=gt', 'ws:910:domains?k='), { fetches: 2, followUpVersion: 2 });
      assert.deepEqual(await probeKeyEpoch(2049, 'ws:910:domains?probe=sib', 'ws:912:domains?k='), { fetches: 1, followUpVersion: 1 });

      const probePrefixCap = async (count) => {
        await invalidateEdgeCache();
        const [gateSame, gateSib] = [mkDeferred(), mkDeferred()];
        let [sameF, sibF] = [0, 0];
        const pSame = getCachedOrFetch('ws:915:domains?p=1', async () => { sameF += 1; await gateSame.promise; return { success: true, v: sameF }; }, 60_000, 60_000);
        const pSib = getCachedOrFetch('ws:916:domains?p=1', async () => { sibF += 1; await gateSib.promise; return { success: true, v: sibF }; }, 60_000, 60_000);
        await invalidateWorkspaceEdgeCache(915, Array.from({ length: count }, (_, i) => `zcap_${i}`));
        gateSame.resolve();
        gateSib.resolve();
        await Promise.all([pSame, pSib]);
        const fSame = await getCachedOrFetch('ws:915:domains?p=1', async () => ({ success: true, v: ++sameF }), 60_000, 60_000);
        const fSib = await getCachedOrFetch('ws:916:domains?p=1', async () => ({ success: true, v: ++sibF }), 60_000, 60_000);
        return { same: fSame.v, sib: fSib.v };
      };
      assert.deepEqual(await probePrefixCap(4096), { same: 1, sib: 1 }, '4,096 prefixes must NOT prune (proves maxPrefixEpochs >= 4096)');
      assert.deepEqual(await probePrefixCap(4097), { same: 2, sib: 1 }, '4,097th prefix prunes ws:915 ONLY while ws:916 survives (proves maxPrefixEpochs === 4096)');
    } finally {
      await invalidateEdgeCache();
    }
  });

  it('proves 40 sibling workspaces x 16 prefixes (640 > 512) drop 0 singleflight or SWR writes in Workspace 1', async () => {
    let nowMs = 1_000_000;
    const cache = new TtlSingleflightCache({ maxEntries: 64, maxPrefixEpochs: 512, defaultTtlMs: 1000, defaultStaleMs: 5000, nowFn: () => nowMs });
    cache.set('ws:1:domains?swr=1', { v: 'stale_v1' });
    nowMs += 1500;

    const [sfGate, swrGate, ws2Gate] = [mkDeferred(), mkDeferred(), mkDeferred()];
    let bgSwrPromise = null;
    const sfPending = cache.getOrFetch('ws:1:domains?sf=1', async () => { await sfGate.promise; return { v: 'sf_fresh' }; });
    const swrHit = await cache.getOrFetchWithMeta('ws:1:domains?swr=1', async () => { await swrGate.promise; return { v: 'swr_fresh' }; }, { onBackgroundPromise: (p) => { bgSwrPromise = p; } });
    assert.deepEqual([swrHit.stale, swrHit.value.v], [true, 'stale_v1']);
    const ws2Pending = cache.getOrFetch('ws:2:domains?victim=1', async () => { await ws2Gate.promise; return { v: 'ws2_stale' }; });

    for (let wid = 2; wid <= 41; wid += 1) {
      for (let p = 0; p < 16; p += 1) cache.invalidateWorkspace(wid, `pfx_${p}`);
    }
    assert.equal(cache.minEvictedEpoch, 0, 'Workspace-scoped pruning must NEVER elevate globalMinEvictedEpoch');

    sfGate.resolve();
    swrGate.resolve();
    ws2Gate.resolve();
    await Promise.all([sfPending, bgSwrPromise, ws2Pending]);
    assert.deepEqual([cache.get('ws:1:domains?sf=1'), cache.get('ws:1:domains?swr=1'), cache.get('ws:2:domains?victim=1')], [{ v: 'sf_fresh' }, { v: 'swr_fresh' }, undefined]);

    const gGate = mkDeferred();
    const gPending = cache.getOrFetch('ws:1:domains?global_fence=1', async () => { await gGate.promise; return { v: 'blocked' }; });
    for (let i = 0; i < 513; i += 1) cache.invalidate(`global_pfx_${i}`);
    assert.ok(cache.minEvictedEpoch > 0, 'Global prefix eviction must elevate globalMinEvictedEpoch');
    gGate.resolve();
    await gPending;
    assert.equal(cache.get('ws:1:domains?global_fence=1'), undefined);

    await invalidateEdgeCache();
    try {
      await getCachedOrFetch('ws:1:domains?edge_swr=1', async () => ({ success: true, v: 1 }), 15, 60_000);
      await new Promise((r) => setTimeout(r, 25));
      const [eSfGate, eSwrGate] = [mkDeferred(), mkDeferred()];
      let eSwrDone;
      const eSwrFinished = new Promise((r) => { eSwrDone = r; });
      const eSfPending = getCachedOrFetch('ws:1:domains?edge_sf=1', async () => { await eSfGate.promise; return { success: true, v: 1 }; }, 60_000, 60_000);
      const eSwrStale = await getCachedOrFetch('ws:1:domains?edge_swr=1', async () => { await eSwrGate.promise; setTimeout(eSwrDone, 0); return { success: true, v: 2 }; }, 60_000, 60_000);
      assert.equal(eSwrStale.v, 1);

      for (let wid = 2; wid <= 41; wid += 1) await invalidateWorkspaceEdgeCache(wid, Array.from({ length: 16 }, (_, p) => `epfx_${p}`));
      eSfGate.resolve();
      eSwrGate.resolve();
      await Promise.all([eSfPending, eSwrFinished]);
      await new Promise((r) => setTimeout(r, 15));

      let [sfRefetch, swrRefetch] = [0, 0];
      const sfCheck = await getCachedOrFetch('ws:1:domains?edge_sf=1', async () => ({ success: true, v: ++sfRefetch + 10 }), 60_000, 60_000);
      const swrCheck = await getCachedOrFetch('ws:1:domains?edge_swr=1', async () => ({ success: true, v: ++swrRefetch + 10 }), 60_000, 60_000);
      assert.deepEqual([sfCheck.v, sfRefetch, swrCheck.v, swrRefetch], [1, 0, 2, 0]);
    } finally {
      await invalidateEdgeCache();
    }
  });
});
