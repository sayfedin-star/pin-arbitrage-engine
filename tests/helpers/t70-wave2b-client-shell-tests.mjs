/**
 * tests/helpers/t70-wave2b-client-shell-tests.mjs
 *
 * Wave 2.0-B behavioral verification for:
 * - Client revalidation hygiene on Pin Dossier (`loadDossier`, `loadAnnotationsIntel`) and
 *   Domains (`loadDomains`, `refreshDomains`) — 0 cache-busters/no-store on normal loads,
 *   cache bypass + bootstrap invalidation on explicit force refresh.
 * - Concurrent boot component idempotent SSR bootstrap sharing (sidebar + Settings; Pin Dossier
 *   `client-campaigns` + `client-related-track`) and deterministic invalidation on mutations,
 *   manual refresh, and `PAE.notifyWorkspaceSwitch`.
 * - Modular shell: `+10,000%+` sentinel (0 `+999%` clamping) across `PAEFormatters`, Keywords,
 *   Discovery & Radar; 0 direct `lucide.createIcons()` in Creators/Pin Dossier bundles;
 *   singleton `MutationObserver`; `PAE.freezeRows`; and all 7 invariants of the 120ms prefetcher.
 * Zero `node:fs` reads, zero public IPv4 dials.
 */

import assert from 'node:assert/strict';
import vm from 'node:vm';

import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { getNewbornClientTrendsJs } from '../../src/ui/newborn/newborn-client-trends.mjs';
import { instantiateStudioWithShell } from './ui-shell-alpine-audit.mjs';

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function normalizeHeaderRecord(rawHeaders) {
  const out = {};
  if (!rawHeaders) return out;
  if (rawHeaders instanceof Headers) {
    rawHeaders.forEach((v, k) => { out[k.toLowerCase()] = v; });
  } else if (typeof rawHeaders === 'object') {
    for (const [k, v] of Object.entries(rawHeaders)) {
      out[k.toLowerCase()] = String(v);
    }
  }
  return out;
}

export async function runWave2bClientRevalidationAndBootstrapTests() {
  const cmdCode = getClientJsAsset('command-palette').code;

  // 1. Pin Dossier normal vs forceRefresh revalidation hygiene + concurrent bootstrap sharing
  const pinCalls = [];
  const pinRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('pin-details').code,
    factoryExpr: "pinDetailApp('900000001234')",
    pathname: '/pin/900000001234',
    fetchImpl: async (url, opts = {}) => {
      pinCalls.push({ url: String(url), method: String(opts.method || 'GET').toUpperCase(), cache: opts.cache, headers: normalizeHeaderRecord(opts.headers) });
      if (String(url).includes('/annotations-intel')) {
        return jsonRes({ success: true, annotations: [{ annotation: 'Boho Lamp', search_volume: 12000 }] });
      }
      if (String(url).includes('/api/folders')) {
        return jsonRes({ success: true, folders: [{ id: 7, name: 'Fallback Folder' }] });
      }
      return jsonRes({
        success: true,
        creative: { pin_id: '900000001234', title: 'Boho Lamp', save_count: 500 },
        trajectory: { daily_rows: [{ recorded_date: '2026-12-01', save_count: 500 }] },
        related_pins: { total_related_pins: 1, nodes: [{ pin_id: '800000000001', save_count: 100 }] },
        campaigns: []
      });
    }
  });
  pinRig.win.__PAE_ACTIVE_WORKSPACE_ID__ = 1;
  pinRig.win.__PAE_SSR_BOOTSTRAP__ = {
    v: 1,
    workspace_id: 1,
    slices: {
      workspaces: { success: true, active_workspace_id: 1, workspaces: [{ id: 1, name: 'Default', is_default: true }] },
      folders: { success: true, folders: [{ id: 7, name: 'Boot Camp 7' }] }
    }
  };

  const pinApp = pinRig.appInstance;
  await pinApp.loadDossier(false);
  await pinApp.loadAnnotationsIntel(false);

  const normalDossierCall = pinCalls.find((c) => c.url === '/api/pins/900000001234');
  const normalIntelCall = pinCalls.find((c) => c.url === '/api/pins/900000001234/annotations-intel');
  assert.ok(normalDossierCall, 'Normal loadDossier() must call /api/pins/:id with 0 _ts/_t query params');
  assert.ok(normalIntelCall, 'Normal loadAnnotationsIntel() must call /annotations-intel with 0 _ts/_t query params');
  for (const c of [normalDossierCall, normalIntelCall]) {
    assert.equal(/[?&](?:_ts|_t|refresh)=/i.test(c.url), false, `Normal Pin Dossier read must emit 0 cache-busters: ${c.url}`);
    assert.notEqual(c.cache, 'no-store', `Normal Pin Dossier read must NOT pass cache: 'no-store'`);
    assert.equal(c.headers['cache-control'], undefined, 'Normal Pin Dossier read must emit 0 Cache-Control header');
    assert.equal(c.headers.pragma, undefined, 'Normal Pin Dossier read must emit 0 Pragma header');
  }
  assert.equal(Object.isFrozen(pinApp.dossier.trajectory.daily_rows), true, 'Pin Dossier daily_rows must be frozen');
  assert.equal(Object.isFrozen(pinApp.annotationsIntelData.annotations), true, 'Pin Dossier annotations must be frozen');

  // Concurrent boot components share folders bootstrap idempotently (0 /api/folders?lite=true requests)
  await pinApp.openV4CampaignModal();
  await pinApp.ensureRelatedCampaignFoldersLoaded();
  assert.equal(pinApp.v4CampaignFolders[0]?.name, 'Boot Camp 7');
  assert.equal(pinCalls.filter((c) => c.url.includes('/api/folders')).length, 0, 'Both client-campaigns and client-related-track must share folders bootstrap with 0 fetches');

  // Explicit forceRefresh bypasses cache AND invalidates bootstrap
  await pinApp.loadDossier(true);
  assert.equal(pinRig.win.PAE.getBootstrapSlice('folders'), null, 'Manual loadDossier(true) must invalidate bootstrap');
  const forceDossierCall = pinCalls.find((c) => c.url.startsWith('/api/pins/900000001234?') && c.url.includes('refresh=true'));
  assert.ok(forceDossierCall && forceDossierCall.cache === 'no-store' && forceDossierCall.headers['cache-control'] === 'no-cache');

  pinRig.win.__PAE_SSR_BOOTSTRAP__ = { v: 1, workspace_id: 1, slices: { folders: { success: true, folders: [{ id: 7, name: 'Restored' }] } } };
  await pinApp.loadAnnotationsIntel(true);
  assert.equal(pinRig.win.PAE.getBootstrapSlice('folders'), null, 'Manual loadAnnotationsIntel(true) must invalidate bootstrap');
  const forceIntelCall = pinCalls.find((c) => c.url.includes('/annotations-intel?') && c.url.includes('refresh=true'));
  assert.ok(forceIntelCall && forceIntelCall.cache === 'no-store' && forceIntelCall.headers['cache-control'] === 'no-cache');

  // 2. Domains normal loadDomains() vs manual refreshDomains() hygiene
  const domCalls = [];
  const domRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('domains').code,
    factoryExpr: 'domainsApp()',
    pathname: '/domains',
    fetchImpl: async (url, opts = {}) => {
      domCalls.push({ url: String(url), method: String(opts.method || 'GET').toUpperCase(), cache: opts.cache, headers: normalizeHeaderRecord(opts.headers) });
      return jsonRes({ success: true, domains: [{ domain: 'bake.example', total_pins: 10 }], total: 1, overview: { total_domains: 1 } });
    }
  });
  domRig.win.__PAE_ACTIVE_WORKSPACE_ID__ = 1;
  domRig.win.__PAE_SSR_BOOTSTRAP__ = { v: 1, workspace_id: 1, slices: { folders: { success: true, folders: [{ id: 7, name: 'Dom Camp' }] } } };
  const domApp = domRig.appInstance;
  await domApp.loadDomains();
  const normDom = domCalls.find((c) => c.url.startsWith('/api/domains?'));
  assert.ok(normDom);
  assert.equal(/[?&](?:_ts|_t|refresh)=/i.test(normDom.url), false, 'Normal loadDomains() must emit 0 _t/_ts/refresh');
  assert.notEqual(normDom.cache, 'no-store');
  assert.equal(normDom.headers['cache-control'], undefined);
  assert.equal(normDom.headers.pragma, undefined);
  assert.equal(Object.isFrozen(domApp.domains), true);

  await domApp.refreshDomains();
  assert.equal(domRig.win.PAE.getBootstrapSlice('folders'), null, 'refreshDomains() must invalidate bootstrap');
  const forceDom = domCalls.find((c) => c.url.startsWith('/api/domains?') && c.url.includes('refresh=true'));
  assert.ok(forceDom && forceDom.cache === 'no-store', 'Manual refreshDomains() must bypass cache');

  // 3. Concurrent Settings + Sidebar bootstrap sharing (1 boot HTTP call only) + HTTP mutation & workspace switch invalidation
  const setCalls = [];
  const setRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('settings').code,
    factoryExpr: 'window.settingsApp()',
    pathname: '/settings',
    fetchImpl: async (url, opts = {}) => {
      setCalls.push({ url: String(url), method: String(opts.method || 'GET').toUpperCase() });
      if (String(url).includes('/api/workspaces/cookie')) {
        return jsonRes({ success: true, has_cookie: false, cookie_health: 'missing' });
      }
      return jsonRes({ success: true, workspaces: [{ id: 1, name: 'Default', is_default: true }] });
    }
  });
  setRig.win.__PAE_ACTIVE_WORKSPACE_ID__ = 1;
  setRig.win.__PAE_SSR_BOOTSTRAP__ = {
    v: 1,
    workspace_id: 1,
    slices: {
      workspaces: { success: true, active_workspace_id: 1, workspaces: [{ id: 1, name: 'Shared WS', is_default: true }] },
      workspace_settings: { success: true, workspace_id: 1, settings: { default_serp_top_n: 30, default_newborn_cadence_days: 14, extraction_targets: {}, pin_graph_rules: {} } }
    }
  };
  // Idempotent clone isolation between concurrent consumers
  const sliceA = setRig.win.PAE.getBootstrapSlice('workspaces');
  sliceA.workspaces[0].name = 'MUTATED_LOCAL_COPY';
  const sliceB = setRig.win.PAE.getBootstrapSlice('workspaces');
  assert.equal(sliceB.workspaces[0].name, 'Shared WS', 'getBootstrapSlice must return independent clones idempotently');

  await Promise.all([setRig.wsSwitcherApp.init(), setRig.appInstance.loadAll()]);
  assert.deepEqual(setCalls.map((c) => c.url), ['/api/workspaces/cookie'], 'Sidebar + Settings concurrent boot must share bootstrap and fire strictly 1 live request (/api/workspaces/cookie)');
  assert.equal(setRig.appInstance.form.default_serp_top_n, 30);

  // GET keeps bootstrap intact; POST/PATCH/PUT/DELETE and notifyWorkspaceSwitch deterministically invalidate it
  await setRig.win.PAE.apiFetch('/api/workspaces');
  assert.ok(setRig.win.PAE.getBootstrapSlice('workspaces'), 'GET apiFetch must preserve valid bootstrap');
  for (const mutMethod of ['POST', 'PATCH', 'PUT', 'DELETE']) {
    setRig.win.__PAE_SSR_BOOTSTRAP__ = { v: 1, workspace_id: 1, slices: { workspaces: { success: true, workspaces: [{ id: 1 }] } } };
    await setRig.win.PAE.apiFetch('/api/folders/7', { method: mutMethod });
    assert.equal(setRig.win.PAE.getBootstrapSlice('workspaces'), null, `${mutMethod} apiFetch must invalidate SSR bootstrap`);
  }
  setRig.win.__PAE_SSR_BOOTSTRAP__ = { v: 1, workspace_id: 1, slices: { workspaces: { success: true, workspaces: [{ id: 1 }] } } };
  setRig.win.PAE.notifyWorkspaceSwitch(2);
  assert.equal(setRig.win.__PAE_ACTIVE_WORKSPACE_ID__, 2);
  assert.equal(setRig.win.PAE.getBootstrapSlice('workspaces'), null, 'notifyWorkspaceSwitch must invalidate bootstrap');
}

function createPrefetchAndObserverHarness({ hidden = false, saveData = false, effectiveType = '4g', withHead = true } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const timers = new Map();
  let nextTimerId = 1;
  let observerConstructCount = 0;
  let nowMs = 1_700_000_000_000;

  const headChildren = [];
  const head = withHead ? {
    children: headChildren,
    appendChild(el) {
      el.parentNode = head;
      headChildren.push(el);
      return el;
    },
    removeChild(el) {
      const idx = headChildren.indexOf(el);
      if (idx >= 0) headChildren.splice(idx, 1);
      el.parentNode = null;
      return el;
    }
  } : null;

  const doc = {
    hidden,
    visibilityState: hidden ? 'hidden' : 'visible',
    head,
    body: { nodeType: 1, tagName: 'BODY' },
    documentElement: { classList: { add() {}, remove() {}, contains: () => false } },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatch(type, ev = {}) {
      for (const fn of (docListeners.get(type) || [])) fn(ev);
    },
    querySelector: () => null,
    querySelectorAll(sel) {
      if (sel === 'link[data-pae-prefetch]') {
        return headChildren.filter((el) => el.tagName === 'LINK' && el.attrs['data-pae-prefetch']);
      }
      return [];
    },
    createElement(tag) {
      const listeners = new Map();
      const el = {
        tagName: String(tag).toUpperCase(),
        attrs: {},
        parentNode: null,
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
        addEventListener(t, fn) {
          if (!listeners.has(t)) listeners.set(t, []);
          listeners.get(t).push(fn);
        },
        emit(t) { for (const fn of (listeners.get(t) || [])) fn({}); }
      };
      return el;
    }
  };

  class FakeMutationObserver {
    constructor(cb) {
      observerConstructCount += 1;
      this.cb = cb;
      this.observed = [];
    }
    observe(target, opts) { this.observed.push({ target, opts }); }
  }

  const fakeDate = { now: () => nowMs };
  const fakeSetTimeout = (fn, delay) => {
    const id = nextTimerId++;
    timers.set(id, { fn, runAt: nowMs + Number(delay || 0), delay: Number(delay || 0) });
    return id;
  };
  const fakeClearTimeout = (id) => { timers.delete(id); };
  const advanceTimers = (ms) => {
    nowMs += ms;
    const due = [...timers.entries()].filter(([, t]) => t.runAt <= nowMs).sort((a, b) => a[1].runAt - b[1].runAt);
    for (const [id, t] of due) {
      if (!timers.has(id)) continue;
      timers.delete(id);
      t.fn();
    }
  };

  const win = {
    __PAE_ACTIVE_WORKSPACE_ID__: 1,
    URL,
    Headers,
    document: doc,
    navigator: { connection: { saveData, effectiveType } },
    location: { origin: 'http://localhost:3000', pathname: '/radar', search: '', href: 'http://localhost:3000/radar' },
    MutationObserver: FakeMutationObserver,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatch(type, ev = {}) {
      for (const fn of (winListeners.get(type) || [])) fn(ev);
    },
    localStorage: { getItem: () => null, setItem() {} }
  };
  win.window = win;
  win.globalThis = win;

  const ctx = vm.createContext({
    window: win,
    globalThis: win,
    document: doc,
    MutationObserver: FakeMutationObserver,
    URL,
    Headers,
    Date: fakeDate,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    AbortController,
    AbortSignal
  });
  vm.runInContext(PAE_SHELL_TEXT, ctx);

  return {
    win, doc, ctx, headChildren, timers, advanceTimers,
    getObserverCount: () => observerConstructCount,
    makeAnchor: (href, extraAttrs = {}) => ({
      nodeType: 1,
      tagName: 'A',
      dataset: extraAttrs.noPrefetch ? { noPrefetch: '' } : {},
      hasAttribute: (k) => k === 'download' ? Boolean(extraAttrs.download) : (k in extraAttrs),
      getAttribute: (k) => (k === 'href' ? href : (extraAttrs[k] ?? null)),
      contains: () => false
    })
  };
}

export async function runWave2bShellSentinelFreezeAndPrefetchTests() {
  const cmdCode = getClientJsAsset('command-palette').code;

  // 1. +10,000%+ sentinel & zero +999% clamping across PAEFormatters, Keywords, Discovery & Radar
  const kwRig = instantiateStudioWithShell({ shellCode: PAE_SHELL_TEXT, cmdCode, studioCode: getClientJsAsset('keywords').code, factoryExpr: 'keywordStudio()', pathname: '/keywords' });
  const nbRig = instantiateStudioWithShell({ shellCode: PAE_SHELL_TEXT, cmdCode, studioCode: getClientJsAsset('newborn').code, factoryExpr: "newbornStudioApp('', 'trends')", pathname: '/discover' });
  const rdRig = instantiateStudioWithShell({ shellCode: PAE_SHELL_TEXT, cmdCode, studioCode: getClientJsAsset('radar').code, factoryExpr: 'window.radarApp()', pathname: '/radar', pageData: { initialTab: 'pulse', folderId: '' } });
  const standaloneNbSandbox = { window: {} };
  standaloneNbSandbox.globalThis = standaloneNbSandbox.window;
  vm.runInNewContext(PAE_SHELL_TEXT, standaloneNbSandbox);
  const standaloneNb = vm.runInNewContext(`({ ${getNewbornClientTrendsJs()} })`, standaloneNbSandbox);
  assert.equal(getNewbornClientTrendsJs().includes('1000000000'), false, 'newborn-client-trends must delegate zero-baseline sentinel to shared PAEFormatters');

  const F = kwRig.win.PAEFormatters;
  for (const sentinel of [1000000000, Infinity, 'Infinity']) {
    assert.equal(F.formatSignedPct(sentinel), '+10,000%+');
    assert.equal(F.formatTrendDeltaPct(sentinel), '+10,000%+');
    assert.equal(F.formatSignedGrowth(sentinel), '+10,000%+');
    assert.equal(F.fmtSigned(sentinel), '+10,000%+');
    assert.equal(F.formatSignedDelta(sentinel, '%'), '+10,000%+');
    assert.equal(kwRig.appInstance.formatSignedPct(sentinel), '+10,000%+');
    assert.equal(nbRig.appInstance.formatTrendDeltaPct(sentinel), '+10,000%+');
    assert.equal(rdRig.appInstance.fmtSigned(sentinel), '+10,000%+');
    assert.equal(standaloneNb.formatTrendDeltaPct(sentinel), '+10,000%+');
  }
  assert.equal(kwRig.appInstance.hasSignedPct(Infinity), true);
  assert.equal(F.formatSignedPct(1450), '+1,450%', 'Must never clamp at +999%');
  assert.equal(F.formatTrendDeltaPct(28400), '+28,400%', 'Must never clamp high finite breakouts');
  assert.equal(F.formatTrendDeltaPct(10000), '+10,000%', 'Finite 10,000% must stay exact without + suffix');

  // 2. Zero direct lucide.createIcons() calls in Creators (dashboard) & Pin Dossier (pin-details) client bundles
  for (const assetName of ['dashboard', 'pin-details']) {
    const code = getClientJsAsset(assetName).code;
    assert.equal(/\blucide\.createIcons\s*\(/.test(code), false, `${assetName} bundle must contain 0 direct lucide.createIcons() calls`);
  }

  // 3. Singleton MutationObserver + PAE.freezeRows / freezeShallow
  const h = createPrefetchAndObserverHarness();
  assert.equal(h.getObserverCount(), 1, 'Singleton MutationObserver must install strictly once on boot');
  assert.equal(h.doc.__paeLucideObserverInstalled, true);
  vm.runInContext(PAE_SHELL_TEXT, h.ctx);
  assert.equal(h.getObserverCount(), 1, 'Re-running shell runtime on same document must NOT create a 2nd MutationObserver');

  const frozen = h.win.PAE.freezeRows([{ id: 1 }, { id: 2 }]);
  assert.equal(Object.isFrozen(frozen), true);
  assert.equal(frozen.every((r) => Object.isFrozen(r)), true);
  assert.deepEqual(Array.from(h.win.PAE.freezeRows(null)), []);
  assert.equal(Object.isFrozen(h.win.PAE.freezeShallow({ a: 1 })), true);

  // 4. Safe 120ms hover/focus document prefetcher — all 7 invariants
  // Inv 1 & 2: Allowlist accepts canonical SSR paths and rejects API/login/retired/external/hash/current/attrs
  for (const okHref of ['/discover', '/watchlist', '/settings', '/creators', '/pin/900000001234', '/campaigns/7', '/campaigns/7?scope=newborn', '/domains/bake.example', '/keywords/boho-lamp']) {
    assert.equal(h.win.PAE.isPrefetchableHref(okHref), okHref, `Allowlist must accept ${okHref}`);
  }
  for (const badHref of [
    '/api/folders', '/login', '/logout', '/assets/js/radar.js', '/vendor/tailwind.css', '/pae-shell.js',
    '/pulse', '/pins/900000001234', '/campaigns/42/inbox', 'https://evil.example/discover',
    '#top', 'javascript:alert(1)', '/radar', '/discover?refresh=true', '/discover?_ts=123'
  ]) {
    assert.equal(h.win.PAE.isPrefetchableHref(badHref), '', `Prefetcher must reject ${badHref}`);
  }

  // Rejects download, target="_blank", rel="external", data-no-prefetch anchors
  for (const badAnchor of [
    h.makeAnchor('/discover', { download: true }),
    h.makeAnchor('/discover', { target: '_blank' }),
    h.makeAnchor('/discover', { rel: 'external' }),
    h.makeAnchor('/discover', { noPrefetch: true })
  ]) {
    h.doc.dispatch('pointerover', { target: badAnchor });
    h.advanceTimers(150);
  }
  assert.equal(h.headChildren.length, 0, 'Disallowed anchor attributes must never prefetch');

  // Inv 3: Cancels on pointerout / focusout before 120ms
  const aDiscover = h.makeAnchor('/discover');
  h.doc.dispatch('pointerover', { target: aDiscover });
  h.advanceTimers(100);
  h.doc.dispatch('pointerout', { target: aDiscover, relatedTarget: null });
  h.advanceTimers(50);
  assert.equal(h.headChildren.length, 0, 'pointerout before 120ms must cancel prefetch');

  h.doc.dispatch('focusin', { target: aDiscover });
  h.advanceTimers(80);
  h.doc.dispatch('focusout', {});
  h.advanceTimers(80);
  assert.equal(h.headChildren.length, 0, 'focusout before 120ms must cancel prefetch');

  // Inv 5: Hover >= 120ms injects <link rel="prefetch" as="document">, enforces max 1 in-flight + WS dedup
  h.doc.dispatch('pointerover', { target: aDiscover });
  h.advanceTimers(120);
  assert.equal(h.headChildren.length, 1);
  assert.equal(h.headChildren[0].rel, 'prefetch');
  assert.equal(h.headChildren[0].as, 'document');
  assert.equal(h.headChildren[0].href, '/discover');

  const aDomains = h.makeAnchor('/domains');
  h.doc.dispatch('pointerover', { target: aDomains });
  h.advanceTimers(120);
  assert.equal(h.headChildren.length, 1, 'Max 1 in-flight prefetch must block 2nd link until 1st settles');

  h.headChildren[0].emit('load');
  // Dedup blocks repeat prefetch of /discover in WS1 within 60s
  h.doc.dispatch('pointerover', { target: aDiscover });
  h.advanceTimers(120);
  assert.equal(h.headChildren.length, 1, 'Per-workspace dedup must skip already-prefetched /discover');

  // Now /domains succeeds once in-flight slot is released
  h.doc.dispatch('pointerover', { target: aDomains });
  h.advanceTimers(120);
  assert.equal(h.headChildren.length, 2);
  h.headChildren[1].emit('load');

  // Inv 6: notifyWorkspaceSwitch purges prefetch <link> nodes & resets dedup
  h.win.PAE.notifyWorkspaceSwitch(2);
  assert.equal(h.headChildren.length, 0, 'notifyWorkspaceSwitch must purge all data-pae-prefetch links');
  h.doc.dispatch('pointerover', { target: aDiscover });
  h.advanceTimers(120);
  assert.equal(h.headChildren.length, 1, 'Cleared dedup after workspace switch must allow prefetching /discover in WS2');
  h.headChildren[0].emit('load');

  // Inv 7: pagehide cancels pending timers and releases in-flight slot
  h.doc.dispatch('pointerover', { target: h.makeAnchor('/settings') });
  h.advanceTimers(60);
  h.win.dispatch('pagehide', {});
  assert.equal(h.timers.size, 0, 'pagehide must cancel pending prefetch timers');
  h.advanceTimers(200);
  assert.equal(h.headChildren.length, 1, 'Cancelled timer after pagehide must not inject link');

  // Inv 4: Inert under saveData, 2g, hidden document, or headless (missing doc.head)
  for (const envOpts of [{ saveData: true }, { effectiveType: '2g' }, { hidden: true }, { withHead: false }]) {
    const inert = createPrefetchAndObserverHarness(envOpts);
    inert.doc.dispatch('pointerover', { target: inert.makeAnchor('/discover') });
    inert.advanceTimers(200);
    assert.equal(inert.headChildren.length, 0, `Prefetcher must stay inert under ${JSON.stringify(envOpts)}`);
  }
}
