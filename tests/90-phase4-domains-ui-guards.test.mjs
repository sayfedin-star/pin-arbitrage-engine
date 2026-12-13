/**
 * tests/90-phase4-domains-ui-guards.test.mjs
 *
 * PAE V6 Phase 4 — Pillar 4-3.2 Closure of Carry-Over Domain Studio Creator Guards:
 * 1. Personal Account 50-pin preview & commercial tracking hiding across ALL 6 surfaces.
 * 2. Unenrolled verified business official owner `+ Watchlist` on Leaderboard & Studio header.
 * 3. Live HTTP 422 & visual-feed Personal Account flip with strict-mode `freezeRows` safety.
 * 4. Exact bare SSR HTML `< 240 KiB`, HTML hygiene, and Alpine template binding audit.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getDomainsPageHtml } from '../src/ui/domains/index.mjs';
import {
  assertAlpineTemplateBindings,
  assertPhase4BV5HtmlHygiene,
  instantiateStudioWithShell
} from './helpers/ui-shell-alpine-audit.mjs';

const CMD_CODE = getClientJsAsset('command-palette').code;
const DOM_CODE = getClientJsAsset('domains').code;

function makeJsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function makeDomainsRig({ factoryExpr = 'domainsApp()', pathname = '/domains', search = '', fetchImpl = null } = {}) {
  const rig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: CMD_CODE,
    studioCode: DOM_CODE,
    factoryExpr,
    pathname,
    search,
    ...(fetchImpl ? { fetchImpl } : {})
  });
  rig.appInstance.$watch = () => {};
  rig.appInstance.$nextTick = (fn) => { if (typeof fn === 'function') fn(); };
  return rig;
}

function getEnclosingTemplateXIfs(html, targetIdx) {
  const stack = [];
  const tokenRe = /<template\b([^>]*)>|<\/template>/gi;
  let m;
  while ((m = tokenRe.exec(html)) !== null && m.index < targetIdx) {
    if (m[0].toLowerCase().startsWith('</template')) stack.pop();
    else {
      const xIfMatch = m[1].match(/\bx-if="([^"]+)"/);
      stack.push(xIfMatch ? xIfMatch[1] : '');
    }
  }
  return stack.filter(Boolean);
}

function findAllOccurrences(haystack, needle) {
  const indices = [];
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    indices.push(pos);
    pos += needle.length;
  }
  return indices;
}

function extractEnclosingButtonTag(html, attrIdx) {
  const start = html.lastIndexOf('<button', attrIdx);
  const end = html.indexOf('>', attrIdx);
  assert.ok(start !== -1 && end !== -1 && start < attrIdx, 'Trigger must reside inside a <button> element');
  return html.slice(start, end + 1);
}

function mountSixSurfaceFixture(app, handle, { isPersonal = false, isTracked = false, domain = 'craftyhome.example' } = {}) {
  const lbRow = {
    domain,
    official_owner_username: handle,
    official_owner_verified: true,
    official_owner_is_tracked: isTracked,
    official_owner_is_personal: isPersonal,
    is_shared_host: false,
    sample_accounts: [handle, 'other_sample'],
    sample_accounts_meta: [
      { username: handle, is_tracked_in_workspace: isTracked, is_personal_account: isPersonal, is_official_owner: true },
      { username: 'other_sample', is_tracked_in_workspace: false, is_personal_account: false, is_official_owner: false }
    ]
  };
  const pinRec = { pin_id: '88001', title: 'Cozy Shelf Ideas', creator_username: handle, creator_is_tracked_in_workspace: isTracked, creator_is_personal_account: isPersonal, saves: 1200 };
  const kwSlot = { ...pinRec, rank_position: 2 };
  const accountRec = { username: handle, is_tracked_in_workspace: isTracked, is_personal_account: isPersonal, is_official_owner: true, pins_count: 5, total_saves: 1200 };
  app.domains = app.freezeRows([lbRow]);
  app.dossierDomain = domain;
  app.dossierData = {
    domain,
    official_owner_username: handle,
    official_owner_verified: true,
    official_owner_is_tracked: isTracked,
    official_owner_is_personal: isPersonal,
    is_shared_host: false,
    summary: { is_organic_vault: false, official_owner_username: handle, official_owner_verified: true, official_owner_is_tracked: isTracked, official_owner_is_personal: isPersonal },
    accounts: app.freezeRows([accountRec]),
    ranked_pins: app.freezeRows([pinRec]),
    money_urls: app.freezeRows([{ clean_slug: '/cozy-shelf', sample_url: `https://${domain}/cozy-shelf`, pins: [pinRec] }]),
    keyword_monopoly: app.freezeRows([{ keyword_id: 101, keyword_name: 'cozy shelf', slots: [kwSlot] }])
  };
  return { lbRow: app.domains[0], dossier: app.dossierData };
}

function assertAllSixSurfacesPersonal(app, handle) {
  const surfaces = [
    ['Surface 1: Leaderboard owner', app.resolveCreatorLifecycle(handle, app.domains[0], 'owner')],
    ['Surface 2: Leaderboard sample', app.resolveCreatorLifecycle(handle, app.domains[0], 'sample')],
    ['Surface 3: Dossier header owner', app.resolveCreatorLifecycle(handle, app.dossierData, 'owner')],
    ['Surface 4: Dossier Creators tab', app.resolveCreatorLifecycle(handle, app.dossierData.accounts[0], 'account')],
    ['Surface 5: Articles hub pin', app.resolveCreatorLifecycle(handle, app.dossierData.money_urls[0].pins[0], 'pin')],
    ['Surface 6a: By-Pin hub', app.resolveCreatorLifecycle(handle, app.dossierData.ranked_pins[0], 'pin')],
    ['Surface 6b: By-Keyword slot', app.resolveCreatorLifecycle(handle, app.dossierData.keyword_monopoly[0].slots[0], 'pin')]
  ];
  for (const [label, state] of surfaces) {
    assert.equal(state.is_personal_account, true, `${label} must classify @${handle} as Personal Account`);
    assert.equal(state.can_track, false, `${label} must hide + Track Creator for @${handle}`);
    assert.equal(state.is_enrolled, false, `${label} must never treat @${handle} as enrolled`);
  }
}

describe('90.1 — Pillar 4-3.2: Template Guards Across All 6 Domain Studio Surfaces, Byte Ceiling & Alpine Audit', () => {
  it('wraps every 50-pin preview & tracking control in strict non-personal guards, gates official-owner Watchlist on !isCreatorPersonal, stays < 240 KiB, and passes Alpine audit', () => {
    const variants = [
      ['phase4-domains-lb', getDomainsPageHtml(), 'domainsApp()', '/domains'],
      ['phase4-domains-scoped', getDomainsPageHtml('', '42'), "domainsApp('', '42')", '/campaigns/42/domains'],
      ['phase4-domains-ext-dossier', getDomainsPageHtml('sallysbakingaddiction.com'), "domainsApp('sallysbakingaddiction.com')", '/domains/sallysbakingaddiction.com'],
      ['phase4-domains-linkless-dossier', getDomainsPageHtml('uploaded by user'), "domainsApp('uploaded by user')", '/domains/uploaded%20by%20user']
    ];
    for (const [label, html] of variants) {
      const bytes = Buffer.byteLength(html, 'utf8');
      assert.ok(bytes < 240 * 1024, `${label} bare SSR HTML (${bytes} B) must stay strictly < 240 KiB`);
    }
    assertPhase4BV5HtmlHygiene(variants.map(([label, html]) => [label, html]));

    for (const [label, html, factoryExpr, pathname] of variants) {
      const rig = makeDomainsRig({ factoryExpr, pathname });
      assertAlpineTemplateBindings({
        html,
        appInstance: rig.appInstance,
        win: rig.win,
        doc: rig.doc,
        storage: rig.storage,
        extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
        label
      });
    }

    const lbHtml = variants[0][1];

    // All 7 Quick Peek 50 triggers across the 6 surfaces MUST sit inside !isCreatorPersonal(...)
    const previewIdxs = findAllOccurrences(lbHtml, 'openCreatorVisualFeed(');
    assert.equal(previewIdxs.length, 7, 'Domains Studio must render exactly 7 Quick Peek 50 triggers across its 6 creator surfaces');
    const expectedPreviewGuards = [
      "!isCreatorPersonal(getVerifiedOfficialOwner(d).username, d, 'owner')",
      "!isCreatorPersonal(acc, d, 'sample')",
      "!isCreatorPersonal(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner')",
      "!isCreatorPersonal(p.creator_username, p, 'pin')",
      "!isCreatorPersonal(p.creator_username, p, 'pin')",
      "!isCreatorPersonal(slot.creator_username, slot, 'pin')",
      "!isCreatorPersonal(acc.username, acc, 'account')"
    ];
    for (let i = 0; i < previewIdxs.length; i++) {
      const enclosing = getEnclosingTemplateXIfs(lbHtml, previewIdxs[i]);
      assert.ok(enclosing.includes(expectedPreviewGuards[i]), `Quick Peek 50 #${i + 1} missing guard "${expectedPreviewGuards[i]}" (got ${JSON.stringify(enclosing)})`);
      const btnTag = extractEnclosingButtonTag(lbHtml, previewIdxs[i]);
      assert.ok(btnTag.includes('type="button"') && btnTag.includes(':aria-label=') && btnTag.includes('focus-visible:ring-2'));
    }

    // All 7 commercial + Track Creator triggers MUST sit inside canTrackCreatorInline(...)
    const trackIdxs = findAllOccurrences(lbHtml, 'handleTrackCreatorClick(');
    assert.equal(trackIdxs.length, 7, 'Domains Studio must render exactly 7 inline + Track Creator triggers');
    const expectedTrackGuards = [
      "canTrackCreatorInline(getVerifiedOfficialOwner(d).username, d, 'owner')",
      "canTrackCreatorInline(acc, d, 'sample')",
      "canTrackCreatorInline(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner')",
      "canTrackCreatorInline(p.creator_username, p, 'pin')",
      "canTrackCreatorInline(p.creator_username, p, 'pin')",
      "canTrackCreatorInline(slot.creator_username, slot, 'pin')",
      "canTrackCreatorInline(acc.username, acc, 'account')"
    ];
    for (let i = 0; i < trackIdxs.length; i++) {
      const enclosing = getEnclosingTemplateXIfs(lbHtml, trackIdxs[i]);
      assert.ok(enclosing.includes(expectedTrackGuards[i]), `+ Track Creator #${i + 1} missing guard "${expectedTrackGuards[i]}"`);
    }

    // All 3 creator + Watchlist toggles (Leaderboard owner, Studio header owner, Creators tab) MUST gate on !isCreatorPersonal
    const watchIdxs = findAllOccurrences(lbHtml, 'toggleWatchlistCreator(');
    assert.equal(watchIdxs.length, 3, 'Domains Studio must render exactly 3 creator + Watchlist toggles');
    const expectedWatchGuards = [
      "!isCreatorPersonal(getVerifiedOfficialOwner(d).username, d, 'owner')",
      "!isCreatorPersonal(getVerifiedOfficialOwner(dossierData).username, dossierData, 'owner')",
      "!isCreatorPersonal(acc.username, acc, 'account')"
    ];
    for (let i = 0; i < watchIdxs.length; i++) {
      const enclosing = getEnclosingTemplateXIfs(lbHtml, watchIdxs[i]);
      assert.ok(enclosing.includes(expectedWatchGuards[i]), `Creator Watchlist #${i + 1} missing guard "${expectedWatchGuards[i]}"`);
      assert.equal(enclosing.some((expr) => expr.includes('isCreatorExternalNav')), false, `Creator Watchlist #${i + 1} must NOT gate on enrollment`);
      const btnTag = extractEnclosingButtonTag(lbHtml, watchIdxs[i]);
      assert.ok(btnTag.includes(':aria-pressed=') && btnTag.includes('focus-visible:ring-2'));
    }
  });
});

describe('90.2 — Pillar 4-3.2: Alpine VM Runtime Guards Across All 6 Surfaces for Pre-Flagged Personal Accounts', () => {
  it('hides Quick Peek 50, + Track Creator, and + Watchlist across all 6 surfaces and blocks direct VM calls with 0 network requests', async () => {
    const apiCalls = [];
    const rig = makeDomainsRig({
      fetchImpl: async (url, opts = {}) => {
        apiCalls.push({ url: String(url), method: String(opts.method || 'GET').toUpperCase() });
        return makeJsonRes({ success: true });
      }
    });
    const app = rig.appInstance;
    const toasts = [];
    app.showToast = (msg, kind) => toasts.push({ msg, kind });

    const { lbRow } = mountSixSurfaceFixture(app, 'personal_pinner', { isPersonal: true, isTracked: false });
    assertAllSixSurfacesPersonal(app, 'personal_pinner');
    assert.equal(app.isCreatorPersonal('personal_pinner'), true);
    assert.equal(app.getCreatorNavHref('personal_pinner', lbRow, 'owner'), 'https://www.pinterest.com/personal_pinner/');

    assert.equal(await app.openCreatorVisualFeed('personal_pinner', { domain: lbRow.domain }), false);
    assert.equal(app.isVisualFeedModalOpen, false);

    app.folders = [{ id: 10, name: 'Q2 Growth' }];
    assert.equal(await app.handleTrackCreatorClick('personal_pinner', { domain: lbRow.domain }), false);
    assert.equal(app.trackCreatorPickerOpen, false);

    await app.toggleWatchlistCreator('personal_pinner');
    assert.equal(app.isCreatorWatchlisted('personal_pinner'), false);
    assert.equal(apiCalls.length, 0, 'Pre-flagged Personal Account must make 0 network requests');
    assert.ok(toasts.some((t) => t.kind === 'warning' && /Personal Account/i.test(t.msg)));
  });
});

describe('90.3 — Pillar 4-3.2: Unenrolled Official Business Owner + Watchlist Access & Domain Eligibility', () => {
  it('exposes + Watchlist for unenrolled verified business owners on Leaderboard and Studio header, hides for Personal/linkless/shared-host/unverified, and keeps Watchlist isolated during + Track Creator', async () => {
    const apiCalls = [];
    const rig = makeDomainsRig({
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        const body = opts.body ? JSON.parse(opts.body) : null;
        apiCalls.push({ url: u, method, body });
        if (u.startsWith('/api/watchlist') && method === 'POST') return makeJsonRes({ success: true, item: { entity_type: 'creator', entity_key: body.entity_key } }, 201);
        if (u === '/api/creators' && method === 'POST') return makeJsonRes({ success: true, competitor: { id: 505, username: body.username } }, 200);
        return makeJsonRes({ success: true });
      }
    });
    const app = rig.appInstance;
    const { lbRow, dossier } = mountSixSurfaceFixture(app, 'artisan_owner', { isPersonal: false, isTracked: false, domain: 'artisanhome.com' });

    // Unenrolled verified business owner on both Leaderboard row (Surface 1) and Studio header (Surface 3)
    for (const ctxObj of [lbRow, dossier]) {
      assert.equal(app.hasVerifiedOfficialOwner(ctxObj), true);
      assert.equal(app.isCreatorPersonal('artisan_owner', ctxObj, 'owner'), false);
      assert.equal(app.canTrackCreatorInline('artisan_owner', ctxObj, 'owner'), true);
      assert.equal(app.isCreatorExternalNav('artisan_owner', ctxObj, 'owner'), true);
    }

    // Bookmark unenrolled official owner BEFORE enrolling into Creators Radar
    await app.toggleWatchlistCreator('artisan_owner');
    assert.equal(app.isCreatorWatchlisted('artisan_owner'), true);
    assert.equal(app.isCreatorExternalNav('artisan_owner', lbRow, 'owner'), true, 'Watchlisting must not auto-enroll creator');
    assert.equal(apiCalls[0].url, '/api/watchlist');
    assert.equal(apiCalls[0].method, 'POST');
    assert.equal(apiCalls[0].body.entity_type, 'creator');
    assert.equal(apiCalls[0].body.entity_key, 'artisan_owner');

    await app.toggleWatchlistCreator('artisan_owner');
    assert.equal(app.isCreatorWatchlisted('artisan_owner'), false);
    assert.equal(apiCalls[1].method, 'DELETE');

    // Enrolling via + Track Creator keeps 100% Personal Watchlist isolation
    app.folders = [{ id: 15, name: 'Home Decor' }];
    await app.handleTrackCreatorClick('artisan_owner', { domain: 'artisanhome.com' });
    assert.equal(await app.confirmTrackCreatorPicker(), true);
    assert.equal(apiCalls.length, 3);
    assert.deepEqual(apiCalls[2].body, { username: 'artisan_owner', folder_id: 15, is_active: true, add_to_watchlist: false });
    assert.equal(app.isCreatorWatchlisted('artisan_owner'), false, '+ Track Creator must NEVER auto-insert into Personal Watchlist');

    // Linkless, shared-host, and unverified domains suppress official-owner strip & + Watchlist
    for (const row of [
      { domain: 'uploaded by user', official_owner_username: 'u1', official_owner_verified: true, official_owner_is_personal: false },
      { domain: 'amazon.com', official_owner_username: 'amzn', official_owner_verified: true, official_owner_is_personal: false, is_shared_host: true },
      { domain: 'etsy.com', official_owner_username: 'etsyshop', official_owner_verified: true, official_owner_is_personal: false },
      { domain: 'linktr.ee', official_owner_username: 'lnk', official_owner_verified: true, official_owner_is_personal: false },
      { domain: 'unverifiedblog.com', official_owner_username: 'unver', official_owner_verified: false, official_owner_is_personal: false }
    ]) {
      assert.equal(app.hasVerifiedOfficialOwner(row), false, `${row.domain} must NOT expose verified official owner + Watchlist`);
    }
  });
});

describe('90.4 — Pillar 4-3.2: Live HTTP 422 & Visual-Feed Personal Account Flip Across All 6 Surfaces', () => {
  it('flips unprobed handles to Personal Account across all 6 surfaces on HTTP 422 (+ Track Creator / + Watchlist) and Quick Peek 50 metadata while preserving strict-mode row freezing', async () => {
    const apiCalls = [];
    const rig = makeDomainsRig({
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        apiCalls.push({ url: u, method });
        if (u === '/api/creators' && method === 'POST') {
          return makeJsonRes({ success: false, error: 'PERSONAL_ACCOUNT_NOT_ELIGIBLE', is_personal_account: true, message: '@unprobed_track is a Pinterest Personal Account.' }, 422);
        }
        if (u === '/api/watchlist' && method === 'POST') {
          return makeJsonRes({ success: false, error: '@unprobed_watch is a Pinterest Personal Account lacking business reach metrics and cannot be watchlisted.' }, 422);
        }
        if (u.startsWith('/api/creators/unprobed_feed/latest-pins')) {
          return makeJsonRes({ success: true, is_personal_account: true, account_classification: 'personal', pins: [] }, 200);
        }
        return makeJsonRes({ success: true });
      }
    });
    const app = rig.appInstance;

    // Scenario A: HTTP 422 from POST /api/creators closes campaign picker, flips all 6 surfaces, preserves freezeRows
    mountSixSurfaceFixture(app, 'unprobed_track', { isPersonal: false, isTracked: false, domain: 'site-a.com' });
    app.folders = [{ id: 8, name: 'Test Campaign' }];
    await app.handleTrackCreatorClick('unprobed_track', { domain: 'site-a.com' });
    assert.equal(app.trackCreatorPickerOpen, true);
    assert.equal(await app.confirmTrackCreatorPicker(), false);
    assert.equal(app.trackCreatorPickerOpen, false, 'Campaign picker must close after HTTP 422 Personal Account flip');
    assertAllSixSurfacesPersonal(app, 'unprobed_track');
    assert.equal(Object.isFrozen(app.domains[0]), true);
    assert.equal(Object.isFrozen(app.dossierData.accounts[0]), true);
    assert.equal(Object.isFrozen(app.dossierData.ranked_pins[0]), true);
    assert.equal(Object.isFrozen(app.dossierData), false, 'Root dossierData must remain mutable');

    const callsAfterA = apiCalls.length;
    await app.openCreatorVisualFeed('unprobed_track', { domain: 'site-a.com' });
    await app.toggleWatchlistCreator('unprobed_track');
    assert.equal(apiCalls.length, callsAfterA, 'Post-422 flipped Personal Account must block Quick Peek 50 & Watchlist');

    // Scenario B: HTTP 422 from POST /api/watchlist on unenrolled official owner flips all 6 surfaces
    mountSixSurfaceFixture(app, 'unprobed_watch', { isPersonal: false, isTracked: false, domain: 'site-b.com' });
    await app.toggleWatchlistCreator('unprobed_watch');
    assert.equal(app.isCreatorWatchlisted('unprobed_watch'), false);
    assertAllSixSurfacesPersonal(app, 'unprobed_watch');
    const callsAfterB = apiCalls.length;
    await app.openCreatorVisualFeed('unprobed_watch', { domain: 'site-b.com' });
    assert.equal(apiCalls.length, callsAfterB);

    // Scenario C: Live Quick Peek 50 metadata classifying handle as Personal Account flips all 6 surfaces
    mountSixSurfaceFixture(app, 'unprobed_feed', { isPersonal: false, isTracked: false, domain: 'site-c.com' });
    await app.openCreatorVisualFeed('unprobed_feed', { domain: 'site-c.com' });
    assertAllSixSurfacesPersonal(app, 'unprobed_feed');
  });
});
