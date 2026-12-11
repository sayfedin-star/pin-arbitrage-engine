/**
 * Pin Arbitrage Engine — Shared Studio Alpine Base Mixin, Safe Lucide Observer & Visual Feed Mixin
 * (`public/shell/pae-studio-base.js`)
 *
 * Standalone browser script concatenated into `/pae-shell.js` by `src/ui/shell-asset.mjs` (< 450 LOC).
 * Pure browser JS (`0` Node imports) enforcing DESIGN.md §6 and Safeguard 1 O(delta) Lucide hydration.
 */
(function initPaeStudioBase(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  var isHydrating = false, scheduledHydration = false, observerAttached = false, needsFullIconScan = false;
  var pendingIconNodes = [];
  var MAX_SCOPED_ICONS = 128;
  var SKIP_SUBTREE_TAGS = { svg: 1, path: 1, circle: 1, line: 1, rect: 1, polyline: 1, polygon: 1, g: 1, defs: 1, br: 1, hr: 1, img: 1, input: 1, option: 1, script: 1, style: 1 };

  function getDoc(overrideDoc) { return overrideDoc || (win && win.document) || (typeof document !== 'undefined' ? document : null); }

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
        if (!tag || SKIP_SUBTREE_TAGS[tag]) continue;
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
    if (observerAttached) return;
    var ObserverCtor = typeof MutationObserver === 'function' ? MutationObserver : (win && typeof win.MutationObserver === 'function' ? win.MutationObserver : null);
    var doc = getDoc();
    if (!ObserverCtor || !doc || typeof doc.querySelectorAll !== 'function') return;
    function attachToBody() {
      if (observerAttached || !doc.body) return;
      observerAttached = true;
      var observer = new ObserverCtor(function(mutations) { if (!isHydrating && hasPendingIconMutation(mutations)) scheduleLucideHydration(false); });
      observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-lucide'] });
      scheduleLucideHydration(true);
    }
    if (doc.body) attachToBody();
    else if (typeof doc.addEventListener === 'function') doc.addEventListener('DOMContentLoaded', attachToBody, { once: true });
    if (typeof doc.addEventListener === 'function') doc.addEventListener('alpine:initialized', function() { scheduleLucideHydration(true); }, { once: true });
    if (typeof win.addEventListener === 'function') win.addEventListener('load', function() { scheduleLucideHydration(true); }, { once: true });
  }

  function scheduleStudioIconRefresh(ctx) {
    if (observerAttached && !needsFullIconScan && pendingIconNodes.length === 0) return;
    var trigger = function() { scheduleLucideHydration(!observerAttached); };
    if (ctx && typeof ctx.$nextTick === 'function') ctx.$nextTick(trigger);
    else trigger();
  }

  function isHttpUrl(url) {
    return typeof url === 'string' && /^https?:\/\//i.test(url);
  }

  function triggerDownloadAnchor(doc, href, downloadName) {
    var link = doc.createElement('a');
    link.href = href;
    if (downloadName) link.download = downloadName;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    doc.body.appendChild(link);
    if (typeof link.click === 'function') link.click();
    if (typeof doc.body.removeChild === 'function') doc.body.removeChild(link);
  }

  function downloadHdAsset(pinOrUrl, pinIdOrOpts, maybeOpts) {
    var opts = {};
    var rawUrl = '';
    var pinId = '';
    if (pinOrUrl && typeof pinOrUrl === 'object') {
      rawUrl = pinOrUrl.image_hd_url || pinOrUrl.image_large_url || pinOrUrl.image_url || pinOrUrl.url || '';
      pinId = pinOrUrl.pin_id || pinOrUrl.id || '';
      opts = (pinIdOrOpts && typeof pinIdOrOpts === 'object') ? pinIdOrOpts : (maybeOpts || {});
    } else {
      rawUrl = typeof pinOrUrl === 'string' ? pinOrUrl : '';
      if (pinIdOrOpts && typeof pinIdOrOpts === 'object') { opts = pinIdOrOpts; pinId = opts.pinId || ''; }
      else { pinId = pinIdOrOpts || ''; opts = (maybeOpts && typeof maybeOpts === 'object') ? maybeOpts : {}; }
    }
    if (opts.pinId) pinId = opts.pinId;

    var notifyErr = function(msg) {
      if (opts.notifyOnError && win.PAE && typeof win.PAE.toast === 'function') win.PAE.toast(msg, 'error');
    };
    if (!rawUrl) { notifyErr('No image asset URL available for this pin.'); return false; }

    var pae = win.PAE || {};
    var safeUrlFn = typeof pae.safeUrl === 'function' ? pae.safeUrl : function() { return '#'; };
    var resolveLossless = typeof pae.resolveLosslessImageUrl === 'function' ? pae.resolveLosslessImageUrl : function() { return ''; };
    var resolveHd = typeof pae.resolveHdImageUrl === 'function' ? pae.resolveHdImageUrl : function() { return ''; };
    var safeOriginal = safeUrlFn(resolveLossless(rawUrl));
    var safeHd = safeUrlFn(resolveHd(rawUrl));
    var targetUrl = isHttpUrl(safeOriginal) ? safeOriginal : (isHttpUrl(safeHd) ? safeHd : '');
    if (!targetUrl) { notifyErr('Asset URL is invalid or unsafe to download.'); return false; }

    var doc = getDoc(opts.doc);
    if (!doc || !doc.body || typeof doc.createElement !== 'function') return false;
    try {
      triggerDownloadAnchor(doc, targetUrl, 'pin_' + (pinId || 'hd') + '_asset.jpg');
      return true;
    } catch (_) {
      if (isHttpUrl(safeHd)) { triggerDownloadAnchor(doc, safeHd, ''); return true; }
      notifyErr('Could not trigger HD asset download.');
      return false;
    }
  }

  function decodeEntityText(val) {
    if (val === null || val === undefined) return '';
    return (win.PAE && typeof win.PAE.decodeHtmlEntities === 'function') ? win.PAE.decodeHtmlEntities(String(val)) : String(val);
  }

  function makeRequestGate() {
    if (win.PAE && typeof win.PAE.createRequestGate === 'function') return win.PAE.createRequestGate();
    var seq = 0;
    var activeController = null;
    return {
      next: function() {
        var mySeq = ++seq;
        if (activeController && typeof activeController.abort === 'function') { try { activeController.abort(); } catch (_) {} }
        activeController = typeof AbortController !== 'undefined' ? new AbortController() : null;
        var sig = activeController ? activeController.signal : undefined;
        return {
          seq: mySeq,
          signal: sig,
          isCurrent: function() { return mySeq === seq && !(sig && sig.aborted); },
          abort: function() { if (mySeq === seq && activeController && typeof activeController.abort === 'function') { try { activeController.abort(); } catch (_) {} } }
        };
      },
      abort: function() {
        seq += 1;
        if (activeController && typeof activeController.abort === 'function') { try { activeController.abort(); } catch (_) {} }
        activeController = null;
      },
      currentSeq: function() { return seq; }
    };
  }

  function paeCall(key, fallback) {
    return function() {
      return (win.PAE && typeof win.PAE[key] === 'function') ? win.PAE[key].apply(win.PAE, arguments) : fallback;
    };
  }

  function createStudioBaseMethods(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var defaultColorFallback = typeof opts.defaultColorFallback === 'string' && opts.defaultColorFallback.trim() ? opts.defaultColorFallback.trim() : '#cbd5e1';
    var onToggleSidebar = typeof opts.onToggleSidebar === 'function' ? opts.onToggleSidebar : null;
    var onToggleTheme = typeof opts.onToggleTheme === 'function' ? opts.onToggleTheme : null;
    var defaultToastType = typeof opts.defaultToastType === 'string' && opts.defaultToastType ? opts.defaultToastType : 'info';
    var toastMethodName = typeof opts.toastMethodName === 'string' && opts.toastMethodName ? opts.toastMethodName : 'showToast';
    var confirmMethodName = typeof opts.confirmMethodName === 'string' && opts.confirmMethodName ? opts.confirmMethodName : 'confirmAction';
    var refreshIconsMethodName = typeof opts.refreshIconsMethodName === 'string' && opts.refreshIconsMethodName ? opts.refreshIconsMethodName : '_refreshIcons';
    var decodeMethodNames = Array.isArray(opts.decodeMethodNames) && opts.decodeMethodNames.length > 0 ? opts.decodeMethodNames : ['decodeText'];
    var toastFn = function(msg, type) {
      if (win.PAE && typeof win.PAE.toast === 'function') win.PAE.toast(String(msg || ''), type || defaultToastType);
    };

    var methods = {
      toggleTheme: function() {
        var nextDark = (win.PAE && typeof win.PAE.toggleTheme === 'function') ? Boolean(win.PAE.toggleTheme()) : !this.isDark;
        this.isDark = nextDark;
        if (onToggleTheme) onToggleTheme.call(this, nextDark);
      },
      toggleSidebar: function() {
        var nextCollapsed = (win.PAE && typeof win.PAE.toggleSidebar === 'function') ? Boolean(win.PAE.toggleSidebar()) : !this.isSidebarCollapsed;
        this.isSidebarCollapsed = nextCollapsed;
        if (onToggleSidebar) onToggleSidebar.call(this, nextCollapsed);
      },
      safeColor: function(color, fallback) {
        var fb = fallback === undefined ? defaultColorFallback : fallback;
        return (win.PAE && typeof win.PAE.safeColor === 'function') ? win.PAE.safeColor(color, fb) : fb;
      },
      safeUrl: paeCall('safeUrl', '#'),
      safeImg: paeCall('safeImageUrl', ''),
      safeDecodeUri: paeCall('safeDecodeUri', ''),
      keywordHref: paeCall('keywordHref', '/keywords'),
      sanitizeCsvCell: paeCall('sanitizeCsvCell', '""'),
      formatNumber: paeCall('formatNumber', '—'),
      fmtNum: function(val, fmtOpts) {
        return (win.PAE && typeof win.PAE.formatCeilingMetric === 'function') ? win.PAE.formatCeilingMetric(val, fmtOpts || { compact: true }) : '—';
      },
      formatCompactNum: function(val, decimals) {
        if (win.PAE && typeof win.PAE.formatCompactNum === 'function') return win.PAE.formatCompactNum(val, decimals);
        return (win.PAE && typeof win.PAE.formatNumber === 'function') ? win.PAE.formatNumber(val, { compact: true, decimals: decimals }) : '—';
      },
      formatCeilingMetric: paeCall('formatCeilingMetric', '—'),
      formatSignedDelta: paeCall('formatSignedDelta', '—'),
      formatUniversalAge: paeCall('formatUniversalAge', '—'),
      formatAge: paeCall('formatAge', '—'),
      formatVelocity: paeCall('formatVelocity', '—'),
      formatDate: paeCall('formatDate', '—'),
      formatPinMethod: paeCall('formatPinMethod', 'Standard'),
      getPinMethodBadgeClass: paeCall('getPinMethodBadgeClass', ''),
      resolvePinImageUrl: paeCall('resolvePinImageUrl', ''),
      resolveHdImageUrl: paeCall('resolveHdImageUrl', ''),
      resolveLosslessImageUrl: paeCall('resolveLosslessImageUrl', ''),
      handlePinImgError: function(img) { if (win.PAE && typeof win.PAE.handlePinImgError === 'function') win.PAE.handlePinImgError(img); },
      downloadHdAsset: downloadHdAsset,
      createRequestGate: makeRequestGate,
      toast: toastFn,
      decodeText: decodeEntityText
    };

    methods[toastMethodName] = toastFn;
    methods[confirmMethodName] = async function(messageOrOpts, extraOpts) {
      return (win.PAE && typeof win.PAE.confirm === 'function') ? Boolean(await win.PAE.confirm(messageOrOpts, extraOpts)) : false;
    };
    methods[refreshIconsMethodName] = function() { scheduleStudioIconRefresh(this); };
    for (var i = 0; i < decodeMethodNames.length; i++) {
      if (typeof decodeMethodNames[i] === 'string' && decodeMethodNames[i]) methods[decodeMethodNames[i]] = decodeEntityText;
    }
    return methods;
  }

  function normalizeSlugSegment(str) {
    return str ? String(str).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') : '';
  }

  function createVisualFeedMixin(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var toastMethodName = typeof opts.toastMethodName === 'string' && opts.toastMethodName ? opts.toastMethodName : 'showToast';
    var feedGate = makeRequestGate();

    function notifyErr(ctx, msg) {
      if (typeof opts.onError === 'function') { opts.onError.call(ctx, msg); return; }
      if (ctx && typeof ctx[toastMethodName] === 'function') ctx[toastMethodName](msg, 'error');
      else if (ctx && typeof ctx.toast === 'function') ctx.toast(msg, 'error');
      else if (win.PAE && typeof win.PAE.toast === 'function') win.PAE.toast(msg, 'error');
    }

    function getFetcher() {
      if (win.PAE && typeof win.PAE.safeApiFetch === 'function') return win.PAE.safeApiFetch;
      if (typeof win.safeApiFetch === 'function') return win.safeApiFetch;
      if (typeof win.apiFetch === 'function') return win.apiFetch;
      return typeof fetch === 'function' ? fetch : null;
    }

    async function readJsonData(res) {
      if (!res) return {};
      if (res.data && typeof res.data === 'object') return res.data;
      if (typeof res.json === 'function') { try { return await res.json(); } catch (_) { return {}; } }
      return {};
    }

    async function fetchVisualFeed(ctx, url, fallbackErrorMsg, isBoard) {
      var req = feedGate.next();
      ctx.visualFeedError = '';
      ctx.visualFeedPins = [];
      ctx.isVisualFeedLoading = true;
      ctx.isVisualFeedModalOpen = true;
      scheduleStudioIconRefresh(ctx);
      try {
        var apiFetch = getFetcher();
        if (!apiFetch) throw new Error('Fetch API unavailable.');
        var res = await apiFetch(url, req.signal ? { signal: req.signal } : {});
        if (!req.isCurrent()) return;
        var data = await readJsonData(res);
        if (!req.isCurrent()) return;
        if (res.ok && data && data.success !== false) {
          var seenPinIds = new Set();
          ctx.visualFeedPins = (Array.isArray(data.pins) ? data.pins : []).filter(function(p) {
            var pid = String((p && (p.id || p.pin_id)) || '').trim();
            if (!pid) return true;
            if (seenPinIds.has(pid)) return false;
            seenPinIds.add(pid);
            return true;
          });
          if (data.user) ctx.visualFeedUser = data.user;
          if (isBoard && data.board && data.board.name) ctx.boardFeedModalTitle = decodeEntityText(data.board.name);
          ctx.visualFeedError = '';
        } else {
          var errMsg = (data && (data.message || data.error)) || fallbackErrorMsg;
          ctx.visualFeedError = errMsg;
          notifyErr(ctx, errMsg);
        }
      } catch (err) {
        if ((req.signal && req.signal.aborted) || (err && (err.name === 'AbortError' || err.code === 20)) || !req.isCurrent()) return;
        var netMsg = fallbackErrorMsg.replace(/\.$/, '') + ': ' + ((err && err.message) || 'Network error');
        ctx.visualFeedError = netMsg;
        notifyErr(ctx, netMsg);
      } finally {
        if (req.isCurrent()) { ctx.isVisualFeedLoading = false; scheduleStudioIconRefresh(ctx); }
      }
    }

    return {
      isVisualFeedModalOpen: false,
      isVisualFeedLoading: false,
      visualFeedError: '',
      visualFeedUsername: '',
      visualFeedUser: null,
      visualFeedPins: [],
      boardFeedModalTitle: '',

      openCreatorVisualFeed: async function(username, displayName) {
        var cleanUser = String(username || '').replace(/^@+/, '').trim();
        if (!cleanUser) return;
        this.boardFeedModalTitle = '';
        this.visualFeedUsername = cleanUser;
        this.visualFeedUser = { username: cleanUser, full_name: displayName ? decodeEntityText(displayName) : ('@' + cleanUser) };
        await fetchVisualFeed(this, '/api/creators/' + encodeURIComponent(cleanUser) + '/latest-pins', 'Could not load visual feed.', false);
      },

      openBoardVisualFeed: async function(usernameOrBoard, boardId, boardTitle) {
        var isObj = Boolean(usernameOrBoard && typeof usernameOrBoard === 'object');
        var creatorObj = isObj ? (this.activeBoardCreator || this.activeCreator || null) : null;
        var cleanUser = String(isObj ? (usernameOrBoard.username || (creatorObj && creatorObj.username) || '') : (usernameOrBoard || '')).replace(/^@+/, '').trim();
        var cleanBoardId = String(isObj ? (usernameOrBoard.board_id || usernameOrBoard.id || '') : (boardId || '')).trim();
        var title = isObj ? (usernameOrBoard.name || usernameOrBoard.title || this.activeBoardName || 'Board') : (boardTitle || 'Board');
        if (!cleanUser || !cleanBoardId) return;
        var slug = (isObj && usernameOrBoard.slug) ? usernameOrBoard.slug : normalizeSlugSegment(title);
        this.visualFeedUsername = cleanUser;
        this.visualFeedUser = {
          username: cleanUser,
          full_name: (creatorObj && creatorObj.display_name) ? decodeEntityText(creatorObj.display_name) : ('@' + cleanUser),
          image_medium_url: (creatorObj && creatorObj.avatar_url) || ''
        };
        this.boardFeedModalTitle = decodeEntityText(title);
        var url = '/api/creators/' + encodeURIComponent(cleanUser) + '/boards/' + encodeURIComponent(cleanBoardId) + '/latest-pins' + (slug ? ('?slug=' + encodeURIComponent(slug)) : '');
        await fetchVisualFeed(this, url, 'Could not load board visual feed.', true);
      },

      closeVisualFeedModal: function() {
        feedGate.abort();
        this.isVisualFeedModalOpen = false;
        this.isVisualFeedLoading = false;
        this.visualFeedError = '';
      }
    };
  }

  win.PAE = Object.assign({}, win.PAE || {}, {
    createStudioBaseMethods: createStudioBaseMethods,
    createVisualFeedMixin: createVisualFeedMixin,
    downloadHdAsset: downloadHdAsset,
    refreshIcons: refreshIcons,
    refreshLucideIcons: refreshLucideIcons
  });

  installLucideMutationObserver();
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
