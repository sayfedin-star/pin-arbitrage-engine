/**
 * Pin Arbitrage Engine — Shared Studio Alpine Base Mixin & Asset Actions
 * (`public/shell/pae-studio-base.js`)
 *
 * Standalone browser script concatenated into `/pae-shell.js` by `src/ui/shell-asset.mjs`.
 * Pure browser JS (`0` Node imports) enforcing DESIGN.md §6 (`pa_theme` & `.dark` only).
 */
(function initPaeStudioBase(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  function refreshLucideIcons() {
    if (win.PAE && typeof win.PAE.refreshIcons === 'function') {
      win.PAE.refreshIcons();
      return;
    }
    if (win.lucide && typeof win.lucide.createIcons === 'function') {
      win.lucide.createIcons();
    }
  }

  function scheduleStudioIconRefresh(ctx) {
    if (ctx && typeof ctx.$nextTick === 'function') {
      ctx.$nextTick(refreshLucideIcons);
    }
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
      if (pinIdOrOpts && typeof pinIdOrOpts === 'object') {
        opts = pinIdOrOpts;
        pinId = opts.pinId || '';
      } else {
        pinId = pinIdOrOpts || '';
        opts = (maybeOpts && typeof maybeOpts === 'object') ? maybeOpts : {};
      }
    }
    if (opts.pinId) pinId = opts.pinId;

    var notifyOnError = Boolean(opts.notifyOnError);
    function notifyError(msg) {
      if (notifyOnError && win.PAE && typeof win.PAE.toast === 'function') {
        win.PAE.toast(msg, 'error');
      }
    }

    if (!rawUrl) {
      notifyError('No image asset URL available for this pin.');
      return false;
    }

    var pae = win.PAE || {};
    var safeUrlFn = typeof pae.safeUrl === 'function' ? pae.safeUrl : function() { return '#'; };
    var resolveLossless = typeof pae.resolveLosslessImageUrl === 'function' ? pae.resolveLosslessImageUrl : function() { return ''; };
    var resolveHd = typeof pae.resolveHdImageUrl === 'function' ? pae.resolveHdImageUrl : function() { return ''; };

    var safeOriginal = safeUrlFn(resolveLossless(rawUrl));
    var safeHd = safeUrlFn(resolveHd(rawUrl));
    var targetUrl = isHttpUrl(safeOriginal) ? safeOriginal : (isHttpUrl(safeHd) ? safeHd : '');
    if (!targetUrl) {
      notifyError('Asset URL is invalid or unsafe to download.');
      return false;
    }

    var doc = opts.doc || (typeof document !== 'undefined' ? document : null);
    if (!doc || !doc.body || typeof doc.createElement !== 'function') return false;

    try {
      triggerDownloadAnchor(doc, targetUrl, 'pin_' + (pinId || 'hd') + '_asset.jpg');
      return true;
    } catch (_) {
      if (isHttpUrl(safeHd)) {
        triggerDownloadAnchor(doc, safeHd, '');
        return true;
      }
      notifyError('Could not trigger HD asset download.');
      return false;
    }
  }

  function createStudioBaseMethods(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var defaultColorFallback = typeof opts.defaultColorFallback === 'string' && opts.defaultColorFallback.trim()
      ? opts.defaultColorFallback.trim()
      : '#cbd5e1';
    var syncDarkModeProp = Boolean(opts.syncDarkModeProp);
    var onToggleSidebar = typeof opts.onToggleSidebar === 'function' ? opts.onToggleSidebar : null;
    var onToggleTheme = typeof opts.onToggleTheme === 'function' ? opts.onToggleTheme : null;
    var defaultToastType = typeof opts.defaultToastType === 'string' && opts.defaultToastType ? opts.defaultToastType : 'info';
    var toastMethodName = typeof opts.toastMethodName === 'string' && opts.toastMethodName ? opts.toastMethodName : 'showToast';
    var confirmMethodName = typeof opts.confirmMethodName === 'string' && opts.confirmMethodName ? opts.confirmMethodName : 'confirmAction';
    var refreshIconsMethodName = typeof opts.refreshIconsMethodName === 'string' && opts.refreshIconsMethodName ? opts.refreshIconsMethodName : '_refreshIcons';
    var decodeMethodNames = Array.isArray(opts.decodeMethodNames) && opts.decodeMethodNames.length > 0
      ? opts.decodeMethodNames
      : ['decodeText'];

    var methods = {
      toggleTheme: function() {
        var nextDark = (win.PAE && typeof win.PAE.toggleTheme === 'function')
          ? Boolean(win.PAE.toggleTheme())
          : !this.isDark;
        this.isDark = nextDark;
        if (syncDarkModeProp) this.darkMode = nextDark;
        if (onToggleTheme) onToggleTheme.call(this, nextDark);
      },

      toggleSidebar: function() {
        var nextCollapsed = (win.PAE && typeof win.PAE.toggleSidebar === 'function')
          ? Boolean(win.PAE.toggleSidebar())
          : !this.isSidebarCollapsed;
        this.isSidebarCollapsed = nextCollapsed;
        if (onToggleSidebar) onToggleSidebar.call(this, nextCollapsed);
      },

      safeColor: function(color, fallback) {
        var fb = fallback === undefined ? defaultColorFallback : fallback;
        return (win.PAE && typeof win.PAE.safeColor === 'function') ? win.PAE.safeColor(color, fb) : fb;
      },

      safeUrl: function(url) {
        return (win.PAE && typeof win.PAE.safeUrl === 'function') ? win.PAE.safeUrl(url) : '#';
      },

      safeImg: function(url) {
        return (win.PAE && typeof win.PAE.safeImageUrl === 'function') ? win.PAE.safeImageUrl(url) : '';
      },

      sanitizeCsvCell: function(val) {
        return (win.PAE && typeof win.PAE.sanitizeCsvCell === 'function') ? win.PAE.sanitizeCsvCell(val) : '""';
      },

      resolveHdImageUrl: function(url) {
        return (win.PAE && typeof win.PAE.resolveHdImageUrl === 'function') ? win.PAE.resolveHdImageUrl(url) : '';
      },

      resolveLosslessImageUrl: function(url) {
        return (win.PAE && typeof win.PAE.resolveLosslessImageUrl === 'function') ? win.PAE.resolveLosslessImageUrl(url) : '';
      }
    };

    methods[toastMethodName] = function(msg, type) {
      if (win.PAE && typeof win.PAE.toast === 'function') {
        win.PAE.toast(String(msg || ''), type || defaultToastType);
      }
    };

    methods[confirmMethodName] = async function(messageOrOpts, extraOpts) {
      if (win.PAE && typeof win.PAE.confirm === 'function') {
        return Boolean(await win.PAE.confirm(messageOrOpts, extraOpts));
      }
      return false;
    };

    methods[refreshIconsMethodName] = function() {
      scheduleStudioIconRefresh(this);
    };

    var decodeFn = function(val) {
      if (val === null || val === undefined) return '';
      if (win.PAE && typeof win.PAE.decodeHtmlEntities === 'function') {
        return win.PAE.decodeHtmlEntities(String(val));
      }
      return String(val);
    };
    for (var i = 0; i < decodeMethodNames.length; i++) {
      if (typeof decodeMethodNames[i] === 'string' && decodeMethodNames[i]) {
        methods[decodeMethodNames[i]] = decodeFn;
      }
    }

    return methods;
  }

  win.PAE = Object.assign({}, win.PAE || {}, {
    createStudioBaseMethods: createStudioBaseMethods,
    downloadHdAsset: downloadHdAsset,
    refreshLucideIcons: refreshLucideIcons
  });
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
