/**
 * tests/106-v6-session1-lease-and-guest-stress.test.mjs
 *
 * V6 Parallel Zone-A Guard, Guest Fallback, 4-Tier Guest Resolver & Settings UI Stress Suite:
 *   1. 20-shard parallel `runWorkspaceAuthSession`, `parallel_mode: true`, >1200 volume & `flushAuthTelemetryDelta` batching
 *   2. Global `auth_cooldown_until` immediately on 1st bare 429 or explicit `Retry-After` + 401/3x412 `cookie_health = 'expired'`
 *   3. Active cooldown instant Zero-Cookie Guest fallback in `crawlSeedRelatedPages` (0 cookies)
 *   4. 4-Tier Guest Resolver (`0 -> 1 -> 2 -> 3 -> 4`) & Atomic Same-Day Promotion CTE
 *   5. Session-1 invariants: 9-tag Write-Once, 25 forbidden metadata keys, non-latching `is_repin`, Pidgets `is_missing` guard
 *   6. Settings Studio UI Zone-A markup, strict UTC formatters, `boards.max_boards_per_keyword` & 0 legacy caps/aliases
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { getPinterestCircuitBreaker, resetAllPinterestCircuitBreakers } from '../src/lib/circuit-breaker.mjs';
import { pinterestRequestJson } from '../src/core/pinterest/client.mjs';
import { extractAnnotations } from '../src/core/pinterest/pin-formatter-annotations.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS, MAX_CANONICAL_ANNOTATIONS, sanitizeVisualAnnotations } from '../src/domain/pin-intelligence-titles.mjs';
import { FORBIDDEN_UMP_METADATA_KEYS, buildRichPinMetadataPayload } from '../src/domain/pin-intelligence-meta.mjs';
import { buildZoneAGuardTelemetry, createWorkspacePinterestAuthHooks, flushAuthTelemetryDelta, runWorkspaceAuthSession } from '../src/modules/workspaces/auth-session-guard.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { crawlSeedRelatedPages } from '../scripts/lib/cluster-intel-pages.mjs';
import { resolveGuestPinsFourTier } from '../src/modules/pins/guest-pin-resolver.mjs';
import { persistGuestSerpAndUnresolvedTx } from '../src/modules/keywords/serp-guest-store.mjs';
import { promoteUnresolvedGuestPinsBatch } from '../src/modules/pins/batch-writer-joins.mjs';
import { prepareBatchIngestionPayload } from '../src/modules/pins/ingest-normalizer.mjs';
import { normalizePinResourceDetails, upsertMasterCatalogNonDestructiveTx } from '../src/modules/pins/catalog-hydration.mjs';
import { isConfirmedDeletedPin } from '../src/modules/pins/ingest-normalizer-fields.mjs';
import { applyLiveTombstoneOverrides, tombstoneMasterPins } from '../src/modules/pins/tombstone.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const utcToday = () => new Date().toISOString().slice(0, 10);

function createParallelGuardSql(initialRow = {}) {
  const rows = new Map();
  const baseRow = (wid) => ({
    id: 1, workspace_id: wid, is_enabled: true, cookie_health: 'valid',
    auth_cooldown_until: null, auth_daily_date: utcToday(), auth_daily_requests: 0, ...initialRow
  });
  rows.set(Number(initialRow.workspace_id || 1), baseRow(Number(initialRow.workspace_id || 1)));

  const getRow = (wid) => {
    const id = Number(wid || 1);
    if (!rows.has(id)) rows.set(id, baseRow(id));
    return rows.get(id);
  };

  const sql = createMockSql((text, params) => {
    const q = text.replace(/\s+/g, ' ').trim();
    const now = Date.now();
    const today = utcToday();

    if (/^SELECT[\s\S]*FROM workspace_cookie_pool/i.test(q)) {
      const wid = /WHERE id =/i.test(q) ? Number(params[1]) : Number(params[0]);
      const row = rows.get(wid);
      return row ? [{ ...row }] : [];
    }

    if (/^UPDATE workspace_cookie_pool SET[\s\S]*auth_cooldown_until = GREATEST/i.test(q)) {
      const isCas = /aimd_target_rps/i.test(q);
      const sec = Number(isCas ? params[4] : params[0]);
      const cid = Number(isCas ? params[5] : params[1]);
      const wid = Number(isCas ? params[6] : params[2]);
      const row = getRow(wid);
      const prevCd = row.auth_cooldown_until ? Date.parse(row.auth_cooldown_until) : 0;
      row.auth_cooldown_until = new Date(Math.max(prevCd, now, now + sec * 1000)).toISOString();
      if (isCas) {
        row.aimd_target_rps = Number(params[0]);
        row.backoff_strike_count = Number(params[1]);
        row.aimd_generation = Number(row.aimd_generation || 1) + 1;
      }
      return [{ id: cid, aimd_target_rps: row.aimd_target_rps ?? 2.0, aimd_generation: row.aimd_generation ?? 1, backoff_strike_count: row.backoff_strike_count ?? 0, auth_cooldown_until: row.auth_cooldown_until }];
    }

    if (/^UPDATE workspace_cookie_pool SET auth_daily_requests =/i.test(q)) {
      const [count, wid] = [Number(params[0]), Number(params[3])];
      const row = getRow(wid);
      row.auth_daily_requests = row.auth_daily_date === today ? Number(row.auth_daily_requests || 0) + count : count;
      row.auth_daily_date = today;
      return [];
    }

    if (/^UPDATE workspace_cookie_pool SET cookie_health = 'expired'/i.test(q)) {
      getRow(params[2]).cookie_health = 'expired';
      return [];
    }

    if (/^UPDATE workspace_cookie_pool SET cookie_health = 'valid'/i.test(q)) {
      const row = getRow(params[1]);
      if (row.cookie_health === 'untested' || row.cookie_health === 'expired') row.cookie_health = 'valid';
      return [];
    }

    return [];
  });

  return { sql, getRow };
}

describe('106. V6 Session 1 Parallel Zone-A Guard, Fallback, 4-Tier Guest & Invariant Stress', () => {
  it('1. 20 concurrent fleet shards run in parallel (0 lease serialization, 0 false Guest drops, batched telemetry flush)', async () => {
    const { sql, getRow } = createParallelGuardSql({ workspace_id: 1, cookie_health: 'valid' });
    let activeZoneA = 0;
    let maxConcurrentActiveZoneA = 0;

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, idx) => runWorkspaceAuthSession(sql, 1, async (ctx) => {
        activeZoneA += 1;
        if (activeZoneA > maxConcurrentActiveZoneA) maxConcurrentActiveZoneA = activeZoneA;
        await sleep(15);
        await ctx.authHooks.onAuthSuccess();
        activeZoneA -= 1;
        return { shard: idx, ok: true };
      }, { cookieId: 1 }))
    );

    assert.ok(maxConcurrentActiveZoneA > 1, `Expected parallel execution across shards, got maxConcurrent=${maxConcurrentActiveZoneA}`);
    assert.equal(results.filter((r) => r.ok && !r.blocked).length, 20);
    assert.equal(getRow(1).auth_daily_requests, 20);
    assert.equal(sql.calls.some((c) => /auth_lease_/i.test(c.sql)), false);
    const telem = buildZoneAGuardTelemetry(getRow(1));
    assert.deepEqual(telem, {
      daily_requests: 20, daily_date: utcToday(), cooldown_until: null, is_cooling_down: false,
      parallel_mode: true, pool_size: 1, healthy_count: 1, cooling_count: 0, expired_count: 0
    });
    assert.equal('daily_cap' in telem || 'lease_active' in telem, false);

    // High-volume >1200 daily requests runs unblocked + flushAuthTelemetryDelta batches 20 reqs/flush (+ finally)
    const batchGuard = createParallelGuardSql({ workspace_id: 2, cookie_health: 'valid', auth_daily_requests: 1500 });
    const batchRes = await runWorkspaceAuthSession(batchGuard.sql, 2, async (ctx) => {
      for (let i = 0; i < 25; i++) await ctx.authHooks.onAuthSuccess();
      return { ok: true, dailyBefore: ctx.dailyRequests };
    }, { cookieId: 1 });
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.dailyBefore, 1500);
    const telUpdates = batchGuard.sql.calls.filter((c) => /UPDATE\s+workspace_cookie_pool\s+SET\s+auth_daily_requests\s*=/i.test(c.sql));
    assert.equal(telUpdates.length, 2, '25 auth successes must batch into strictly 2 UPDATEs (20 + 5)');
    assert.equal(batchGuard.getRow(2).auth_daily_requests, 1525);
    assert.equal(await flushAuthTelemetryDelta(batchGuard.sql, 2, { cookieId: 1, requests: 17 }), 17);
    assert.equal(batchGuard.getRow(2).auth_daily_requests, 1542);
  });

  it('2. Cooldown triggers immediately on 1st bare 429 or explicit Retry-After; 401 & 3x412 mark cookie_health=expired', async () => {
    // 2a. 1st bare 429 immediately triggers & persists cooldown (threshold = 1); 200 resets streak; consecutive 429s increment cleanly
    const streakGuard = createParallelGuardSql({ workspace_id: 3, cookie_health: 'valid' });
    const hooks = createWorkspacePinterestAuthHooks({ sql: streakGuard.sql, workspaceId: 3, cookieId: 1, cookieSource: 'workspace:3:pool:1' });
    const cd1 = await hooks.onAuthCooldown({ status: 429 });
    assert.deepEqual([cd1.triggered, cd1.persisted, hooks.getState().consecutive429Count], [true, true, 1]);
    assert.ok(Date.parse(streakGuard.getRow(3).auth_cooldown_until) >= Date.now() + 10_000, '1st bare 429 must apply graduated 15s cooldown');
    await hooks.onAuthSuccess();
    assert.equal(hooks.getState().consecutive429Count, 0);
    const cdAfterOk = await hooks.onAuthCooldown({ status: 429 });
    assert.deepEqual([cdAfterOk.triggered, cdAfterOk.persisted, hooks.getState().consecutive429Count], [true, true, 1]);
    const cd2 = await hooks.onAuthCooldown({ status: 429 });
    assert.deepEqual([cd2.triggered, cd2.persisted, hooks.getState().consecutive429Count], [true, true, 2]);
    assert.ok(Date.parse(streakGuard.getRow(3).auth_cooldown_until) >= Date.now() + 55_000);
    await hooks.flushTelemetry();

    // 2b. HTTP 429 with explicit Retry-After propagates 60-120s auth_cooldown_until & fast-exits 19 subsequent shards
    const { sql, getRow } = createParallelGuardSql({ workspace_id: 1, cookie_health: 'valid' });
    resetAllPinterestCircuitBreakers();
    const isolatedBreaker = getPinterestCircuitBreaker('www');
    let zoneACalls = 0;
    const t0 = performance.now();

    try {
      const first = await runWorkspaceAuthSession(sql, 1, async (ctx) => {
        zoneACalls += 1;
        const res = await pinterestRequestJson('https://www.pinterest.com/resource/BaseSearchResource/get/', {
          endpointKey: 'search_pins', cookie: 'csrftoken=tok123; _pinterest_sess=sess123',
          allowGuestRetry: false, authHooks: ctx.authHooks, circuitBreaker: isolatedBreaker, aimdController: null,
          fetchImpl: async () => new Response('{}', { status: 429, headers: { 'retry-after': '120' } })
        });
        return { shard: 0, status: res.status };
      }, { cookieId: 1 });
      assert.equal(first.status, 429);
      assert.ok(Date.parse(getRow(1).auth_cooldown_until) > Date.now() + 90_000);

      const rest = await Promise.all(
        Array.from({ length: 19 }, (_, idx) => runWorkspaceAuthSession(sql, 1, async () => {
          zoneACalls += 1;
          return { shard: idx + 1, ok: true };
        }, { cookieId: 1 }))
      );
      const elapsedMs = performance.now() - t0;
      const fastExited = rest.filter((r) => r?.blocked === true && r?.reason === 'cooldown_active');
      assert.equal(zoneACalls, 1, 'Zero additional Zone-A calls after 429 cooldown');
      assert.equal(fastExited.length, 19);
      assert.ok(elapsedMs < 1500, `Expected < 1500ms fast-exit, got ${elapsedMs.toFixed(1)}ms`);
    } finally {
      resetAllPinterestCircuitBreakers();
    }

    // 2c. HTTP 401 immediately expires vault cookie; HTTP 412 expires on 3rd consecutive 412
    const exp401 = createParallelGuardSql({ workspace_id: 4, cookie_health: 'valid' });
    await runWorkspaceAuthSession(exp401.sql, 4, async (ctx) => { await ctx.authHooks.onAuthExpired({ reason: 'HTTP_401' }); }, { cookieId: 1 });
    assert.equal(exp401.getRow(4).cookie_health, 'expired');
    const blocked401 = await runWorkspaceAuthSession(exp401.sql, 4, async () => ({ ok: true }), { cookieId: 1 });
    assert.deepEqual([blocked401.blocked, blocked401.reason, blocked401.cookieHealth], [true, 'cookie_unhealthy', 'expired']);

    const exp412 = createParallelGuardSql({ workspace_id: 5, cookie_health: 'valid' });
    await runWorkspaceAuthSession(exp412.sql, 5, async (ctx) => {
      assert.equal((await ctx.authHooks.onAuthFailure({ status: 412 })).handledExpiry, false);
      assert.equal((await ctx.authHooks.onAuthFailure({ status: 412 })).handledExpiry, false);
      assert.equal(exp412.getRow(5).cookie_health, 'valid');
      assert.equal((await ctx.authHooks.onAuthFailure({ status: 412 })).handledExpiry, true);
    }, { cookieId: 1 });
    assert.equal(exp412.getRow(5).cookie_health, 'expired');
  });

  it('3. Active cooldown causes instant Zero-Cookie Guest fallback in crawlSeedRelatedPages with zero cookies', async () => {
    const cooldownMs = Date.now() + 90_000;
    const { sql } = createParallelGuardSql({
      workspace_id: 1,
      cookie_health: 'valid',
      auth_cooldown_until: new Date(cooldownMs).toISOString()
    });

    const previewFetchCalls = [];
    const t0 = performance.now();
    const [directGuard, crawlRes] = await Promise.all([
      runWorkspaceAuthSession(sql, 1, async () => ({ shouldNotRun: true }), { cookieId: 1 }),
      crawlSeedRelatedPages({
        pinId: '555111222333', engineMode: 'personalized', maxPages: 1, usedAuthCookie: true, skipDelay: true,
        baseHeaders: { Cookie: 'csrftoken=tok; _pinterest_sess=sess; _auth=1' }, guestHeaders: {},
        seedAuthState: { cooldownUntilMs: cooldownMs },
        fetchImpl: async (url, init) => {
          previewFetchCalls.push({ url: String(url), cookie: init?.headers?.Cookie || init?.headers?.cookie || '' });
          return new Response(JSON.stringify({
            resource_response: {
              data: [{
                id: '666111222333', type: 'pin', title: 'Guest Fallback Pin', domain: 'example.org',
                link: 'https://example.org/craft',
                images: { '236x': { url: 'https://i.pinimg.com/236x/aa/bb/cc/aabbccddeeff00112233445566778899.jpg' }, '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/aabbccddeeff00112233445566778899.jpg' } }
              }]
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
      })
    ]);
    const elapsedMs = performance.now() - t0;

    assert.equal(directGuard.blocked, true);
    assert.equal(directGuard.reason, 'cooldown_active');
    assert.ok(elapsedMs < 500, `Expected instant fallback without lease wait, got ${elapsedMs.toFixed(1)}ms`);

    assert.equal(crawlRes.authCookieUnavailable, true);
    assert.deepEqual(crawlRes.enginesUsed, ['related_pin_feed']);
    assert.equal(crawlRes.candidatesMap.size, 1);
    assert.equal(crawlRes.candidatesMap.has('666111222333'), true);
    assert.equal(previewFetchCalls.length, 1);
    assert.ok(previewFetchCalls[0].url.includes('RelatedPinFeedResource'), 'Must degrade to Zero-Cookie RelatedPinFeedResource');
    assert.equal(previewFetchCalls[0].cookie, '', 'Guest fallback must send zero cookies');
  });

  it('4. 4-Tier Guest Resolver (0 -> 1 -> 2 -> 3 -> 4), Pidgets deduplication/Semaphore(2) & Same-Day Promotion CTE', async () => {
    const sigT0 = '10101010101010101010101010101010';
    const sigT2Ump = '20202020202020202020202020202020';
    const sigT2Pop = '30303030303030303030303030303030';
    const sigT4 = '40404040404040404040404040404040';

    const mockSql = createMockSql((text) => {
      if (/FROM jsonb_to_recordset[\s\S]*JOIN universal_master_pins ump/i.test(text)) return [{ image_signature: sigT2Ump, pin_id: '333000000001' }];
      if (/FROM keyword_popular_pins_history kpph/i.test(text)) return [{ image_signature: sigT2Pop, pin_id: '333000000002' }];
      return [];
    });

    let activePidgets = 0, maxConcurrentPidgets = 0;
    const pidgetsCreatorsCalled = [], tier3Entries = [];
    for (let i = 0; i < 28; i++) {
      const sig = `aa${i.toString(16).padStart(2, '0')}`.padEnd(32, 'b');
      tier3Entries.push({
        rawPin: { id: `e1_${i}`, image_signature: sig, pinner: { username: `creator_${String(i).padStart(2, '0')}` }, images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${sig}.jpg` } } },
        guest_rank_position: 10 + i
      });
    }
    const sigDupCreator = 'cc99'.padEnd(32, 'd');
    tier3Entries.push({
      rawPin: { id: 'e1_dup', image_signature: sigDupCreator, pinner: { username: 'creator_00' }, images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${sigDupCreator}.jpg` } } },
      guest_rank_position: 45
    });

    const entries = [
      { rawPin: { id: 'e1_t0', image_signature: sigT0, images: { '736x': { url: `https://i.pinimg.com/736x/10/10/10/${sigT0}.jpg` } } }, guest_rank_position: 1 },
      {
        rawPin: {
          id: 'e1_t1_blocked_ids',
          videos: { id: '111000000001' },
          board: { id: '111000000002' },
          pinner: { id: '111000000003' },
          seo_url: '/pin/111000000001/',
          story_pin_data: { metadata: { root_pin_id: '111000000002' } },
          origin_pin: { id: '111000000003' }
        },
        guest_rank_position: 2
      },
      { rawPin: { id: 'e1_t1', story_pin_data: { parent_pin: { id: '222000000009' } }, videos: { id: '999000000001' } }, guest_rank_position: 3 },
      { rawPin: { id: 'e1_t2a', image_signature: sigT2Ump, images: { '736x': { url: `https://i.pinimg.com/736x/20/20/20/${sigT2Ump}.jpg` } } }, guest_rank_position: 4 },
      { rawPin: { id: 'e1_t2b', image_signature: sigT2Pop, images: { '736x': { url: `https://i.pinimg.com/736x/30/30/30/${sigT2Pop}.jpg` } } }, guest_rank_position: 5 },
      ...tier3Entries,
      { rawPin: { id: 'e1_t4', image_signature: sigT4, images: { '736x': { url: `https://i.pinimg.com/736x/40/40/40/${sigT4}.jpg` } } }, guest_rank_position: 50 }
    ];

    resetAllPinterestCircuitBreakers();
    const isolatedPidgetsBreaker = getPinterestCircuitBreaker('pidgets');
    const res = await resolveGuestPinsFourTier(entries, {
      sql: mockSql, workspaceId: 1, keywordId: 42,
      rawAuthResults: [{ id: '100000000001', type: 'pin', image_signature: sigT0, images: { '736x': { url: `https://i.pinimg.com/736x/10/10/10/${sigT0}.jpg` } } }],
      router: {
        pidgetsBreaker: isolatedPidgetsBreaker,
        async requestJson(url) {
          activePidgets += 1;
          if (activePidgets > maxConcurrentPidgets) maxConcurrentPidgets = activePidgets;
          await sleep(5);
          activePidgets -= 1;
          const m = url.match(/\/users\/([^/]+)\/pins\//);
          const uname = m ? decodeURIComponent(m[1]) : '';
          pidgetsCreatorsCalled.push(uname);
          if (uname === 'creator_00') {
            return {
              ok: true,
              data: { data: { pins: [
                { id: '444000000001', repin_count: 77, images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${tier3Entries[0].rawPin.image_signature}.jpg` } } },
                { id: '444000000002', repin_count: 88, images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${sigDupCreator}.jpg` } } }
              ] } }
            };
          }
          return { ok: true, data: { data: { pins: [] } } };
        }
      }
    });

    assert.equal(res.stats.tier0_auth_dict_resolved, 1);
    assert.equal(res.stats.tier1_nested_resolved, 1);
    assert.ok(res.resolvedPins.some((p) => p.pin_id === '222000000009' && p.resolution_tier === 'tier1_nested_id'));
    assert.equal(res.resolvedPins.some((p) => ['111000000001', '111000000002', '111000000003'].includes(p.pin_id)), false);
    assert.equal(res.stats.tier2_ump_sig_resolved, 2);
    assert.equal(res.stats.tier3_pidgets_resolved, 2);
    assert.equal(res.stats.pidgets_creators_queried, 28);
    assert.equal(pidgetsCreatorsCalled.filter((u) => u === 'creator_00').length, 1);
    assert.ok(maxConcurrentPidgets >= 1 && maxConcurrentPidgets <= 2, `Semaphore(2) violated: ${maxConcurrentPidgets}`);

    const pidgetsResolved = res.resolvedPins.filter((p) => p.resolution_tier === 'tier3_pidgets');
    assert.equal(pidgetsResolved.length, 2);
    assert.ok(pidgetsResolved.every((p) => p._repin_source === 'pidgets'));

    assert.equal(mockSql.calls.some((c) => /INSERT INTO keyword_serp_(guest_unresolved|daily_history)/i.test(c.sql)), false, 'resolveGuestPinsFourTier must remain a pure resolver with 0 Tier-4 DB writes');
    assert.ok(res.unresolvedPins.some((u) => u.imageSignature === sigT4), 'Tier-4 unresolved entry must be returned for atomic transactional persistence');
    const tier4TxSql = createMockSql(() => []);
    await persistGuestSerpAndUnresolvedTx(tier4TxSql, {
      workspaceId: 1, keywordId: 42,
      unresolvedGuestPins: res.unresolvedPins.map((u) => ({ image_signature: u.imageSignature, guest_rank_position: u.guest_rank_position }))
    });
    const ksguTier4Sql = tier4TxSql.calls.find((c) => /INSERT INTO keyword_serp_guest_unresolved/i.test(c.sql));
    assert.ok(ksguTier4Sql && ksguTier4Sql.values[2].includes(sigT4), 'Tier-4 unresolved persistence must execute solely inside persistGuestSerpAndUnresolvedTx');

    // Verify Atomic Same-Day Promotion CTE SQL structure
    const promoSql = createMockSql((text) => (
      /FOR UPDATE SKIP LOCKED/i.test(text)
        ? [{ workspace_id: 1, keyword_id: 42, image_signature: sigT4 }]
        : [{ workspace_id: 1, keyword_id: 42, image_signature: sigT4 }]
    ));
    const promoOut = await promoteUnresolvedGuestPinsBatch(promoSql, [{ pin_id: '555000000099', image_signature: sigT4 }]);
    assert.equal(promoOut.length, 1);
    const cteCall = promoSql.calls.find((c) => /deleted_sig_history AS/i.test(c.sql));
    assert.ok(cteCall);
    assert.match(cteCall.sql, /DELETE FROM keyword_serp_daily_history ksdh/i);
    assert.match(cteCall.sql, /LEAST\(keyword_serp_daily_history\.guest_rank, EXCLUDED\.guest_rank\)/i);
    assert.match(cteCall.sql, /LEAST\(keyword_serp_daily_history\.auth_rank, EXCLUDED\.auth_rank\)/i);
    assert.match(cteCall.sql, /DELETE FROM keyword_serp_guest_unresolved/i);
    assert.match(cteCall.sql, /best_ump AS/i);

    // K7: Even with zero unresolved rows locked, SET CONSTRAINTS DEFERRED + history & promoted backfill CTEs must still run
    const emptyLockSql = createMockSql(() => []);
    await promoteUnresolvedGuestPinsBatch(emptyLockSql, [{ pin_id: '555000000099', image_signature: sigT4 }]);
    assert.equal(emptyLockSql.calls.length, 3, 'promoteUnresolvedGuestPinsBatch must run SET CONSTRAINTS DEFERRED + lock SELECT + 4-table backfill');
    assert.match(emptyLockSql.calls[0].sql, /SET CONSTRAINTS uq_ksp_auth_rank, uq_ksp_guest_rank, uq_ksgu_guest_rank DEFERRED/i);
    assert.ok(emptyLockSql.calls.some((c) => /backfill_daily_history_sig/i.test(c.sql)));
  });

  it('5. Enforces 9-tag Write-Once (0 stopword deletion), 25 forbidden keys stripped, non-latching is_repin & Pidgets is_missing guard', async () => {
    assert.equal(MAX_VISUAL_ANNOTATION_TAGS, 9);
    assert.equal(MAX_CANONICAL_ANNOTATIONS, 9);
    assert.equal(FORBIDDEN_UMP_METADATA_KEYS.length, 25);
    assert.equal(FORBIDDEN_UMP_METADATA_KEYS.includes('has_explicit_repin_flag'), true);

    // 11 tags containing stopwords ('for', 'and', 'with', 'the', 'in') -> exact first 9 preserved in PinResource order
    const stopwordTags = [
      { name: 'Ideas For Living Room', url: '/ideas/living/1001/' }, { name: 'Oak And Linen', url: '/ideas/oak/1002/' },
      { name: 'Decor With Plants', url: '/ideas/plants/1003/' }, { name: 'The Minimalist Home', url: '/ideas/min/1004/' },
      { name: 'Style In Kitchen', url: '/ideas/kit/1005/' }, { name: 'Tag Six', url: '/ideas/six/1006/' },
      { name: 'Tag Seven', url: '/ideas/seven/1007/' }, { name: 'Tag Eight', url: '/ideas/eight/1008/' },
      { name: 'Tag Nine', url: '/ideas/nine/1009/' }, { name: 'Tag Ten', url: '/ideas/ten/1010/' },
      { name: 'Tag Eleven', url: '/ideas/eleven/1011/' }
    ];
    const extracted = extractAnnotations({ pin_join: { annotations_with_links: stopwordTags } });
    assert.deepEqual([extracted.annotations.length, extracted.annotationsWithLinks.length, sanitizeVisualAnnotations(stopwordTags).length], [9, 9, 9]);
    assert.deepEqual(extracted.annotations.map((a) => a.name), stopwordTags.slice(0, 9).map((t) => t.name));

    // 25 forbidden metadata keys stripped
    const pollutedMeta = Object.fromEntries(FORBIDDEN_UMP_METADATA_KEYS.map((k, i) => [k, i + 1]));
    const builtMeta = buildRichPinMetadataPayload({ pin_id: '777000000001', metadata: { ...pollutedMeta, annotations_with_links: stopwordTags } });
    for (const fk of FORBIDDEN_UMP_METADATA_KEYS) assert.equal(Object.hasOwn(builtMeta, fk), false, `Forbidden key leaked: ${fk}`);
    assert.equal(builtMeta.annotations_with_links.length, 9);

    // Non-latching is_repin on authoritative PinResource preserving creator_username
    const hydrated = normalizePinResourceDetails({ id: '777000000002', is_repin: false, creator_username: 'original_creator', pinner_username: 'original_creator', saves: 120, repins: 10 });
    assert.equal(hydrated.has_explicit_repin_flag, true);
    const batch = prepareBatchIngestionPayload([
      { pin_id: '777000000002', is_repin: true, pinner_username: 'repinner_a', saves: 50 },
      { ...hydrated, _source: 'PinResource', pin_resource_checked: true }
    ]);
    assert.deepEqual([batch.rows.length, batch.rows[0].is_repin, batch.rows[0].creator_username], [1, false, 'original_creator']);

    // catalog-hydration inspects transient incoming.has_explicit_repin_flag in ON CONFLICT while stripping it from persisted metadata
    const hydSql = createMockSql((q) => (q.includes('INSERT INTO universal_master_pins') ? [{ cnt: 1, clean_ids: ['777000000002'] }] : []));
    assert.equal(await upsertMasterCatalogNonDestructiveTx(hydSql, [hydrated]), 1);
    const insCall = hydSql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
    const [insertPart, conflictPart] = insCall.sql.split('ON CONFLICT (pin_id) DO UPDATE SET');
    assert.match(insertPart, /has_explicit_repin_flag boolean/i, 'incoming CTE must pass typed has_explicit_repin_flag boolean');
    assert.ok(insertPart.includes("'has_explicit_repin_flag'"), 'INSERT stripMetaFrag must strip has_explicit_repin_flag from persisted metadata');
    assert.match(conflictPart, /EXISTS \(SELECT 1 FROM incoming inc WHERE inc\.pin_id = EXCLUDED\.pin_id AND inc\.has_explicit_repin_flag IS TRUE\)/i, 'ON CONFLICT must inspect incoming.has_explicit_repin_flag');
    assert.ok(conflictPart.includes("'has_explicit_repin_flag'"), 'ON CONFLICT stripMetaFrag must also strip has_explicit_repin_flag');

    // Pidgets is_missing: true alone NEVER tombstones a pin
    const pidgetsMissing = { pin_id: '777000000003', is_missing: true, _source: 'pidgets', saves: 10 };
    assert.equal(isConfirmedDeletedPin(pidgetsMissing), false);
    const normRows = [{ pin_id: '777000000003', pin_status: 'live', metadata: {} }];
    applyLiveTombstoneOverrides([pidgetsMissing], normRows);
    assert.equal(normRows[0].pin_status, 'live');
    const tombSql = createMockSql(() => []);
    const tombRes = await tombstoneMasterPins(tombSql, [pidgetsMissing]);
    assert.equal(tombRes.tombstonedCount, 0);
    assert.equal(tombSql.calls.length, 0);
  });

  it('6. Settings Studio UI renders parallel Zone-A Guard (UTC) & zero legacy caps/aliases/micro-knobs', () => {
    const html = getSettingsPageHtml();
    const jsCode = getClientJsAsset('settings').code;
    for (const reqSnippet of [
      'Zone-A Guard', 'Pool Requests Today (UTC):', 'Lock-Free Parallel Pool',
      'formatZoneACooldownStatus()', 'formatZoneADailyDate(zoneAGuard.daily_date)',
      'formatCookieCheckedAtUtc(cookieCheckedAt)'
    ]) {
      assert.ok(html.includes(reqSnippet), `Settings HTML missing "${reqSnippet}"`);
    }
    for (const banned of [
      '/ 1,200', '1,200', 'daily_cap', 'lease_active', 'Lease Busy', 'auth_lease_',
      'taxonomy_daily_harvest_limit', 'taxonomy_interactive_sync_limit', 'worker batch caps',
      'toLocaleDateString', 'toLocaleTimeString', 'toLocaleString',
      'form.extraction_targets'
    ]) {
      assert.equal(html.includes(banned), false, `Settings HTML must not contain "${banned}"`);
      assert.equal(jsCode.includes(banned), false, `Settings client JS must not contain "${banned}"`);
    }
    assert.equal(/boards\.max_boards(?!_per_keyword)\b/.test(html + '\n' + jsCode), false, 'Zero legacy boards.max_boards alias allowed');

    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code,
      studioCode: jsCode, factoryExpr: 'window.settingsApp()', pathname: '/settings'
    });
    const vm = rig.appInstance;
    assertAlpineTemplateBindings({ html, appInstance: vm, win: rig.win, doc: rig.doc, storage: rig.storage, extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'settings-zone-a-utc' });
    assert.equal('extraction_targets' in vm.form, false);
    assert.equal('taxonomy_daily_harvest_limit' in vm.form || 'taxonomy_interactive_sync_limit' in vm.form, false);

    vm._applyZoneAGuard({ daily_requests: 1540, daily_date: '2026-12-19', cooldown_until: new Date(Date.now() + 90_000).toISOString(), is_cooling_down: true, parallel_mode: true });
    assert.deepEqual([vm.zoneAGuard.daily_requests, vm.zoneAGuard.parallel_mode, vm.zoneAGuard.is_cooling_down], [1540, true, true]);
    assert.match(vm.formatZoneACooldownStatus(), /^Cooldown \(\d+s · until \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\)$/);
    assert.equal(vm.formatZoneACooldownUntil('2026-12-19T18:45:00.000Z'), '2026-12-19 18:45 UTC');
    assert.equal(vm.formatZoneADailyDate('2026-12-19'), '2026-12-19 UTC');
    assert.equal(vm.formatCookieCheckedAtUtc('2026-12-19T10:05:00.000Z'), '2026-12-19 10:05 UTC');
    assert.equal(vm.formatWorkspaceCreatedAt('2026-01-01T00:00:00.000Z'), 'Created 2026-01-01 UTC');
    vm._applyZoneAGuard({ daily_requests: 1540, daily_date: '2026-12-19', cooldown_until: null, is_cooling_down: false, parallel_mode: true });
    assert.equal(vm.formatZoneACooldownStatus(), '');
  });
});
