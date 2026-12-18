/**
 * tests/helpers/ui-shells-vm-core-tests.mjs
 *
 * Extracted `pae-shell.js`, `command-palette`, `radar`, and `dashboard`
 * VM runtime & Alpine directive binding behavioral tests.
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';
import vm from 'node:vm';

import { requestContextStorage } from '../../src/http/security-and-response.mjs';
import {
  getClientJsAsset,
  listClientJsAssets,
  renderClientJsScriptTag,
  renderPageBootstrapScript,
  serializeSafeJsonForInlineScript
} from '../../src/ui/client-assets.mjs';
import {
  PAE_SHELL_TEXT,
  PAE_SHELL_ETAG,
  PAE_SHELL_VERSION
} from '../../src/ui/shell-asset.mjs';
import { escapeHtml, renderSharedDocumentHead } from '../../src/ui/shared-head.mjs';
import { getRadarPageHtml } from '../../src/ui/radar/index.mjs';
import { getDashboardHtml } from '../../src/ui/dashboard/index.mjs';
import { assertAlpineTemplateBindings } from './ui-shell-alpine-audit.mjs';

export async function runCoreShellAndPaletteVmTests() {
  const safeJson = serializeSafeJsonForInlineScript({ x: '</script><img onerror=1>' });
  assert.ok(!safeJson.includes('</script>'));
  assert.match(renderPageBootstrapScript({ workspaceId: 1 }), /window\.__PAE_PAGE_DATA__/);

  const assets = listClientJsAssets();
  assert.equal(assets.length, 10);
  for (const asset of assets) {
    assert.ok(asset.code.length > 50);
    assert.ok(!/<\/?script\b/i.test(asset.code), `${asset.name} must NOT contain <script> HTML wrappers`);
    assert.match(renderClientJsScriptTag(asset.name), new RegExp(`/assets/js/${asset.name}\\.js\\?v=[0-9a-f]{12}`));
  }

  assert.ok(PAE_SHELL_TEXT.length > 100);
  assert.match(PAE_SHELL_ETAG, /^W\/"[0-9a-f]{64}"$/);
  assert.equal(PAE_SHELL_VERSION.length, 12);
  const recordedFetchCalls = [];
  let shellNextFetchStatus = 200;
  let redirectedLoginUrl = null;
  const shellMetaEl = {
    content: 'vm-csrf-token-abc123',
    getAttribute: (name) => (name === 'content' ? 'vm-csrf-token-abc123' : null)
  };
  const shellDocument = {
    addEventListener: () => {},
    querySelector: (sel) => (sel === 'meta[name="csrf-token"]' ? shellMetaEl : null)
  };
  const shellWin = {
    URL,
    Headers,
    document: shellDocument,
    location: {
      origin: 'http://localhost:3000',
      pathname: '/campaigns/42/keywords',
      search: '?sort=vel',
      href: 'http://localhost:3000/campaigns/42/keywords?sort=vel',
      assign: (nextUrl) => { redirectedLoginUrl = String(nextUrl); }
    },
    addEventListener: () => {},
    localStorage: { getItem: () => 'leaked-token-should-never-be-read', setItem: () => {} },
    fetch: async (url, opts = {}) => {
      const hdrs = {};
      if (opts?.headers instanceof Headers) {
        opts.headers.forEach((v, k) => { hdrs[k.toLowerCase()] = v; });
      } else if (opts?.headers && typeof opts.headers === 'object') {
        for (const [k, v] of Object.entries(opts.headers)) {
          hdrs[k.toLowerCase()] = String(v);
        }
      }
      recordedFetchCalls.push({ url: String(url), method: String(opts?.method || 'GET').toUpperCase(), headers: hdrs });
      if (shellNextFetchStatus === 401) {
        return new Response(JSON.stringify({ success: false, error: 'UNAUTHORIZED' }), {
          status: 401,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ ok: true, value: 42 }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  };
  shellWin.window = shellWin;
  shellWin.globalThis = shellWin;
  const shellCtx = {
    window: shellWin,
    globalThis: shellWin,
    document: shellDocument,
    localStorage: shellWin.localStorage,
    URL,
    Headers,
    setTimeout,
    clearTimeout,
    AbortController,
    AbortSignal
  };
  vm.createContext(shellCtx);
  vm.runInContext(PAE_SHELL_TEXT, shellCtx);

  assert.equal(shellWin.PAEFormatters.decodeHtmlEntities('Tom &amp; Jerry &#x2605;'), 'Tom & Jerry ★');
  assert.equal(shellWin.PAEFormatters.formatUniversalAge(730.5), '2.0y');
  assert.equal(shellWin.PAE.safeUrl('javascript:alert(1)'), '#');
  assert.equal(shellWin.PAE.safeUrl('//evil.com'), '#');
  assert.equal(shellWin.PAE.safeUrl('/\\evil.com'), '#');
  assert.equal(shellWin.PAE.safeUrl('https://ok.example/"onclick="x'), '#');
  assert.equal(shellWin.PAE.safeUrl("https://example.com/chef's-pasta"), 'https://example.com/chef%27s-pasta');
  assert.equal(shellWin.PAE.safeUrl('https://example.com/bad<tag>'), '#');
  assert.equal(shellWin.PAE.safeColor('#f0a'), '#ff00aa');
  assert.equal(shellWin.PAE.safeColor('rgb(1,2,3)', '#6366f1'), '#6366f1');
  assert.equal(shellWin.PAE.safeColor('#12345678', '#6366f1'), '#6366f1');
  assert.equal(shellWin.PAE.formatCeilingMetric(10000000), '10M+');
  assert.equal(shellWin.PAE.formatCeilingMetric(10000001), '10M+');
  assert.equal(shellWin.PAE.formatCeilingMetric(12500000, { compact: true }), '12.5M');
  assert.equal(shellWin.PAE.formatCeilingMetric(60154441), '60,154,441');
  assert.equal(shellWin.PAE.formatCeilingMetric(60154441, { compact: true }), '60.2M');
  assert.equal(shellWin.PAE.formatCeilingMetric(4200, { compact: true }), '4.2K');
  assert.equal(shellWin.PAE.formatCeilingMetric('   '), '—');
  assert.equal(shellWin.PAE.formatSignedDelta(4200, { compact: true }), '+4.2K');
  assert.equal(shellWin.PAE.formatSignedDelta(0.4), '0');
  assert.equal(shellWin.PAE.formatSignedDelta(12.5, { round: false, suffix: ' 24h' }), '+12.5 24h');
  assert.equal(typeof shellWin.PAE.createStudioBaseMethods, 'function');
  assert.equal(typeof shellWin.PAE.downloadHdAsset, 'function');
  assert.equal(typeof shellWin.PAE.refreshLucideIcons, 'function');
  assert.equal(shellWin.PAE.safeDecodeUri('high%20protein'), 'high protein');
  assert.equal(shellWin.PAE.safeDecodeUri('%ZZ'), '%ZZ');
  assert.equal(shellWin.PAE.safeDecodeUri('%E0%A4%A', ''), '');
  assert.equal(shellWin.PAE.keywordHref('High Protein Dinner', { tab: 'matrix' }), '/keywords/high-protein-dinner?tab=matrix');
  assert.equal(shellWin.PAE.keywordHref('taxonomy'), '/keywords?q=taxonomy');
  assert.equal(escapeHtml(`<a href="x&'y'">`), '&lt;a href=&quot;x&amp;&#39;y&#39;&quot;&gt;');

  assert.equal(typeof shellWin.PAE.nav?.pinHref, 'function');
  assert.equal(typeof shellWin.PAE.pinDossierAttribution, 'function');
  assert.equal(typeof shellWin.PAE.isSharedMultiTenantHost, 'function');
  assert.equal(typeof shellWin.PAE.emitCampaignCountsUpdated, 'function');
  assert.equal(typeof shellWin.PAE.applyCampaignCountsEvent, 'function');

  assert.equal(shellWin.PAE.createModalStack, undefined, 'Dead createModalStack must be deleted');
  assert.equal(shellWin.PAEFormatters.formatPercent, undefined, 'Dead formatPercent must be deleted');
  assert.equal(shellWin.PAEFormatters.formatTimeframe, undefined, 'Dead formatTimeframe must be deleted');
  assert.equal(shellWin.__edgeShieldInstalled, undefined, 'Dead __edgeShieldInstalled must be deleted');

  const gate = shellWin.PAE.createRequestGate();
  const r1 = gate.next();
  assert.equal(r1.isCurrent(), true);
  const r2 = gate.next();
  assert.equal(r1.isCurrent(), false);
  assert.equal(r2.isCurrent(), true);

  const img = { src: 'https://i.pinimg.com/1200x/aa/bb/cc.jpg', dataset: {} };
  const visited = new Set([img.src]);
  for (let i = 0; i < 6; i++) {
    shellWin.handlePinImgError(img);
    if (img.src.startsWith('data:image/svg+xml')) break;
    assert.equal(visited.has(img.src), false);
    visited.add(img.src);
  }
  assert.ok(img.src.startsWith('data:image/svg+xml'));

  const safeRes = await shellWin.safeApiFetch('/api/test');
  assert.deepEqual(await safeRes.clone().json(), { ok: true, value: 42 });
  assert.equal(recordedFetchCalls.at(-1).headers['x-csrf-token'], undefined);

  for (const mutMethod of ['POST', 'PATCH', 'DELETE']) {
    await shellWin.safeApiFetch('/api/workspaces/settings', {
      method: mutMethod,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ test: true })
    });
    assert.equal(recordedFetchCalls.at(-1).headers['x-csrf-token'], 'vm-csrf-token-abc123');
  }

  const explicitHdrs = new Headers({ 'x-csrf-token': 'caller-explicit-csrf' });
  await shellWin.safeApiFetch('/api/workspaces/switch', { method: 'POST', headers: explicitHdrs });
  assert.equal(recordedFetchCalls.at(-1).headers['x-csrf-token'], 'caller-explicit-csrf');

  shellNextFetchStatus = 401;
  const unauthRes = await shellWin.safeApiFetch('/api/keywords');
  assert.equal(unauthRes.status, 401);
  assert.equal(redirectedLoginUrl, `/login?next=${encodeURIComponent('/campaigns/42/keywords?sort=vel')}`);
  shellNextFetchStatus = 200;

  const headWs2 = await requestContextStorage.run(
    { workspaceId: 2, csrfToken: 'head-csrf-token-99' },
    () => renderSharedDocumentHead({ title: 'Test' })
  );
  assert.ok(headWs2.includes('<script>window.__PAE_ACTIVE_WORKSPACE_ID__=2;</script>'));
  assert.ok(headWs2.includes('<meta name="csrf-token" content="head-csrf-token-99">'));
  assert.ok(renderSharedDocumentHead({ title: 'Test' }).includes('<script>window.__PAE_ACTIVE_WORKSPACE_ID__=1;</script>'));

  const cmdCode = getClientJsAsset('command-palette').code;
  const runSwitchAt = async (pathname, search = '') => {
    const storageMap = new Map([
      ['pae_pin_breadcrumb_ctx', JSON.stringify({ workspaceId: 1, label: 'Folder 13' })],
      ['pae_ws_1_recent', 'abc'],
      ['unrelated_key', 'keep']
    ]);
    const makeStorage = () => ({
      get length() { return storageMap.size; },
      key: (i) => Array.from(storageMap.keys())[i] ?? null,
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k)
    });
    let assignedUrl = null;
    let reloaded = false;
    const mockFetch = async () => ({ ok: true, json: async () => ({ success: true }) });
    const ctx = vm.createContext({
      window: {
        __PAE_ACTIVE_WORKSPACE_ID__: 1,
        location: {
          pathname, search, href: `https://app.hymum.com${pathname}${search}`,
          assign: (u) => { assignedUrl = u; }, reload: () => { reloaded = true; }
        },
        apiFetch: mockFetch, safeApiFetch: mockFetch, addEventListener: () => {}
      },
      fetch: mockFetch, AbortController,
      document: { addEventListener: () => {}, querySelector: () => null },
      sessionStorage: makeStorage(), localStorage: makeStorage(),
      URLSearchParams, setTimeout, clearTimeout, console
    });
    ctx.window.window = ctx.window;
    new vm.Script(cmdCode).runInContext(ctx);
    const sw = ctx.window.paeWorkspaceSwitcher();
    sw.activeWorkspaceId = 1;
    await sw.switchWorkspace(2);
    return { assignedUrl, reloaded, storageMap };
  };

  for (const barePath of ['/', '/radar', '/discover', '/watchlist', '/settings', '/campaigns', '/keywords', '/domains', '/creators']) {
    const r = await runSwitchAt(barePath, '');
    assert.equal(r.reloaded, true);
    assert.equal(r.assignedUrl, null);
    assert.equal(r.storageMap.has('pae_pin_breadcrumb_ctx'), false);
    assert.equal(r.storageMap.get('unrelated_key'), 'keep');
  }
  for (const [p, qs] of [['/campaigns/13', ''], ['/folders/13', ''], ['/pin/123456789012', ''], ['/keywords', '?q=soup'], ['/domains', '?domain=example.com'], ['/discover', '?folder_id=13']]) {
    const r = await runSwitchAt(p, qs);
    assert.equal(r.assignedUrl, '/radar');
    assert.equal(r.reloaded, false);
  }

  let autocompleteCalls = 0;
  const mockPaletteFetch = async () => {
    autocompleteCalls += 1;
    return { ok: true, json: async () => ({ entities: { keywords: [{ id: autocompleteCalls, label: `hit-${autocompleteCalls}` }], creators: [], folders: [], domains: [] } }) };
  };
  const paletteCtx = vm.createContext({
    window: { __PAE_ACTIVE_WORKSPACE_ID__: 1, location: { pathname: '/radar', search: '', reload: () => {} }, apiFetch: mockPaletteFetch, safeApiFetch: mockPaletteFetch, addEventListener: () => {} },
    fetch: mockPaletteFetch, AbortController,
    document: { addEventListener: () => {}, querySelector: () => null },
    URLSearchParams, setTimeout, clearTimeout, console
  });
  paletteCtx.window.window = paletteCtx.window;
  new vm.Script(cmdCode).runInContext(paletteCtx);
  const palette = paletteCtx.window.paeCommandPalette();
  palette.cmdQuery = 'cranberry';
  palette._cmdSeq = 1;
  await palette.fetchCmdSuggestions('cranberry', 1);
  assert.equal(palette._cmdCache.has('1:cranberry'), true);
  paletteCtx.window.__PAE_ACTIVE_WORKSPACE_ID__ = 2;
  palette.onCmdInput();
  assert.equal(palette._cmdCache.has('1:cranberry'), false);
  if (palette._cmdTimer) clearTimeout(palette._cmdTimer);
  await palette.fetchCmdSuggestions('cranberry', palette._cmdSeq);
  assert.equal(autocompleteCalls, 2);
  assert.equal(palette._cmdCache.has('2:cranberry'), true);

  // 3. radar (V6 Rising Pins Studio: strictly 24h & 3d windows, pulseGate race cancellation)
  const radarHtml = getRadarPageHtml('pulse', '42');
  assert.ok(radarHtml.includes('scopedFolderId') && radarHtml.includes("'3d'") && !radarHtml.includes("'30d'"));
  const radarUrls = [];
  let resolveSlowPulse = null;
  let pulseCalls = 0;
  const radarWin = {
    __PAE_PAGE_DATA__: { initialTab: 'pulse', folderId: '42' },
    PAE: shellWin.PAE,
    addEventListener: () => {},
    apiFetch: async (url) => {
      const u = String(url);
      radarUrls.push(u);
      pulseCalls += 1;
      if (pulseCalls === 2) {
        return await new Promise((resolve) => {
          resolveSlowPulse = () => resolve(new Response(JSON.stringify({
            breakout_pins: [{ pin_id: '900000000001', title: 'Stale Pin', save_count: 10 }],
            kpis: {}
          }), { status: 200, headers: { 'content-type': 'application/json' } }));
        });
      }
      return new Response(JSON.stringify({
        breakout_pins: [{ pin_id: '900000000002', title: 'Fresh Pin', save_count: 99 }],
        kpis: {}
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  };
  const radarCtx = { window: radarWin, globalThis: radarWin, document: { documentElement: { classList: { contains: () => false } } }, localStorage: { getItem: () => null }, setTimeout, clearTimeout };
  vm.createContext(radarCtx);
  vm.runInContext(getClientJsAsset('radar').code, radarCtx);
  const radarApp = radarWin.radarApp();
  radarApp.$nextTick = () => {};
  radarApp.timeframe = '3d';
  await radarApp.loadPulse();
  assert.ok(radarUrls.some((u) => u.includes('/api/pulse/3d') && u.includes('folder_id=42')));
  const slowPulse = radarApp.loadPulse();
  await radarApp.loadPulse();
  resolveSlowPulse();
  await slowPulse;
  assert.equal(radarApp.pulsePins[0]?.pin_id, '900000000002');

  // 4. dashboard
  const dashHtml = getDashboardHtml();
  for (const deadSym of ['currentLightboxCapsule', 'closeLightbox', 'closeHubDrawer', 'getPixieResonance', 'openSeedDossier', 'inspectCandidate']) {
    assert.equal(dashHtml.includes(deadSym), false);
  }
  const dashWin = {
    location: { origin: 'http://localhost:3000', pathname: '/creators', search: '' },
    addEventListener: () => {},
    history: { pushState: () => {}, replaceState: () => {} },
    navigator: { clipboard: { writeText: async () => {} } }
  };
  const dashCtx = {
    window: dashWin, globalThis: dashWin,
    document: { addEventListener: () => {}, documentElement: { classList: { contains: () => false } } },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout, clearTimeout, AbortController, AbortSignal, URLSearchParams
  };
  vm.createContext(dashCtx);
  vm.runInContext(PAE_SHELL_TEXT, dashCtx);
  vm.runInContext(cmdCode, dashCtx);
  vm.runInContext(getClientJsAsset('dashboard').code, dashCtx);
  const dashApp = vm.runInContext('dashboardApp()', dashCtx);
  const wsSwitcherApp = vm.runInContext('window.paeWorkspaceSwitcher()', dashCtx);
  const cmdPaletteApp = vm.runInContext('window.paeCommandPalette()', dashCtx);
  dashApp.$nextTick = () => {};
  dashApp.activeCreatorSnapshots = [
    { recorded_date: '2026-03-10', monthly_reach: 1000, profile_views: 500, follower_count: 100, total_pins: 10 },
    { recorded_date: '2026-04-10', monthly_reach: 1500, profile_views: 800, follower_count: 120, total_pins: 15 }
  ];
  assert.equal(dashApp.creatorMoMStats.reach.diff, 500);
  assert.equal(dashApp.darkMode, undefined, 'C-09.3: dashboard must expose single isDark boolean');
  assert.equal(dashApp.getApiUrl, undefined, 'C-09.2: dashboard no-op getApiUrl must be deleted');
  assert.equal(dashApp._abortControllers, undefined, 'C-09.2: dashboard must use unified request gates');
  assert.equal(dashApp._boardGate, undefined, 'C-09.2: dashboard _boardGate must be unified into _requestGates');
  assert.equal(dashApp._creatorAllPinsAbortController, undefined, 'C-09.2: raw pin abort controller must be unified');

  // C-09.1 single /api/watchlist boot fetch + C-09.2 singleflight coalescing & request-gate supersession
  const dashFetchUrls = [];
  let resolveFolder7 = null;
  let resolvePins1 = null;
  let pinsCalls = 0;
  dashWin.safeApiFetch = async (url) => {
    const u = String(url);
    dashFetchUrls.push(u);
    if (u.startsWith('/api/folders/7/creators')) {
      return await new Promise((resolve) => {
        resolveFolder7 = () => resolve(new Response(JSON.stringify({ creators: [{ id: 70, username: 'f7', is_linked: true }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
      });
    }
    if (u.startsWith('/api/folders/8/creators')) {
      return new Response(JSON.stringify({ creators: [{ id: 80, username: 'f8', is_linked: true, is_watchlisted: true, watchlist_id: 99, watchlist_sweep_mode: 'full_sweep', watchlist_is_paused: false }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ folders: [], items: [], competitors: [], overview: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  dashWin.apiFetch = async (url) => {
    const u = String(url);
    dashFetchUrls.push(u);
    if (u.startsWith('/api/creators/all-pins')) {
      pinsCalls += 1;
      if (pinsCalls === 1) {
        return await new Promise((resolve) => {
          resolvePins1 = () => resolve(new Response(JSON.stringify({ pins: [{ pin_id: 'stale' }], total: 1 }), { status: 200, headers: { 'content-type': 'application/json' } }));
        });
      }
      return new Response(JSON.stringify({ pins: [{ pin_id: 'fresh' }], total: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return dashWin.safeApiFetch(url);
  };
  dashApp.$watch = () => {};
  await dashApp.initDashboard();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dashFetchUrls.filter((u) => u.startsWith('/api/watchlist')).length, 0, 'V6: boot must NOT fetch /api/watchlist?limit=500 (hydrates locally from SQL is_watchlisted)');

  const p7a = dashApp.loadFolderCreators('7');
  const inflight7 = dashApp._loadingFolderCreatorsPromise;
  const p7b = dashApp.loadFolderCreators('7');
  assert.ok(inflight7, 'C-09.2: same-folder loadFolderCreators must track in-flight singleflight promise');
  assert.equal(dashApp._loadingFolderCreatorsPromise, inflight7, 'C-09.2: same-folder loadFolderCreators must preserve singleflight promise coalescing');
  assert.equal(dashFetchUrls.filter((u) => u.startsWith('/api/folders/7/creators')).length, 1);
  const p8 = dashApp.loadFolderCreators('8');
  await p8;
  resolveFolder7();
  await Promise.all([p7a, p7b]);
  assert.equal(dashApp.competitors[0]?.username, 'f8', 'C-09.2: newer folder request must supersede stale aborted folder');
  dashApp.loadWatchlistStatus();
  assert.equal(dashApp.isCreatorWatchlisted('f8'), true, 'V6: watchlistedCreators must hydrate locally from SQL is_watchlisted');

  dashApp.activeCreator = { id: 1, username: 'demo' };
  const slowPins = dashApp.fetchCreatorAllPins();
  await dashApp.fetchCreatorAllPins();
  resolvePins1();
  await slowPins;
  assert.equal(dashApp.activeCreatorAllPins[0]?.pin_id, 'fresh', 'C-09.2: creator_pins gate must discard stale response');

  assertAlpineTemplateBindings({
    html: dashHtml,
    appInstance: dashApp,
    win: dashWin,
    doc: dashCtx.document,
    storage: dashCtx.localStorage,
    extraScopes: [wsSwitcherApp, cmdPaletteApp],
    inlineLocalVars: ['openFolderMenu', 'isRulesOpen', 'isMasterColumnsOpen'],
    label: 'dashboard-ui'
  });

  return { shellWin };
}
