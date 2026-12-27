/**
 * Pin Arbitrage Engine — Clipboard, CSV Download & Theme/Sidebar Shell Actions
 * (`public/shell/pae-feedback.js`)
 *
 * Standalone browser script concatenated into `/pae-shell.js` by `src/ui/shell-asset.mjs`.
 * Toast & confirm dialogs live in `public/shell/pae-dialog.js`.
 */
(function initPaeFeedback(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  function notifyToast(message, type) {
    if (win.PAE && typeof win.PAE.toast === 'function') {
      win.PAE.toast(message, type);
    } else if (typeof win.paeToast === 'function') {
      win.paeToast(message, type);
    }
  }

  async function copyTextAction(text, options) {
    var opts = options || {};
    var str = String(text == null ? '' : text);
    var copied = false;
    try {
      if (win.navigator && win.navigator.clipboard && typeof win.navigator.clipboard.writeText === 'function') {
        await win.navigator.clipboard.writeText(str);
        copied = true;
      }
    } catch (_) {
      copied = false;
    }

    if (!copied && typeof document !== 'undefined' && document.body && typeof document.createElement === 'function') {
      try {
        var ta = document.createElement('textarea');
        ta.value = str;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        ta.style.pointerEvents = 'none';
        document.body.appendChild(ta);
        if (typeof ta.select === 'function') ta.select();
        if (typeof document.execCommand === 'function') {
          copied = Boolean(document.execCommand('copy'));
        }
        if (ta.parentNode) ta.parentNode.removeChild(ta);
      } catch (_) {
        copied = false;
      }
    }

    if (opts.toast) {
      if (copied) {
        notifyToast(opts.successMessage || 'Copied to clipboard', 'success');
      } else {
        notifyToast(opts.errorMessage || 'Failed to copy to clipboard', 'error');
      }
    }
    return copied;
  }

  function downloadCsvAction(filename, rows, options) {
    var opts = options || {};
    var rawName = String(filename || 'export.csv').trim() || 'export.csv';
    var safeName = rawName.toLowerCase().endsWith('.csv') ? rawName : (rawName + '.csv');
    var list = Array.isArray(rows) ? rows : [];
    var csvLines = [];

    var sanitizeCell = win.PAE.sanitizeCsvCell;

    if (Array.isArray(opts.headers) && opts.headers.length > 0) {
      csvLines.push(opts.headers.map(function(h) { return sanitizeCell(h); }).join(','));
    }

    if (list.length > 0 && !Array.isArray(list[0]) && typeof list[0] === 'object' && list[0] !== null) {
      var cols = Array.isArray(opts.columns) && opts.columns.length > 0 ? opts.columns : Object.keys(list[0]);
      if (csvLines.length === 0 && opts.includeHeaders !== false) {
        csvLines.push(cols.map(function(c) { return sanitizeCell(c); }).join(','));
      }
      for (var rIdx = 0; rIdx < list.length; rIdx++) {
        var rowObj = list[rIdx] || {};
        var cells = cols.map(function(col) { return sanitizeCell(rowObj[col]); });
        csvLines.push(cells.join(','));
      }
    } else {
      for (var i = 0; i < list.length; i++) {
        var rowArr = Array.isArray(list[i]) ? list[i] : [list[i]];
        csvLines.push(rowArr.map(function(cell) { return sanitizeCell(cell); }).join(','));
      }
    }

    var csvText = csvLines.join('\n');
    if (
      typeof document !== 'undefined' &&
      document.body &&
      typeof Blob === 'function' &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
    ) {
      var blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
      var blobUrl = URL.createObjectURL(blob);
      var link = document.createElement('a');
      link.setAttribute('href', blobUrl);
      link.setAttribute('download', safeName);
      document.body.appendChild(link);
      link.click();
      if (link.parentNode) link.parentNode.removeChild(link);
      if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(blobUrl);
    }
    return csvText;
  }

  function toggleThemeAction(forceDark) {
    var currentDark = false;
    if (typeof document !== 'undefined' && document.documentElement && document.documentElement.classList) {
      currentDark = document.documentElement.classList.contains('dark');
    } else {
      try {
        currentDark = typeof localStorage !== 'undefined'
          ? localStorage.getItem('pa_theme') === 'dark'
          : false;
      } catch (_) {
        currentDark = false;
      }
    }

    var nextDark = typeof forceDark === 'boolean' ? forceDark : !currentDark;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('pa_theme', nextDark ? 'dark' : 'light');
      }
    } catch (_) {}

    if (typeof document !== 'undefined' && document.documentElement && document.documentElement.classList) {
      if (nextDark) {
        document.documentElement.classList.add('dark');
      } else {
        document.documentElement.classList.remove('dark');
      }
    }

    if (typeof win.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      try {
        win.dispatchEvent(new CustomEvent('pae:theme-changed', { detail: { isDark: nextDark } }));
      } catch (_) {}
    }
    return nextDark;
  }

  function toggleSidebarAction(forceCollapsed) {
    var currentCollapsed = false;
    try {
      currentCollapsed = typeof localStorage !== 'undefined'
        ? localStorage.getItem('pae_sidebar_collapsed') === 'true'
        : false;
    } catch (_) {
      currentCollapsed = false;
    }

    var nextCollapsed = typeof forceCollapsed === 'boolean' ? forceCollapsed : !currentCollapsed;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('pae_sidebar_collapsed', nextCollapsed ? 'true' : 'false');
      }
    } catch (_) {}

    return nextCollapsed;
  }

  var logoutInFlight = false;

  function finalizeLogoutRedirect() {
    if (win.PAE && typeof win.PAE.invalidateBootstrap === 'function') {
      try { win.PAE.invalidateBootstrap(); } catch (_) {}
    }
    if (win.PAE && typeof win.PAE.clearPrefetchState === 'function') {
      try { win.PAE.clearPrefetchState(); } catch (_) {}
    }
    if (win.location) {
      if (typeof win.location.assign === 'function') win.location.assign('/login');
      else win.location.href = '/login';
    }
  }

  async function logoutAction() {
    if (logoutInFlight) return false;
    logoutInFlight = true;
    try {
      var reqFn = (win.PAE && typeof win.PAE.requestJson === 'function') ? win.PAE.requestJson : null;
      if (!reqFn) throw new Error('Request client unavailable.');
      try {
        await reqFn('/api/auth/logout', {
          method: 'POST',
          credentials: 'same-origin',
          json: {}
        });
      } catch (reqErr) {
        if (!reqErr || Number(reqErr.status) !== 401) throw reqErr;
      }
      finalizeLogoutRedirect();
      return true;
    } catch (err) {
      notifyToast('Failed to sign out: ' + ((err && err.message) || 'Unknown error'), 'error');
      return false;
    } finally {
      logoutInFlight = false;
    }
  }

  win.PAE = Object.assign({}, win.PAE || {}, {
    copyText: copyTextAction,
    copyToClipboard: copyTextAction,
    downloadCsv: downloadCsvAction,
    toggleTheme: toggleThemeAction,
    toggleSidebar: toggleSidebarAction,
    logout: logoutAction
  });

  if (!win.paeCopyText) win.paeCopyText = copyTextAction;
  if (!win.paeDownloadCsv) win.paeDownloadCsv = downloadCsvAction;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
