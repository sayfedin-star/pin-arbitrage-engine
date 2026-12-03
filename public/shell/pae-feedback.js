/**
 * Pin Arbitrage Engine — Calm Slate Feedback, Accessible Confirm & Shell Actions
 * (`public/shell/pae-feedback.js`)
 *
 * Standalone browser script concatenated into `/pae-shell.js` by `src/ui/shell-asset.mjs`.
 */
(function initPaeFeedback(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  function sanitizeCsvCellFallback(val) {
    if (win.PAE && typeof win.PAE.sanitizeCsvCell === 'function') {
      return win.PAE.sanitizeCsvCell(val);
    }
    var str = String(val == null ? '' : val);
    var code = str.charCodeAt(0);
    if (code === 61 || code === 43 || code === 45 || code === 64 || code === 9 || code === 10 || code === 13) {
      str = "'" + str;
    }
    return '"' + str.replace(/"/g, '""') + '"';
  }

  function showPaeToast(message, type) {
    if (typeof document === 'undefined' || !document.body) return;
    var kind = String(type || 'info').toLowerCase();
    var root = document.getElementById('pae-shell-toast-root');
    if (!root) {
      root = document.createElement('div');
      root.id = 'pae-shell-toast-root';
      root.setAttribute('role', 'region');
      root.setAttribute('aria-label', 'Notifications');
      root.setAttribute('aria-live', 'polite');
      root.className = 'fixed bottom-5 right-5 z-[90] flex flex-col gap-2 max-w-sm pointer-events-none';
      document.body.appendChild(root);
    }

    var item = document.createElement('div');
    var toneClass = (kind === 'error' || kind === 'warning')
      ? 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 border-l-4 border-l-slate-900 dark:border-l-slate-100'
      : 'bg-slate-900 dark:bg-slate-100 border-slate-800 dark:border-slate-200 text-white dark:text-slate-900';

    item.setAttribute('role', 'status');
    item.setAttribute('aria-live', 'polite');
    item.className = 'pointer-events-auto px-4 py-3 rounded-xl border text-xs font-medium shadow-lg flex items-center justify-between gap-3 transition-opacity duration-150 ' + toneClass;

    var textSpan = document.createElement('span');
    textSpan.textContent = String(message || '');

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Dismiss notification');
    closeBtn.className = (kind === 'error' || kind === 'warning')
      ? 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white text-xs font-semibold cursor-pointer px-1'
      : 'text-slate-300 hover:text-white dark:text-slate-600 dark:hover:text-slate-900 text-xs font-semibold cursor-pointer px-1';
    closeBtn.textContent = 'Close';
    closeBtn.onclick = function() {
      if (item.parentNode) item.parentNode.removeChild(item);
    };

    item.appendChild(textSpan);
    item.appendChild(closeBtn);
    root.appendChild(item);

    setTimeout(function() {
      if (item.parentNode) item.parentNode.removeChild(item);
    }, 3800);
  }

  var confirmDialogCounter = 0;

  function confirmPaeAction(messageOrOptions, options) {
    var isObj = Boolean(messageOrOptions && typeof messageOrOptions === 'object');
    var opts = isObj ? messageOrOptions : (options || {});
    var msgText = isObj ? opts.message : messageOrOptions;
    if (typeof document === 'undefined' || !document.body) {
      return Promise.resolve(false);
    }
    return new Promise(function(resolve) {
      var dialogUid = 'pae-confirm-' + (++confirmDialogCounter);
      var prevActive = document.activeElement;
      var overlay = document.createElement('div');
      overlay.className = 'fixed inset-0 z-[95] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4';

      var dialog = document.createElement('div');
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-labelledby', dialogUid + '-title');
      dialog.setAttribute('aria-describedby', dialogUid + '-body');
      dialog.className = 'w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl p-5 space-y-4';

      var titleEl = document.createElement('h3');
      titleEl.id = dialogUid + '-title';
      titleEl.className = 'text-sm font-semibold text-slate-900 dark:text-slate-100';
      titleEl.textContent = opts.title || 'Confirm Action';

      var bodyEl = document.createElement('p');
      bodyEl.id = dialogUid + '-body';
      bodyEl.className = 'text-xs text-slate-600 dark:text-slate-300 leading-relaxed';
      bodyEl.textContent = String(msgText || 'Are you sure you want to continue?');

      var btnRow = document.createElement('div');
      btnRow.className = 'flex items-center justify-end gap-2 pt-2';

      var cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500';
      cancelBtn.textContent = opts.cancelLabel || 'Cancel';

      var confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      var isDestructive = opts.destructive === true || opts.danger === true;
      confirmBtn.className = 'px-3.5 py-2 rounded-xl text-xs font-semibold transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 ' +
        (isDestructive
          ? 'bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white ring-1 ring-inset ring-slate-700 dark:ring-slate-300'
          : 'bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white');
      confirmBtn.textContent = opts.confirmLabel || 'Confirm';

      var settled = false;
      function cleanup(result) {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKeyDown);
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        if (prevActive && typeof prevActive.focus === 'function') {
          try { prevActive.focus(); } catch (_) {}
        }
        resolve(result);
      }

      function onKeyDown(ev) {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          cleanup(false);
        } else if (ev.key === 'Tab') {
          if (ev.shiftKey && document.activeElement === cancelBtn) {
            ev.preventDefault();
            try { confirmBtn.focus(); } catch (_) {}
          } else if (!ev.shiftKey && document.activeElement === confirmBtn) {
            ev.preventDefault();
            try { cancelBtn.focus(); } catch (_) {}
          }
        }
      }

      overlay.addEventListener('click', function(ev) {
        if (ev.target === overlay) cleanup(false);
      });
      cancelBtn.addEventListener('click', function() { cleanup(false); });
      confirmBtn.addEventListener('click', function() { cleanup(true); });
      document.addEventListener('keydown', onKeyDown);

      btnRow.appendChild(cancelBtn);
      btnRow.appendChild(confirmBtn);
      dialog.appendChild(titleEl);
      dialog.appendChild(bodyEl);
      dialog.appendChild(btnRow);
      overlay.appendChild(dialog);
      document.body.appendChild(overlay);
      try { confirmBtn.focus(); } catch (_) {}
    });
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
        showPaeToast(opts.successMessage || 'Copied to clipboard', 'success');
      } else {
        showPaeToast(opts.errorMessage || 'Failed to copy to clipboard', 'error');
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

    if (Array.isArray(opts.headers) && opts.headers.length > 0) {
      csvLines.push(opts.headers.map(function(h) { return sanitizeCsvCellFallback(h); }).join(','));
    }

    if (list.length > 0 && !Array.isArray(list[0]) && typeof list[0] === 'object' && list[0] !== null) {
      var cols = Array.isArray(opts.columns) && opts.columns.length > 0 ? opts.columns : Object.keys(list[0]);
      if (csvLines.length === 0 && opts.includeHeaders !== false) {
        csvLines.push(cols.map(function(c) { return sanitizeCsvCellFallback(c); }).join(','));
      }
      for (var rIdx = 0; rIdx < list.length; rIdx++) {
        var rowObj = list[rIdx] || {};
        var cells = cols.map(function(col) { return sanitizeCsvCellFallback(rowObj[col]); });
        csvLines.push(cells.join(','));
      }
    } else {
      for (var i = 0; i < list.length; i++) {
        var rowArr = Array.isArray(list[i]) ? list[i] : [list[i]];
        csvLines.push(rowArr.map(function(cell) { return sanitizeCsvCellFallback(cell); }).join(','));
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
          ? (localStorage.getItem('pa_theme') || localStorage.getItem('pin_theme')) === 'dark'
          : false;
      } catch (_) {
        currentDark = false;
      }
    }

    var nextDark = typeof forceDark === 'boolean' ? forceDark : !currentDark;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('pa_theme', nextDark ? 'dark' : 'light');
        localStorage.setItem('pin_theme', nextDark ? 'dark' : 'light');
      }
    } catch (_) {}

    if (typeof document !== 'undefined' && document.documentElement && document.documentElement.classList) {
      if (nextDark) {
        document.documentElement.classList.add('dark');
        document.documentElement.classList.remove('light');
      } else {
        document.documentElement.classList.remove('dark');
        document.documentElement.classList.add('light');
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

    if (typeof win.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      try {
        win.dispatchEvent(new CustomEvent('pae:sidebar-changed', { detail: { collapsed: nextCollapsed } }));
      } catch (_) {}
    }
    return nextCollapsed;
  }

  async function confirmDeleteFolderAction(folderId, executeFn) {
    var cleanId = String(folderId || '').trim();
    if (!cleanId) return false;
    var confirmed = await confirmPaeAction({
      title: 'Delete Campaign Folder',
      message: 'Delete this campaign folder? Tracked keywords and pin history will remain intact.',
      confirmLabel: 'Delete Folder',
      cancelLabel: 'Keep Folder',
      destructive: true
    });
    if (!confirmed) return false;
    if (typeof executeFn === 'function') {
      return executeFn(cleanId);
    }
    var fetcher = (win.PAE && typeof win.PAE.safeApiFetch === 'function') ? win.PAE.safeApiFetch : win.safeApiFetch;
    try {
      var res = await fetcher('/api/folders/' + encodeURIComponent(cleanId), { method: 'DELETE' });
      if (!res.ok) {
        var msg = (res.data && (res.data.message || res.data.error)) || ('HTTP ' + res.status);
        showPaeToast('Failed to delete folder: ' + msg, 'error');
        return false;
      }
      showPaeToast('Campaign folder deleted.', 'success');
      if (win.location) win.location.href = '/campaigns';
      return true;
    } catch (err) {
      showPaeToast('Network error deleting folder: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
      return false;
    }
  }

  win.PAE = Object.assign({}, win.PAE || {}, {
    toast: showPaeToast,
    showToast: showPaeToast,
    confirm: confirmPaeAction,
    confirmDeleteFolder: confirmDeleteFolderAction,
    copyText: copyTextAction,
    copyToClipboard: copyTextAction,
    downloadCsv: downloadCsvAction,
    toggleTheme: toggleThemeAction,
    toggleSidebar: toggleSidebarAction
  });

  if (!win.paeToast) win.paeToast = showPaeToast;
  if (!win.paeConfirm) win.paeConfirm = confirmPaeAction;
  if (!win.paeCopyText) win.paeCopyText = copyTextAction;
  if (!win.paeDownloadCsv) win.paeDownloadCsv = downloadCsvAction;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
