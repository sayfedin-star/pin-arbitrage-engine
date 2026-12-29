/**
 * tests/263-pr14-l14-pulse-truncation-and-edge-cache.test.mjs
 *
 * PR-14 Pillar D (L14) Behavioral Regression Suite (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. Typed `PULSE_24H_200_SCHEMA.properties.truncation` (11 keys) & dead `payload_budget` retirement
 *  2. Live Fastify `/api/pulse/24h` & `/api/pulse/3d` + `assemblePulsePayload` serialization invariants
 *  3. `enforcePulsePayloadByteBudgetForTest`: untrimmed, SERP-slot-capped (>2500), verbose-stripped,
 *     boundary-pushed (attaching `truncation` >= limit), UTF-8 multibyte, and multi-round sliced payloads
 *  4. `edgeCache` `2,048` entries & `2,048` `maxKeyEpochs` exact behavioral proof + `> 1,500`-key
 *     multi-workspace `ws:${wid}:` prefix invalidation with zero sibling workspace eviction
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PULSE_24H_200_SCHEMA } from '../src/routes/schemas/domains-pulse-schema.mjs';
import {
  assemblePulsePayload,
  enforcePulsePayloadByteBudgetForTest
} from '../src/modules/pulse/pulse-payload-builder.mjs';
import {
  PULSE_MAX_PAYLOAD_BYTES,
  getWorkspaceCacheRegistryStats,
  invalidateGlobalPulseCache
} from '../src/lib/cache-registry.mjs';
import {
  getCachedOrFetch,
  invalidateEdgeCache,
  invalidateWorkspaceEdgeCache
} from '../src/http/security-and-response.mjs';
import { TEST_API_KEY, createMockSql } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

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

function assertExactTruncationBytes(payload, { expectUnderLimit = true } = {}) {
  assert.ok(payload?.truncation && typeof payload.truncation === 'object', 'payload.truncation must exist');
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'payload_budget'), false, 'payload_budget must not be emitted');
  for (const key of ALL_TRUNCATION_KEYS) {
    assert.equal(Object.prototype.hasOwnProperty.call(payload.truncation, key), true, `truncation.${key} missing`);
  }
  assert.equal(typeof payload.truncation.is_truncated, 'boolean');
  assert.equal(typeof payload.truncation.stripped_verbose_fields, 'boolean');
  for (const key of TRUNCATION_INT_KEYS) {
    assert.equal(Number.isInteger(payload.truncation[key]), true, `truncation.${key} must be an integer`);
  }
  const actualBytes = utf8Bytes(payload);
  assert.equal(payload.truncation.payload_bytes, actualBytes, 'payload_bytes must equal exact UTF-8 JSON byteLength');
  if (expectUnderLimit) {
    assert.ok(payload.truncation.payload_bytes < payload.truncation.max_bytes, 'payload_bytes must be strictly < max_bytes');
  }
}

const makeCompactPin = (id, pad = '') => ({
  pin_id: String(id), title: `Pin ${id}${pad}`, clean_domain: 'example.test', save_count: 120, daily_save_velocity: 24
});

const makeVerbosePin = (id, descLen = 320) => ({
  pin_id: String(id), title: `Verbose Pin ${id} ${'T'.repeat(130)}`,
  description: 'D'.repeat(descLen), alt_text: 'A'.repeat(120),
  annotations: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'], visual_annotations: ['v1', 'v2', 'v3', 'v4', 'v5'],
  keywords: [{ keyword_id: 1 }, { keyword_id: 2 }, { keyword_id: 3 }],
  campaigns: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }],
  clean_domain: 'verbose.example', save_count: 250, daily_save_velocity: 42
});

const makeBasePulsePayload = ({ slots = 120, breakout = [], fresh = [], vault = [] } = {}) => ({
  success: true,
  generated_at: '2026-12-29T00:00:00.000Z',
  filters: { folder_id: 'all', window: '24h' },
  kpis: { window: '24h', total_active_serp_slots: slots },
  breakout_pins: breakout,
  fresh_rocket_pins: fresh,
  vault_surge_pins: vault
});

describe('263.1 PULSE_24H_200_SCHEMA Contract & Fastify /api/pulse/:window Serialization', () => {
  it('retires payload_budget, defines all 11 typed truncation fields, and serializes cleanly via Fastify /api/pulse/24h & 3d', async () => {
    assert.equal(PULSE_24H_200_SCHEMA.properties.payload_budget, undefined);
    const truncSchema = PULSE_24H_200_SCHEMA.properties.truncation;
    assert.deepEqual(truncSchema.type, ['object', 'null']);
    assert.equal(truncSchema.additionalProperties, true);
    assert.deepEqual(Object.keys(truncSchema.properties).sort(), [...ALL_TRUNCATION_KEYS].sort());
    assert.deepEqual(truncSchema.properties.is_truncated, { type: 'boolean' });
    assert.deepEqual(truncSchema.properties.stripped_verbose_fields, { type: 'boolean' });
    for (const key of TRUNCATION_INT_KEYS) {
      assert.deepEqual(truncSchema.properties[key], { type: ['integer', 'null'] }, `Schema mismatch on ${key}`);
    }

    const assembled = assemblePulsePayload({
      folderId: 'all', windowParam: '24h', totalActivePinsCount: 4, totalActiveSerpSlots: 4,
      pinsGainingCount: 1, totalSavesVelocity: 40, totalRepinsDelta: 5, freshRocketCount: 1,
      freshRocket14dCount: 1, domainlessViralTotalCount: 0, vaultSurgeTotalCount: 1,
      liveDomainCount: 1, activeCreatorsCount: 1, matviewKpis: null,
      breakoutPinsTop250: [makeCompactPin('1001')],
      freshRocketPinsTop100: [makeCompactPin('1002')],
      vaultSurgePinsFormatted: [makeCompactPin('1003')],
      generatedAt: '2026-12-29T01:00:00.000Z'
    });
    assertExactTruncationBytes(assembled);
    assert.deepEqual(assembled.truncation, {
      is_truncated: false, stripped_verbose_fields: false, trim_rounds: 0,
      payload_bytes: utf8Bytes(assembled), max_bytes: PULSE_MAX_PAYLOAD_BYTES,
      breakout_pins_total: 1, breakout_pins_returned: 1,
      fresh_rocket_pins_total: 1, fresh_rocket_pins_returned: 1,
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
              title: 'Fastify Pulse Pin', clean_domain: 'pulse.example', domain: 'pulse.example',
              save_count: 120, daily_save_velocity: 50, delta_saves_24h: 50, gains_3d: 50, ws_win_gain: 50,
              serp_keywords: [{ keyword_id: 1, keyword_text: 'decor', keyword_slug: 'decor', rank_position: 1, is_displaced: false }]
            },
            {
              pin_id: '263000000002', has_active_serp: false, has_displaced_serp: true, is_vault_only: true, is_hydrated: true,
              title: 'Vault Pulse Pin', clean_domain: 'vault.example', domain: 'vault.example',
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
      const body24 = res24.json();
      assertExactTruncationBytes(body24);
      assert.deepEqual(
        [body24.truncation.is_truncated, body24.truncation.stripped_verbose_fields, body24.truncation.trim_rounds, body24.truncation.max_bytes],
        [false, false, 0, PULSE_MAX_PAYLOAD_BYTES]
      );
      assert.deepEqual(
        [
          body24.truncation.breakout_pins_total, body24.truncation.breakout_pins_returned,
          body24.truncation.fresh_rocket_pins_total, body24.truncation.fresh_rocket_pins_returned,
          body24.truncation.vault_surge_pins_total, body24.truncation.vault_surge_pins_returned
        ],
        [2, 2, 1, 1, 1, 1]
      );

      mockedSlots = 2501;
      const res3d = await app.inject({ method: 'GET', url: '/api/pulse/3d?bypass_cache=1', headers });
      assert.equal(res3d.statusCode, 200);
      const body3d = res3d.json();
      assertExactTruncationBytes(body3d);
      assert.deepEqual(
        [body3d.truncation.is_truncated, body3d.truncation.stripped_verbose_fields, body3d.truncation.trim_rounds],
        [true, false, 0]
      );
    } finally {
      await invalidateGlobalPulseCache(2);
      await app.close();
    }
  });
});

describe('263.2 enforcePulsePayloadByteBudgetForTest Exact Telemetry & Boundary Invariants', () => {
  it('handles untrimmed, SERP-slot-capped (2500 vs 2501), stray payload_budget removal, and verbose-stripped payloads', () => {
    const untrimmed = {
      ...makeBasePulsePayload({
        slots: 2500,
        breakout: [makeVerbosePin('1', 60), makeVerbosePin('2', 60)],
        fresh: [makeCompactPin('3')],
        vault: [makeCompactPin('4')]
      }),
      payload_budget: { legacy: true }
    };
    enforcePulsePayloadByteBudgetForTest(untrimmed, 16_384);
    assertExactTruncationBytes(untrimmed);
    assert.deepEqual(
      [untrimmed.truncation.is_truncated, untrimmed.truncation.stripped_verbose_fields, untrimmed.truncation.trim_rounds],
      [false, false, 0]
    );
    assert.equal(typeof untrimmed.breakout_pins[0].description, 'string', 'Untrimmed payload must preserve verbose fields');
    assert.deepEqual(
      [
        untrimmed.truncation.breakout_pins_total, untrimmed.truncation.breakout_pins_returned,
        untrimmed.truncation.fresh_rocket_pins_total, untrimmed.truncation.fresh_rocket_pins_returned,
        untrimmed.truncation.vault_surge_pins_total, untrimmed.truncation.vault_surge_pins_returned
      ],
      [2, 2, 1, 1, 1, 1]
    );

    const serpCapped = makeBasePulsePayload({ slots: 2501, breakout: [makeCompactPin('10')], fresh: [makeCompactPin('11')] });
    enforcePulsePayloadByteBudgetForTest(serpCapped, 16_384);
    assertExactTruncationBytes(serpCapped);
    assert.deepEqual(
      [serpCapped.truncation.is_truncated, serpCapped.truncation.stripped_verbose_fields, serpCapped.truncation.trim_rounds, serpCapped.truncation.breakout_pins_returned],
      [true, false, 0, 1]
    );

    const verboseOnly = makeBasePulsePayload({
      slots: 50, breakout: [makeVerbosePin('21', 420), makeVerbosePin('22', 420)], fresh: [makeVerbosePin('23', 420)]
    });
    enforcePulsePayloadByteBudgetForTest(verboseOnly, utf8Bytes(verboseOnly) - 200);
    assertExactTruncationBytes(verboseOnly);
    assert.deepEqual(
      [verboseOnly.truncation.is_truncated, verboseOnly.truncation.stripped_verbose_fields, verboseOnly.truncation.trim_rounds],
      [true, true, 0]
    );
    assert.deepEqual(
      [
        verboseOnly.truncation.breakout_pins_total, verboseOnly.truncation.breakout_pins_returned,
        verboseOnly.truncation.fresh_rocket_pins_total, verboseOnly.truncation.fresh_rocket_pins_returned
      ],
      [2, 2, 1, 1]
    );
    const p0 = verboseOnly.breakout_pins[0];
    assert.deepEqual(
      ['description' in p0, 'alt_text' in p0, p0.title.length, p0.annotations.length, p0.visual_annotations.length, p0.keywords.length, p0.campaigns.length],
      [false, false, 105, 4, 4, 2, 3]
    );
  });

  it('triggers extra trim step on boundary payloads pushed >= limit by truncation, handles UTF-8 multibyte & multi-round slicing', () => {
    // Boundary payload (no verbose fields): pre-truncation < limit, attaching truncation pushes >= limit -> slice trim
    const boundarySlice = makeBasePulsePayload({
      slots: 80,
      breakout: Array.from({ length: 10 }, (_, i) => makeCompactPin(`b${i}`, ` ${'🚀'.repeat(12)}`))
    });
    const preTruncBytes = utf8Bytes(boundarySlice);
    const boundaryLimit = preTruncBytes + 120;
    assert.ok(preTruncBytes < boundaryLimit);
    enforcePulsePayloadByteBudgetForTest(boundarySlice, boundaryLimit);
    assertExactTruncationBytes(boundarySlice);
    assert.equal(boundarySlice.truncation.is_truncated, true);
    assert.equal(boundarySlice.truncation.stripped_verbose_fields, false);
    assert.ok(boundarySlice.truncation.trim_rounds >= 1);
    assert.equal(boundarySlice.truncation.breakout_pins_total, 10);
    assert.ok(boundarySlice.truncation.breakout_pins_returned < 10);

    // Boundary payload (with verbose fields): pre-truncation < limit, attaching truncation pushes >= limit -> verbose strip
    const boundaryStrip = makeBasePulsePayload({
      slots: 80,
      breakout: [makeVerbosePin('bs1', 260), makeVerbosePin('bs2', 260)]
    });
    const preStripBytes = utf8Bytes(boundaryStrip);
    enforcePulsePayloadByteBudgetForTest(boundaryStrip, preStripBytes + 100);
    assertExactTruncationBytes(boundaryStrip);
    assert.deepEqual(
      [boundaryStrip.truncation.is_truncated, boundaryStrip.truncation.stripped_verbose_fields, boundaryStrip.truncation.trim_rounds, boundaryStrip.truncation.breakout_pins_returned],
      [true, true, 0, 2]
    );

    // Multi-round sliced payload across all 3 arrays + UTF-8 multibyte chars
    const multiRound = makeBasePulsePayload({
      slots: 300,
      breakout: Array.from({ length: 40 }, (_, i) => makeVerbosePin(`mb${i}`, 200)),
      fresh: Array.from({ length: 25 }, (_, i) => makeVerbosePin(`mf${i}`, 180)),
      vault: Array.from({ length: 30 }, (_, i) => ({ ...makeCompactPin(`mv${i}`, ' 日本語✨'), description: 'Z'.repeat(160) }))
    });
    enforcePulsePayloadByteBudgetForTest(multiRound, 4096);
    assertExactTruncationBytes(multiRound);
    assert.equal(multiRound.truncation.is_truncated, true);
    assert.equal(multiRound.truncation.stripped_verbose_fields, true);
    assert.ok(multiRound.truncation.trim_rounds >= 2, `Expected >= 2 trim rounds, got ${multiRound.truncation.trim_rounds}`);
    assert.deepEqual(
      [multiRound.truncation.breakout_pins_total, multiRound.truncation.fresh_rocket_pins_total, multiRound.truncation.vault_surge_pins_total],
      [40, 25, 30]
    );
    assert.ok(multiRound.truncation.breakout_pins_returned < 40);
    assert.ok(multiRound.truncation.fresh_rocket_pins_returned < 25);
    assert.ok(multiRound.truncation.vault_surge_pins_returned < 30);
    assert.deepEqual(
      [multiRound.breakout_pins.length, multiRound.fresh_rocket_pins.length, multiRound.vault_surge_pins.length],
      [multiRound.truncation.breakout_pins_returned, multiRound.truncation.fresh_rocket_pins_returned, multiRound.truncation.vault_surge_pins_returned]
    );
  });
});

describe('263.3 edgeCache 2,048 Capacity, 2,048 maxKeyEpochs & Multi-Workspace Prefix Invalidation', () => {
  it('reports max_entries=2048 & max_bytes=64MiB, holds >1500 concurrent multi-WS keys, and isolates ws:${wid}: invalidation', async () => {
    await invalidateEdgeCache();
    try {
      const stats0 = getWorkspaceCacheRegistryStats().caches.edgeCache;
      assert.ok(stats0, 'edgeCache must be registered');
      assert.deepEqual([stats0.max_entries, stats0.max_bytes, stats0.workspace_scoped], [2048, 64 * 1024 * 1024, true]);

      const fetchCounts = new Map();
      const loadKey = (key) => getCachedOrFetch(key, async () => {
        const next = (fetchCounts.get(key) || 0) + 1;
        fetchCounts.set(key, next);
        return { success: true, key, v: next };
      }, 60_000, 60_000);

      const ws101Keys = [];
      const ws102DomainKeys = [];
      const ws102SettingsKeys = [];
      for (let i = 0; i < 400; i += 1) {
        ws101Keys.push(`ws:101:domains?p=${i}`, `ws:101:workspace_settings?p=${i}`);
        ws102DomainKeys.push(`ws:102:domains?p=${i}`);
        ws102SettingsKeys.push(`ws:102:workspace_settings?p=${i}`);
      }
      const allKeys = [...ws101Keys, ...ws102DomainKeys, ...ws102SettingsKeys];
      assert.equal(allKeys.length, 1600);

      for (const k of allKeys) await loadKey(k);
      assert.equal(getWorkspaceCacheRegistryStats().caches.edgeCache.entries, 1600);
      for (const k of allKeys) assert.equal((await loadKey(k)).v, 1);

      // Workspace-scoped ws:101: prefix invalidation evicts all 800 WS-101 keys & preserves all 800 WS-102 keys
      await invalidateEdgeCache('ws:101:');
      assert.equal(getWorkspaceCacheRegistryStats().caches.edgeCache.entries, 800);
      for (const k of [...ws102DomainKeys, ...ws102SettingsKeys]) {
        assert.equal((await loadKey(k)).v, 1, `Sibling key ${k} must survive ws:101: invalidation`);
      }
      for (const k of [ws101Keys[0], ws101Keys[399], ws101Keys[799]]) {
        assert.equal((await loadKey(k)).v, 2, `Evicted ws:101 key ${k} must refetch`);
      }

      // Sub-prefix WS-102 workspace_settings invalidation evicts only workspace_settings & preserves domains
      await invalidateWorkspaceEdgeCache(102, 'workspace_settings');
      for (const k of ws102DomainKeys) assert.equal((await loadKey(k)).v, 1);
      assert.deepEqual([(await loadKey(ws102SettingsKeys[0])).v, (await loadKey(ws102SettingsKeys[399])).v], [2, 2]);
    } finally {
      await invalidateEdgeCache();
    }
  });

  it('proves edgeCache exact maxEntries=2048 LRU boundary and exact maxKeyEpochs=2048 in-flight fencing boundary', async () => {
    const probeKeyEpochRetention = async (forceRefreshCount, probeKey, churnPrefix) => {
      await invalidateEdgeCache();
      let release = null;
      let fetches = 0;
      const pending = getCachedOrFetch(probeKey, () => {
        fetches += 1;
        return new Promise((resolve) => { release = () => resolve({ success: true, v: fetches }); });
      }, 60_000, 60_000);
      for (let i = 0; i < forceRefreshCount; i += 1) {
        await getCachedOrFetch(`${churnPrefix}${i}`, async () => ({ success: true, i }), 60_000, 60_000, { forceRefresh: true });
      }
      release();
      assert.equal((await pending).v, 1);
      const followUp = await getCachedOrFetch(probeKey, async () => {
        fetches += 1;
        return { success: true, v: fetches };
      }, 60_000, 60_000);
      return { fetches, followUpVersion: followUp.v };
    };

    await invalidateEdgeCache();
    try {
      // Exact maxEntries=2048 LRU boundary
      let k0Fetches = 0;
      await getCachedOrFetch('ws:905:domains?k=0', async () => { k0Fetches += 1; return { success: true, k: 0 }; }, 60_000, 60_000);
      for (let i = 1; i < 2048; i += 1) {
        await getCachedOrFetch(`ws:905:domains?k=${i}`, async () => ({ success: true, k: i }), 60_000, 60_000);
      }
      assert.equal(getWorkspaceCacheRegistryStats().caches.edgeCache.entries, 2048);
      await getCachedOrFetch('ws:905:domains?k=0', async () => { k0Fetches += 1; return { success: true, k: 0 }; }, 60_000, 60_000);
      assert.equal(k0Fetches, 1, 'Oldest key must survive at exact 2048 capacity');

      await getCachedOrFetch('ws:905:domains?k=2048', async () => ({ success: true, k: 2048 }), 60_000, 60_000);
      assert.equal(getWorkspaceCacheRegistryStats().caches.edgeCache.entries, 2048);
      let k1Refetched = false;
      await getCachedOrFetch('ws:905:domains?k=1', async () => { k1Refetched = true; return { success: true, k: 1 }; }, 60_000, 60_000);
      assert.equal(k1Refetched, true, '2049th key must evict coldest entry at 2048 cap');

      // Exact maxKeyEpochs=2048 boundary: 2048 retains in-flight write; 2049 prunes keyEpochs & rejects stale write
      const atCap = await probeKeyEpochRetention(2048, 'ws:910:domains?probe=exact2048', 'ws:911:domains?k=');
      assert.deepEqual(atCap, { fetches: 1, followUpVersion: 1 }, '2,048 key epochs must NOT prune (proves maxKeyEpochs >= 2048)');

      const overCap = await probeKeyEpochRetention(2049, 'ws:910:domains?probe=over2048', 'ws:912:domains?k=');
      assert.deepEqual(overCap, { fetches: 2, followUpVersion: 2 }, '2,049th key epoch must prune (proves maxKeyEpochs === 2048)');
    } finally {
      await invalidateEdgeCache();
    }
  });
});
