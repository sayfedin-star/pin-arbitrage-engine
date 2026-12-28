/**
 * tests/88-phase4-pin-dossier-backend.test.mjs
 *
 * PAE V6 Phase 4 Pillar 4-2 Backend Verification Suite:
 * 1. Untruncated 100-tag visual annotations, detailed links, taxonomy rows & Fastify PIN_DOSSIER_200_SCHEMA serialization
 * 2. Clean Dual Attribution (Saved by vs Origin Creator vs Official Domain Owner) with zero identity bleed
 * 3. Business Creator Removed · 404 tombstone projection (metadata.removed_at + legacy deleted_at / unavailable_since fallback)
 * 4. Pure Zero-Cookie Stage-1 live annotation fetch safety (upfront validation before CB, 0 daily_metrics writes, 0 429/5xx stamps)
 * 5. Workspace-anchored Day-1 NULL velocity truth & Related Pins client/server payload compatibility
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { fetchUniversalPinDossier } from '../src/modules/pins/dossier-reader.mjs';
import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import { computeDualAttributionPayload } from '../src/modules/pins/dossier-creator-context.mjs';
import { resolveCreatorTombstoneStatus } from '../src/modules/pins/dossier-attribution-helpers.mjs';
import { loadPinMasterAndDomainSummary } from '../src/modules/pins/dossier-domain-summary.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';
import { formatRelatedPinRow } from '../src/modules/pins/dossier-related-helpers.mjs';
import { recheckPinAnnotationsZeroCookie } from '../src/modules/pins/annotations-recheck.mjs';
import { PIN_DOSSIER_200_SCHEMA } from '../src/routes/schemas/pin-dossier-schema.mjs';
import {
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker
} from '../src/http/security-and-response.mjs';
import { resetPinterestCircuitBreakerForTest } from '../src/http/circuit-breaker-guard.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import {
  WORKSPACES_FIXTURE,
  WS_HDR,
  runPhase4Untruncated100TagsTests,
  runPhase4DualAttributionZeroBleedTests
} from './helpers/phase4-pin-dossier-backend-tests.mjs';

describe('88. Phase 4 Pillar 4-2 — Pin Dossier Backend Intelligence, Dual Attribution & Tombstones', () => {
  it('1. serializes untruncated 100-tag visual annotations, taxonomy rows & annotations-intel through PIN_DOSSIER_200_SCHEMA with exact 6 DB queries & Weak ETag 304 parity', async () => {
    await runPhase4Untruncated100TagsTests();
  });

  it('2. enforces clean Dual Attribution (Saved by vs Origin Creator vs Official Domain Owner) with zero millionaire-profile identity bleed onto personal repinners', async () => {
    await runPhase4DualAttributionZeroBleedTests();
  });

  it('3. projects Business Creator Removed · 404 tombstones (metadata.removed_at + legacy deleted_at/unavailable_since fallback) across creator_summary, origin_creator & official_domain_owner with explicit schema locks', async () => {
    const csProps = PIN_DOSSIER_200_SCHEMA.properties.creator_summary.properties;
    const dsProps = PIN_DOSSIER_200_SCHEMA.properties.domain_summary.properties;
    assert.deepEqual(csProps.is_removed_404, { type: 'boolean' });
    assert.deepEqual(csProps.removed_at, { type: ['string', 'null'] });
    assert.deepEqual(csProps.origin_creator.properties.is_removed_404, { type: 'boolean' });
    assert.deepEqual(csProps.origin_creator.properties.removed_at, { type: ['string', 'null'] });
    assert.deepEqual(csProps.official_domain_owner.properties.is_removed_404, { type: 'boolean' });
    assert.deepEqual(csProps.official_domain_owner.properties.removed_at, { type: ['string', 'null'] });
    assert.deepEqual(dsProps.official_domain_owner.properties.is_removed_404, { type: 'boolean' });
    assert.deepEqual(dsProps.official_domain_owner.properties.removed_at, { type: ['string', 'null'] });

    // Canonical metadata.removed_at precedence + legacy metadata.deleted_at & unavailable_since fallback
    assert.deepEqual(
      resolveCreatorTombstoneStatus({
        profile_status: 'removed_404',
        metadata: { profile_status: 'removed_404', removed_at: '2026-12-10T08:00:00.000Z', deleted_at: '2026-11-01T00:00:00.000Z' }
      }),
      { is_removed_404: true, removed_at: '2026-12-10T08:00:00.000Z' }
    );
    assert.deepEqual(
      resolveCreatorTombstoneStatus({
        profile_status: 'removed_404',
        metadata: { deleted_at: '2026-11-15T12:00:00.000Z' }
      }),
      { is_removed_404: true, removed_at: '2026-11-15T12:00:00.000Z' }
    );
    assert.deepEqual(
      resolveCreatorTombstoneStatus({
        metadata: { profile_status: 'gone', unavailable_since: '2026-10-05T00:00:00.000Z' }
      }),
      { is_removed_404: true, removed_at: '2026-10-05T00:00:00.000Z' }
    );
    assert.deepEqual(
      resolveCreatorTombstoneStatus({
        profile_status: 'active',
        metadata: { profile_status: 'active', deleted_at: '2026-09-01T00:00:00.000Z' }
      }),
      { is_removed_404: false, removed_at: null }
    );

    // End-to-end Fastify serialization of all three tombstones simultaneously (Saved by, Origin Creator, Official Domain Owner)
    const tombSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
      if (/WITH pin_row AS/i.test(q)) {
        return [{
          pin_id: '880000000301',
          title: 'Tombstoned Attribution Pin',
          pinner_username: 'gone_saver_biz',
          origin_creator_username: 'gone_origin_biz',
          is_repin: true,
          clean_domain: 'gonebrand.com',
          domain: 'gonebrand.com',
          destination_url: 'https://gonebrand.com/post',
          is_linkless: false,
          save_count: 420,
          saved_by_is_tracked: true,
          saved_by_profile_status: 'removed_404',
          saved_by_profile_metadata: { profile_status: 'removed_404', removed_at: '2026-12-12T06:00:00.000Z' },
          origin_creator_is_tracked: true,
          origin_creator_profile_status: 'removed_404',
          origin_creator_profile_metadata: { profile_status: 'removed_404', deleted_at: '2026-11-20T04:00:00.000Z' },
          official_owner_handle: 'gone_domain_owner',
          official_owner_is_tracked: false,
          official_owner_profile_status: 'removed_404',
          official_owner_profile_metadata: { profile_status: 'not_found', unavailable_since: '2026-10-10T02:00:00.000Z' },
          metadata: {
            domain_official_user: { username: 'gone_domain_owner', full_name: 'Gone Brand', follower_count: 55000 }
          }
        }];
      }
      if (/WITH matched_creator AS/i.test(q)) {
        return [{
          id: 801,
          username: 'gone_saver_biz',
          display_name: 'Gone Saver Co',
          profile_status: 'removed_404',
          monthly_reach: 12000,
          profile_views: 30000,
          follower_count: 1500,
          metadata: { profile_status: 'removed_404', removed_at: '2026-12-12T06:00:00.000Z' }
        }];
      }
      return [];
    });

    const app = await createPooledTestApp({ sql: tombSql });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/pins/880000000301', headers: WS_HDR(1) });
      assert.equal(res.statusCode, 200, res.body);
      const { creator_summary: cs, domain_summary: ds } = res.json();
      assert.deepEqual([cs.is_removed_404, cs.removed_at], [true, '2026-12-12T06:00:00.000Z']);
      assert.deepEqual([cs.origin_creator.is_removed_404, cs.origin_creator.removed_at], [true, '2026-11-20T04:00:00.000Z']);
      assert.deepEqual([cs.official_domain_owner.is_removed_404, cs.official_domain_owner.removed_at, cs.official_domain_owner.is_tracked_in_workspace], [true, '2026-10-10T02:00:00.000Z', false]);
      assert.deepEqual([ds.official_domain_owner.is_removed_404, ds.official_domain_owner.removed_at, ds.official_domain_owner.is_tracked], [true, '2026-10-10T02:00:00.000Z', false]);
    } finally {
      await app.close();
    }

    // Master SQL selects all three creator profile_status columns via sargable cp.username joins + SARGable domain joins
    const masterSql = createMockSql(() => []);
    await loadPinMasterAndDomainSummary(masterSql, '880000000301', 1);
    const masterQ = masterSql.calls[0]?.sql || '';
    assert.ok(masterQ.includes('cp_sb.profile_status AS saved_by_profile_status'));
    assert.ok(masterQ.includes('cp_oc.profile_status AS origin_creator_profile_status'));
    assert.ok(masterQ.includes('cp_oo.profile_status AS official_owner_profile_status'));
    assert.ok(masterQ.includes('cp_do.profile_status AS verified_domain_owner_profile_status'));
    assert.equal(/LOWER\s*\(\s*cp_(?:sb|oc|oo)\.username\s*\)/i.test(masterQ), false, 'Creator joins must use bare cp.username =');
    assert.ok(masterQ.includes('dir.domain = pr.clean_domain') && masterQ.includes('df.domain = pr.clean_domain'));

    // Personal saver does NOT inherit removed_404 from tombstoned official domain owner
    const dualOnly = computeDualAttributionPayload({
      pin: {
        pinner_username: 'personal_pinner',
        saved_by_non_biz_payload: { is_personal_account: true },
        clean_domain: 'gonebrand.com',
        official_owner_handle: 'gone_domain_owner',
        official_owner_profile_status: 'removed_404',
        official_owner_profile_metadata: { removed_at: '2026-12-08T00:00:00.000Z' },
        metadata: { domain_official_user: { username: 'gone_domain_owner', full_name: 'Gone Brand' } }
      },
      candidateDomain: 'gonebrand.com'
    });
    assert.deepEqual([dualOnly.saved_by_is_removed_404, dualOnly.saved_by_removed_at], [false, null]);
    assert.deepEqual([dualOnly.official_domain_owner.is_removed_404, dualOnly.official_domain_owner.removed_at], [true, '2026-12-08T00:00:00.000Z']);
  });

  it('4. hardens Stage-1 zero-cookie live annotation fetch (upfront validation before CB, 0 daily_metrics writes, 0 429/5xx stamps, 7d empty retry) and preserves Day-1 NULL velocity & Related Pins parity', async () => {
    // 1. Direct recheckPinAnnotationsZeroCookie: upfront validation before upstream fetch + 0 daily_metrics writes
    let fetchCalls = 0;
    const badIdRes = await recheckPinAnnotationsZeroCookie({
      sql: createMockSql(() => []),
      pinId: 'invalid-id',
      fetchPinResourceFn: async () => { fetchCalls += 1; return { ok: true }; }
    });
    assert.deepEqual([badIdRes.ok, badIdRes.status, fetchCalls], [false, 400, 0]);

    const missingSqlRes = await recheckPinAnnotationsZeroCookie({
      sql: null,
      pinId: '880000000401',
      fetchPinResourceFn: async () => { fetchCalls += 1; return { ok: true }; }
    });
    assert.deepEqual([missingSqlRes.ok, missingSqlRes.status, fetchCalls], [false, 503, 0]);

    // 2. Transient 429 and 5xx MUST NEVER stamp deep_dna_checked_at or write to pins_daily_metrics
    for (const transientCase of [
      { ok: false, status: 429, rate_limited: true, retryAfter: 30, error: 'Rate limit' },
      { ok: false, status: 500, error: 'Internal Server Error' },
      { ok: true, status: 503, is_transient_error: true, pin: { id: '880000000401', annotations: [] }, error: 'Transient 503' }
    ]) {
      const tSql = createMockSql(() => []);
      const out = await recheckPinAnnotationsZeroCookie({
        sql: tSql,
        pinId: '880000000401',
        workspaceId: 1,
        fetchPinResourceFn: async () => transientCase
      });
      assert.equal(out.ok, false);
      assert.equal(tSql.calls.length, 0, `Transient status ${transientCase.status} must execute 0 DB writes`);
    }

    // 3. Valid 9-tag Kernel 5 ceiling recheck + 7-day empty-annotation retry progression with 0 pins_daily_metrics writes
    const tags12 = Array.from({ length: 12 }, (_, i) => `Vision Tag ${String(i + 1).padStart(3, '0')}`);
    const okSql = createMockSql((q) => (/SELECT visual_annotations/i.test(q) ? [{ visual_annotations: [], metadata: {} }] : []));
    const ok9 = await recheckPinAnnotationsZeroCookie({
      sql: okSql,
      pinId: '880000000401',
      workspaceId: 1,
      fetchPinResourceFn: async () => ({ ok: true, status: 200, pin: { id: '880000000401', visual_annotations: tags12 } })
    });
    assert.deepEqual([ok9.ok, ok9.annotations_count, ok9.found_new_annotations], [true, 9, true]);
    assert.equal(okSql.calls.some((c) => /pins_daily_metrics/i.test(c.sql)), false);

    const retryDay0 = '2026-12-01T00:00:00.000Z';
    const emptyRetrySql = createMockSql((q) => (/SELECT visual_annotations/i.test(q) ? [{ visual_annotations: [], metadata: { deep_dna_checked_at: retryDay0 } }] : []));
    const emptyRetryRes = await recheckPinAnnotationsZeroCookie({
      sql: emptyRetrySql,
      pinId: '880000000402',
      workspaceId: 1,
      fetchPinResourceFn: async () => ({ ok: true, status: 200, pin: { id: '880000000402', visual_annotations: [] } })
    });
    assert.equal(emptyRetryRes.ok, true);
    assert.ok(emptyRetryRes.checked_at && emptyRetryRes.empty_annotation_retried_at, 'Second empty check must stamp empty_annotation_retried_at');
    assert.equal(emptyRetrySql.calls.some((c) => /pins_daily_metrics/i.test(c.sql)), false);

    // 4. Route-level upfront validation BEFORE circuit-breaker accounting
    let pinVisible = false;
    let routeFetchStatus = 503;
    const routeSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return [{ owned: pinVisible, anchor_ts: pinVisible ? '2026-12-01T00:00:00.000Z' : null }];
      return [];
    });
    const env = {
      FETCH_PIN_RESOURCE: async () => ({
        ok: false,
        status: routeFetchStatus,
        rate_limited: routeFetchStatus === 429,
        is_transient_error: routeFetchStatus >= 500,
        error: `Upstream ${routeFetchStatus}`
      })
    };
    const app = await createPooledTestApp({ sql: routeSql, env });
    try {
      await tripPinterestCircuitBreaker(env, 'test www 429', 90, 'www');
      const badIdHttp = await app.inject({ method: 'POST', url: '/api/pins/not-a-pin/annotations/recheck', headers: WS_HDR(1) });
      assert.equal(badIdHttp.statusCode, 400, 'Invalid pin_id must return 400 BEFORE circuit-breaker check');

      const badModeHttp = await app.inject({ method: 'POST', url: '/api/pins/880000000401/sync', headers: WS_HDR(1), payload: { mode: 99 } });
      assert.equal(badModeHttp.statusCode, 400, 'Invalid sync mode must return 400 BEFORE circuit-breaker check');
      assert.match(badModeHttp.json().message, /annotations/i);

      const hiddenHttp = await app.inject({ method: 'POST', url: '/api/pins/880000000401/annotations/recheck', headers: WS_HDR(1) });
      assert.equal(hiddenHttp.statusCode, 404, 'Invisible workspace pin must return 404 BEFORE circuit-breaker check');

      pinVisible = true;
      const cbBlockedHttp = await app.inject({ method: 'POST', url: '/api/pins/880000000401/annotations/recheck', headers: WS_HDR(1) });
      assert.equal(cbBlockedHttp.statusCode, 429);
      assert.equal(cbBlockedHttp.headers['x-circuit-breaker'], 'OPEN');

      await resetPinterestCircuitBreakerForTest('www');
      routeFetchStatus = 503;
      const res503 = await app.inject({ method: 'POST', url: '/api/pins/880000000401/annotations/recheck', headers: WS_HDR(1) });
      assert.equal(res503.statusCode, 503);
      assert.equal(Boolean((await checkPinterestCircuitBreaker(env, 'www'))?.active), false, 'Transient 503 must NOT trip circuit breaker');

      routeFetchStatus = 429;
      const res429 = await app.inject({ method: 'POST', url: '/api/pins/880000000401/annotations/recheck', headers: WS_HDR(1) });
      assert.equal(res429.statusCode, 429);
      assert.equal(Boolean((await checkPinterestCircuitBreaker(env, 'www'))?.active), true, 'Upstream 429 must trip www circuit breaker');
    } finally {
      await resetPinterestCircuitBreakerForTest('www');
      await app.close();
    }

    // 5. Workspace-anchored Day-1 NULL velocity truth + Related Pins compatibility (including creator_username search parity)
    const day1Dossier = buildUnifiedDossier({
      cleanPinId: '880000000501',
      wsAnchorDate: '2026-12-13',
      pin: {
        pin_id: '880000000501',
        title: 'Day 1 Pin',
        save_count: 5000,
        repin_count: 450,
        daily_save_velocity: 99,
        daily_repin_velocity: 12,
        delta_saves_24h: 99,
        delta_repins_24h: 12,
        gains_7d: 400,
        is_hydrated: true
      },
      trajectoryRows: [
        { pin_id: '880000000501', snapshot_date: '2026-12-13', save_count: 5000, repin_count: 450, is_hydrated: true, daily_save_velocity: 99 }
      ]
    });
    assert.deepEqual(
      [
        day1Dossier.creative.is_day1_baseline,
        day1Dossier.creative.daily_save_velocity,
        day1Dossier.creative.delta_saves_24h,
        day1Dossier.creative.daily_repin_velocity,
        day1Dossier.creative.delta_repins_24h,
        day1Dossier.creative.gains_7d,
        day1Dossier.trajectory.daily_rows[0].daily_save_velocity
      ],
      [true, null, null, null, null, null, null]
    );
    assert.deepEqual(['gains_5d' in day1Dossier.creative, 'gains_10d' in day1Dossier.creative, 'gains_15d' in day1Dossier.creative], [false, false, false]);

    const relSql = createMockSql(() => []);
    await loadPinRelatedPinsContext(relSql, '880000000501', { workspaceId: 1, search: 'sallysbaking', sort: 'velocity', limit: 25, offset: 0 });
    assert.ok(relSql.calls[0].sql.includes("COALESCE(creator_username, '') ILIKE"), 'Related Pins server search must match creator_username for client/server parity');

    const day1Node = formatRelatedPinRow({
      candidate_pin_id: '880000000502',
      seed_pin_id: '880000000501',
      save_count: 4200,
      age_days: 3,
      has_ws_vel: false,
      is_day1_blocked: true,
      has_dossier: true
    });
    assert.deepEqual([day1Node.daily_save_velocity, day1Node.velocity_source, day1Node.is_day1_baseline], [null, null, true]);

    const preloadedSql = createMockSql((q) => {
      if (/WITH pin_row AS/i.test(q)) return [{ pin_id: '880000000503', title: 'Seed Pin', save_count: 300, is_linkless: true }];
      if (/WITH ws_seeds AS/i.test(q)) {
        return [{
          seed_count: 1, has_crawled: true, seed_status: 'crawled', total_related_pins: 120, filtered_total: 120, live_fresh_30d_count: 45,
          linked_count: 100, linkless_count: 20, unique_domains_count: 30, tracked_count: 5, top_saves: 4200, top_velocity: 22.5,
          nodes_json: [{ candidate_pin_id: '880000000504', seed_pin_id: '880000000503', title: 'Child Pin', save_count: 4200, has_ws_vel: true, daily_save_velocity: 22.5 }],
          reverse_edges_json: []
        }];
      }
      return [];
    });
    const preloaded = await fetchUniversalPinDossier({ sql: preloadedSql, pinId: '880000000503', workspaceId: 1 });
    assert.deepEqual([preloaded.related_pins.total_related_pins, preloaded.related_pins.filtered_total, preloaded.related_pins.nodes.length, preloaded.related_pins.nodes[0].daily_save_velocity], [120, 120, 1, 22.5]);
  });

  it('6. propagates fatal PostgreSQL SQLSTATE (42P01, 42703, 23505, 22P02) in pins-helpers & pins-related-routes instead of silently degrading', async () => {
    const FATAL_CODES = ['42P01', '42703', '23505', '22P02'];
    const makePgErr = (code) => Object.assign(new Error(`pg fatal ${code}`), { code });
    await resetPinterestCircuitBreakerForTest('www');

    // (a) pins-helpers.mjs: fetchUniversalPinDossier inside POST /api/pins/:pin_id/annotations/recheck
    for (const code of FATAL_CODES) {
      const sql = createMockSql((q) => {
        if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
        if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
        if (/SELECT visual_annotations/i.test(q)) return [{ visual_annotations: [], metadata: {} }];
        if (/WITH pin_row AS/i.test(q)) throw makePgErr(code);
        return [];
      });
      const app = await createPooledTestApp({
        sql,
        env: { FETCH_PIN_RESOURCE: async () => ({ ok: true, status: 200, pin: { id: '880000000401', visual_annotations: ['tag1'] } }) }
      });
      try {
        const res = await app.inject({ method: 'POST', url: '/api/pins/880000000401/annotations/recheck', headers: WS_HDR(1) });
        assert.equal(res.statusCode, 500, `annotations/recheck must propagate fatal SQLSTATE ${code}`);
      } finally {
        await app.close();
      }
    }
    const transientSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
      if (/SELECT visual_annotations/i.test(q)) return [{ visual_annotations: [], metadata: {} }];
      if (/WITH pin_row AS/i.test(q)) throw makePgErr('57014');
      return [];
    });
    const transientApp = await createPooledTestApp({
      sql: transientSql,
      env: { FETCH_PIN_RESOURCE: async () => ({ ok: true, status: 200, pin: { id: '880000000401', visual_annotations: ['tag1'] } }) }
    });
    try {
      const okRes = await transientApp.inject({ method: 'POST', url: '/api/pins/880000000401/annotations/recheck', headers: WS_HDR(1) });
      assert.equal(okRes.statusCode, 200, 'Non-fatal transient 57014 dossier read still degrades cleanly');
      assert.equal(okRes.json().dossier, undefined);
    } finally {
      await transientApp.close();
    }

    // (b) Retired POST /api/pins/:pin_id/related-pins/crawl returns 404; live pins-related-routes propagate fatal SQLSTATEs
    const retiredApp = await createPooledTestApp({ sql: createMockSql((q) => (/FROM workspaces w/i.test(q) ? WORKSPACES_FIXTURE : [])) });
    try {
      const retiredRes = await retiredApp.inject({ method: 'POST', url: '/api/pins/880000000401/related-pins/crawl', headers: WS_HDR(1), payload: {} });
      assert.equal(retiredRes.statusCode, 404, 'Retired /related-pins/crawl must return 404');
    } finally {
      await retiredApp.close();
    }

    for (const code of FATAL_CODES) {
      const getSql = createMockSql((q) => {
        if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
        if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
        if (/FROM workspace_settings/i.test(q)) throw makePgErr(code);
        return [];
      });
      const getApp = await createPooledTestApp({ sql: getSql });
      try {
        const res = await getApp.inject({ method: 'GET', url: '/api/pins/880000000401/related-pins', headers: WS_HDR(1) });
        assert.equal(res.statusCode, 500, `GET related-pins must propagate fatal SQLSTATE ${code}`);
      } finally {
        await getApp.close();
      }

      const extSql = createMockSql((q) => {
        if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
        if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
        if (/INSERT INTO cluster_seeds/i.test(q)) throw makePgErr(code);
        return [];
      });
      const extApp = await createPooledTestApp({ sql: extSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
      try {
        const res = await extApp.inject({
          method: 'POST',
          url: '/api/related-pins/extract',
          headers: WS_HDR(1),
          payload: { pin_ids: ['880000000401'] }
        });
        assert.equal(res.statusCode, 500, `POST /api/related-pins/extract must propagate fatal SQLSTATE ${code}`);
      } finally {
        await extApp.close();
      }
    }
  });
});
