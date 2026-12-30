/**
 * tests/264-pr15-l11-strikes-and-autolink.test.mjs
 *
 * PR-A Pre-Train #9 Clean-Break SSOT Stabilization Unit Suite (`<= 480 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. `SSOT-L11-A` Anti-Poisoning Creator Fetcher: all 5 `fetchUserProfileUnauth` outcomes +
 *     `resolveFallbackNotFoundForTest` truth table + `fetchUserResource` end-to-end veto & `shopltk` guard.
 *  2. `SSOT-L11-B` Unified 3-Strike Gate: Day 1 -> same-day dedup -> Day 2 (100% HOT, 0 metadata write)
 *     -> Day 3 transition for BOTH `markCompetitorRemoved404` & `markExistingCreatorsPersonalChurn`, plus
 *     `buildCreatorProfileDueWhereSql(..., { forceRefresh: true })` `removed_404` self-heal exemption.
 *  3. Stage-4 `--finalize` / `--skip-autolink`, redacted `Creator #<id>` logging (0 raw handle leakage),
 *     single-pass `linkEligibleCampaignCreatorsToFoldersSql`, `pin_handles AS MATERIALIZED`, and
 *     SARGable `_scoped_kw_terms` `keywordIds` scope (0 `OR EXISTS` SubPlans).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { CircuitBreakerOpenError } from '../src/lib/circuit-breaker.mjs';
import { fetchUserProfileUnauth } from '../src/core/pinterest/creators-ssr.mjs';
import { fetchUserResource, resolveFallbackNotFoundForTest } from '../src/core/pinterest/creators.mjs';
import { partitionAndStampNonDestructiveStrikesTx } from '../src/modules/creators/competitors-strike-gate-sql.mjs';
import { markCompetitorRemoved404, markExistingCreatorsPersonalChurn } from '../src/modules/creators/competitors-seeds-repo.mjs';
import { buildCreatorProfileDueWhereSql } from '../src/modules/workspaces/creator-metrics-due-sql.mjs';
import { buildCampaignFiveSurfacePinsSql } from '../src/modules/workspaces/campaign-scope-sql.mjs';
import { buildEligibleAutolinkCtesSqlForTest, linkEligibleCampaignCreatorsToFoldersSql, linkSpecificCreatorsToEligibleFoldersSql } from '../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import { runCreatorMetricsFinalize } from '../scripts/lib/creator-profile-metrics-links.mjs';
import { parseCliArgsForTest, runWorkerForTest } from '../scripts/creator-profile-metrics.mjs';
import { createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

async function withCapturedLogs(fn) {
  const logs = [];
  const [origLog, origWarn] = [console.log, console.warn];
  console.log = (...args) => logs.push(args.join(' '));
  console.warn = (...args) => logs.push(args.join(' '));
  try { return await fn({ logs }); } finally { console.log = origLog; console.warn = origWarn; }
}

function makeResponseWithUrl(body, { status = 200, url = '', headers = {} } = {}) {
  const res = new Response(body, { status, headers });
  if (url) Object.defineProperty(res, 'url', { value: url, configurable: true });
  return res;
}

function makeStatefulUnifiedStrikeDb(initialRows = []) {
  const state = {
    profiles: new Map(initialRows.map((r) => [Number(r.id), {
      profile_status: 'active', deleted_at: null, dead_strike_count: 0, dead_strike_last_date: null,
      metadata: { domain_verified: true }, ...r
    }])),
    hotUpdateSqls: [], tombstoneSqls: [], churnSqls: []
  };
  const sql = createMockSql((q, vals) => {
    if (/FROM competitor_profiles cp/i.test(q) && /AS is_new_utc_day/i.test(q) && /FOR NO KEY UPDATE/i.test(q)) {
      const targetDate = vals[0] || new Date().toISOString().slice(0, 10);
      const ids = vals.find((v) => Array.isArray(v)) || [];
      const includeRem = /cp\.profile_status\s*=\s*'removed_404'/i.test(q);
      const out = [];
      for (const id of ids) {
        const p = state.profiles.get(Number(id));
        if (!p || p.profile_status === 'personal') continue;
        if (!includeRem && (p.profile_status === 'removed_404' || p.deleted_at !== null)) continue;
        if (includeRem && p.profile_status !== 'removed_404' && p.deleted_at !== null) continue;
        const isNew = !p.dead_strike_last_date || p.dead_strike_last_date < targetDate;
        const eff = isNew ? Math.min(3, Number(p.dead_strike_count || 0) + 1) : Number(p.dead_strike_count || 0);
        out.push({ id: p.id, username: p.username, profile_status: p.profile_status, dead_strike_count: p.dead_strike_count, dead_strike_last_date: p.dead_strike_last_date, is_new_utc_day: isNew, effective_strike_count: eff });
      }
      return out.sort((a, b) => a.username.localeCompare(b.username));
    }
    if (/UPDATE competitor_profiles AS cp/i.test(q) && /SET dead_strike_count = LEAST/i.test(q)) {
      state.hotUpdateSqls.push(q);
      const targetDate = vals[0] || new Date().toISOString().slice(0, 10);
      for (const id of (vals.find((v) => Array.isArray(v)) || [])) {
        const p = state.profiles.get(Number(id));
        if (p && (!p.dead_strike_last_date || p.dead_strike_last_date < targetDate)) {
          p.dead_strike_count = Math.min(3, Number(p.dead_strike_count || 0) + 1);
          p.dead_strike_last_date = targetDate;
        }
      }
      return [];
    }
    if (/UPDATE competitor_profiles AS cp/i.test(q) && /profile_status\s*=\s*'removed_404'/i.test(q)) {
      state.tombstoneSqls.push(q);
      const [stampIso, targetDate] = [vals[0], vals[1] || new Date().toISOString().slice(0, 10)];
      const rawPatch = vals[2]?.value ?? vals[2];
      const patch = typeof rawPatch === 'string' ? JSON.parse(rawPatch) : (rawPatch || {});
      return (vals.find((v) => Array.isArray(v)) || []).map((id) => {
        const p = state.profiles.get(Number(id));
        if (!p) return null;
        Object.assign(p, { profile_status: 'removed_404', deleted_at: p.deleted_at || stampIso, dead_strike_count: 3, dead_strike_last_date: targetDate, metadata: { ...(p.metadata || {}), ...patch } });
        return { id: p.id, username: p.username, removed_at: p.deleted_at };
      }).filter(Boolean);
    }
    if (/DELETE FROM folder_competitor_items/i.test(q)) {
      state.churnSqls.push(q);
      const targetDate = vals[0] || new Date().toISOString().slice(0, 10);
      const churnedIds = [];
      for (const id of (vals.find((v) => Array.isArray(v)) || [])) {
        const p = state.profiles.get(Number(id));
        if (!p) continue;
        Object.assign(p, { profile_status: 'personal', deleted_at: null, dead_strike_count: 3, dead_strike_last_date: targetDate });
        churnedIds.push(p.id);
      }
      return [{ churned_count: churnedIds.length, churned_ids: churnedIds, unlinked_count: churnedIds.length, deactivated_pins_count: churnedIds.length, paused_watchlist_count: churnedIds.length }];
    }
    return [];
  });
  return { sql, state };
}

describe('264.1 SSOT-L11-A — Anti-Poisoning Creator Fetcher (SSR Outcomes, Breaker, Wrong-User & Truth Table)', () => {
  it('classifies SSR outcomes, locale soft-blocks/show_error, valid handles & rejects wrong-user redux hijack', async () => {
    const softBlockUrls = [
      'https://www.pinterest.com/login/?next=%2Fshopltk%2F', 'https://www.pinterest.com/fr/login/',
      'https://www.pinterest.com/pt-br/sign-in/', 'https://www.pinterest.com/signin/',
      'https://www.pinterest.com/security_check/', 'https://www.pinterest.com/en-gb/verify/',
      'https://www.pinterest.com/challenge/', 'https://www.pinterest.com/captcha/verify',
      'https://www.pinterest.com/checkpoint/', 'https://www.pinterest.com/auth/signin',
      'https://www.pinterest.com/cdn-cgi/challenge-platform/h/b/chl', 'https://accounts.pinterest.com/challenge/'
    ];
    for (const u of softBlockUrls) {
      await withMockedGlobalFetch(
        async () => makeResponseWithUrl('<html><body>Blocked</body></html>', { status: 200, url: u }),
        async () => {
          const r = await fetchUserProfileUnauth('shopltk', { circuitBreaker: null });
          assert.deepEqual([r.ok, r.hardTransient, r.transient, r.softBlocked, r.status, r.httpStatus, r.error], [false, true, true, true, 403, 200, 'ssr_soft_block_redirect'], `Soft-block expected for ${u}`);
        }
      );
    }

    // RT-NEW-14: valid handles challenge/captcha/checkpoint/auth at own profile root or locale root must NOT soft-block
    for (const h of ['challenge', 'captcha', 'checkpoint', 'auth']) {
      for (const profileUrl of [`https://www.pinterest.com/${h}/`, `https://www.pinterest.com/fr/${h}/`]) {
        const okHtml = `<script>${JSON.stringify({ initialReduxState: { users: { u1: { username: h, full_name: `Brand ${h}`, profile_reach: 50000, profile_views: 100000 } } } })}</script>`;
        await withMockedGlobalFetch(async () => makeResponseWithUrl(okHtml, { status: 200, url: profileUrl }), async () => {
          const r = await fetchUserProfileUnauth(h, { circuitBreaker: null });
          assert.deepEqual([r.ok, r.username, r.softBlocked], [true, h, undefined], `Valid handle ${h} at ${profileUrl} must succeed`);
        });
      }
      await withMockedGlobalFetch(async () => makeResponseWithUrl('<html>acc</html>', { status: 200, url: `https://accounts.pinterest.com/${h}/` }), async () => {
        const r = await fetchUserProfileUnauth(h, { circuitBreaker: null });
        assert.deepEqual([r.ok, r.softBlocked, r.status], [false, true, 403], `accounts.pinterest.com/${h}/ must still soft-block`);
      });
    }

    for (const st of [429, 403, 502, 503]) {
      await withMockedGlobalFetch(
        async () => makeResponseWithUrl('blocked', { status: st, url: 'https://www.pinterest.com/shopltk/' }),
        async () => {
          const r = await fetchUserProfileUnauth('shopltk', { circuitBreaker: null });
          assert.deepEqual([r.ok, r.hardTransient, r.transient, r.status, r.httpStatus, r.rate_limited], [false, true, true, st, st, st === 429]);
        }
      );
    }

    await withMockedGlobalFetch(async () => { throw new Error('ETIMEDOUT simulated'); }, async () => {
      const r = await fetchUserProfileUnauth('shopltk', { circuitBreaker: null });
      assert.deepEqual([r.ok, r.hardTransient, r.transient, r.status, r.error], [false, true, true, 503, 'ETIMEDOUT simulated']);
    });

    for (const st of [404, 410]) {
      await withMockedGlobalFetch(async () => makeResponseWithUrl('Not Found', { status: st, url: 'https://www.pinterest.com/dead_brand/' }), async () => {
        const r = await fetchUserProfileUnauth('dead_brand', { circuitBreaker: null });
        assert.deepEqual([r.ok, r.notFound, r.ssrExplicitNotFound, r.status, r.httpStatus, r.source, r.error], [false, true, true, st, st, 'ssr_http', 'user_not_found']);
      });
    }

    for (const errUrl of ['https://www.pinterest.com/?show_error=true', 'https://www.pinterest.com/fr/?show_error=true', 'https://www.pinterest.com/en-gb?show_error=true']) {
      await withMockedGlobalFetch(async () => makeResponseWithUrl('<html>Home</html>', { status: 200, url: errUrl }), async () => {
        const r = await fetchUserProfileUnauth('vanished_user', { circuitBreaker: null });
        assert.deepEqual([r.ok, r.notFound, r.ssrShowError, r.ssrExplicitNotFound, r.ssrMissingUserState, r.transient, r.error], [false, false, true, true, true, true, 'ssr_show_error_redirect']);
      });
    }

    for (const markerHtml of ['<html><body>User not found</body></html>', '<html><body>Sorry! We couldn&#39;t find that page</body></html>']) {
      await withMockedGlobalFetch(async () => makeResponseWithUrl(markerHtml, { status: 200, url: 'https://www.pinterest.com/vanished_user/' }), async () => {
        const r = await fetchUserProfileUnauth('vanished_user', { circuitBreaker: null });
        assert.deepEqual([r.ok, r.notFound, r.ssrShowError, r.ssrExplicitNotFound, r.ssrMissingUserState, r.transient, r.error], [false, false, true, true, true, true, 'ssr_show_error_redirect']);
      });
    }

    // RT-NEW-09: wrong-user initialReduxState.users must NEVER hijack cleanUser; bare shell sets ssrExplicitNotFound=false
    const wrongUserHtml = `<script>${JSON.stringify({ initialReduxState: { users: { viewer: { username: 'other_viewer', full_name: 'Viewer', profile_reach: 999 } } } })}</script>`;
    for (const html of ['<html><body><div id="app">shell without redux</div></body></html>', wrongUserHtml]) {
      await withMockedGlobalFetch(async () => makeResponseWithUrl(html, { status: 200, url: 'https://www.pinterest.com/shopltk/' }), async () => {
        const r = await fetchUserProfileUnauth('shopltk', { circuitBreaker: null });
        assert.deepEqual([r.ok, r.notFound, r.ssrExplicitNotFound, r.ssrMissingUserState, r.transient, r.status, r.httpStatus, r.error], [false, false, false, true, true, 200, 200, 'ssr_missing_user_state']);
      });
    }
  });

  it('enforces resolveFallbackNotFound matrix, WAF bare-200 veto, inner rrHttpStatus short-circuit & HALF_OPEN breaker propagation', async () => {
    const okProfile = { ok: true, username: 'shopltk', monthly_reach: 10000000 };
    assert.equal(resolveFallbackNotFoundForTest(404, okProfile), okProfile);

    // Primary 404 vetoed by hardTransient OR bare-200 WAF/Relay shell -> 0 strikes (notFound: false)
    for (const ssr of [
      { ok: false, hardTransient: true, transient: true, softBlocked: true, status: 403, httpStatus: 200, error: 'ssr_soft_block_redirect' },
      { ok: false, hardTransient: true, transient: true, rate_limited: true, circuitBreakerOpen: true, status: 429, httpStatus: 429, error: 'cb_open' },
      { ok: false, status: 502, httpStatus: 502, error: 'HTTP 502' },
      { ok: false, notFound: false, ssrExplicitNotFound: false, ssrMissingUserState: true, transient: true, status: 200, httpStatus: 200, error: 'ssr_missing_user_state' }
    ]) {
      const out = resolveFallbackNotFoundForTest(404, ssr);
      assert.deepEqual([out.ok, out.transient, out.notFound], [false, true, false]);
      if (ssr.circuitBreakerOpen) assert.equal(out.circuitBreakerOpen, true);
    }

    // Confirmed notFound on primary 404/410/400/200 + explicit SSR not-found or HTTP 404/410
    const ssrExplicit = { ok: false, notFound: false, ssrShowError: true, ssrExplicitNotFound: true, ssrMissingUserState: true, transient: true, status: 200, error: 'ssr_show_error_redirect' };
    for (const [pSt, expCode] of [[404, 404], [410, 410], [400, 404], [200, 404]]) {
      const c = resolveFallbackNotFoundForTest(pSt, ssrExplicit);
      assert.deepEqual([c.ok, c.notFound, c.status, c.httpStatus, c.source, c.error], [false, true, expCode, expCode, 'primary_and_ssr_error', 'user_not_found']);
    }
    const c2 = resolveFallbackNotFoundForTest(410, { ok: false, notFound: true, ssrExplicitNotFound: true, status: 410, httpStatus: 410, source: 'ssr_http' });
    assert.deepEqual([c2.ok, c2.notFound, c2.status, c2.source], [false, true, 410, 'primary_and_ssr_http']);
    const c3 = resolveFallbackNotFoundForTest(200, { ok: false, notFound: true, ssrExplicitNotFound: true, status: 404, httpStatus: 404, source: 'ssr_http' });
    assert.deepEqual([c3.ok, c3.notFound, c3.status, c3.source], [false, true, 404, 'ssr_http']);

    // Primary network throw (0) + SSR show_error 200 -> fail-safe transient; + SSR HTTP 404 -> confirmed notFound; + SSR breaker -> preserves circuitBreakerOpen
    const netShowErr = resolveFallbackNotFoundForTest(0, ssrExplicit, 'ETIMEDOUT');
    assert.deepEqual([netShowErr.ok, netShowErr.notFound, netShowErr.transient], [false, false, true]);
    const netSsr404 = resolveFallbackNotFoundForTest(0, { ok: false, notFound: true, ssrExplicitNotFound: true, status: 404, httpStatus: 404, source: 'ssr_http' }, 'ETIMEDOUT');
    assert.deepEqual([netSsr404.ok, netSsr404.notFound, netSsr404.status], [false, true, 404]);

    // End-to-end fetchUserResource: primary 404/200 + bare-200 shell -> transient; primary 200/400 + /fr/?show_error=true -> notFound
    for (const pResp of [
      () => makeResponseWithUrl('Not Found', { status: 404 }),
      () => makeResponseWithUrl(JSON.stringify({ resource_response: { status: 'success', data: null } }), { status: 200, headers: { 'content-type': 'application/json' } })
    ]) {
      await withMockedGlobalFetch(async (u) => (String(u).includes('UserResource') ? pResp() : makeResponseWithUrl('<html><body>WAF JS shell</body></html>', { status: 200, url: 'https://www.pinterest.com/shopltk/' })), async () => {
        const res = await fetchUserResource('shopltk', '', { circuitBreaker: null });
        assert.deepEqual([res.ok, res.transient, res.notFound, res.status, res.error], [false, true, false, 200, 'ssr_missing_user_state']);
      });
    }
    for (const pResp of [
      () => makeResponseWithUrl(JSON.stringify({ resource_response: { status: 'success', data: null } }), { status: 200, headers: { 'content-type': 'application/json' } }),
      () => makeResponseWithUrl('Bad Request', { status: 400 })
    ]) {
      await withMockedGlobalFetch(async (u) => (String(u).includes('UserResource') ? pResp() : makeResponseWithUrl('<html>err</html>', { status: 200, url: 'https://www.pinterest.com/fr/?show_error=true' })), async () => {
        const res = await fetchUserResource('dead_user', '', { circuitBreaker: null });
        assert.deepEqual([res.ok, res.notFound, res.status, res.source], [false, true, 404, 'primary_and_ssr_error']);
      });
    }

    // RT-NEW-10: inner JSON rrHttpStatus 429/403/503 short-circuits BEFORE SSR
    for (const rrSt of [429, 403, 503]) {
      let calls = 0;
      await withMockedGlobalFetch(async () => {
        calls += 1;
        return makeResponseWithUrl(JSON.stringify({ resource_response: { status: 'failure', http_status: rrSt, error: { message: `inner_${rrSt}` } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }, async () => {
        const res = await fetchUserResource('shopltk', '', { circuitBreaker: null });
        assert.deepEqual([calls, res.ok, res.status, res.httpStatus, res.transient, Boolean(res.rate_limited), res.error], [1, false, rrSt, rrSt, true, rrSt === 429, `inner_${rrSt}`]);
      });
    }

    // RT-NEW-08: HALF_OPEN CircuitBreakerOpenError & AbortError short-circuit without SSR; primary network throw preserves SSR circuitBreakerOpen
    const halfOpenBreaker = { state: 'HALF_OPEN', isOpen: () => false, tryAcquireExecution: () => ({ allowed: false }), getRemainingCooldownMs: () => 5000 };
    let cbCalls = 0;
    await withMockedGlobalFetch(async () => { cbCalls += 1; return makeResponseWithUrl('ok', { status: 200 }); }, async () => {
      const rPrim = await fetchUserResource('shopltk', '', { circuitBreaker: halfOpenBreaker });
      const rSsr = await fetchUserProfileUnauth('shopltk', { circuitBreaker: halfOpenBreaker });
      assert.deepEqual([cbCalls, rPrim.ok, rPrim.circuitBreakerOpen, rPrim.rate_limited, rSsr.ok, rSsr.circuitBreakerOpen], [0, false, true, true, false, true]);
    });
    const ac = new AbortController();
    ac.abort(new DOMException('cancelled', 'AbortError'));
    let abortCalls = 0;
    await withMockedGlobalFetch(async () => { abortCalls += 1; return makeResponseWithUrl('ok', { status: 200 }); }, async () => {
      const rAb = await fetchUserResource('shopltk', '', { circuitBreaker: null, signal: ac.signal });
      assert.deepEqual([abortCalls, rAb.ok, rAb.aborted, rAb.transient], [0, false, true, true]);
    });
    let netCalls = 0;
    await withMockedGlobalFetch(async () => {
      netCalls += 1;
      if (netCalls === 1) throw new Error('ECONNRESET');
      throw new CircuitBreakerOpenError('HALF_OPEN probe in flight', { status: 429 });
    }, async () => {
      const rNetCb = await fetchUserResource('shopltk', '', { circuitBreaker: null });
      assert.deepEqual([netCalls, rNetCb.ok, rNetCb.circuitBreakerOpen, rNetCb.rate_limited, rNetCb.status, rNetCb.transient, rNetCb.notFound], [2, false, true, true, 429, true, false]);
    });
  });
});

describe('264.2 SSOT-L11-B — Unified 3-Strike Gate (removed_404 & personal) & forceRefresh Self-Heal', () => {
  it('progresses Day 1 -> same-day dedup -> Day 2 (0 metadata write) -> Day 3 for BOTH removed_404 and personal', async () => {
    const { sql, state } = makeStatefulUnifiedStrikeDb([
      { id: 10, username: 'alpha_404' },
      { id: 20, username: 'beta_pers' }
    ]);

    // Day 1: Strike 1 recorded (0 destructive transition, 0 metadata write)
    const r404D1 = await markCompetitorRemoved404(sql, { competitorIds: [10], httpStatus: 404, utcDateIso: '2026-12-20' });
    const rPersD1 = await markExistingCreatorsPersonalChurn(sql, [20], { utcDateIso: '2026-12-20' });
    assert.deepEqual([r404D1.tombstoned_count, r404D1.strike_recorded_count, r404D1.strike_recorded_ids], [0, 1, [10]]);
    assert.deepEqual([rPersD1.churned_count, rPersD1.unlinked_count, rPersD1.strike_recorded_count, rPersD1.strike_recorded_ids], [0, 0, 1, [20]]);
    assert.deepEqual([state.profiles.get(10).profile_status, state.profiles.get(10).dead_strike_count], ['active', 1]);
    assert.deepEqual([state.profiles.get(20).profile_status, state.profiles.get(20).dead_strike_count], ['active', 1]);

    // Same UTC day repeat: 0 updates, same_day_skipped_ids populated
    const updBeforeDup = state.hotUpdateSqls.length;
    const r404Dup = await markCompetitorRemoved404(sql, { competitorIds: [10], httpStatus: 404, utcDateIso: '2026-12-20' });
    const rPersDup = await markExistingCreatorsPersonalChurn(sql, [20], { utcDateIso: '2026-12-20' });
    assert.deepEqual([r404Dup.strike_recorded_count, r404Dup.same_day_skipped_ids], [0, [10]]);
    assert.deepEqual([rPersDup.strike_recorded_count, rPersDup.same_day_skipped_ids], [0, [20]]);
    assert.equal(state.hotUpdateSqls.length, updBeforeDup, 'Same-day duplicate must emit 0 UPDATE statements');

    // Day 2: Strike 2 recorded (still active, 0 metadata write)
    const r404D2 = await markCompetitorRemoved404(sql, { competitorIds: [10], httpStatus: 404, utcDateIso: '2026-12-21' });
    const rPersD2 = await markExistingCreatorsPersonalChurn(sql, [20], { utcDateIso: '2026-12-21' });
    assert.deepEqual([r404D2.tombstoned_count, r404D2.strike_recorded_count, state.profiles.get(10).dead_strike_count], [0, 1, 2]);
    assert.deepEqual([rPersD2.churned_count, rPersD2.strike_recorded_count, state.profiles.get(20).dead_strike_count], [0, 1, 2]);
    assert.equal(state.tombstoneSqls.length, 0);
    assert.equal(state.churnSqls.length, 0);
    for (const q of state.hotUpdateSqls) {
      assert.equal(/\bmetadata\b/i.test(q), false, 'Strikes 1 & 2 HOT update must NEVER write metadata');
    }

    // Day 3: Strike 3 transitions removed_404 & personal atomically
    const r404D3 = await markCompetitorRemoved404(sql, { competitorIds: [10], httpStatus: 410, nowIso: '2026-12-22T03:00:00.000Z', utcDateIso: '2026-12-22' });
    const rPersD3 = await markExistingCreatorsPersonalChurn(sql, [20], { utcDateIso: '2026-12-22' });
    assert.deepEqual([r404D3.tombstoned_count, r404D3.tombstoned_ids, state.profiles.get(10).profile_status, state.profiles.get(10).metadata.http_status], [1, [10], 'removed_404', 410]);
    assert.deepEqual([rPersD3.churned_count, rPersD3.churned_ids, rPersD3.unlinked_count, state.profiles.get(20).profile_status], [1, [20], 1, 'personal']);

    // Direct partitionAndStampNonDestructiveStrikesTx excludes empty/invalid inputs cleanly
    assert.deepEqual(await partitionAndStampNonDestructiveStrikesTx(sql, { competitorIds: [] }), { strikeRecordedIds: [], sameDaySkippedIds: [], strike3Ids: [] });
  });

  it('exempts removed_404 and trends_cache neg_cache when forceRefresh=true while preserving exclusion when false', async () => {
    const dueSql = createMockSql(() => []);
    await dueSql`SELECT 1 WHERE ${buildCreatorProfileDueWhereSql(dueSql, { forceRefresh: true })};`;
    await dueSql`SELECT 1 WHERE ${buildCreatorProfileDueWhereSql(dueSql, { forceRefresh: false })};`;
    const [forceQ, normalQ] = [dueSql.calls[0].sql, dueSql.calls[1].sql];
    assert.equal(/removed_404|trends_cache/i.test(forceQ), false, 'forceRefresh=true must include removed_404 & bypass neg_cache');
    assert.match(forceQ, /COALESCE\(cp\.profile_status,\s*'active'\)\s*<>\s*'personal'/i);
    assert.match(normalQ, /removed_404/i);
    assert.match(normalQ, /FROM trends_cache tc_neg/i);
  });
});

describe('264.3 Stage-4 Finalize Flags, Redacted Logging, Single-Pass Autolink & SARGable keywordIds Scope', () => {
  it('parses --finalize & --skip-autolink flags and enforces standalone vs skipped/manifest end-of-worker autolink + redacted 404 logs', async () => {
    const f1 = parseCliArgsForTest(['--finalize', '--workspace-id=3', '--folder-id=12'], {});
    assert.deepEqual([f1.finalize, f1.skipAutoLink, f1.workspaceId, f1.folderId], [true, false, 3, 12]);
    const f2 = parseCliArgsForTest(['--skip-autolink', '--mode=force_all'], {});
    assert.deepEqual([f2.finalize, f2.skipAutoLink, f2.forceRefresh], [false, true, true]);
    const f3 = parseCliArgsForTest([], { SKIP_AUTOLINK: 'true' });
    assert.equal(f3.skipAutoLink, true);

    const mkWorkerSql = (targets) => createMockSql((q, vals) => {
      if (/WITH\s+raw_handles/i.test(q)) return targets;
      if (/INSERT INTO competitor_profiles/i.test(q)) {
        const raw = vals[0]?.value ?? vals[0];
        const rows = typeof raw === 'string' ? JSON.parse(raw) : (Array.isArray(raw) ? raw : []);
        return rows.map((r, i) => ({ id: i + 50, username: r.username, monthly_reach: r.monthly_reach, profile_views: r.profile_views, follower_count: r.follower_count, total_pins: r.total_pins, total_boards: r.total_boards, profile_status: 'active' }));
      }
      if (/AS is_new_utc_day/i.test(q) && /FOR NO KEY UPDATE/i.test(q)) {
        return (vals.find((v) => Array.isArray(v)) || []).map((id) => ({ id, username: `h_${id}`, profile_status: 'active', dead_strike_count: 0, dead_strike_last_date: null, is_new_utc_day: true, effective_strike_count: 1 }));
      }
      if (/SELECT DISTINCT cl\.folder_id, cl\.workspace_id/i.test(q)) {
        return [{ folder_id: 9, workspace_id: 2, competitor_id: 50, username: 'live_biz', custom_label: 'SERP Auto • F9' }];
      }
      if (/INSERT INTO folder_competitor_items/i.test(q)) return [{ folder_id: 9, workspace_id: 2, competitor_id: 50 }];
      return [];
    });

    const bizRes = { ok: true, account_type: 'business', monthly_reach: 80000, profile_views: 160000, total_pins: 100, total_boards: 5 };
    await withCapturedLogs(async ({ logs }) => {
      // Standalone worker (!skipAutoLink && !manifestKey) runs finalize once at end of worker
      const soloSql = mkWorkerSql([{ id: 50, username: 'live_biz', profile_status: 'active', metadata: {} }]);
      const soloRes = await runWorkerForTest(
        soloSql,
        { mode: 'due_only', workspaceId: 2, folderId: null, forceRefresh: false, skipAutoLink: false, manifestKey: '', workerIndex: 0, workerTotal: 1, concurrency: 2 },
        { skipJitter: true, fetchUserResourceFn: async () => bizRes }
      );
      assert.deepEqual([soloRes.hydrated, soloRes.autoLinked], [1, 1]);
      assert.equal(soloSql.calls.filter((c) => /INSERT INTO folder_competitor_items/i.test(c.sql)).length, 1);

      // --skip-autolink suppresses end-of-worker autolink
      const skipSql = mkWorkerSql([{ id: 50, username: 'live_biz', profile_status: 'active', metadata: {} }]);
      const skipRes = await runWorkerForTest(
        skipSql,
        { mode: 'due_only', workspaceId: 2, folderId: null, forceRefresh: false, skipAutoLink: true, manifestKey: '', workerIndex: 0, workerTotal: 1, concurrency: 2 },
        { skipJitter: true, fetchUserResourceFn: async () => bizRes }
      );
      assert.deepEqual([skipRes.hydrated, skipRes.autoLinked], [1, 0]);
      assert.equal(skipSql.calls.some((c) => /INSERT INTO folder_competitor_items/i.test(c.sql)), false);

      // Existing creator 404 & personal Strike 1 -> strikeRecorded=2, 0 trends_cache poisoning, redacted Creator #<id> logs (0 raw handle leakage!)
      logs.length = 0;
      const strikeSql = mkWorkerSql([
        { id: 701, username: 'secret_handle_404', profile_status: 'active', metadata: {} },
        { id: 702, username: 'secret_handle_pers', profile_status: 'active', metadata: {} }
      ]);
      const strikeRes = await runWorkerForTest(
        strikeSql,
        { mode: 'due_only', workspaceId: 2, folderId: null, forceRefresh: false, skipAutoLink: true, manifestKey: '', workerIndex: 0, workerTotal: 1, concurrency: 2 },
        {
          skipJitter: true,
          fetchUserResourceFn: async (u) => (u === 'secret_handle_404'
            ? { ok: false, notFound: true, status: 404, httpStatus: 404, source: 'primary_and_ssr_error' }
            : { ok: true, account_type: 'personal', monthly_reach: 0, profile_views: 0, total_pins: 50, total_boards: 3 })
        }
      );
      assert.deepEqual([strikeRes.strikeRecorded, strikeRes.tombstoned404, strikeRes.personalChurned, strikeRes.nonBizCached], [2, 0, 0, 0]);
      assert.equal(strikeSql.calls.some((c) => /INSERT INTO trends_cache/i.test(c.sql)), false, 'Existing Strike-1 personal must emit 0 trends_cache writes');
      assert.ok(logs.some((l) => l.includes('Creator #701') && l.includes('httpStatus=404') && l.includes('source=primary_and_ssr_error')));
      assert.ok(logs.some((l) => l.includes('strikeRecorded=2')));
      assert.equal(logs.some((l) => l.includes('secret_handle_404') || l.includes('secret_handle_pers')), false, 'Logs must NEVER leak raw creator handles');

      // RT-NEW-08: HALF_OPEN probe rejection (circuitBreakerOpen: true while isOpen()===false) defers cleanly with 0 errors & 0 attempted_at stamp
      const cbSql = mkWorkerSql([{ id: 703, username: 'cb_half_open_biz', profile_status: 'active', metadata: {} }]);
      const cbRes = await runWorkerForTest(
        cbSql,
        { mode: 'due_only', workspaceId: 2, folderId: null, forceRefresh: false, skipAutoLink: true, manifestKey: '', workerIndex: 0, workerTotal: 1, concurrency: 2 },
        {
          skipJitter: true,
          circuitBreaker: { isOpen: () => false, getRemainingCooldownMs: () => 5000 },
          fetchUserResourceFn: async () => ({ ok: false, status: 429, httpStatus: 429, rate_limited: true, transient: true, circuitBreakerOpen: true, error: 'HALF_OPEN' })
        }
      );
      assert.deepEqual([cbRes.errors, cbRes.circuitBreakerOpen, cbRes.circuitBreakerDeferred], [0, true, 1]);
      assert.equal(cbSql.calls.some((c) => /UPDATE competitor_profiles/i.test(c.sql)), false);
    });
  });

  it('emits materialized pin_handles, single-pass autolink INSERT, runCreatorMetricsFinalize WS scoping & SARGable _scoped_kw_terms', async () => {
    const spy = createMockSql(() => []);
    const autolinkCtes = buildEligibleAutolinkCtesSqlForTest(spy, { workspaceId: 2, folderId: 14 });
    assert.match(autolinkCtes.text, /surface_folder_pins AS MATERIALIZED \(/i);
    assert.match(autolinkCtes.text, /distinct_surface_pins AS MATERIALIZED \(/i);
    assert.match(autolinkCtes.text, /pin_handles AS MATERIALIZED \(/i);
    const mpcMatch = autolinkCtes.text.match(/matched_pin_creators AS MATERIALIZED \(([\s\S]*?)\),\s*candidate_links AS \(/i);
    assert.ok(mpcMatch, 'matched_pin_creators CTE must remain AS MATERIALIZED');
    assert.equal(/ph\.username\s*!~/i.test(mpcMatch[1]), false, 'AIS-RT-07A: validHandleSql must NOT sit inside matched_pin_creators');
    assert.match(autolinkCtes.text, /candidate_links AS \([\s\S]*WHERE[\s\S]*mpc\.username\s*!~[\s\S]*mpc\.username\s*~[\s\S]*NOT \(mpc\.username = ANY\(/i);
    const dryRes = await linkEligibleCampaignCreatorsToFoldersSql(
      createMockSql(() => [{ folder_id: 14, workspace_id: 2, competitor_id: 91 }]),
      { workspaceId: 2, folderId: 14, keywordIds: [33], dryRun: true }
    );
    assert.deepEqual(dryRes, { linked: 0, candidates: 1, folder_ids: [14], dry_run: true });

    const kwNarrow = buildCampaignFiveSurfacePinsSql(spy, { foldersCteAlias: 'eligible_folders', keywordIds: [33, 44] }).text;
    assert.match(kwNarrow, /WITH _scoped_kw_terms AS MATERIALIZED \(/i);
    assert.match(kwNarrow, /_scoped_kw_serp_pins AS MATERIALIZED \(/i);
    assert.equal(/OR\s+\(wnp\.source_keyword_id IS NULL AND EXISTS/i.test(kwNarrow), false, 'Branch 3 must have 0 correlated OR EXISTS SubPlans');
    assert.equal(/EXISTS\s*\(\s*SELECT 1 FROM keyword_folder_items kfi_ctp[\s\S]*OR EXISTS/i.test(kwNarrow), false, 'Branch 5 must have 0 correlated OR EXISTS SubPlans');

    // Single-pass linkEligibleCampaignCreatorsToFoldersSql evaluates 5-surface CTEs strictly ONCE
    const singleSql = createMockSql((q) => {
      if (/SELECT DISTINCT cl\.folder_id, cl\.workspace_id/i.test(q)) {
        return [{ folder_id: 14, workspace_id: 2, competitor_id: 91, username: 'origin_chef', custom_label: 'SERP Auto • Camp' }];
      }
      if (/INSERT INTO folder_competitor_items/i.test(q)) return [{ folder_id: 14, workspace_id: 2, competitor_id: 91 }];
      return [];
    });
    const finRes = await runCreatorMetricsFinalize(singleSql, { workspaceId: 2, folderId: 14 });
    assert.deepEqual(finRes, { linked: 1, folder_ids: [14] });
    const fiveSurfScans = singleSql.calls.filter((c) => /distinct_surface_pins AS MATERIALIZED/i.test(c.sql));
    assert.equal(fiveSurfScans.length, 1, 'linkEligibleCampaignCreatorsToFoldersSql must scan 5-surface CTEs strictly once');
    const insCall = singleSql.calls.find((c) => /INSERT INTO folder_competitor_items/i.test(c.sql));
    assert.match(insCall.sql, /FROM jsonb_to_recordset\(\$\d+\) AS p\(/i);
    assert.match(insCall.sql, /JOIN competitor_profiles cp ON cp\.id = p\.competitor_id/i);
    assert.match(insCall.sql, /JOIN keyword_folders kf ON kf\.id = p\.folder_id/i);
    assert.match(insCall.sql, /NOT EXISTS \(SELECT 1 FROM workspace_dismissed_creators wdc/i);
    assert.equal(/universal_master_pins/i.test(insCall.sql), false, 'Single-pass INSERT must not re-scan universal_master_pins');

    // linkSpecificCreatorsToEligibleFoldersSql materializes pin_handles before Hash Join with eligible_incoming
    const specSql = createMockSql((q) => (/SELECT DISTINCT ef\.workspace_id/i.test(q) ? [{ workspace_id: 2 }] : []));
    await linkSpecificCreatorsToEligibleFoldersSql(specSql, [{ competitor_id: 91, username: 'origin_chef' }]);
    const specIns = specSql.calls.find((c) => /INSERT INTO folder_competitor_items/i.test(c.sql));
    assert.match(specIns.sql, /pin_handles AS MATERIALIZED[\s\S]*matched_pin_creators AS MATERIALIZED[\s\S]*FROM pin_handles ph[\s\S]*JOIN eligible_incoming inc ON inc\.username = ph\.username/i);
  });
});
