/**
 * tests/helpers/ui-shells-studios-vm-tests.mjs
 *
 * Extracted VM runtime behavioral tests for `keywords`, `folders`, `newborn`,
 * `domains`, `pin-details`, `watchlist`, and `settings` client bundles.
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';
import vm from 'node:vm';

import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { getKeywordsPageHtml } from '../../src/ui/keywords/index.mjs';
import { getDomainsPageHtml } from '../../src/ui/domains/index.mjs';

const safeSetTimeout = (fn, ms, ...args) => {
  const t = setTimeout(fn, ms, ...args);
  if (t && typeof t.unref === 'function') t.unref();
  return t;
};

export async function runRemainingStudiosVmTests(_shellWin) {
  // 5. keywords
  const kwHtml = getKeywordsPageHtml('', '', '42"><script>alert(1)</script>');
  assert.equal(kwHtml.includes('<script>alert(1)</script>'), false);
  const createdAnchors = [];
  const mockKwFetch = async (url) => {
    if (String(url).includes('/api/folders')) return { ok: true, json: async () => ({ folders: [{ id: 13, name: 'Folder 13' }] }) };
    return { ok: true, json: async () => ({ keywords: [], settings: { max_serp_pins: 50 } }) };
  };
  const kwCtx = vm.createContext({
    URL,
    localStorage: { getItem: () => null },
    window: {
      location: { pathname: '/keywords', search: '?folder_id=999', href: 'https://app.hymum.com/keywords?folder_id=999' },
      history: { replaceState: () => {}, pushState: () => {} },
      apiFetch: mockKwFetch,
      safeApiFetch: mockKwFetch,
      addEventListener: () => {}
    },
    document: {
      addEventListener: () => {},
      querySelector: () => null,
      createElement: () => {
        const el = { href: '', rel: '', target: '', download: '', click: () => {} };
        createdAnchors.push(el);
        return el;
      },
      body: { appendChild: () => {}, removeChild: () => {}, hasAttribute: () => false, removeAttribute: () => {} }
    },
    URLSearchParams,
    setTimeout: safeSetTimeout,
    clearTimeout,
    console
  });
  kwCtx.window.window = kwCtx.window;
  kwCtx.globalThis = kwCtx.window;
  vm.runInContext(PAE_SHELL_TEXT, kwCtx);
  new vm.Script(getClientJsAsset('keywords').code).runInContext(kwCtx);
  const kwApp = kwCtx.keywordStudio();
  assert.equal(kwApp.safeColor('invalid'), '#334155');
  assert.equal(kwApp.darkMode, undefined, 'C-09.3: keywords must expose single isDark boolean');
  assert.equal(kwApp.isColumnsOpen, false);
  assert.equal(kwApp.settingsApplyGlobal, undefined);
  kwApp.activeFolderId = 999;
  await kwApp.fetchFolders();
  assert.equal(kwApp.folders.length, 1);
  assert.equal(kwApp.folders[0].id, 13);
  assert.equal(kwApp.activeFolder, null);
  await kwApp.downloadHdAsset('javascript:alert(1)', '12345');
  assert.equal(createdAnchors.length, 0);
  await kwApp.downloadHdAsset('https://i.pinimg.com/736x/aa/bb/cc.jpg', '12345');
  assert.equal(createdAnchors.length, 1);
  assert.equal(createdAnchors[0].href, 'https://i.pinimg.com/originals/aa/bb/cc.jpg');
  assert.equal(createdAnchors[0].rel, 'noopener noreferrer');

  // 6. folders
  const fldCtx = vm.createContext({
    window: { location: { pathname: '/folders/13', search: '', href: 'https://app.hymum.com/folders/13' }, history: { replaceState: () => {}, pushState: () => {} }, addEventListener: () => {} },
    document: { addEventListener: () => {}, querySelector: () => null },
    URLSearchParams,
    setTimeout: safeSetTimeout,
    clearTimeout,
    console
  });
  fldCtx.window.window = fldCtx.window;
  fldCtx.globalThis = fldCtx.window;
  vm.runInContext(PAE_SHELL_TEXT, fldCtx);
  new vm.Script(getClientJsAsset('folders').code).runInContext(fldCtx);
  const fldApp = fldCtx.foldersApp('13', 'overview');
  assert.equal(fldApp.safeColor('invalid'), '#475569');
  assert.equal(fldApp.darkMode, undefined, 'C-09.3: folders must expose single isDark boolean');
  assert.equal(fldApp.filteredPinsList, undefined);
  fldApp.crossoverData = {
    all_pins: [
      { pin_id: '1001', has_active_rank: true, has_vault_rank: false, is_tracked_pin: true, save_count: 500, repin_count: 100 },
      { pin_id: '1002', has_active_rank: false, has_vault_rank: true, is_tracked_pin: false, save_count: 300, repin_count: 50 },
      { pin_id: '1003', has_active_rank: false, has_vault_rank: false, is_tracked_pin: true, save_count: 800, repin_count: 240 }
    ]
  };
  fldApp.crossoverPagination = { page: 1, page_size: 10, total: 3, total_filtered: 3, total_pages: 1, has_prev: false, has_next: false };
  assert.deepEqual(fldApp.paginatedPins().map((p) => p.pin_id), ['1001', '1002', '1003']);
  assert.equal(fldApp.totalFilteredPins(), 3);
  fldApp.setEntityFilter('domain', '__linkless__');
  assert.equal(fldApp.formatEntityFilterLabel(), 'Uploaded by user (Linkless)');
  assert.match(fldApp.buildCrossoverQueryString(), /domain=__linkless__/);

  // 7. newborn
  const nbWin = { localStorage: { getItem: () => 'secret-admin-key-from-storage' } };
  nbWin.window = nbWin;
  nbWin.globalThis = nbWin;
  const nbCtx = vm.createContext({
    URL,
    window: nbWin,
    globalThis: nbWin,
    setTimeout: safeSetTimeout,
    clearTimeout
  });
  vm.runInContext(PAE_SHELL_TEXT, nbCtx);
  new vm.Script(getClientJsAsset('newborn').code).runInContext(nbCtx);
  const nbApp = nbCtx.newbornStudioApp();
  assert.equal(nbApp.getAuthHeaders()['x-api-key'], undefined);
  assert.equal(nbApp.formatBoardUrl('javascript:alert(1)'), '');
  assert.equal(nbApp.formatBoardUrl('//evil.com/board'), '');
  assert.equal(nbApp.formatBoardUrl("/chef's-kitchen/dinner's-ready/"), 'https://www.pinterest.com/chef%27s-kitchen/dinner%27s-ready/');
  assert.equal(nbApp.safeColor('red;url(x)', '#6366f1'), '#6366f1');
  assert.equal(nbApp.safeColor('invalid'), '#475569');

  // 8. domains
  assert.ok(getDomainsPageHtml('Uploaded by user').includes("domainsApp('uploaded by user')"));
  const domWin = { location: { origin: 'http://localhost:3000', pathname: '/domains', search: '' }, addEventListener: () => {} };
  domWin.window = domWin;
  const domCtx = { window: domWin, globalThis: domWin, document: { addEventListener: () => {} }, localStorage: { getItem: () => null, setItem: () => {} }, setTimeout: safeSetTimeout, clearTimeout, AbortController, URLSearchParams };
  vm.createContext(domCtx);
  vm.runInContext(PAE_SHELL_TEXT, domCtx);
  vm.runInContext(getClientJsAsset('domains').code, domCtx);
  const domApp = vm.runInContext('domainsApp()', domCtx);
  assert.equal(domApp.safeColor('invalid'), '#64748b');
  assert.equal(domApp.darkMode, undefined, 'C-09.3: domains must expose single isDark boolean');
  assert.equal(domApp.selectedDomain, undefined, 'C-09.4: duplicate selectedDomain must be removed');
  assert.equal(domApp.activeFolderId, undefined, 'C-09.4: duplicate activeFolderId must be removed');
  assert.equal(domApp.crossoverData, undefined, 'C-09.4: unused crossoverData must be removed');
  domApp.navigateDossierView('urls');
  assert.equal(domApp.dossierTab, 'hub');
  assert.equal(domApp.dossierHubMode, 'articles');
  domApp.navigateDossierView('monopoly');
  assert.equal(domApp.dossierTab, 'hub');
  assert.equal(domApp.dossierHubMode, 'keywords');
  const scopedDomApp = vm.runInContext("domainsApp('example.com', '12')", domCtx);
  scopedDomApp.selectedFolderId = '99';
  assert.equal(scopedDomApp.scopedFolderId, '12', 'C-09.4: scopedFolderId and selectedFolderId must stay separate');
  assert.ok(scopedDomApp.getPinInspectUrl('555000000001').includes('folder_id=12'));
  domApp.dossierData = {
    accounts: [
      { username: 'a1', role: 'primary_publisher', role_label: 'Official', sister_domains: [] },
      { username: 'a2', role: 'curator', role_label: 'Community', sister_domains: [] }
    ]
  };
  domApp.dossierSearch = 'primary_publisher';
  assert.deepEqual(Array.from(domApp.filteredDossierAccounts(), (a) => a.username), ['a1']);

  // 9. pin-details
  const pinDetStorage = new Map();
  const pinDetSession = new Map();
  const pinDetCtx = vm.createContext({
    URL,
    window: { location: { origin: 'http://localhost:3000', pathname: '/pin/123456789012345', search: '' } },
    document: { referrer: '' },
    localStorage: { getItem: (k) => pinDetStorage.get(k) ?? null, setItem: (k, v) => pinDetStorage.set(k, String(v)) },
    sessionStorage: {
      getItem: (k) => pinDetSession.get(k) ?? null,
      setItem: (k, v) => pinDetSession.set(k, String(v)),
      removeItem: (k) => pinDetSession.delete(k)
    },
    setTimeout: safeSetTimeout,
    clearTimeout,
    URLSearchParams
  });
  pinDetCtx.window.window = pinDetCtx.window;
  pinDetCtx.globalThis = pinDetCtx.window;
  vm.runInContext(PAE_SHELL_TEXT, pinDetCtx);
  new vm.Script(getClientJsAsset('pin-details').code).runInContext(pinDetCtx);
  const pinDetApp = pinDetCtx.pinDetailApp('123456789012345');
  assert.equal(pinDetApp.pinId, '123456789012345');
  assert.equal(pinDetApp.safeColor('invalid'), '#94a3b8');
  assert.equal(pinDetApp.isSidebarCollapsed, false);
  pinDetApp.toggleSidebar();
  assert.equal(pinDetApp.isSidebarCollapsed, true);
  assert.equal(pinDetStorage.get('pae_sidebar_collapsed'), 'true');
  pinDetCtx.document.referrer = 'http://localhost:3000/domains/example.com';
  pinDetApp._hydrateBreadcrumbContext();
  assert.equal(pinDetApp.originSource, 'domain');
  assert.equal(pinDetApp.originDomain, 'example.com');
  pinDetSession.set('pae_pin_breadcrumb_ctx', JSON.stringify({ workspaceId: 1, pinId: '123456789012345', source: 'folder', folderId: '42', folderName: 'Spring', ts: Date.now() }));
  pinDetApp._hydrateBreadcrumbContext();
  assert.equal(pinDetApp.originSource, 'folder');
  assert.equal(pinDetApp.originFolderId, '42');
  pinDetCtx.window.location = { origin: 'http://localhost:3000', pathname: '/pin/123456789012345', search: '?creator=%40alice&board=Decor' };
  pinDetApp._hydrateBreadcrumbContext();
  assert.equal(pinDetApp.originSource, 'creator');
  assert.equal(pinDetApp.originCreator, 'alice');
  assert.equal(pinDetApp.originBoard, 'Decor');

  // 10. watchlist
  const wlWin = { location: { origin: 'http://localhost:3000', pathname: '/watchlist', search: '' } };
  wlWin.window = wlWin;
  const wlCtx = { window: wlWin, globalThis: wlWin, document: { documentElement: { classList: { contains: () => false } } }, localStorage: { getItem: () => null }, setTimeout: safeSetTimeout, clearTimeout, URLSearchParams };
  vm.createContext(wlCtx);
  vm.runInContext(PAE_SHELL_TEXT, wlCtx);
  vm.runInContext(getClientJsAsset('watchlist').code, wlCtx);
  const wlApp = wlWin.watchlistApp();
  assert.equal(wlApp.safeColor('invalid'), '#64748b');
  assert.equal(wlApp.isFullSweep({ sweep_mode: 'full_sweep' }), true);
  assert.equal(wlApp.isFullSweep({ sweep_mode: 'metrics_only' }), false);
  assert.equal(wlApp.isFullSweep({ sweep_mode: 'metrics_full_catalog' }), false);
  assert.equal(wlApp.formatSignedGrowth(null), '—');
  assert.equal(wlApp.formatSignedGrowth(4200), '+4.2K');
  assert.equal(wlApp.catalogPins, undefined);

  // 11. settings (5-state cookieHealth + POST /api/workspaces/cookies/test + Option C1 defaults save)
  const cookieTestCalls = [];
  const savedSettingsBodies = [];
  let mockCookieGetPayload = {
    success: true,
    has_cookie: false,
    misconfigured: true,
    cookie_health: 'decrypt_failed',
    cookie_checked_at: '2026-12-01T09:00:00Z',
    cookie_last_error: 'SECRET_DECRYPT_FAILED',
    pool_size: 1, enabled_count: 1, healthy_count: 0, cooling_count: 0, expired_count: 0,
    cookies: [{ id: 1, label: 'Primary', is_enabled: true, cookie_health: 'decrypt_failed' }]
  };
  let mockCookieTestPayload = {
    success: true,
    workspace_id: 1,
    has_cookie: true,
    is_valid: true,
    cookie_health: 'valid',
    cookie_checked_at: '2026-12-01T12:00:00Z',
    cookie_last_error: null,
    pool_size: 1, enabled_count: 1, healthy_count: 1, cooling_count: 0, expired_count: 0,
    results: [{ id: 1, is_valid: true, cookie_health: 'valid' }]
  };
  const setWin = {
    apiFetch: async (url, opts) => {
      const u = String(url);
      const m = String(opts?.method || 'GET').toUpperCase();
      if (u === '/api/workspaces/settings' && m === 'PATCH') {
        savedSettingsBodies.push(JSON.parse(opts.body));
        return new Response(JSON.stringify({ success: true, workspace_id: 1, settings: JSON.parse(opts.body) }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u === '/api/workspaces/settings' && m === 'GET') {
        return new Response(JSON.stringify({
          success: true,
          workspace_id: 1,
          settings: { max_pin_age_days: 30, min_repin_count: 20 }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u === '/api/workspaces/cookies' && m === 'GET') {
        return new Response(JSON.stringify(mockCookieGetPayload), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u === '/api/workspaces/cookies/test' && m === 'POST') {
        cookieTestCalls.push({ url: u, method: m, body: opts?.body ? JSON.parse(opts.body) : null });
        mockCookieGetPayload = { ...mockCookieTestPayload, cookies: [{ id: 1, label: 'Primary', is_enabled: true, cookie_health: mockCookieTestPayload.cookie_health }] };
        return new Response(JSON.stringify(mockCookieTestPayload), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u === '/api/workspaces/storage' && m === 'GET') {
        return new Response(JSON.stringify({ success: true, workspace_id: 1, disk: { available: false, mount_path: null, alert_level: 'unknown' } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ success: true, settings: {}, workspaces: [{ id: 1, name: 'Default', is_default: true }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  };
  setWin.window = setWin;
  const setCtx = { window: setWin, globalThis: setWin, document: { documentElement: { classList: { contains: () => false } } }, localStorage: { getItem: () => null }, setTimeout: safeSetTimeout, clearTimeout };
  vm.createContext(setCtx);
  vm.runInContext(PAE_SHELL_TEXT, setCtx);
  vm.runInContext(getClientJsAsset('settings').code, setCtx);
  const setApp = setWin.settingsApp();
  setApp.$nextTick = () => {};

  assert.equal(setApp.hasCookie, undefined, 'Dead hasCookie state must be removed');
  await setApp.loadAll();
  assert.equal(setApp.cookieHealth, 'decrypt_failed');
  assert.equal(setApp.cookieLastError, 'SECRET_DECRYPT_FAILED');

  mockCookieGetPayload = {
    success: true,
    has_cookie: false,
    misconfigured: false,
    cookie_health: 'expired',
    cookie_checked_at: '2026-12-01T10:00:00Z',
    cookie_last_error: 'SESSION_EXPIRED',
    pool_size: 1, enabled_count: 1, healthy_count: 0, cooling_count: 0, expired_count: 1,
    cookies: [{ id: 1, label: 'Primary', is_enabled: true, cookie_health: 'expired' }]
  };
  await setApp.loadAll();
  assert.equal(setApp.cookieHealth, 'expired');
  assert.equal(setApp.cookieLastError, 'SESSION_EXPIRED');

  await setApp.testZoneACookie();
  assert.equal(cookieTestCalls.length, 1);
  assert.deepEqual(cookieTestCalls[0], { url: '/api/workspaces/cookies/test', method: 'POST', body: { test_all: true } });
  assert.equal(setApp.cookieHealth, 'valid');
  assert.equal(setApp.poolSummary.healthy_count, 1);
  assert.equal(setApp.isTestingCookie, false);

  mockCookieTestPayload = {
    success: true,
    workspace_id: 1,
    has_cookie: false,
    is_valid: false,
    cookie_health: 'expired',
    cookie_checked_at: '2026-12-01T12:05:00Z',
    cookie_last_error: 'SESSION_EXPIRED',
    pool_size: 1, enabled_count: 1, healthy_count: 0, cooling_count: 0, expired_count: 1,
    results: [{ id: 1, is_valid: false, cookie_health: 'expired' }]
  };
  await setApp.testZoneACookie();
  assert.equal(cookieTestCalls.length, 2);
  assert.equal(setApp.cookieHealth, 'expired');
  assert.equal(setApp.poolSummary.healthy_count, 0);
  assert.equal(typeof setApp.editRuleProfile, 'undefined', 'Retired /api/newborn/rules rule-profile controller methods must be pruned');

  setApp.form.max_pin_age_days = 21;
  await setApp.saveSettings();
  assert.equal(savedSettingsBodies.length, 1);
  assert.equal(savedSettingsBodies[0].max_pin_age_days, 21);
}
