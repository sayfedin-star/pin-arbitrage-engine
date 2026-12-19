/**
 * Pin Arbitrage Engine — SSR Bootstrap Store & Shell Core Marker
 * (`public/pae-shell.js`)
 *
 * Concatenated with `public/shell/*.js` by `src/ui/shell-asset.mjs` to serve `/pae-shell.js`.
 * Transport, retries, CSRF, and workspace-epoch cancellation live in `public/shell/pae-request.js`.
 *
 * Security invariant: Browser JS NEVER reads or injects API keys from localStorage;
 * authentication is enforced via HttpOnly session cookie (pae_session) + CSRF meta token.
 */
(function initPaeShell(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  var BOOTSTRAP_WINDOW_MS = 5000;
  var BOOTSTRAP_LOADED_AT = Date.now();
  var bootstrapInvalidatedAll = false;
  var invalidatedBootstrapSlices = {};

  function cloneBootstrapPayload(val) {
    if (val === null || val === undefined || typeof val !== 'object') return val;
    try { return JSON.parse(JSON.stringify(val)); }
    catch (_) { return Array.isArray(val) ? val.slice() : Object.assign({}, val); }
  }

  function getBootstrapSlice(sliceName) {
    var key = String(sliceName || '').trim();
    if (!key || bootstrapInvalidatedAll || invalidatedBootstrapSlices[key]) return null;
    if (Date.now() - BOOTSTRAP_LOADED_AT > BOOTSTRAP_WINDOW_MS) return null;
    var boot = win.__PAE_SSR_BOOTSTRAP__;
    if (!boot || typeof boot !== 'object' || boot.v !== 1 || !boot.slices || typeof boot.slices !== 'object') return null;
    var bootWid = Number(boot.workspace_id || 0);
    var activeWid = Number(win.__PAE_ACTIVE_WORKSPACE_ID__ || 0);
    if (!bootWid || (activeWid && bootWid !== activeWid)) return null;
    if (!Object.prototype.hasOwnProperty.call(boot.slices, key)) return null;
    var rawSlice = boot.slices[key];
    return (rawSlice === null || rawSlice === undefined) ? null : cloneBootstrapPayload(rawSlice);
  }

  function invalidateBootstrap(sliceName) {
    var key = typeof sliceName === 'string' ? sliceName.trim() : '';
    if (key) {
      invalidatedBootstrapSlices[key] = true;
      var boot = win.__PAE_SSR_BOOTSTRAP__;
      if (boot && boot.slices && Object.prototype.hasOwnProperty.call(boot.slices, key)) {
        try { delete boot.slices[key]; } catch (_) {}
      }
      return;
    }
    bootstrapInvalidatedAll = true;
    invalidatedBootstrapSlices = {};
    win.__PAE_SSR_BOOTSTRAP__ = null;
  }

  win.PAE = Object.assign({}, win.PAE || {}, {
    getBootstrapSlice: getBootstrapSlice,
    invalidateBootstrap: invalidateBootstrap
  });
  win.__paeShellInstalled = true;

  if (typeof document !== 'undefined' && document.body && typeof document.body.hasAttribute === 'function' && document.body.hasAttribute('x-cloak') && typeof document.body.removeAttribute === 'function') {
    setTimeout(function() { if (document.body && document.body.hasAttribute('x-cloak')) document.body.removeAttribute('x-cloak'); }, 1200);
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
