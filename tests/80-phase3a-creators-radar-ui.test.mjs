/**
 * tests/80-phase3a-creators-radar-ui.test.mjs
 *
 * Phase 3A WT-4 Behavioral & SSR Verification Suite (< 485 LOC, zero node:fs reads):
 * 1. Shared Shell Formatter SSOT (pae-formatters.js / pae-studio-base.js), 0 Pidgets copy,
 *    canonical /creators/@handle links, and SSR byte caps (< 300 KiB /creators, < 175 KiB /pin/:id).
 * 2. Creators Directory (/creators) campaign badges, zero-404 DOMAIN links, strict Verified domain vs
 *    Verified Merchant badges, Removed · 404 badges, honest pin coverage, and 10M+ Ceiling Honesty.
 * 3. Direct navigation to /creators/@handle for Unenrolled Business, Personal Account, and Unknown 404 handles.
 * 4. Quick Peek 50 Modal overhaul: { pinId, domain } query forwarding, 10|25|50 controls, atomic
 *    Quick Peek + Track (0 Watchlist touches), + Track Creator unlock, and Personal Account lockout.
 * 5. Four-tab parity, Overview Horizon & Domains dedup & Linkless jump, + Third-Party Curators (N),
 *    Tracked Daily revival (7D GAIN, Auto Top-20 / Manual +Track, filters, bulk untrack, 404 badge),
 *    Website Links pin_age_label, and standardized 10|25|50|100 pagination (default 10, no All).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset, listClientJsAssets } from '../src/ui/client-assets.mjs';
import { getDashboardHtml } from '../src/ui/dashboard/index.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { renderCreatorVisualFeedModal } from '../src/ui/shared/creator-visual-feed-modal.mjs';
import { inspectBundleAstHygiene } from './helpers/phase4c-bundle-hygiene-audit.mjs';
import {
  assertAlpineTemplateBindings, instantiateStudioWithShell
} from './helpers/ui-shell-alpine-audit.mjs';

const makeJsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function makeDashboardRig({ fetchImpl, pathname = '/creators' } = {}) {
  const requests = [];
  const rig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset('dashboard').code,
    factoryExpr: 'dashboardApp()',
    pathname,
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      requests.push({ url: u, method, body });
      if (fetchImpl) return fetchImpl(u, method, body);
      return makeJsonRes({ success: true });
    }
  });
  return { rig, app: rig.appInstance, requests };
}

describe('80. Phase 3A WT-4 — Shared Shell SSOT, Zero Pidgets, Canonical URLs & Hygiene', () => {
  it('1. consolidates formatters into pae-formatters.js, purges Pidgets, enforces /creators/@handle & SSR caps', () => {
    assert.equal(listClientJsAssets().length, 11, 'Client bundles must remain strictly 11');

    const dashHtml = getDashboardHtml();
    const dashFolderHtml = getDashboardHtml('42');
    const pinHtml = getPinDetailPageHtml('1098245059167667976');
    const modalHtml = renderCreatorVisualFeedModal();
    const dashCode = getClientJsAsset('dashboard').code;
    const cmdCode = getClientJsAsset('command-palette').code;

    // Byte budgets & AST hygiene
    assert.ok(Buffer.byteLength(dashHtml, 'utf8') < 300 * 1024, 'Creators Radar SSR HTML must stay < 300 KiB');
    assert.ok(Buffer.byteLength(dashFolderHtml, 'utf8') < 300 * 1024, 'Folder Creators SSR HTML must stay < 300 KiB');
    assert.ok(Buffer.byteLength(pinHtml, 'utf8') < 175 * 1024, 'Pin Dossier SSR HTML with shared modal must stay < 175 KiB');
    assert.ok(Buffer.byteLength(modalHtml, 'utf8') <= 8500, 'Quick Peek 50 rendered modal must stay <= 8,500 B');
    assert.ok(modalHtml.includes('visualFeedTrackFolderId') && dashHtml.includes('previewTrackFolderId'), 'Unscoped + Track Creator must expose compact campaign selector');
    const astCheck = inspectBundleAstHygiene(dashCode, 'dashboard-phase3a');
    assert.deepEqual(astCheck.duplicateKeys, []);
    assert.deepEqual(astCheck.eatenRegexes, []);

    // Consolidated SSOT formatters (0 local duplicates in dashboard or command-palette)
    assert.equal(/\bfunction\s+formatNumberSafe\s*\(/.test(dashCode), false, 'dashboard-client-app must not duplicate formatNumberSafe');
    assert.equal(/\bfunction\s+formatCompactNum\s*\(/.test(cmdCode), false, 'command-palette must not duplicate formatCompactNum');

    // Zero "Pidgets" jargon anywhere across WT-4 UI surfaces & shell
    for (const [label, txt] of [['dashboard SSR', dashHtml], ['dashboard bundle', dashCode], ['quick-peek modal', modalHtml], ['pae-shell', PAE_SHELL_TEXT]]) {
      assert.equal(/pidget/i.test(txt), false, `[${label}] must contain 0 Pidgets jargon`);
    }
    assert.ok(dashHtml.includes('24h velocity refresh'), 'Daily Velocity Pool must use 24h velocity refresh copy');

    // Canonical /creators/@handle links (delegated to window.PAE.nav via getCreatorActionHref, zero legacy /@handle hrefs)
    assert.ok(dashHtml.includes(':href="getCreatorActionHref(c)"'), 'Creators ledger must use canonical getCreatorActionHref');
    assert.equal(dashHtml.includes(":href=\"'/@' +"), false, 'Creators ledger must not emit legacy /@handle hrefs');
    assert.equal(dashCode.includes("targetPath = '/@'"), false, 'Dashboard router must emit canonical /creators/@handle URLs');

    // Live shell formatter verification + Alpine binding audit
    const { rig, app } = makeDashboardRig();
    assert.equal(app.getCreatorActionHref({ username: '@artisan_baker', has_creator_studio: true }), '/creators/@artisan_baker');
    assert.equal(app.getCreatorActionHref({ username: 'mom_pin', is_personal_account: true }), 'https://www.pinterest.com/mom_pin/');
    assert.equal(app.getCreatorActionHref({ username: 'auto_disc', competitor_id: null, is_tracked: false }), 'https://www.pinterest.com/auto_disc/');
    assert.equal(app.getCreatorActionHref({ username: 'no_studio', competitor_id: 91, has_creator_studio: false }), 'https://www.pinterest.com/no_studio/');
    assert.equal(app.getCreatorActionHref({ username: 'attr_pers', creator_attribution: { profile_status: 'personal', has_creator_studio: false } }), 'https://www.pinterest.com/attr_pers/');
    assert.equal(app.getCreatorActionHref({ username: 'untracked_404', competitor_id: 92, is_removed_404: true, is_tracked: false }), 'https://www.pinterest.com/untracked_404/');
    assert.equal(app.getCreatorActionHref({ username: 'tracked_404', competitor_id: 93, is_removed_404: true, is_tracked: true }), 'https://www.pinterest.com/tracked_404/');
    const F = rig.win.PAEFormatters;
    assert.equal(F.formatNumberSafe(null), '0');
    assert.equal(F.formatNumberSafe(1420), '1,420');
    assert.equal(F.isAtMetricCap(10_000_000), true);
    assert.equal(F.isAtMetricCap(10_000_001), true);
    assert.equal(F.isAtMetricCap(9_999_999), false);
    assert.equal(F.isAtMetricCap(33_057_918), false);
    assert.equal(F.isAtMetricCap(500, true), true);
    assert.equal(F.formatCeilingDelta(0, 10_000_001, { suffix: ' vs prev' }), '—');
    assert.equal(F.formatCeilingDelta(250, 500_000, { suffix: ' vs prev' }), '+250 vs prev');
    assert.equal(F.formatCeilingDelta(1_899_719, 33_057_918), '+1,899,719');
    assert.equal(F.formatUrlPinAgeLabel({ pin_count: 1, pin_age_label: '24d old' }), '24d old');
    assert.equal(F.formatUrlPinAgeLabel({ pin_count: 1, latest_pin_age_days: 19 }), '19d old');
    assert.equal(F.formatUrlPinAgeLabel({ pin_count: 3, latest_pin_age_days: 5, age_span_days: 40 }), 'Latest: 5d old · Span: 40d');
    assert.equal(F.formatEnrollmentSourceBadge('manual_filter'), 'Manual +Track');
    assert.equal(F.formatEnrollmentSourceBadge('auto_serp'), 'Auto Top-20');
    assert.equal(F.formatEnrollmentSourceBadge('auto_newborn'), 'Auto Top-20');
    assert.equal(F.creatorProfileHref('@artisan_baker', 'all-pins'), '/creators/@artisan_baker/all-pins');
    assert.equal(F.extractCleanDomain({ primary_verified_domain: 'bakingpro.com', bio_domain: 'linktr.ee' }), 'bakingpro.com');

    assertAlpineTemplateBindings({ html: dashHtml, appInstance: app, win: rig.win, doc: rig.doc, storage: rig.storage, extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'dashboard-ui (phase3a)' });
    assertAlpineTemplateBindings({ html: dashFolderHtml, appInstance: app, win: rig.win, doc: rig.doc, storage: rig.storage, extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'dashboard-ui (folder phase3a)' });
  });

  it('2. enforces Creators Directory badges, zero-404 domains, Removed · 404, Verified Merchant, pin coverage & 10M+ ceiling honesty', async () => {
    const dashHtml = getDashboardHtml();
    assert.ok(dashHtml.includes('Removed · 404'), 'SSR must render Removed · 404 badge template');
    assert.equal(/At 10M\+ cap/i.test(dashHtml), false, 'SSR must purge legacy At 10M+ cap badges across all Creators UI surfaces');
    assert.ok(dashHtml.includes('Verified Merchant'), 'Profile header must preserve corporate Verified Merchant badge');
    assert.ok(dashHtml.includes('c.has_domain_dossier === true'), 'Creators directory DOMAIN link must gate /domains/:domain strictly on has_domain_dossier === true');
    assert.ok(dashHtml.includes('c.verified_domain === true'), 'Creators directory Verified badge must gate strictly on verified_domain === true');
    assert.ok(dashHtml.includes('Upgrade to Full Sweep') && dashHtml.includes('>Sync<'), 'Profile header must streamline primary crawl action into Upgrade to Full Sweep vs Sync');

    const { app, requests } = makeDashboardRig({
      fetchImpl: async (url, method) => {
        if (url === '/api/creators/dispatch-crawl' && method === 'POST') {
          return makeJsonRes({ success: true, accepted: true, queued: true }, 202);
        }
        return makeJsonRes({ success: true });
      }
    });

    // Verified Merchant on shared host (@amazon): verified_domain MUST stay false while is_verified_merchant stays true
    app.activeCreator = { id: 9, username: 'amazon', monthly_reach: 10_000_001, profile_views: 10_000_001, total_pins: 738 };
    app.activeCreatorDetail = {
      has_full_sweep: false,
      total_pins: 738,
      indexed_public_pins_count: 694,
      at_reach_cap: true,
      at_views_cap: true,
      bio_domain: 'amazon.com',
      is_bio_shared_host: true,
      verified_domain: false,
      is_verified_merchant: true,
      is_removed_404: true,
      removed_at: '2026-12-10T00:00:00Z',
      last_pin_at: '2026-12-09T00:00:00Z',
      oldest_board_at: null,
      oldest_indexed_pin_at: '2024-03-15T00:00:00Z',
      campaigns: [{ folder_id: 7, name: 'Holiday Decor', tracking_mode: 'metrics_only', source: 'serp_auto' }],
      profile: { id: 9, username: 'amazon', website_domain: 'amazon.com' }
    };
    assert.equal(app.activeCreatorMeta.verified_domain, false, 'Shared host bio link must NEVER display Verified domain badge');
    assert.equal(app.activeCreatorMeta.is_verified_merchant, true, 'Corporate Verified Merchant badge must remain preserved');
    assert.equal(app.activeCreatorMeta.is_removed_404, true);
    assert.equal(app.activeCreatorMeta.campaigns[0].name, 'Holiday Decor');
    assert.equal(app.creatorPinCoverageLabel, '738 profile total · 694 unique public pins indexed');

    // Upgrade to Full Sweep on non-watchlisted creator makes 0 touches to Personal Watchlist
    app.confirmAction = async () => true;
    app.watchlistedCreators = {};
    const upgOk = await app.dispatchCreatorCrawlScope('full_sweep');
    assert.equal(upgOk, true);
    assert.equal(requests.some((r) => r.url.startsWith('/api/watchlist')), false, 'Upgrade to Full Sweep must execute 0 /api/watchlist requests');
    assert.equal(app.isCreatorWatchlisted('amazon'), false, 'Upgrade to Full Sweep must keep Personal Watchlist isolated');

    // 10M+ Ceiling Honesty in Daily Snapshot Ledger rows, Net Change, and MoM stats
    app.activeCreatorSnapshots = [
      { id: 1, recorded_date: '2026-11-10', monthly_reach: 10_000_001, profile_views: 10_000_001, follower_count: 40000, total_pins: 700 },
      { id: 2, recorded_date: '2026-12-10', monthly_reach: 10_000_001, profile_views: 10_000_001, follower_count: 42000, total_pins: 738 }
    ];
    const rows = app.creatorSnapshotsWithDeltas;
    assert.equal(rows[1].reach_at_cap, true);
    assert.equal(rows[1].views_at_cap, true);
    assert.equal(rows[1].delta_reach, null, 'Capped snapshot must suppress misleading 0 delta_reach');
    assert.equal(rows[1].delta_views, null, 'Capped snapshot must suppress misleading 0 delta_views');
    assert.equal(app.creatorSnapshotsNetChange.reach, '—');
    assert.equal(app.creatorSnapshotsNetChange.views, '—');
    assert.equal(app.creatorSnapshotsNetChange.pins, '+38');
    assert.equal(app.creatorMoMStats.reach.atCap, true);
    assert.equal(app.creatorMoMStats.views.atCap, true);
  });

  it('3. handles direct /creators/@handle navigation for Unenrolled Business, Personal Account, and Unknown 404 handles', async () => {
    let bizEnrolled = false;
    const toasts = [];
    const { app, requests } = makeDashboardRig({
      pathname: '/creators/@fresh_studio',
      fetchImpl: async (url, method) => {
        if (url.startsWith('/api/folders')) return makeJsonRes({ success: true, folders: [] });
        if (url.startsWith('/api/creators/detail?')) {
          if (url.includes('username=fresh_studio') && bizEnrolled) {
            return makeJsonRes({
              success: true, has_full_sweep: false,
              profile: { id: 88, username: 'fresh_studio', display_name: 'Fresh Studio', monthly_reach: 120000 },
              snapshots: [], boards: [], domains: [], top_urls_count: 0
            });
          }
          return makeJsonRes({ error: 'NOT_FOUND' }, 404);
        }
        if (url === '/api/creators/fresh_studio/latest-pins') {
          return makeJsonRes({
            success: true, username: 'fresh_studio', competitor_id: null,
            is_tracked_in_workspace: false, is_enrolled_competitor: false, preview_only: true,
            is_personal_account: false, account_classification: 'business', can_track_creator: true, can_track_pins: false,
            creator: { username: 'fresh_studio', display_name: 'Fresh Studio', follower_count: 4200 },
            pins: [{ pin_id: '7001', title: 'Preview Pin', save_count: 90, in_workspace_db: false }]
          });
        }
        if (url === '/api/creators/casual_pinner/latest-pins') {
          return makeJsonRes({
            success: true, username: 'casual_pinner', competitor_id: null,
            is_tracked_in_workspace: false, is_enrolled_competitor: false, preview_only: true,
            is_personal_account: true, account_classification: 'personal', can_track_creator: false, can_track_pins: false,
            creator: { username: 'casual_pinner', display_name: 'Casual Pinner' },
            pins: [{ pin_id: '7002', title: 'Personal Pin', save_count: 5, in_workspace_db: false }]
          });
        }
        if (url === '/api/creators/ghost_404/latest-pins') return makeJsonRes({ error: 'NOT_FOUND' }, 404);
        if (url === '/api/creators' && method === 'POST') {
          bizEnrolled = true;
          return makeJsonRes({ success: true, competitor: { id: 88, username: 'fresh_studio', display_name: 'Fresh Studio' } });
        }
        return makeJsonRes({ success: true, pins: [], items: [], boards: [], urls: [] });
      }
    });
    app.showToast = (m) => toasts.push(String(m));

    // 3a. Unenrolled business handle: 0 campaigns -> toast guard (0 POSTs); with campaign -> folder_id + add_to_watchlist: false
    await app.openCreatorByHandle('fresh_studio', 'overview', true);
    assert.equal(app.activeCreator, null);
    assert.equal(app.creatorPreviewState?.status, 'preview');
    assert.equal(app.creatorPreviewState?.can_track_creator, true);
    assert.equal(await app.enrollPreviewCreator(), false, '0 campaigns must block unscoped POST');
    assert.equal(requests.some((r) => r.method === 'POST'), false, '0-campaign preview must send 0 POSTs');
    assert.ok(toasts.some((t) => t.includes('Create a campaign first')), '0-campaign preview must emit campaign-required toast');

    app.foldersList = [{ id: 12, name: 'Dinner Q4' }];
    app.previewTrackFolderId = '12';
    assert.equal(await app.enrollPreviewCreator(), true);
    const postReq = requests.find((r) => r.url === '/api/creators' && r.method === 'POST');
    assert.deepEqual(postReq.body, { username: 'fresh_studio', folder_id: 12, is_active: true, add_to_watchlist: false });
    assert.equal(app.creatorPreviewState, null, 'Preview state must clear once full studio unlocks');
    assert.equal(app.activeCreator?.username, 'fresh_studio');

    // 3b. Personal account -> renders Personal Account preview & refuses enrollment (0 POSTs)
    requests.length = 0;
    await app.openCreatorByHandle('casual_pinner', 'overview', false);
    assert.equal(app.creatorPreviewState?.is_personal_account, true);
    assert.equal(app.creatorPreviewState?.can_track_creator, false);
    assert.equal(await app.enrollPreviewCreator(), false);
    assert.equal(requests.some((r) => r.method === 'POST'), false, 'Personal account must never POST enrollment');

    // 3c. Unknown handle outside workspace (404 on both detail and latest-pins) -> clean not_found state
    await app.openCreatorByHandle('ghost_404', 'overview', false);
    assert.equal(app.activeCreator, null);
    assert.equal(app.creatorPreviewState?.status, 'not_found');
    assert.equal(app.creatorPreviewState?.username, 'ghost_404');
  });

  it('4. verifies Quick Peek 50 query forwarding, 10|25|50 display limits, role-safe controls & atomic + Track', async () => {
    const mockPins = Array.from({ length: 30 }, (_, i) => ({
      pin_id: String(800000 + i), title: `Quick Peek Pin ${i + 1}`, save_count: 100 + i, repin_count: 20 + i,
      done_count: 3, domain: 'affiliate-shop.example', destination_url: `https://affiliate-shop.example/p/${i}?a=1&b=2`,
      created_at: '2026-11-20T00:00:00Z', in_workspace_db: false, is_tracked_daily: false
    }));
    let lazyFoldersPayload = [];
    const toasts = [];
    const { app, requests } = makeDashboardRig({
      fetchImpl: async (url, method, body) => {
        if (url === '/api/folders' || url === '/api/folders?lite=true') return makeJsonRes({ success: true, folders: lazyFoldersPayload });
        if (url.startsWith('/api/creators/enrolled_biz/latest-pins')) return makeJsonRes({ success: true, username: 'enrolled_biz', competitor_id: 55, is_tracked_in_workspace: true, is_enrolled_competitor: true, preview_only: false, is_personal_account: false, can_track_creator: false, can_track_pins: true, creator: { username: 'enrolled_biz', full_name: 'Enrolled Biz' }, pins: mockPins });
        if (url === '/api/creators/unenrolled_biz/latest-pins') return makeJsonRes({ success: true, username: 'unenrolled_biz', competitor_id: null, is_tracked_in_workspace: false, is_enrolled_competitor: false, preview_only: true, is_personal_account: false, can_track_creator: true, can_track_pins: false, creator: { username: 'unenrolled_biz', full_name: 'Unenrolled Biz' }, pins: mockPins.slice(0, 5) });
        if (url === '/api/creators/personal_acct/latest-pins') return makeJsonRes({ success: true, username: 'personal_acct', competitor_id: null, is_tracked_in_workspace: false, is_enrolled_competitor: false, preview_only: true, is_personal_account: true, account_classification: 'personal', can_track_creator: false, can_track_pins: false, creator: { username: 'personal_acct', full_name: 'Personal Acct' }, pins: mockPins.slice(0, 5) });
        if (url === '/api/creators/tracked-pins/bulk' && method === 'POST') {
          const enrolled = body?.action !== 'unenroll';
          return makeJsonRes({ success: true, pin_id: body.pin_id, in_workspace_db: true, is_tracked_daily: enrolled, enrollment_source: enrolled ? 'manual_filter' : null, enrollment_badge: enrolled ? 'Manual +Track' : null });
        }
        if (url === '/api/creators' && method === 'POST') return makeJsonRes({ success: true, competitor: { id: 91, username: body.username } });
        return makeJsonRes({ success: true });
      }
    });
    app.showToast = (m) => toasts.push(String(m));

    // 4a. Context query forwarding (?pin_id=...&domain=...) & 10|25|50 slicing
    await app.openCreatorVisualFeed('enrolled_biz', { pinId: '800000', domain: 'affiliate-shop.example' });
    assert.ok(requests.some((r) => r.url === '/api/creators/enrolled_biz/latest-pins?pin_id=800000&domain=affiliate-shop.example'));
    assert.equal(app.visualFeedDisplayLimit, 50);
    assert.equal(app.getVisualFeedVisiblePins().length, 30);
    app.setVisualFeedDisplayLimit(10);
    assert.equal(app.getVisualFeedVisiblePins().length, 10);
    app.setVisualFeedDisplayLimit(25);
    assert.equal(app.getVisualFeedVisiblePins().length, 25);

    // 4b. Atomic Quick Peek + Track & Untrack (0 Watchlist touches, unlocks /pin/:id via in_workspace_db: true)
    assert.equal(await app.toggleQuickPeekPinTrack(app.visualFeedPins[0]), true);
    const enrollReq = requests.find((r) => r.url === '/api/creators/tracked-pins/bulk' && r.body?.action === 'enroll');
    assert.deepEqual(enrollReq.body, {
      competitor_id: 55, username: 'enrolled_biz', pin_id: '800000', mode: 'quick_peek_pin', action: 'enroll'
    });
    assert.equal(app.visualFeedPins[0].in_workspace_db, true, 'Enrolled Quick Peek pin must unlock /pin/:id Dossier link');
    assert.equal(app.visualFeedPins[0].is_tracked_daily, true);
    assert.equal(requests.some((r) => r.url.startsWith('/api/watchlist')), false, 'Quick Peek + Track must make 0 Watchlist touches');
    assert.equal(await app.toggleQuickPeekPinTrack(app.visualFeedPins[0]), true);
    assert.equal(app.visualFeedPins[0].is_tracked_daily, false);

    // 4c. Unenrolled business handle: 0 campaigns -> toast guard; lazy GET /api/folders -> folder_id + add_to_watchlist: false
    await app.openCreatorVisualFeed('unenrolled_biz');
    assert.equal(app.visualFeedMeta.can_track_creator, true);
    assert.equal(await app.trackCreatorFromVisualFeed(), false, '0 campaigns must block unscoped Quick Peek POST');
    assert.ok(toasts.some((t) => t.includes('Create a campaign first')));
    assert.equal(requests.some((r) => r.url === '/api/creators' && r.method === 'POST'), false);

    lazyFoldersPayload = [{ id: 19, name: 'Spring Decor' }];
    app._visualFeedFoldersFetched = false;
    await app.openCreatorVisualFeed('unenrolled_biz');
    assert.equal(app.visualFeedTrackFolderId, '19', 'Lazy GET /api/folders must populate visualFeedTrackFolderId');
    assert.equal(await app.trackCreatorFromVisualFeed(), true);
    const qpTrackReq = requests.find((r) => r.url === '/api/creators' && r.method === 'POST');
    assert.deepEqual(qpTrackReq.body, { username: 'unenrolled_biz', folder_id: 19, is_active: true, add_to_watchlist: false });
    assert.equal(app.visualFeedMeta.competitor_id, 91);
    assert.equal(app.visualFeedMeta.can_track_pins, true, 'Enrolling creator from Quick Peek must unlock per-card + Track immediately');

    // 4d. Personal Account: omits/blocks both + Track Creator and per-card + Track
    requests.length = 0;
    await app.openCreatorVisualFeed('personal_acct');
    assert.equal(app.visualFeedMeta.is_personal_account, true);
    assert.equal(await app.trackCreatorFromVisualFeed(), false);
    assert.equal(await app.toggleQuickPeekPinTrack(app.visualFeedPins[0]), false);
    assert.equal(requests.some((r) => r.method === 'POST'), false, 'Personal account in Quick Peek must execute 0 tracking POSTs');
  });

  it('5. verifies 4-tab parity, Overview dedup & Linkless click, + Third-Party Curators, Tracked Daily revival & standardized 10|25|50|100 pagination', async () => {
    const dashHtml = getDashboardHtml();

    // Standardized 10|25|50|100 pagination with ZERO "All rows" option across all 5 Profile Studio tables
    assert.equal(dashHtml.includes('value="all">All rows'), false, 'Daily Snapshot Ledger must remove All rows option');
    assert.ok(dashHtml.includes('aria-label="Account pins rows per page"'));
    assert.ok(dashHtml.includes('aria-label="Tracked pins rows per page"'));
    assert.ok(dashHtml.includes('aria-label="Website links rows per page"'));
    assert.ok(dashHtml.includes('aria-label="Boards rows per page"'));
    assert.ok(dashHtml.includes('aria-label="Snapshot rows per page"'));
    assert.ok(dashHtml.includes('7D GAIN') && dashHtml.includes('Auto Top-20') && dashHtml.includes('Manual +Track'));
    assert.ok(dashHtml.includes('formatUrlPinAgeLabel(item)'));
    assert.ok(dashHtml.includes('filterCreatorPinsLinkless()'));
    assert.ok(dashHtml.includes('Oldest Indexed Pin') && dashHtml.includes('Oldest Board'));

    const { app, requests } = makeDashboardRig({
      fetchImpl: async (url, method) => {
        if (url.startsWith('/api/creators/tracked-pins') && method === 'DELETE') {
          return makeJsonRes({ success: true, removed_count: 2 });
        }
        if (url.startsWith('/api/creators/tracked-pins')) {
          return makeJsonRes({
            success: true, total: 2, total_pages: 1,
            items: [
              { pin_id: '501', title: 'Auto Pin', gains_7d: 45, enrollment_source: 'auto_serp', is_removed_404: false },
              { pin_id: '502', title: 'Dead Pin', gains_7d: 0, enrollment_source: 'manual_filter', is_removed_404: true }
            ]
          });
        }
        if (url.startsWith('/api/creators/all-pins')) return makeJsonRes({ success: true, total: 12, catalog_total: 12, page: 1, total_pages: 2, pins: [] });
        if (url.startsWith('/api/creators/top-urls')) return makeJsonRes({ success: true, total: 0, page: 1, total_pages: 1, urls: [] });
        if (url.startsWith('/api/creators/detail')) return makeJsonRes({ success: true, profile: { id: 14, username: 'verified_chef' }, domains: [] });
        return makeJsonRes({ success: true });
      }
    });

    // Default pagination limits strictly 10 across all 5 Profile Studio tables
    assert.equal(app.activeCreatorAllPinsLimit, 10);
    assert.equal(app.activeCreatorTrackedPinsLimit, 10);
    assert.equal(app.creatorTopUrlsLimit, 10);
    assert.equal(app.creatorBoardPageSize, 10);
    assert.equal(app.creatorSnapTimeframe, '10');

    // Domains card deduplication & Linkless click-through
    app.activeCreator = { id: 14, username: 'verified_chef' };
    app.activeCreatorDetail = {
      has_full_sweep: true,
      verified_domains: ['chefkitchen.com'],
      curator_domain_pins_count: 18,
      profile: { website_domain: 'chefkitchen.com', verified_domain: true },
      domains: [{ domain: 'chefkitchen.com', pin_count: 50, is_primary: true }]
    };
    assert.equal(app.isOfficialDomainInDomainsTable(), true, 'Header official website actions must deduplicate when domain is in domains[] table');
    assert.equal(app.hasVerifiedDomains(), true);
    assert.equal(app.curatorDomainPinsCount, 18);

    // + Third-Party Curators toggle forwards include_curators=true across detail, all-pins, top-urls
    await app.setIncludeCurators(true);
    assert.equal(app.includeCurators, true);
    assert.ok(requests.some((r) => r.url.startsWith('/api/creators/all-pins?') && r.url.includes('include_curators=true') && r.url.includes('limit=10')));
    assert.ok(requests.some((r) => r.url.startsWith('/api/creators/top-urls?') && r.url.includes('include_curators=true') && r.url.includes('limit=10')));
    assert.ok(requests.some((r) => r.url.startsWith('/api/creators/detail?') && r.url.includes('include_curators=true')));

    // Clickable Uploaded by user (Linkless) jumps to Account Pins filtered to Linkless
    app.filterCreatorPinsLinkless();
    assert.equal(app.activeCreatorTab, 'all_pins');
    assert.equal(app.pinFilterLinkState, 'linkless');

    // Website Links stays open even when externalUrlsCount === 0
    app.creatorTopUrlsTotal = 0;
    app.switchCreatorTab('top_urls');
    assert.equal(app.activeCreatorTab, 'top_urls');

    // Tracked Daily filters (enrollment_filter, q, sort) & bulk checkbox untrack
    app.trackedPinsEnrollmentFilter = 'manual';
    app.trackedPinsSearch = 'dead';
    app.trackedPinsSort = 'gains_7d_desc';
    await app.fetchCreatorTrackedPins();
    const tpReq = [...requests].reverse().find((r) => r.url.startsWith('/api/creators/tracked-pins?') && r.method === 'GET');
    assert.ok(tpReq.url.includes('enrollment_filter=manual') && tpReq.url.includes('q=dead') && tpReq.url.includes('sort=gains_7d_desc') && tpReq.url.includes('limit=10'));
    assert.equal(app.activeCreatorTrackedPins.length, 2);

    app.toggleSelectAllTrackedPins(true);
    assert.deepEqual(Array.from(app.selectedTrackedPinIds), ['501', '502']);
    await app.bulkRemoveSelectedTrackedPins();
    const delReq = requests.find((r) => r.url === '/api/creators/tracked-pins' && r.method === 'DELETE');
    assert.deepEqual(delReq.body.pin_ids, ['501', '502']);
    assert.deepEqual(Array.from(app.selectedTrackedPinIds), []);

    // Boards API alignment: limit=100 on /api/creators/boards & preview=1 on metrics_only board-detail
    await app.fetchCreatorBoards(app.activeCreator, true);
    assert.ok(requests.some((r) => r.url.startsWith('/api/creators/boards?') && r.url.includes('limit=100')));
    app.activeCreatorDetail = { ...app.activeCreatorDetail, has_full_sweep: false };
    await app.openBoardPage('Autumn Recipes', app.activeCreator, false);
    assert.ok(requests.some((r) => r.url.startsWith('/api/creators/board-detail?') && r.url.includes('&preview=1')));
  });

  it('6. verifies Campaign Creators 8-column lock, role/5-surface filters, campaign_pins_count, null counts as em-dash & dismissal bus', async () => {
    const dashHtml = getDashboardHtml();
    const ledgerHead = dashHtml.match(/<thead><tr[^>]*>([\s\S]*?)<\/tr><\/thead>/);
    const ths = [...ledgerHead[1].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map((m) => m[1].replace(/<[^>]+>/g, '').trim());
    assert.deepEqual(ths, ['Creator', 'Total audience', 'Impressions', 'Total Pins', 'Total Boards', 'Last Pin', 'Domain', 'Actions']);
    assert.ok(dashHtml.includes('c.campaign_pins_count != null') && dashHtml.includes('Origin') && dashHtml.includes('Saved By'));
    assert.ok(['active_serp', 'displaced_vault', 'newborn', 'related', 'tracked'].every((s) => dashHtml.includes(s)));
    const busDetails = [];
    const { rig, app, requests } = makeDashboardRig({
      pathname: '/campaigns/15/creators',
      fetchImpl: async (url, method) => (url.startsWith('/api/folders/15/creators') && method === 'GET'
        ? makeJsonRes({
          success: true, folder_id: 15, auto_track_serp_creators: true, vault_scope: 'high_signal',
          creators: Array.from({ length: 10 }, (_, i) => ({
            id: i === 0 ? 'serp_auto_0' : String(100 + i), competitor_id: i === 0 ? null : (100 + i),
            username: i === 0 ? 'auto_0' : `linked_${i}`, campaign_pins_count: 5 + i,
            is_origin_creator: i % 2 === 0, is_saved_by_pinner: i % 2 === 1,
            is_linked: i !== 0, auto_discovered: i === 0, total_pins: i === 0 ? null : 20, total_boards: i === 0 ? null : 3
          })),
          total: 12,
          limit: 10,
          offset: 0,
          has_more: true,
          pagination: { page: 1, limit: 10, offset: 0, total: 12, total_pages: 2, has_more: true },
          totals: { total_creators: 12, combined_audience: 0, combined_impressions: 0, combined_pins: 220, avg_pinning_cadence: 0 }
        })
        : makeJsonRes({ success: true }))
    });
    rig.win.dispatchEvent = (ev) => { if (ev?.type === 'pae:campaign-counts-updated') busDetails.push(ev.detail); };
    app.scopedFolderId = '15';
    app.confirmAction = async () => true;
    await app.loadFolderCreators('15');
    assert.deepEqual([app.competitorPageSize, app.paginatedCompetitors.length, app.totalCompetitorPages], [10, 10, 2]);
    assert.ok(requests.some((r) => r.url.startsWith('/api/folders/15/creators?') && r.url.includes('limit=10') && r.url.includes('page=1')));
    assert.deepEqual([app.formatNumber(app.competitors[0].total_pins), app.formatNumber(app.competitors[0].total_boards)], ['—', '—']);
    app.activeCreator = { username: 'no_lp', last_pin_at: null };
    app.activeCreatorDetail = { last_pin_at: null, profile: { last_pin_at: null, last_pin_date: 'Apr 1, 2026' } };
    assert.equal(app.activeCreatorMeta.last_pin_at, null, 'activeCreatorMeta must never fall back to profile.last_pin_date');
    await app.deleteCompetitor(app.competitors[0]);
    assert.ok(requests.some((r) => r.url === '/api/folders/15/creators' && r.method === 'POST' && r.body?.username === 'auto_0' && r.body?.tracked === false));
    assert.ok(busDetails.some((d) => String(d.folder_id) === '15'));
  });
});
