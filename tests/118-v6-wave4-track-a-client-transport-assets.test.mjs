/**
 * tests/118-v6-wave4-track-a-client-transport-assets.test.mjs
 *
 * Wave 4 Track A behavioral regression suite (R2-S5-P1-1..6, SP-1, SP-2):
 * 1. Single client request kernel (`pae-request.js` + `pae-dialog.js`): GET/HEAD-only retries,
 *    workspace-epoch AbortController cancellation, strict non-2xx `PAE.requestJson` & `/discover`
 *    `apiJson`, `x-workspace-id` stamping, and `workspace_id`-validated `[B5]` bus.
 * 2. `paeStepBackIfEmptyPage` & guarded single-retry pagination recovery across all 7 studio sites.
 * 3. Domain Dossier hydration (`__PAE_PAGE_DATA__`, `dossierLoading`, reactive `dossierData`,
 *    authoritative `pins_count`, Guest-only SERP rank), `formatNon100Pct`, rollback on API error,
 *    and pure Linkless presentation + 302 redirects (`/domains?domain_type=linkless`).
 * 4. Asset Diet: SP-1 `/vendor/pae-icons.svg` (0 Lucide, 0 MutationObserver) & SP-2 11th asset
 *    `'catalogs'` + lean `/discover` inline SSR bootstrap.
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { SHELL_MODULE_FILENAMES, PAE_SHELL_TEXT, getVendorAsset } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset, listClientJsAssets, serializeSafeJsonForInlineScript } from '../src/ui/client-assets.mjs';
import { getDomainsPageHtml } from '../src/ui/domains/index.mjs';
import { getNewbornPageHtml } from '../src/ui/newborn/index.mjs';
import { renderIcon, renderDynamicIcon } from '../src/ui/shared/pae-icon.mjs';
import { resolveAndAttachSsrBootstrap } from '../src/routes/ssr-bootstrap.mjs';
import { verifyVendorIconSprite } from '../scripts/build-ui-css.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const makeJsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const normalizeHeaders = (h) => (Array.isArray(h)
  ? Object.fromEntries(h.map(([k, v]) => [String(k).toLowerCase(), v]))
  : (h && typeof h.entries === 'function' ? Object.fromEntries(h.entries()) : (h || {})));
const CMD_CODE = getClientJsAsset('command-palette').code;
const NEWBORN_CODE = `${getClientJsAsset('catalogs').code}\n${getClientJsAsset('newborn').code}`;

function bootShellKernel({ fetchImpl, workspaceId = 1, pathname = '/domains', search = '' } = {}) {
  const dispatched = [];
  const doc = {
    body: { hasAttribute: () => false, removeAttribute: () => {}, appendChild: () => {} },
    head: { appendChild: () => {} },
    documentElement: { classList: { contains: () => false, add: () => {}, remove: () => {} } },
    addEventListener: () => {}, querySelectorAll: () => [], getElementById: () => null,
    querySelector: (sel) => (sel === 'meta[name="csrf-token"]' ? { getAttribute: () => 'csrf-w4' } : null),
    createElement: () => ({ setAttribute: () => {}, appendChild: () => {}, addEventListener: () => {}, style: {}, className: '' })
  };
  const win = {
    URL, URLSearchParams, Headers, Response, CustomEvent, AbortController, AbortSignal,
    __PAE_ACTIVE_WORKSPACE_ID__: workspaceId, document: doc, addEventListener: () => {},
    location: { origin: 'http://localhost:3000', pathname, search, href: `http://localhost:3000${pathname}${search}`, assign: () => {} },
    dispatchEvent: (ev) => { dispatched.push(ev); return true; },
    fetch: fetchImpl || (async () => makeJsonRes({ success: true }))
  };
  win.window = win; win.globalThis = win;
  const ctx = { window: win, globalThis: win, document: doc, URL, URLSearchParams, Headers, Response, CustomEvent, AbortController, AbortSignal, fetch: win.fetch, setTimeout, clearTimeout, queueMicrotask };
  vm.createContext(ctx);
  vm.runInContext(PAE_SHELL_TEXT, ctx);
  return { win, ctx, doc, dispatched };
}

describe('118.1 — Single Request Kernel, Workspace-Epoch Abort, Strict /discover apiJson & [B5] Bus', () => {
  it('enforces GET/HEAD-only retries, stamps x-workspace-id, aborts old epoch on workspace switch, and rejects mismatched [B5] events', async () => {
    assert.ok(SHELL_MODULE_FILENAMES.includes('shell/pae-dialog.js'));
    assert.ok(SHELL_MODULE_FILENAMES.includes('shell/pae-request.js'));
    assert.ok(SHELL_MODULE_FILENAMES.includes('shell/pae-watchlist-and-ads.js'));
    assert.ok(SHELL_MODULE_FILENAMES.indexOf('shell/pae-request.js') < SHELL_MODULE_FILENAMES.indexOf('shell/pae-table-mixin.js'));
    assert.ok(SHELL_MODULE_FILENAMES.indexOf('shell/pae-watchlist-and-ads.js') < SHELL_MODULE_FILENAMES.indexOf('shell/pae-studio-base.js'));

    const calls = [];
    const { win } = bootShellKernel({
      workspaceId: 7,
      fetchImpl: async (url, opts = {}) => {
        const method = String(opts.method || 'GET').toUpperCase();
        calls.push({ url: String(url), method, headers: normalizeHeaders(opts.headers), signal: opts.signal });
        if (String(url).includes('/retry-503')) {
          const sameCalls = calls.filter((c) => c.url === String(url) && c.method === method).length;
          return sameCalls === 1 ? makeJsonRes({ success: false, error: 'TEMP_503' }, 503) : makeJsonRes({ success: true, ok: 1 }, 200);
        }
        if (String(url).includes('/auth-503')) return makeJsonRes({ success: false, error: 'AUTH_NOT_CONFIGURED' }, 503);
        if (String(url).includes('/fail-500')) return makeJsonRes({ success: false, error: 'DB_DOWN', message: 'Boom 500' }, 500);
        if (String(url).includes('/envelope-false')) return makeJsonRes({ success: false, code: 'BAD_INPUT', message: 'Invalid' }, 200);
        if (String(url).includes('/hang')) {
          return new Promise((_resolve, reject) => {
            if (opts.signal?.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); return; }
            opts.signal?.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); }, { once: true });
          });
        }
        return makeJsonRes({ success: true, items: [] }, 200);
      }
    });

    // GET 503 retries once (2 total calls); HEAD also retries; POST/PUT/PATCH/DELETE NEVER retry (1 call)
    const getRes = await win.PAE.safeApiFetch('/api/retry-503', { retryDelay: 1 });
    assert.equal(getRes.status, 200);
    assert.equal(calls.filter((c) => c.url === '/api/retry-503' && c.method === 'GET').length, 2);
    assert.equal(calls[0].headers['x-workspace-id'], '7');
    const headRes = await win.PAE.safeApiFetch('/api/retry-503', { method: 'HEAD', retryDelay: 1 });
    assert.equal(headRes.status, 200);
    assert.equal(calls.filter((c) => c.url === '/api/retry-503' && c.method === 'HEAD').length, 2);

    // PAE.requestJson preserves Headers instances & tuple arrays while stamping Accept & Content-Type
    await win.PAE.requestJson('/api/hdr-obj', { method: 'POST', headers: new Headers({ 'x-custom': 'abc' }), json: { a: 1 }, retries: 0 });
    const hdrObjCall = calls.find((c) => c.url === '/api/hdr-obj');
    assert.equal(hdrObjCall.headers['x-custom'], 'abc');
    assert.equal(hdrObjCall.headers.accept, 'application/json');
    assert.equal(hdrObjCall.headers['content-type'], 'application/json');
    await win.PAE.requestJson('/api/hdr-arr', { method: 'POST', headers: [['X-Tuple', '1']], body: '{"b":2}', retries: 0 });
    const hdrArrCall = calls.find((c) => c.url === '/api/hdr-arr');
    assert.equal(hdrArrCall.headers['x-tuple'], '1');
    assert.equal(hdrArrCall.headers.accept, 'application/json');
    assert.equal(hdrArrCall.headers['content-type'], 'application/json');

    for (const mut of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const mRes = await win.PAE.safeApiFetch('/api/retry-503', { method: mut, retries: 3, retryDelay: 1 });
      assert.equal(mRes.status, 503, `${mut} must never retry 503`);
      assert.equal(calls.filter((c) => c.url === '/api/retry-503' && c.method === mut).length, 1);
    }

    // AUTH_NOT_CONFIGURED 503 never retries even on GET
    const authRes = await win.PAE.safeApiFetch('/api/auth-503', { retryDelay: 1 });
    assert.equal(authRes.status, 503);
    assert.equal(calls.filter((c) => c.url === '/api/auth-503').length, 1);

    // Strict PAE.requestJson throws on HTTP 500 and on 200 { success: false }
    await assert.rejects(() => win.PAE.requestJson('/api/fail-500', { retries: 0 }), (err) => err.status === 500 && err.code === 'DB_DOWN');
    await assert.rejects(() => win.PAE.requestJson('/api/envelope-false', { retries: 0 }), (err) => err.status === 200 && err.code === 'BAD_INPUT');

    // Workspace-epoch AbortController cancels in-flight fetch & requestGate immediately
    const epoch1 = win.PAE.getWorkspaceEpoch();
    const gate = win.PAE.createRequestGate();
    const token = gate.next();
    assert.equal(token.isCurrent(), true);
    const inFlight = win.PAE.requestJson('/api/hang', { signal: token.signal, retries: 0 });
    const epoch2 = win.PAE.notifyWorkspaceSwitch(9);
    assert.equal(epoch2, epoch1 + 1);
    assert.equal(token.isCurrent(), false);
    assert.equal(token.signal.aborted, true);
    await assert.rejects(() => inFlight, (err) => err.name === 'AbortError' && err.aborted === true);

    // [B5] Header bus stamps workspace_id and rejects mismatched workspace_id events
    const emitted = [];
    win.dispatchEvent = (ev) => { emitted.push(ev.detail); return true; };
    win.PAE.emitCampaignCountsUpdated({ folder_id: 42, header_counts: { keyword_count: 8 } });
    assert.equal(emitted.at(-1).workspace_id, 9);
    const campCtx = { activeFolderId: 42, activeFolder: { id: 42, keyword_count: 1, header_counts: { keyword_count: 1 } } };
    assert.equal(win.PAE.applyCampaignCountsEvent(campCtx, { folder_id: 42, workspace_id: 7, header_counts: { keyword_count: 99 } }), false);
    assert.equal(campCtx.activeFolder.keyword_count, 1);
    assert.equal(win.PAE.applyCampaignCountsEvent(campCtx, { folder_id: 42, workspace_id: 9, header_counts: { keyword_count: 8 } }), true);
    assert.equal(campCtx.activeFolder.keyword_count, 8);
  });

  it('throws on HTTP 500 in /discover newbornStudioApp().apiJson, sends JSON headers on string body, and stops polling on abort/404', async () => {
    const toasts = [];
    const nbCalls = [];
    let pollMode = 'hang';
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: CMD_CODE, studioCode: NEWBORN_CODE,
      factoryExpr: "newbornStudioApp('', 'results')", pathname: '/discover',
      fetchImpl: async (url, opts = {}) => {
        nbCalls.push({ url: String(url), method: String(opts.method || 'GET').toUpperCase(), headers: normalizeHeaders(opts.headers) });
        if (String(url).includes('/api/newborn/candidates/stage')) return makeJsonRes({ success: false, error: 'STAGE_500', message: 'Stage DB failed' }, 500);
        if (String(url).includes('/api/newborn/candidates?')) {
          return new Promise((_res, rej) => { const e = new Error('aborted'); e.name = 'AbortError'; e.aborted = true; rej(e); });
        }
        if (String(url).includes('/api/newborn/runs/99')) {
          if (pollMode === '404') return makeJsonRes({ success: false, error: 'NOT_FOUND' }, 404);
          return new Promise((_res, rej) => {
            if (opts.signal?.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); return; }
            opts.signal?.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); }, { once: true });
          });
        }
        return makeJsonRes({ success: true });
      }
    });
    const app = rig.appInstance;
    app.toast = (msg, kind) => toasts.push({ msg, kind });

    await assert.rejects(() => app.apiJson('/api/newborn/candidates/stage', { method: 'POST', body: '{}' }), (err) => err.status === 500);
    const stageCall = nbCalls.find((c) => c.url.includes('/api/newborn/candidates/stage'));
    assert.equal(stageCall.headers['content-type'], 'application/json');
    assert.equal(stageCall.headers.accept, 'application/json');
    await app.stagePins(['100000000001'], 'shortlisted');
    assert.equal(toasts.some((t) => t.kind === 'error' && t.msg.includes('Stage DB failed')), true, 'HTTP 500 must surface error toast');
    assert.equal(toasts.some((t) => t.kind === 'success'), false, 'HTTP 500 must NEVER emit green success toast');

    const beforeAbortCount = toasts.length;
    await app.loadCandidates(false);
    assert.equal(toasts.length, beforeAbortCount, 'AbortError must never spam error toasts');

    // pollRunOnce must stop cleanly on workspace-switch AbortError & on 404 (0 zombie timers)
    app.isPollingRun = true;
    app._pollTargetRunId = 99;
    const pollPromise = app.pollRunOnce(99);
    rig.win.PAE.notifyWorkspaceSwitch(11);
    await pollPromise;
    assert.equal(app.isPollingRun, false, 'workspace-switch abort must stop polling');
    assert.equal(app.pollTimerId, null, 'workspace-switch abort must not arm zombie timer');
    pollMode = '404';
    app.isPollingRun = true;
    app._pollTargetRunId = 99;
    await app.pollRunOnce(99);
    assert.equal(app.isPollingRun, false, 'HTTP 404 must stop polling');
    assert.equal(app.pollTimerId, null, 'HTTP 404 must not arm zombie timer');
  });
});

describe('118.2 — Pagination Empty-Page Deadlock Recovery (R2-S5-P1-2)', () => {
  it('steps back cleanly in PAE.stepBackIfEmptyPage and executes single guarded retry across all 7 studio loaders', async () => {
    const { win } = bootShellKernel();
    assert.deepEqual({ ...win.PAE.stepBackIfEmptyPage({ itemsLength: 0, total: 50, page: 3, pageSize: 25 }) }, { shouldRetry: true, nextPage: 2, nextOffset: 25 });
    assert.deepEqual({ ...win.PAE.stepBackIfEmptyPage({ itemsLength: 0, total: 10, pageSize: 25, offset: 50 }) }, { shouldRetry: true, nextPage: 1, nextOffset: 0 });
    assert.equal(win.PAE.stepBackIfEmptyPage({ itemsLength: 0, total: 0, page: 2, pageSize: 25 }).shouldRetry, false);
    assert.equal(win.PAE.stepBackIfEmptyPage({ itemsLength: 1, total: 50, page: 3, pageSize: 25 }).shouldRetry, false);
    assert.equal(win.PAE.stepBackIfEmptyPage({ itemsLength: 0, total: 50, page: 2, pageSize: 25 }).shouldRetry, false);

    // 1 & 2. /discover Golden Pins & Past Hunts
    const nbRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: CMD_CODE, studioCode: NEWBORN_CODE,
      factoryExpr: "newbornStudioApp('', 'results')", pathname: '/discover',
      fetchImpl: async (url) => {
        const u = String(url);
        const off = Number(new URL(`http://localhost${u}`).searchParams.get('offset') || 0);
        if (u.startsWith('/api/newborn/candidates?')) return makeJsonRes({ success: true, total: 10, candidates: off === 0 ? [{ pin_id: '100000000001' }] : [] });
        if (u.startsWith('/api/newborn/runs?')) return makeJsonRes({ success: true, total: 10, runs: off === 0 ? [{ id: 1, status: 'completed' }] : [] });
        return makeJsonRes({ success: true });
      }
    });
    nbRig.appInstance.candidatesPageSize = 10; nbRig.appInstance.candidatesOffset = 20;
    await nbRig.appInstance.loadCandidates(false);
    assert.equal(nbRig.appInstance.candidatesOffset, 0); assert.equal(nbRig.appInstance.candidates.length, 1);
    nbRig.appInstance.runsPageSize = 10; nbRig.appInstance.runsTotal = 30; nbRig.appInstance.runsPage = 3;
    await nbRig.appInstance.loadRunsPage(false);
    assert.equal(nbRig.appInstance.runsPage, 1); assert.equal(nbRig.appInstance.runs.length, 1);

    // 3. /domains Leaderboard
    const domRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: CMD_CODE, studioCode: getClientJsAsset('domains').code,
      factoryExpr: 'domainsApp()', pathname: '/domains',
      fetchImpl: async (url) => {
        const pg = Number(new URL(`http://localhost${url}`).searchParams.get('page') || 1);
        return makeJsonRes({ success: true, total: 10, total_pages: 1, domains: pg === 1 ? [{ domain: 'alpha.com', total_pins: 5 }] : [], linkless_summary: { total_pins: 12, unique_boards: 2 } });
      }
    });
    domRig.appInstance.currentPage = 3; domRig.appInstance.limit = 10;
    await domRig.appInstance.loadDomains(false);
    assert.equal(domRig.appInstance.currentPage, 1); assert.equal(domRig.appInstance.domains.length, 1);
    assert.equal(domRig.appInstance.linklessSummary?.total_pins, 12);

    // 4 & 5 & 6. Campaign Promoted Ads, Crossover & Taxonomy Pins
    const foldRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: CMD_CODE, studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('42', 'crossover')", pathname: '/campaigns/42',
      fetchImpl: async (url) => {
        const u = String(url);
        const pg = Number(new URL(`http://localhost${u}`).searchParams.get('page') || 1);
        if (u.includes('/promoted-ads')) return makeJsonRes({ success: true, total: 10, pagination: { page: pg, page_size: 10, total_items: 10, total_pages: 1 }, promoted_pins: pg === 1 ? [{ pin_id: '555000000001' }] : [] });
        if (u.includes('/crossover')) return makeJsonRes({ success: true, crossover: { all_pins: pg === 1 ? [{ pin_id: '555000000002' }] : [], pagination: { page: pg, page_size: 10, total_filtered: 10, total_pages: 1 } } });
        if (u.includes('/taxonomy/pins')) return makeJsonRes({ success: true, total: 10, pins: pg === 1 ? [{ pin_id: '555000000003' }] : [] });
        return makeJsonRes({ success: true });
      }
    });
    foldRig.appInstance.activeFolderId = '42'; foldRig.appInstance.promotedAdsPage = 3;
    await foldRig.appInstance.loadPromotedAds(true);
    assert.equal(foldRig.appInstance.promotedAdsPage, 1); assert.equal(foldRig.appInstance.promotedAds.length, 1);
    foldRig.appInstance.currentPage = 3;
    await foldRig.appInstance.fetchCrossoverPage();
    assert.equal(foldRig.appInstance.currentPage, 1); assert.equal(foldRig.appInstance.crossoverData.all_pins.length, 1);
    foldRig.appInstance.taxStudioInspector = { active: true, key: 'k', title: 't', mode: 'all', tags: ['boho'], tree: '' };
    foldRig.appInstance.taxStudioPinsLimit = 10; foldRig.appInstance.taxStudioPinsPage = 3;
    await foldRig.appInstance.taxStudioLoadPins();
    assert.equal(foldRig.appInstance.taxStudioPinsPage, 1); assert.equal(foldRig.appInstance.taxStudioPins.length, 1);

    // 7. Creator All Pins & Tracked Pins
    const dashRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: CMD_CODE, studioCode: getClientJsAsset('dashboard').code,
      factoryExpr: 'dashboardApp()', pathname: '/creators/@chef',
      fetchImpl: async (url) => {
        const u = String(url);
        const sp = new URL(`http://localhost${u}`).searchParams;
        if (u.includes('/api/creators/all-pins')) { const pg = Number(sp.get('page') || 1); return makeJsonRes({ success: true, total: 10, page: pg, total_pages: 1, pins: pg === 1 ? [{ pin_id: '777000000001' }] : [] }); }
        if (u.includes('/api/creators/tracked-pins')) { const off = Number(sp.get('offset') || 0); return makeJsonRes({ success: true, total: 10, total_pages: 1, items: off === 0 ? [{ pin_id: '777000000002' }] : [] }); }
        return makeJsonRes({ success: true });
      }
    });
    dashRig.appInstance.activeCreator = { id: 1, username: 'chef' };
    dashRig.appInstance.activeCreatorAllPinsLimit = 10; dashRig.appInstance.activeCreatorAllPinsPage = 3;
    await dashRig.appInstance.fetchCreatorAllPins();
    assert.equal(dashRig.appInstance.activeCreatorAllPinsPage, 1); assert.equal(dashRig.appInstance.activeCreatorAllPins.length, 1);
    dashRig.appInstance.activeCreatorTrackedPinsLimit = 10; dashRig.appInstance.activeCreatorTrackedPinsPage = 3;
    await dashRig.appInstance.fetchCreatorTrackedPins();
    assert.equal(dashRig.appInstance.activeCreatorTrackedPinsPage, 1); assert.equal(dashRig.appInstance.activeCreatorTrackedPins.length, 1);
  });
});

describe('118.3 — Domain Dossier Hydration, Formatters, Rollback & Pure Linkless Presentation (R2-S5-P1-4..6)', () => {
  it('hydrates from __PAE_PAGE_DATA__, avoids Dossier Unavailable flash, preserves pins_count & Guest-only ranks, rolls back failed mutations, and redirects linkless URLs', async () => {
    const domRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code, studioCode: getClientJsAsset('domains').code,
      factoryExpr: 'domainsApp()', pathname: '/domains/sally.example', search: '?domain_type=linkless',
      pageData: { initialDomain: 'sally.example', folderId: '42' },
      fetchImpl: async (url) => {
        if (String(url).includes('domain=broken.example')) return makeJsonRes({ success: false, error: 'DOSSIER_ERR' }, 200);
        if (String(url).includes('/api/urls/batch-global-saves')) return makeJsonRes({ results: [{ url: 'https://sally.example/pie', count: 4400 }] }, 200);
        return makeJsonRes({
          success: true, domain: 'sally.example', summary: { is_organic_vault: false },
          ranked_pins: [{ pin_id: '9001', title: 'Guest Only Pin', saves: 100, best_rank: null, guest_rank_position: 3, is_displaced: false, serp_appearances: [{ keyword_id: 1, keyword_name: 'pie', rank_position: null, guest_rank_position: 3, is_displaced: false }] }],
          money_urls: [{ clean_slug: '/pie', sample_url: 'https://sally.example/pie', pins_count: 12, pin_ids: ['9001'], total_saves: 100 }],
          keyword_monopoly: [{ keyword_id: 1, keyword_name: 'pie', slot_refs: [{ pin_id: '9001', rank_position: null, guest_rank_position: 3, is_displaced: false }] }]
        });
      }
    });
    const dApp = domRig.appInstance;
    assert.equal(dApp.dossierDomain, 'sally.example');
    assert.equal(dApp.scopedFolderId, '42');
    assert.equal(dApp.dossierLoading, true, 'Initial dossier SSR mount must set dossierLoading=true');
    assert.equal(dApp.domainTypeFilter, 'linkless', 'domainTypeFilter must hydrate synchronously from ?domain_type=');

    await dApp.openDossier('broken.example', false);
    assert.equal(dApp.dossierData, null, 'openDossier must keep dossierData=null on success:false');

    await dApp.openDossier('sally.example', false);
    const prevDossierRef = dApp.dossierData;
    await new Promise((r) => setTimeout(r, 15));
    assert.notEqual(dApp.dossierData, prevDossierRef, '_hydrateDossierGlobalSaves must reassign dossierData reactively');
    assert.equal(dApp.dossierData.money_urls[0].url_global_saves, 4400);
    assert.equal(dApp.filteredDossierArticles()[0].pins_count, 12, 'Unfiltered articles must preserve authoritative pins_count');
    dApp.dossierStatusFilter = 'active';
    assert.equal(dApp.filteredDossierPins().length, 1, 'Guest-only active SERP pin must appear under active filter');
    assert.equal(dApp.dossierData.keyword_monopoly[0].slots[0].rank_position, 3, 'Guest-only rank_position must hydrate from guest_rank_position');

    // Pure linkless navigation helpers
    assert.equal(domRig.win.PAE.nav.domainHref('uploaded by user'), '/domains?domain_type=linkless');
    assert.equal(domRig.win.PAE.nav.domainHref({ is_linkless: true, clean_domain: '' }, { campaignScoped: true, folder_id: '42' }), '/campaigns/42/domains?domain_type=linkless');
    assert.equal(dApp.getDomainDossierHref('uploaded by user'), '/campaigns/42/domains?domain_type=linkless');
    const domHtml = getDomainsPageHtml();
    assert.ok(domHtml.includes('formatNon100Pct(overview.top5_monopoly_pct)'));
    assert.ok(domHtml.includes('linklessSummary'));
    assert.ok(domHtml.includes("isOrganicDomain(dossierDomain) ? 'Uploaded by user' : dossierDomain"));
    assert.ok(domHtml.includes("openDossier((d.is_linkless && !d.domain) ? 'uploaded by user' : d.domain)"));

    // Rollback on API error in campTaxSaveCadence & taxStudioToggleIncludeRelated
    const foldRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code, studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('42', 'taxonomy')", pathname: '/campaigns/42/taxonomy',
      fetchImpl: async () => makeJsonRes({ success: false, error: 'PATCH_DENIED' }, 500)
    });
    const fApp = foldRig.appInstance;
    fApp.activeFolderId = '42';
    fApp.campTaxCadenceMode = '7';
    fApp.folderSettings.taxonomy_refresh_mode = '7';
    await fApp.campTaxSaveCadence('30');
    assert.equal(fApp.campTaxCadenceMode, '7', 'campTaxSaveCadence must roll back on API error');
    assert.equal(fApp.folderSettings.taxonomy_refresh_mode, '7');

    fApp.taxStudioIncludeRelated = true;
    await fApp.taxStudioToggleIncludeRelated();
    assert.equal(fApp.taxStudioIncludeRelated, true, 'taxStudioToggleIncludeRelated must roll back on API error');

    // Fastify 302 redirects for linkless domain page routes (while keeping API dossier route intact)
    const app = makeTestApp({
      sql: createMockSql((q) => {
        if (/\bAS allowed\b/i.test(q)) return [{ allowed: true }];
        if (q.includes('FROM keyword_serp_positions ksp')) {
          return [{ pin_id: '900100000001', keyword_id: 11, keyword_name: 'craft ideas', rank_position: null, guest_rank_position: 3, is_displaced: false, title: 'Organic Upload', board_name: 'Craft Ideas', creator_username: 'crafter', saves: 250, velocity: null }];
        }
        return [];
      })
    });
    try {
      const auth = { 'x-api-key': TEST_API_KEY };
      for (const [u, expectedLoc] of [
        ['/domains/uploaded%20by%20user', '/domains?domain_type=linkless'],
        ['/domains/uploaded-by-user', '/domains?domain_type=linkless'],
        ['/domains/organic', '/domains?domain_type=linkless'],
        ['/campaigns/42/domains/uploaded%20by%20user', '/campaigns/42/domains?domain_type=linkless']
      ]) {
        const res = await app.inject({ method: 'GET', url: u, headers: auth });
        assert.equal(res.statusCode, 302, `${u} must return 302`);
        assert.equal(res.headers.location, expectedLoc);
      }
      const apiRes = await app.inject({ method: 'GET', url: '/api/domains/dossier?domain=uploaded%20by%20user', headers: auth });
      assert.equal(apiRes.statusCode, 200, 'GET /api/domains/dossier?domain=uploaded%20by%20user must remain 200');
      assert.equal(JSON.parse(apiRes.body).domain, 'uploaded by user');
    } finally {
      await app.close();
    }
  });
});

describe('118.4 — Asset Diet: SP-1 SVG Icon Sprite & SP-2 11th Asset catalogs + Lean SSR Bootstrap', () => {
  it('serves /vendor/pae-icons.svg (404 on lucide.min.js), loads 11th catalogs asset before newborn, and omits static catalogs from inline bootstrap', async () => {
    const spriteReport = verifyVendorIconSprite(process.cwd());
    assert.equal(spriteReport.ok, true, `Sprite check failed: ${JSON.stringify(spriteReport)}`);
    assert.equal(spriteReport.legacyLucideRefs.length, 0);
    assert.equal(spriteReport.legacyLucideFilePresent, false);
    assert.ok(renderIcon('sparkles', 'w-4 h-4').includes('#icon-sparkles'));
    assert.ok(renderDynamicIcon("isDark ? 'sun' : 'moon'", 'w-4 h-4').includes('window.paeIconHref'));

    assert.equal(listClientJsAssets().length, 11);
    const catAsset = getClientJsAsset('catalogs');
    assert.ok(catAsset && catAsset.byteLength > 200);
    const discoverHtml = getNewbornPageHtml();
    const catIdx = discoverHtml.indexOf(catAsset.url);
    const nbIdx = discoverHtml.indexOf(getClientJsAsset('newborn').url);
    assert.ok(catIdx > 0 && nbIdx > catIdx, '/discover must load catalogs.js strictly before newborn.js');

    const nbPosts = [];
    const nbRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code,
      studioCode: `${catAsset.code}\n${getClientJsAsset('newborn').code}`,
      factoryExpr: "newbornStudioApp('', 'trends')", pathname: '/discover',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('/api/newborn/cluster/enrich')) {
          const body = JSON.parse(opts.body); nbPosts.push(body);
          return makeJsonRes(body.execution_mode === 'fleet' ? { success: true, queued: true, targeted_count: 5 } : { success: true, cluster: { id: 55, enriched_count: 5, remaining_unenriched_count: 0, keywords: [] } }, body.execution_mode === 'fleet' ? 202 : 200);
        }
        if (u.includes('/api/newborn/clusters/55/keywords?page=2')) {
          return makeJsonRes({ success: true, page: 2, limit: 50, total: 2, total_pages: 2, has_more: false, keywords: [{ keyword: 'page 2 kw', predicted_90d_growth: 42 }], counts: { total: 2, enriched: 1, failed: 0, remaining: 1 } });
        }
        return makeJsonRes({ success: true });
      }
    });
    assert.ok(Array.isArray(nbRig.win.PAE_DISCOVER_CATALOGS?.l1_interests_catalog) && nbRig.win.PAE_DISCOVER_CATALOGS.l1_interests_catalog.length > 5);
    assert.ok(nbRig.appInstance.l1InterestsCatalog.length > 5);
    assert.ok(nbRig.appInstance.supportedCountries.length >= 6);
    const cvm = nbRig.appInstance;
    cvm._setActiveCluster({ id: 55, keyword_count: 2, remaining_unenriched_count: 5, keywords: [{ keyword: 'page 1 kw' }], pagination: { page: 1, limit: 50, total: 2, total_pages: 2, has_more: true } });
    await cvm.fetchClusterKeywordsPage(2);
    assert.deepEqual([cvm.activeCluster.keywords.length, cvm.activeCluster.keywords[0].keyword, cvm.clusterPage], [1, 'page 2 kw', 2]);
    cvm._setActiveCluster({ id: 55, keyword_count: 5, remaining_unenriched_count: 5, keywords: [] });
    await cvm.enrichClusterVolumesNow('fleet');
    assert.equal(nbPosts.at(-1).execution_mode, 'fleet');
    assert.ok(cvm.clusterEnrichQueuedMessage.includes('Queued on GitHub Fleet'));
    await cvm.enrichClusterVolumesNow('direct');
    assert.equal(nbPosts.at(-1).execution_mode, 'direct');
    assert.ok(cvm.formatClusterPeakDateUtc('2026-11-15').includes('2026'));

    const payload = await resolveAndAttachSsrBootstrap({
      sql: createMockSql((q) => {
        if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
        if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 1, has_cookie: false, cookie_health: 'missing' }];
        if (/golden_pins_count/i.test(q)) return [{ golden_pins_count: 3, linkless_vacuum_count: 1 }];
        return [];
      }),
      request: { url: '/discover', params: {}, headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }, authMode: 'api_key' },
      routeKind: 'discover',
      listFolderSelectorsFn: async () => [],
      getFolderFn: async () => null
    });
    assert.equal(payload.slices.workspace_settings.l1_interests_catalog, undefined, 'Inline bootstrap must omit static l1_interests_catalog');
    assert.equal(payload.slices.workspace_settings.supported_countries, undefined, 'Inline bootstrap must omit static supported_countries');
    assert.equal(payload.slices.workspace_settings.cookie_status?.has_cookie, false);
    const inlineBytes = Buffer.byteLength(`\n  <script>window.__PAE_SSR_BOOTSTRAP__=${serializeSafeJsonForInlineScript(payload)};</script>`, 'utf8');
    assert.ok(inlineBytes <= 7168, `/discover inline bootstrap (${inlineBytes} B) must stay <= 7,168 B`);

    const app = makeTestApp({ sql: createMockSql(() => []) });
    try {
      const svgRes = await app.inject({ method: 'GET', url: getVendorAsset('pae-icons.svg').url });
      assert.equal(svgRes.statusCode, 200);
      assert.match(String(svgRes.headers['content-type'] || ''), /image\/svg\+xml/i);
      const oldRes = await app.inject({ method: 'GET', url: '/vendor/lucide.min.js' });
      assert.equal(oldRes.statusCode, 404);
      const catRes = await app.inject({ method: 'GET', url: catAsset.url });
      assert.equal(catRes.statusCode, 200);
      assert.equal(catRes.headers['cache-control'], 'public, max-age=31536000, immutable');
    } finally {
      await app.close();
    }
  });
});
