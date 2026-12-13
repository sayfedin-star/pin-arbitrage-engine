/**
 * Pin Arbitrage Engine — Row Proxy Freezing, Singleton Delta Icon Observer & Safe Prefetcher
 * (`public/shell/pae-dom-runtime.js`)
 *
 * Standalone browser script concatenated into `/pae-shell.js` by `src/ui/shell-asset.mjs`.
 * Consolidates read-only row freezing (`freezeRows`), the single document-scoped O(delta)
 * Lucide MutationObserver, and the 120ms allowlisted same-origin SSR document prefetcher.
 */
(function initPaeDomRuntime(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  function getDoc(overrideDoc) {
    return overrideDoc || (win && win.document) || (typeof document !== 'undefined' ? document : null);
  }

  // --- 1. Row Proxy Freezing (stops Alpine deep Proxy wrapping on large read-only tables) ---
  function freezeShallow(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    if (Object.isFrozen(obj)) return obj;
    try { return Object.freeze(obj); } catch (_) { return obj; }
  }

  function freezeRows(rows) {
    if (!Array.isArray(rows)) return Object.freeze([]);
    var out = new Array(rows.length);
    for (var i = 0; i < rows.length; i++) {
      out[i] = freezeShallow(rows[i]);
    }
    try { return Object.freeze(out); } catch (_) { return out; }
  }

  // --- 2. Single O(delta) Lucide MutationObserver ---
  var isHydrating = false, scheduledHydration = false, observerAttached = false, needsFullIconScan = false;
  var pendingIconNodes = [];
  var MAX_SCOPED_ICONS = 128;
  var SKIP_SUBTREE_TAGS = {
    svg: 1, path: 1, circle: 1, line: 1, rect: 1, polyline: 1, polygon: 1,
    g: 1, defs: 1, br: 1, hr: 1, img: 1, input: 1, option: 1, style: 1
  };

  function isUnhydratedIconEl(el) {
    if (!el) return false;
    if (!(el.nodeType === 1 || (el.nodeType === undefined && typeof el.tagName === 'string'))) return false;
    if (String(el.tagName || '').toLowerCase() === 'svg') return false;
    if (typeof el.hasAttribute === 'function') return el.hasAttribute('data-lucide') && (typeof el.getAttribute !== 'function' || Boolean(el.getAttribute('data-lucide')));
    return typeof el.getAttribute === 'function' ? Boolean(el.getAttribute('data-lucide')) : false;
  }

  function enqueueIconNode(el) {
    if (needsFullIconScan || !el) return;
    if (pendingIconNodes.length >= MAX_SCOPED_ICONS) { needsFullIconScan = true; pendingIconNodes.length = 0; return; }
    pendingIconNodes.push(el);
  }

  function hydratePendingLucideIcons(forceFullScan) {
    scheduledHydration = false;
    var doFull = Boolean(forceFullScan) || needsFullIconScan;
    var queued = pendingIconNodes.length ? pendingIconNodes.slice() : [];
    pendingIconNodes.length = 0;
    needsFullIconScan = false;
    if (isHydrating || !win.lucide || typeof win.lucide.createIcons !== 'function') return 0;
    var doc = getDoc();
    if (!doc || typeof doc.querySelectorAll !== 'function') {
      isHydrating = true;
      try { win.lucide.createIcons(); } finally { isHydrating = false; }
      return 1;
    }
    var pending = doFull ? doc.querySelectorAll('[data-lucide]:not(svg)') : queued;
    if (!pending || pending.length === 0) return 0;
    var marked = [], seen = typeof Set === 'function' ? new Set() : null;
    isHydrating = true;
    try {
      for (var i = 0; i < pending.length; i++) {
        var el = pending[i];
        if (!el || el.isConnected === false || !isUnhydratedIconEl(el) || typeof el.getAttribute !== 'function' || typeof el.setAttribute !== 'function') continue;
        if (seen) { if (seen.has(el)) continue; seen.add(el); }
        var iconName = el.getAttribute('data-lucide');
        if (!iconName) continue;
        el.setAttribute('data-pae-lucide', iconName);
        marked.push(el);
      }
      if (marked.length === 0) return 0;
      if (win.lucide.icons) win.lucide.createIcons({ nameAttr: 'data-pae-lucide', icons: win.lucide.icons });
      else win.lucide.createIcons();
      for (var k = 0; k < marked.length; k++) if (marked[k] && typeof marked[k].removeAttribute === 'function') marked[k].removeAttribute('data-pae-lucide');
      if (doFull) {
        var leftovers = doc.querySelectorAll('[data-pae-lucide]');
        for (var j = 0; leftovers && j < leftovers.length; j++) if (leftovers[j] && typeof leftovers[j].removeAttribute === 'function') leftovers[j].removeAttribute('data-pae-lucide');
      }
      return marked.length;
    } finally { isHydrating = false; }
  }

  function scheduleLucideHydration(fullScan) {
    if (fullScan) needsFullIconScan = true;
    if (scheduledHydration) return;
    scheduledHydration = true;
    var run = function() { hydratePendingLucideIcons(false); };
    if (typeof win.requestAnimationFrame === 'function') win.requestAnimationFrame(run);
    else if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else if (typeof queueMicrotask === 'function') queueMicrotask(run);
    else Promise.resolve().then(run);
  }

  function refreshIcons(immediate) { if (immediate === true) return hydratePendingLucideIcons(true); scheduleLucideHydration(true); return 0; }
  function refreshLucideIcons(immediate) { return refreshIcons(immediate); }

  function hasPendingIconMutation(mutations) {
    if (!Array.isArray(mutations) || mutations.length === 0) return false;
    var found = false;
    for (var i = 0; i < mutations.length; i++) {
      var m = mutations[i];
      if (!m || m.type === 'characterData') continue;
      if (m.type === 'attributes') {
        if ((!m.attributeName || m.attributeName === 'data-lucide') && isUnhydratedIconEl(m.target)) { enqueueIconNode(m.target); found = true; }
        continue;
      }
      var added = m.addedNodes;
      for (var j = 0; added && j < added.length; j++) {
        var node = added[j];
        if (!node || (node.nodeType !== undefined && node.nodeType !== 1)) continue;
        var tag = String(node.tagName || '').toLowerCase();
        if (!tag || SKIP_SUBTREE_TAGS[tag] || tag === 'scr' + 'ipt') continue;
        if (isUnhydratedIconEl(node)) { enqueueIconNode(node); found = true; continue; }
        if (typeof node.childElementCount === 'number' && node.childElementCount === 0) continue;
        if (typeof node.querySelectorAll === 'function') {
          var hits = node.querySelectorAll('[data-lucide]:not(svg)');
          for (var h = 0; hits && h < hits.length; h++) { enqueueIconNode(hits[h]); found = true; }
        } else if (typeof node.querySelector === 'function') {
          var hit = node.querySelector('[data-lucide]:not(svg)');
          if (hit) { enqueueIconNode(hit); found = true; }
        }
      }
    }
    return found;
  }

  function installLucideMutationObserver() {
    var doc = getDoc();
    if (observerAttached || (doc && doc.__paeLucideObserverInstalled)) return;
    var ObserverCtor = typeof MutationObserver === 'function' ? MutationObserver : (win && typeof win.MutationObserver === 'function' ? win.MutationObserver : null);
    if (!ObserverCtor || !doc || typeof doc.querySelectorAll !== 'function') return;
    function attachToBody() {
      if (observerAttached || doc.__paeLucideObserverInstalled || !doc.body) return;
      observerAttached = true;
      doc.__paeLucideObserverInstalled = true;
      var observer = new ObserverCtor(function(mutations) { if (!isHydrating && hasPendingIconMutation(mutations)) scheduleLucideHydration(false); });
      observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-lucide'] });
      scheduleLucideHydration(true);
    }
    if (doc.body) attachToBody();
    else if (typeof doc.addEventListener === 'function') doc.addEventListener('DOMContentLoaded', attachToBody, { once: true });
    if (typeof doc.addEventListener === 'function') doc.addEventListener('alpine:initialized', function() { scheduleLucideHydration(true); }, { once: true });
    if (typeof win.addEventListener === 'function') win.addEventListener('load', function() { scheduleLucideHydration(true); }, { once: true });
  }

  function scheduleIconRefresh(ctx) {
    if (observerAttached && !needsFullIconScan && pendingIconNodes.length === 0) return;
    var trigger = function() { scheduleLucideHydration(!observerAttached); };
    if (ctx && typeof ctx.$nextTick === 'function') ctx.$nextTick(trigger);
    else trigger();
  }

  // --- 3. Safe 120ms Hover/Focus Canonical SSR Document Prefetcher ---
  var PREFETCH_INTENT_MS = 120;
  var PREFETCH_TTL_MS = 60000;
  var PREFETCH_MAX_ENTRIES = 32;
  var PREFETCH_INFLIGHT_TIMEOUT_MS = 8000;
  var CANONICAL_PREFETCH_PATH_RE = /^\/(?:$|radar$|discover(?:\/[^/?#]+)*$|watchlist$|settings$|creators(?:\/[^/?#]+)*$|pin\/[^/?#]+$|campaigns(?:\/[^/?#]+)*$|domains(?:\/[^/?#]+)*$|keywords(?:\/[^/?#]+)*$)/;
  var RETIRED_CAMPAIGN_INBOX_RE = /^\/campaigns\/[^/?#]+\/inbox(?:\/|$)/i;
  var FORCE_REFRESH_PARAM_RE = /(?:^|[?&])(?:refresh=true|force=true|force_refresh=true|bypass_cache=1|preview=true|live=true|_ts=|_t=)/i;

  var pendingPrefetchTimer = null;
  var pendingPrefetchAnchor = null;
  var inFlightPrefetchCount = 0;
  var inFlightReleaseTimer = null;
  var prefetchDedupMap = {};
  var prefetchDedupOrder = [];

  function isPrefetchEnvironmentAllowed(docOverride) {
    var doc = getDoc(docOverride);
    if (!doc || !doc.head || typeof doc.createElement !== 'function' || typeof doc.addEventListener !== 'function') return false;
    if (!win.location || !win.location.origin || !win.location.href || typeof URL !== 'function') return false;
    if (doc.hidden === true || doc.visibilityState === 'hidden') return false;
    var nav = win.navigator;
    var conn = nav && (nav.connection || nav.mozConnection || nav.webkitConnection);
    if (conn && (conn.saveData === true || conn.effectiveType === '2g' || conn.effectiveType === 'slow-2g')) return false;
    return true;
  }

  function normalizePrefetchPathname(pathname) {
    var p = String(pathname || '/');
    return (p.length > 1 && p.charAt(p.length - 1) === '/') ? p.slice(0, -1) : p;
  }

  function resolvePrefetchableUrl(rawHref) {
    if (typeof rawHref !== 'string') return '';
    var trimmed = rawHref.trim();
    if (!trimmed || trimmed.charAt(0) === '#' || trimmed.indexOf('//') === 0) return '';
    if (/^(?:javascript|mailto|tel|data|blob):/i.test(trimmed)) return '';
    if (!win.location || !win.location.origin || !win.location.href || typeof URL !== 'function') return '';
    var parsed;
    try { parsed = new URL(trimmed, win.location.href); } catch (_) { return ''; }
    if (parsed.origin !== win.location.origin) return '';
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    var normPath = normalizePrefetchPathname(parsed.pathname);
    if (
      normPath.indexOf('/api/') === 0 || normPath === '/api' ||
      normPath === '/login' || normPath === '/logout' ||
      normPath.indexOf('/assets/') === 0 || normPath.indexOf('/vendor/') === 0 ||
      normPath === '/pae-shell.js' ||
      normPath === '/pulse' || normPath.indexOf('/pulse/') === 0 ||
      normPath === '/pins' || normPath.indexOf('/pins/') === 0 ||
      RETIRED_CAMPAIGN_INBOX_RE.test(normPath)
    ) {
      return '';
    }
    if (!CANONICAL_PREFETCH_PATH_RE.test(normPath)) return '';
    var search = parsed.search || '';
    if (search && FORCE_REFRESH_PARAM_RE.test(search)) return '';
    var curPath = normalizePrefetchPathname(win.location.pathname || '/');
    var curSearch = win.location.search || '';
    if (normPath === curPath && search === curSearch) return '';
    return normPath + search;
  }

  function resolveAnchorPrefetchUrl(anchor) {
    if (!anchor || typeof anchor.getAttribute !== 'function') return '';
    if (typeof anchor.hasAttribute === 'function' && anchor.hasAttribute('download')) return '';
    var target = String(anchor.getAttribute('target') || '').trim().toLowerCase();
    if (target && target !== '_self') return '';
    if (anchor.dataset && anchor.dataset.noPrefetch !== undefined) return '';
    var rel = String(anchor.getAttribute('rel') || '').toLowerCase();
    if (rel.indexOf('external') !== -1) return '';
    return resolvePrefetchableUrl(anchor.getAttribute('href') || '');
  }

  function findAnchorFromTarget(target) {
    if (!target || typeof target !== 'object') return null;
    if (typeof target.closest === 'function') return target.closest('a[href]');
    var cur = target;
    while (cur && cur.nodeType === 1) {
      if (String(cur.tagName || '').toLowerCase() === 'a' && typeof cur.getAttribute === 'function' && cur.getAttribute('href')) {
        return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }

  function cancelPendingPrefetch() {
    if (pendingPrefetchTimer !== null) {
      clearTimeout(pendingPrefetchTimer);
      pendingPrefetchTimer = null;
    }
    pendingPrefetchAnchor = null;
  }

  function releaseInFlightSlot() {
    if (inFlightReleaseTimer !== null) {
      clearTimeout(inFlightReleaseTimer);
      inFlightReleaseTimer = null;
    }
    inFlightPrefetchCount = 0;
  }

  function pruneAndCheckPrefetchDedup(key, now) {
    var existing = prefetchDedupMap[key];
    if (existing && (now - existing) < PREFETCH_TTL_MS) return true;
    if (existing) delete prefetchDedupMap[key];
    while (prefetchDedupOrder.length >= PREFETCH_MAX_ENTRIES) {
      var oldest = prefetchDedupOrder.shift();
      if (oldest) delete prefetchDedupMap[oldest];
    }
    return false;
  }

  function triggerDocumentPrefetch(targetPath) {
    if (!targetPath || inFlightPrefetchCount >= 1 || !isPrefetchEnvironmentAllowed()) return false;
    var wid = Number(win.__PAE_ACTIVE_WORKSPACE_ID__ || 1);
    var dedupKey = 'ws:' + wid + ':' + targetPath;
    var now = Date.now();
    if (pruneAndCheckPrefetchDedup(dedupKey, now)) return false;

    var doc = getDoc();
    if (!doc || !doc.head) return false;
    var link = doc.createElement('link');
    link.rel = 'prefetch';
    if (typeof link.setAttribute === 'function') {
      link.setAttribute('as', 'document');
      link.setAttribute('data-pae-prefetch', '1');
    }
    link.as = 'document';
    link.href = targetPath;

    inFlightPrefetchCount = 1;
    prefetchDedupMap[dedupKey] = now;
    prefetchDedupOrder.push(dedupKey);

    var done = function() {
      releaseInFlightSlot();
    };
    if (typeof link.addEventListener === 'function') {
      link.addEventListener('load', done, { once: true });
      link.addEventListener('error', done, { once: true });
    }
    inFlightReleaseTimer = setTimeout(done, PREFETCH_INFLIGHT_TIMEOUT_MS);
    doc.head.appendChild(link);
    return true;
  }

  function clearPrefetchState() {
    cancelPendingPrefetch();
    releaseInFlightSlot();
    prefetchDedupMap = {};
    prefetchDedupOrder.length = 0;
    var doc = getDoc();
    if (doc && typeof doc.querySelectorAll === 'function') {
      var links = doc.querySelectorAll('link[data-pae-prefetch]');
      for (var i = 0; links && i < links.length; i++) {
        if (links[i] && links[i].parentNode && typeof links[i].parentNode.removeChild === 'function') {
          links[i].parentNode.removeChild(links[i]);
        }
      }
    }
  }

  function installDocumentPrefetcher() {
    var doc = getDoc();
    if (!doc || doc.__paePrefetchInstalled || !isPrefetchEnvironmentAllowed(doc)) return;
    doc.__paePrefetchInstalled = true;

    function onIntentStart(ev) {
      if (!isPrefetchEnvironmentAllowed(doc)) return;
      var anchor = findAnchorFromTarget(ev && ev.target);
      if (!anchor) return;
      if (anchor === pendingPrefetchAnchor) return;
      var targetPath = resolveAnchorPrefetchUrl(anchor);
      if (!targetPath) return;
      cancelPendingPrefetch();
      pendingPrefetchAnchor = anchor;
      pendingPrefetchTimer = setTimeout(function() {
        pendingPrefetchTimer = null;
        pendingPrefetchAnchor = null;
        triggerDocumentPrefetch(targetPath);
      }, PREFETCH_INTENT_MS);
    }

    function onPointerOut(ev) {
      if (!pendingPrefetchAnchor) return;
      var rel = ev && ev.relatedTarget;
      if (rel && typeof pendingPrefetchAnchor.contains === 'function' && pendingPrefetchAnchor.contains(rel)) {
        return;
      }
      cancelPendingPrefetch();
    }

    doc.addEventListener('pointerover', onIntentStart, { passive: true });
    doc.addEventListener('focusin', onIntentStart, { passive: true });
    doc.addEventListener('pointerout', onPointerOut, { passive: true });
    doc.addEventListener('focusout', cancelPendingPrefetch, { passive: true });
    doc.addEventListener('click', cancelPendingPrefetch, { passive: true });
    doc.addEventListener('visibilitychange', function() {
      if (doc.hidden === true || doc.visibilityState === 'hidden') cancelPendingPrefetch();
    }, { passive: true });
    if (typeof win.addEventListener === 'function') {
      win.addEventListener('blur', cancelPendingPrefetch, { passive: true });
      win.addEventListener('pagehide', function() {
        cancelPendingPrefetch();
        releaseInFlightSlot();
      }, { passive: true });
    }
  }

  var domRuntimeExports = {
    freezeShallow: freezeShallow,
    freezeRows: freezeRows,
    refreshIcons: refreshIcons,
    refreshLucideIcons: refreshLucideIcons,
    scheduleIconRefresh: scheduleIconRefresh,
    clearPrefetchState: clearPrefetchState,
    isPrefetchableHref: resolvePrefetchableUrl
  };

  win.PAE = Object.assign({}, win.PAE || {}, domRuntimeExports);

  installLucideMutationObserver();
  installDocumentPrefetcher();
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
