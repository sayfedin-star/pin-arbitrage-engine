/**
 * tests/124-wave2-phase0-shared-shell-core.test.mjs
 *
 * Wave 2 Phase 0 behavioral verification:
 * 1. S3 Client Domain SSOT (`pae-sanitize.js` + `pae-studio-base.js`) in 1:1 parity with
 *    backend L0 `src/domain/normalizers-linkless.mjs` & `src/domain/pin-intelligence-domain.mjs`.
 * 2. P1-18 `PAE.copyToClipboard` un-shadowing (preserves `pae-feedback.js` `execCommand('copy')`
 *    HTTP fallback + `paeCopyText` bridge) and `paeClampPage` export on `pae-table-mixin.js`.
 * 3. S9 `public/shell/pae-watchlist-and-ads.js` (`createWatchlistToggleMixin`: key normalization,
 *    organic domain guard, per-key busy-lock race prevention, 422 personal-account handling,
 *    `pae:campaign-counts-updated` emission, and `onChanged` hooks).
 * 4. P1-14 Board Peek 50 `can_track_pins` consumption & P1-18 Quick Peek `+ Track Creator`
 *    reactivity (`emitCampaignCountsUpdated` + `onCreatorTracked` / `fetchCreators` callbacks).
 *
 * Zero `node:fs` reads.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { SHELL_MODULE_FILENAMES, PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { isPinterestInternalDomain as backendIsPinterestInternal } from '../src/domain/pin-intelligence-domain.mjs';

const makeJsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function bootShell({ fetchImpl, clipboardImpl = null, execCommandImpl = null, workspaceId = 3 } = {}) {
  const toasts = [];
  const dispatched = [];
  const execCalls = [];
  const appendedNodes = [];
  const doc = {
    body: {
      hasAttribute: () => false,
      removeAttribute: () => {},
      appendChild: (node) => { node.parentNode = doc.body; appendedNodes.push(node); return node; },
      removeChild: (node) => { node.parentNode = null; return node; }
    },
    head: { appendChild: () => {} },
    documentElement: { classList: { contains: () => false, add: () => {}, remove: () => {} } },
    addEventListener: () => {},
    querySelectorAll: () => [],
    getElementById: () => null,
    querySelector: (sel) => (sel === 'meta[name="csrf-token"]' ? { getAttribute: () => 'csrf-p0' } : null),
    createElement: (tag) => ({
      tagName: String(tag).toUpperCase(),
      value: '',
      style: {},
      className: '',
      parentNode: null,
      setAttribute: () => {},
      appendChild: () => {},
      addEventListener: () => {},
      select: () => {},
      click: () => {}
    }),
    execCommand: (cmd) => {
      execCalls.push(cmd);
      return execCommandImpl ? Boolean(execCommandImpl(cmd)) : true;
    }
  };
  const win = {
    URL, URLSearchParams, Headers, Response, CustomEvent, AbortController, AbortSignal,
    __PAE_ACTIVE_WORKSPACE_ID__: workspaceId,
    document: doc,
    navigator: clipboardImpl ? { clipboard: clipboardImpl } : {},
    addEventListener: () => {},
    location: { origin: 'http://localhost:3000', pathname: '/radar', search: '', href: 'http://localhost:3000/radar' },
    dispatchEvent: (ev) => { dispatched.push(ev); return true; },
    fetch: fetchImpl || (async () => makeJsonRes({ success: true }))
  };
  win.window = win;
  win.globalThis = win;
  const ctx = {
    window: win, globalThis: win, document: doc, navigator: win.navigator,
    URL, URLSearchParams, Headers, Response, CustomEvent, AbortController, AbortSignal,
    fetch: win.fetch, setTimeout, clearTimeout, queueMicrotask
  };
  vm.createContext(ctx);
  vm.runInContext(PAE_SHELL_TEXT, ctx);
  win.PAE.toast = (msg, kind) => toasts.push({ msg: String(msg), kind: String(kind || 'info') });
  return { win, doc, toasts, dispatched, execCalls, appendedNodes };
}

describe('124.1 — S3 Client Domain SSOT (pae-sanitize.js + pae-studio-base.js)', () => {
  it('aligns PAE.isPinterestInternalDomain and PAE.isOrganicDomain 1:1 with backend L0 normalizers', () => {
    const { win } = bootShell();
    assert.equal(typeof win.PAE.isPinterestInternalDomain, 'function');
    assert.equal(typeof win.PAE.isOrganicDomain, 'function');

    const base = win.PAE.createStudioBaseMethods();
    assert.equal(typeof base.isOrganicDomain, 'function');
    assert.equal(typeof base.isPinterestInternalDomain, 'function');

    const internalHosts = [
      'pin.it', 'https://www.pin.it.:443/abc', 'i.pinimg.com', 's-media-cache-ak0.pinimg.co.uk:443',
      'pinterest.com', 'www.pinterest.co.uk.', 'pinterest.fr', 'pinterest.de', 'pinterest.jp', 'pinterest.xn--p1ai'
    ];
    for (const h of internalHosts) {
      assert.equal(win.PAE.isPinterestInternalDomain(h), true, `Expected internal: ${h}`);
      assert.equal(base.isPinterestInternalDomain(h), true);
      assert.equal(win.PAE.isPinterestInternalDomain(h), backendIsPinterestInternal(h), `Backend L0 parity for ${h}`);
      assert.equal(win.PAE.isOrganicDomain(h), true, `Pinterest internal host must be organic/linkless: ${h}`);
      assert.equal(base.isOrganicDomain(h), true);
    }

    const externalHosts = [
      'youtube.com', 'amazon.com', 'etsy.com', 'tiktok.com', 'amzn.to', 'bit.ly',
      'notpinterest.com', 'mypin.it', 'example.xn--p1ai', 'https://user:pass@example.xn--p1ai.:443/p',
      'damndelicious.net', 'sally.example'
    ];
    for (const h of externalHosts) {
      assert.equal(win.PAE.isPinterestInternalDomain(h), false, `Expected external (non-Pinterest): ${h}`);
      assert.equal(win.PAE.isPinterestInternalDomain(h), backendIsPinterestInternal(h), `Backend L0 parity for ${h}`);
      assert.equal(win.PAE.isOrganicDomain(h), false, `External host must be preserved: ${h}`);
      assert.equal(base.isOrganicDomain(h), false);
    }

    const organicOrInvalid = [
      '', '   ', null, undefined, 'uploaded by user', 'Uploaded by user', 'uploaded-by-user',
      'uploaded by pinner', 'organic', 'none', 'null', 'undefined', 'unknown', 'n/a', 'localhost',
      '1.2.3.4', 'http://127.0.0.1/', '[::1]', 'foo.local', 'foo.internal', 'foo.lan',
      'foo.home', 'foo.corp', 'foo.test', 'foo.invalid', 'foo.arpa', 'foo.onion', 'sub.localhost'
    ];
    for (const v of organicOrInvalid) {
      assert.equal(win.PAE.isOrganicDomain(v), true, `Expected organic/blocked: ${JSON.stringify(v)}`);
      assert.equal(base.isOrganicDomain(v), true);
    }
    assert.equal(win.PAE.isPinterestInternalDomain('uploaded by user'), false);
    assert.equal(win.PAE.isPinterestInternalDomain(''), false);
  });
});

describe('124.2 — P1-18 PAE.copyToClipboard Un-shadowing & paeClampPage', () => {
  it('preserves pae-feedback.js copyToClipboard HTTP execCommand fallback, adapts paeCopyText, and exports paeClampPage', async () => {
    const { win, toasts, execCalls } = bootShell({
      clipboardImpl: { writeText: async () => { throw new Error('HTTP insecure origin'); } },
      execCommandImpl: () => true
    });
    assert.equal(win.PAE.copyToClipboard, win.PAE.copyText, 'pae-table-mixin.js must NOT shadow PAE.copyToClipboard');

    const okDirect = await win.PAE.copyToClipboard('pin-123', { toast: true, successMessage: 'Copied Pin ID' });
    assert.equal(okDirect, true);
    assert.deepEqual(execCalls, ['copy']);
    assert.equal(toasts.at(-1)?.msg, 'Copied Pin ID');
    assert.equal(toasts.at(-1)?.kind, 'success');

    const base = win.PAE.createStudioBaseMethods();
    assert.equal(await base.paeCopyText('kw-one', 'Keyword'), true);
    assert.equal(toasts.at(-1)?.msg, 'Keyword copied.');
    assert.equal(await base.paeCopyText('kw-two', 'Copied 5 keywords'), true);
    assert.equal(toasts.at(-1)?.msg, 'Copied 5 keywords');
    const beforeSilent = toasts.length;
    assert.equal(await base.paeCopyText('kw-silent', false), true);
    assert.equal(toasts.length, beforeSilent, 'label=false must suppress toast');

    assert.equal(typeof win.PAE.paeClampPage, 'function');
    assert.equal(win.PAE.paeClampPage(0, 5), 1);
    assert.equal(win.PAE.paeClampPage(-3, 5), 1);
    assert.equal(win.PAE.paeClampPage(9, 5), 5);
    assert.equal(win.PAE.paeClampPage(3, 0), 1);
    assert.equal(win.PAE.paeClampPage('bad', 4), 1);
    assert.equal(base.paeClampPage(7, 3), 3);
  });
});

describe('124.3 — S9 Watchlist Toggle Mixin (pae-watchlist-and-ads.js)', () => {
  it('enforces manifest order, key hydration, organic guard, per-key busy lock, 422 personal handling, and bus emission', async () => {
    const idxReq = SHELL_MODULE_FILENAMES.indexOf('shell/pae-request.js');
    const idxTbl = SHELL_MODULE_FILENAMES.indexOf('shell/pae-table-mixin.js');
    const idxBus = SHELL_MODULE_FILENAMES.indexOf('shell/pae-header-bus.js');
    const idxWl = SHELL_MODULE_FILENAMES.indexOf('shell/pae-watchlist-and-ads.js');
    const idxBase = SHELL_MODULE_FILENAMES.indexOf('shell/pae-studio-base.js');
    assert.ok(idxWl > idxReq && idxWl > idxTbl && idxWl > idxBus && idxWl < idxBase, 'pae-watchlist-and-ads.js must load in strict dependency order');

    const reqs = [];
    let releaseFirstPost = null;
    const { win, toasts, dispatched } = bootShell({
      fetchImpl: async (url, opts = {}) => {
        const method = String(opts.method || 'GET').toUpperCase();
        const body = opts.body ? JSON.parse(opts.body) : null;
        reqs.push({ url: String(url), method, body });
        if (method === 'POST' && body?.entity_key === 'chef_busy') {
          await new Promise((r) => { releaseFirstPost = r; });
          return makeJsonRes({ success: true, item: { id: 10, entity_type: 'creator', entity_key: 'chef_busy' } });
        }
        if (method === 'POST' && body?.entity_key === 'personal_user') {
          return makeJsonRes({ success: false, is_personal_account: true, message: 'Personal accounts cannot be watched.' }, 422);
        }
        return makeJsonRes({ success: true });
      }
    });

    const changedEvents = [];
    const personalEvents = [];
    const studio = Object.assign(
      {
        scopedFolderId: '42',
        showToast: (m, k) => toasts.push({ msg: m, kind: k }),
        markCreatorPersonal: (h) => personalEvents.push(`mark:${h}`)
      },
      win.PAE.createWatchlistToggleMixin({
        emitCampaignCounts: true,
        onChanged: (d) => changedEvents.push(d),
        onPersonalAccount: (h) => personalEvents.push(`opt:${h}`)
      })
    );

    // Hydration normalizes handles and URLs
    studio.hydrateWatchlistKeys({
      items: [
        { entity_type: 'creator', entity_key: '@Seed_Creator' },
        { entity_type: 'domain', entity_key: 'https://www.AlphaBake.com/recipes' },
        { entity_type: 'pin', entity_key: '900111' }
      ]
    });
    assert.equal(studio.isWatched('creator', 'seed_creator'), true);
    assert.equal(studio.isWatchlisted('domain', 'alphabake.com'), true);
    assert.equal(studio.isWatched('pin', '900111'), true);

    // Organic domain guard fires 0 requests
    assert.equal(await studio.toggleWatchlist('domain', 'uploaded by user'), false);
    assert.equal(await studio.toggleWatchlist('domain', 'pin.it'), false);
    assert.equal(reqs.length, 0);

    // Per-key busy-lock prevents duplicate concurrent POSTs
    const p1 = studio.toggleWatchlist('creator', '@Chef_Busy', 'Chef Busy', 'full_sweep');
    assert.equal(studio.isWatchlistBusy('creator', 'chef_busy'), true);
    const p2 = await studio.toggleWatchlist('creator', 'chef_busy');
    assert.equal(p2, false, 'Concurrent duplicate toggle must be blocked by busy lock');
    releaseFirstPost();
    assert.equal(await p1, true);
    assert.equal(studio.isWatchlistBusy('creator', 'chef_busy'), false);
    assert.equal(studio.isWatched('creator', 'chef_busy'), true);
    const postReqs = reqs.filter((r) => r.method === 'POST' && r.body?.entity_key === 'chef_busy');
    assert.equal(postReqs.length, 1);
    assert.equal(postReqs[0].body.sweep_mode, 'full_sweep');
    assert.equal(postReqs[0].body.added_from_folder_id, 42);
    assert.equal(dispatched.at(-1)?.type, 'pae:campaign-counts-updated');
    assert.equal(dispatched.at(-1)?.detail?.folder_id, '42');
    assert.equal(changedEvents.at(-1)?.watched, true);

    // Toggle off sends DELETE and clears key
    assert.equal(await studio.toggleWatchlist('creator', '@Chef_Busy'), true);
    assert.equal(studio.isWatched('creator', 'chef_busy'), false);
    assert.ok(reqs.some((r) => r.method === 'DELETE' && r.url === '/api/watchlist?entity_type=creator&entity_key=chef_busy'));

    // 422 personal-account rejection displays warning toast, invokes hooks, and never marks watched
    assert.equal(await studio.toggleWatchlist('creator', '@Personal_User'), false);
    assert.equal(studio.isWatched('creator', 'personal_user'), false);
    assert.equal(studio.isWatchlistBusy('creator', 'personal_user'), false);
    assert.equal(toasts.at(-1)?.kind, 'warning');
    assert.deepEqual(personalEvents, ['opt:personal_user', 'mark:personal_user']);
  });
});

describe('124.4 — P1-14 Board Peek 50 can_track_pins & P1-18 Quick Peek + Track Creator Reactivity', () => {
  it('consumes Board Peek 50 can_track_pins/competitor_id and emits campaign counts + callbacks on creator enrollment', async () => {
    const reqs = [];
    let boardPayload = {
      success: true,
      competitor_id: 77,
      is_enrolled_competitor: true,
      is_tracked_in_workspace: true,
      can_track_pins: true,
      board: { board_id: 'b_900', name: 'Holiday Baking' },
      pins: [{ id: '5550001', title: 'Gingerbread', save_count: 140, is_tracked_daily: false, in_workspace_db: false }]
    };

    const { win, dispatched } = bootShell({
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        const body = opts.body ? JSON.parse(opts.body) : null;
        reqs.push({ url: u, method, body });
        if (u.includes('/boards/b_900/latest-pins')) return makeJsonRes(boardPayload);
        if (u.includes('/creators/new_biz/latest-pins')) {
          return makeJsonRes({
            success: true, competitor_id: null, is_enrolled_competitor: false, is_tracked_in_workspace: false,
            preview_only: true, is_personal_account: false, can_track_creator: true, can_track_pins: false,
            creator: { username: 'new_biz', full_name: 'New Biz' }, pins: []
          });
        }
        if (u === '/api/creators/tracked-pins/bulk' && method === 'POST') {
          return makeJsonRes({ success: true, is_tracked_daily: true, in_workspace_db: true, enrollment_source: 'manual_filter' });
        }
        if (u === '/api/creators' && method === 'POST') {
          return makeJsonRes({ success: true, competitor: { id: 108, username: body.username } });
        }
        return makeJsonRes({ success: true });
      }
    });

    const trackedCallbacks = [];
    const enrolledMarks = [];
    const vf = Object.assign(
      {
        scopedFolderId: '15',
        foldersList: [{ id: 15, name: 'Holiday Campaign' }],
        markCreatorEnrolled: (u) => enrolledMarks.push(u)
      },
      win.PAE.createVisualFeedMixin({ onCreatorTracked: (d) => trackedCallbacks.push(d) })
    );

    // P1-14: Board Peek 50 with can_track_pins: true unlocks per-pin + Track
    await vf.openBoardVisualFeed('@full_sweep_baker', 'b_900', 'Holiday Baking');
    assert.equal(vf.visualFeedMeta.competitor_id, 77);
    assert.equal(vf.visualFeedMeta.is_enrolled_competitor, true);
    assert.equal(vf.visualFeedMeta.can_track_pins, true);
    assert.equal(await vf.toggleQuickPeekPinTrack(vf.visualFeedPins[0]), true);
    const pinPost = reqs.find((r) => r.url === '/api/creators/tracked-pins/bulk');
    assert.equal(pinPost.body.competitor_id, 77);
    assert.equal(vf.visualFeedPins[0].is_tracked_daily, true);

    // Explicit can_track_pins: false from backend is respected even if enrolled
    boardPayload = Object.assign({}, boardPayload, { can_track_pins: false });
    await vf.openBoardVisualFeed('@full_sweep_baker', 'b_900', 'Holiday Baking');
    assert.equal(vf.visualFeedMeta.can_track_pins, false);
    assert.equal(await vf.toggleQuickPeekPinTrack(vf.visualFeedPins[0]), false);

    // P1-18: Quick Peek + Track Creator emits campaign-counts-updated + invokes onCreatorTracked & markCreatorEnrolled
    await vf.openCreatorVisualFeed('new_biz');
    assert.equal(await vf.trackCreatorFromVisualFeed(), true);
    const busEv = dispatched.find((e) => e.type === 'pae:campaign-counts-updated');
    assert.ok(busEv, 'trackCreatorFromVisualFeed must emit pae:campaign-counts-updated');
    assert.equal(busEv.detail.folder_id, '15');
    assert.equal(busEv.detail.competitor_id, 108);
    assert.equal(trackedCallbacks.length, 1);
    assert.equal(trackedCallbacks[0].username, 'new_biz');
    assert.equal(trackedCallbacks[0].folder_id, 15);
    assert.deepEqual(enrolledMarks, ['new_biz']);

    // Fallback to studio.fetchCreators when onCreatorTracked option is not provided
    let fetchCreatorsCalled = 0;
    const vfFallback = Object.assign(
      {
        scopedFolderId: '15',
        foldersList: [{ id: 15, name: 'Holiday Campaign' }],
        fetchCreators: () => { fetchCreatorsCalled += 1; }
      },
      win.PAE.createVisualFeedMixin()
    );
    await vfFallback.openCreatorVisualFeed('new_biz');
    assert.equal(await vfFallback.trackCreatorFromVisualFeed(), true);
    assert.equal(fetchCreatorsCalled, 1, 'trackCreatorFromVisualFeed must invoke fetchCreators fallback');
  });
});
