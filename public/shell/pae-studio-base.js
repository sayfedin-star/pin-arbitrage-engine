/**
 * Pin Arbitrage Engine — Shared Studio Alpine Base Mixin & Visual Feed Mixin
 * (`public/shell/pae-studio-base.js`)
 *
 * Standalone browser script concatenated last into `/pae-shell.js` by `src/ui/shell-asset.mjs`.
 * Pure browser JS (`0` Node imports) wiring canonical formatters, table helpers, row freezing,
 * bootstrap accessors, and visual feed helpers onto every Alpine studio instance.
 */
(function initPaeStudioBase(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  function getDoc(overrideDoc) { return overrideDoc || (win && win.document) || (typeof document !== 'undefined' ? document : null); }

  function scheduleStudioIconRefresh(ctx) {
    if (win.PAE && typeof win.PAE.scheduleIconRefresh === 'function') win.PAE.scheduleIconRefresh(ctx);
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

  function resolveBootstrapFolder(folderId) {
    var fid = String(folderId == null ? '' : folderId).trim();
    if (!fid) return null;
    var slice = null;
    if (win.PAE && typeof win.PAE.getBootstrapSlice === 'function') {
      slice = win.PAE.getBootstrapSlice('folders');
    } else if (win.__PAE_SSR_BOOTSTRAP__ && win.__PAE_SSR_BOOTSTRAP__.slices) {
      slice = win.__PAE_SSR_BOOTSTRAP__.slices.folders || null;
    }
    var list = slice && Array.isArray(slice.folders) ? slice.folders : [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && String(list[i].id) === fid) return list[i];
    }
    return null;
  }

  function isCampaignNewbornDisabled(folderId, activeFolder, foldersList) {
    var fid = String(folderId == null ? '' : folderId).trim();
    if (activeFolder && typeof activeFolder === 'object') {
      if ((!fid || String(activeFolder.id || '') === fid) && typeof activeFolder.newborn_crawl_enabled === 'boolean') {
        return activeFolder.newborn_crawl_enabled === false;
      }
    }
    if (fid && Array.isArray(foldersList)) {
      for (var i = 0; i < foldersList.length; i++) {
        var f = foldersList[i];
        if (f && String(f.id) === fid && typeof f.newborn_crawl_enabled === 'boolean') {
          return f.newborn_crawl_enabled === false;
        }
      }
    }
    var bootFolder = resolveBootstrapFolder(fid);
    if (bootFolder && typeof bootFolder.newborn_crawl_enabled === 'boolean') {
      return bootFolder.newborn_crawl_enabled === false;
    }
    return false;
  }

  function invalidateAllClientNavigationCaches() {
    if (win.PAE && typeof win.PAE.invalidateBootstrap === 'function') {
      try { win.PAE.invalidateBootstrap(); } catch (_) {}
    }
    if (win.PAE && typeof win.PAE.clearPrefetchState === 'function') {
      try { win.PAE.clearPrefetchState(); } catch (_) {}
    }
  }

  async function confirmDeleteFolderWithInvalidation(folderId, executeFn) {
    var cleanId = String(folderId || '').trim();
    if (!cleanId) return false;
    var confirmFn = (win.PAE && typeof win.PAE.confirm === 'function') ? win.PAE.confirm : null;
    var confirmed = confirmFn
      ? Boolean(await confirmFn({
        title: 'Delete Campaign Folder',
        message: 'Delete this campaign folder? Tracked keywords and pin history will remain intact.',
        confirmLabel: 'Delete Folder',
        cancelLabel: 'Keep Folder',
        destructive: true
      }))
      : false;
    if (!confirmed) return false;
    if (typeof executeFn === 'function') {
      return executeFn(cleanId);
    }
    var fetcher = (win.PAE && typeof win.PAE.safeApiFetch === 'function') ? win.PAE.safeApiFetch : (win.safeApiFetch || fetch);
    var notify = function(msg, kind) {
      if (win.PAE && typeof win.PAE.toast === 'function') win.PAE.toast(msg, kind);
    };
    try {
      var res = await fetcher('/api/folders/' + encodeURIComponent(cleanId), { method: 'DELETE' });
      if (!res || !res.ok) {
        var msg = (res && res.data && (res.data.message || res.data.error)) || ('HTTP ' + (res ? res.status : 'ERR'));
        notify('Failed to delete folder: ' + msg, 'error');
        return false;
      }
      invalidateAllClientNavigationCaches();
      notify('Campaign folder deleted.', 'success');
      if (win.location) win.location.href = '/campaigns';
      return true;
    } catch (err) {
      notify('Network error deleting folder: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
      return false;
    }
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
    var compactVelocityPill = Boolean(opts.compactVelocityPill);
    var toastFn = function(msg, type) {
      if (win.PAE && typeof win.PAE.toast === 'function') win.PAE.toast(String(msg || ''), type || defaultToastType);
    };

    var tableMixin = (win.PAE && typeof win.PAE.createTableMixin === 'function') ? win.PAE.createTableMixin() : {};

    var baseMethods = {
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
      pinDossierHref: paeCall('pinDossierHref', '#'),
      externalPinterestPinUrl: paeCall('externalPinterestPinUrl', '#'),
      externalPinterestSearchUrl: paeCall('externalPinterestSearchUrl', 'https://www.pinterest.com/'),
      externalPinterestProfileUrl: paeCall('externalPinterestProfileUrl', 'https://www.pinterest.com/'),
      creatorProfileHref: paeCall('creatorProfileHref', '/creators'),
      cleanHandle: paeCall('cleanHandle', ''),
      resolveCanonicalCreatorHandle: paeCall('resolveCanonicalCreatorHandle', ''),
      sanitizeCsvCell: paeCall('sanitizeCsvCell', '""'),
      formatNumber: paeCall('formatNumber', '\u2014'),
      fmtNum: function(val, fmtOpts) {
        return (win.PAE && typeof win.PAE.formatCeilingMetric === 'function') ? win.PAE.formatCeilingMetric(val, fmtOpts || { compact: true }) : '\u2014';
      },
      formatCompactNum: function(val, decimals) {
        if (win.PAE && typeof win.PAE.formatCompactNum === 'function') return win.PAE.formatCompactNum(val, decimals);
        return (win.PAE && typeof win.PAE.formatNumber === 'function') ? win.PAE.formatNumber(val, { compact: true, decimals: decimals }) : '\u2014';
      },
      formatCeilingMetric: paeCall('formatCeilingMetric', '\u2014'),
      formatNullableCount: paeCall('formatNullableCount', '\u2014'),
      formatReach: paeCall('formatReach', '\u2014'),
      formatCreatorMetric: paeCall('formatCreatorMetric', '\u2014'),
      formatKeywordSearchVolume: paeCall('formatKeywordSearchVolume', '\u2014'),
      formatPinTaxVolume: paeCall('formatPinTaxVolume', '\u2014'),
      formatPinTaxBubbleVol: paeCall('formatPinTaxBubbleVol', '\u2014'),
      formatPinsPerUrl: paeCall('formatPinsPerUrl', '\u2014'),
      formatSignedDelta: paeCall('formatSignedDelta', '\u2014'),
      formatSignedPct: paeCall('formatSignedPct', '\u2014'),
      formatTrendDeltaPct: paeCall('formatTrendDeltaPct', '\u2014'),
      formatSignedGrowth: paeCall('formatSignedGrowth', '\u2014'),
      fmtSigned: paeCall('fmtSigned', '\u2014'),
      formatDelta: paeCall('formatDelta', '\u2014'),
      formatVelocity: paeCall('formatVelocity', '\u2014'),
      formatVelocityPill: function(val, pillOpts) {
        var resolved = pillOpts || (compactVelocityPill ? { compact: true } : undefined);
        return (win.PAE && typeof win.PAE.formatVelocityPill === 'function') ? win.PAE.formatVelocityPill(val, resolved) : '\u2014';
      },
      formatVelocitySafe: paeCall('formatVelocitySafe', '\u2014'),
      formatLive24hVelocity: function(val) {
        var src = val !== undefined ? val : (this && typeof this.getLive24hVelocityNum === 'function' ? this.getLive24hVelocityNum() : null);
        return (win.PAE && typeof win.PAE.formatLive24hVelocity === 'function') ? win.PAE.formatLive24hVelocity(src) : '\u2014';
      },
      formatRelatedVelocity: paeCall('formatRelatedVelocity', '\u2014'),
      formatUniversalAge: paeCall('formatUniversalAge', '\u2014'),
      formatStrictUniversalAge: function(raw) {
        var src = raw !== undefined ? raw : (this && this.dossier && this.dossier.creative ? this.dossier.creative.created_at_pinterest : null);
        return (win.PAE && typeof win.PAE.formatStrictUniversalAge === 'function') ? win.PAE.formatStrictUniversalAge(src) : '\u2014';
      },
      formatAge: paeCall('formatAge', '\u2014'),
      formatDomainAge: paeCall('formatDomainAge', '\u2014'),
      formatAgeDays: paeCall('formatAgeDays', '\u2014'),
      formatAgeRange: paeCall('formatAgeRange', '\u2014'),
      computePinAgeDays: paeCall('computePinAgeDays', null),
      formatRootAge: paeCall('formatRootAge', '\u2014'),
      formatPinAgeLabel: paeCall('formatPinAgeLabel', '\u2014'),
      getPinAgeBadgeFromDays: paeCall('getPinAgeBadgeFromDays', null),
      getPinAgeBadge: paeCall('getPinAgeBadge', null),
      formatDate: paeCall('formatDate', '\u2014'),
      formatShortDate: paeCall('formatShortDate', '\u2014'),
      formatUtcDateOnly: paeCall('formatUtcDateOnly', ''),
      formatLocaleDate: paeCall('formatLocaleDate', '\u2014'),
      formatSnapshotDate: paeCall('formatSnapshotDate', '\u2014'),
      formatPublishedUtc: function(raw) {
        var src = raw !== undefined ? raw : (this && this.dossier && this.dossier.creative ? this.dossier.creative.created_at_pinterest : null);
        return (win.PAE && typeof win.PAE.formatPublishedUtc === 'function') ? win.PAE.formatPublishedUtc(src) : '\u2014';
      },
      formatShortTimestamp: paeCall('formatShortTimestamp', '\u2014'),
      formatRelativeTime: paeCall('formatRelativeTime', 'Never'),
      formatCookieCheckedAt: paeCall('formatCookieCheckedAt', '\u2014'),
      formatPromotedDate: paeCall('formatPromotedDate', '\u2014'),
      formatScheduleTimestamp: paeCall('formatScheduleTimestamp', 'Never'),
      formatPinMethod: paeCall('formatPinMethod', 'Standard'),
      getPinMethodBadgeClass: paeCall('getPinMethodBadgeClass', ''),
      resolvePinImageUrl: paeCall('resolvePinImageUrl', ''),
      resolveHdImageUrl: paeCall('resolveHdImageUrl', ''),
      resolveLosslessImageUrl: paeCall('resolveLosslessImageUrl', ''),
      handlePinImgError: function(img) { if (win.PAE && typeof win.PAE.handlePinImgError === 'function') win.PAE.handlePinImgError(img); },
      downloadHdAsset: downloadHdAsset,
      createRequestGate: makeRequestGate,
      freezeRows: paeCall('freezeRows', []),
      freezeShallow: function(obj) { return (win.PAE && typeof win.PAE.freezeShallow === 'function') ? win.PAE.freezeShallow(obj) : obj; },
      getBootstrapSlice: paeCall('getBootstrapSlice', null),
      invalidateBootstrap: function(slice) { if (win.PAE && typeof win.PAE.invalidateBootstrap === 'function') win.PAE.invalidateBootstrap(slice); },
      isCampaignNewbornDisabled: function(folderId) {
        var fid = (folderId !== undefined && folderId !== null && folderId !== '')
          ? folderId
          : (this ? (this.activeFolderId || this.scopedFolderId || (this.activeFolder && this.activeFolder.id) || '') : '');
        var list = this ? (this.foldersList || this.folders || this.allFolders || null) : null;
        return isCampaignNewbornDisabled(fid, this ? this.activeFolder : null, list);
      },
      toast: toastFn,
      decodeText: decodeEntityText
    };

    var methods = Object.assign({}, tableMixin, baseMethods);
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

  async function runCampaignHeaderAction(state, kind, fid, nbDisabled, toastFn) {
    if (!fid || !state) return;
    var isHunt = kind === 'hunt';
    var toast = function(m, t) { if (typeof toastFn === 'function') toastFn(m, t); else if (win.PAE && typeof win.PAE.toast === 'function') win.PAE.toast(m, t); };
    if (isHunt && nbDisabled) { toast('Newborn discovery crawl is disabled for this campaign. Enable it in Campaign Settings to run a hunt.', 'warning'); return; }
    if ((isHunt && state.hdrHunting) || (!isHunt && state.hdrAuditing)) return;
    if (isHunt) state.hdrHunting = true; else state.hdrAuditing = true;
    try {
      var res = await (win.safeApiFetch || win.apiFetch || fetch)('/api/folders/' + encodeURIComponent(fid) + (isHunt ? '/newborn-hunt' : '/dispatch-audit'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      var d = await res.json().catch(function() { return {}; });
      if (res.ok || res.status === 202) toast(d.message || (isHunt ? 'Newborn hunt queued for this campaign' : 'Fleet audit dispatched for this campaign'), 'success');
      else toast(d.message || d.error || ('Request failed (HTTP ' + res.status + ')'), res.status === 409 ? 'warning' : 'error');
    } catch (e) { toast('Network error: ' + (e && e.message || e), 'error'); } finally { if (isHunt) state.hdrHunting = false; else state.hdrAuditing = false; }
  }

  var studioBaseExports = {
    createStudioBaseMethods: createStudioBaseMethods,
    createVisualFeedMixin: createVisualFeedMixin,
    downloadHdAsset: downloadHdAsset,
    resolveBootstrapFolder: resolveBootstrapFolder,
    isCampaignNewbornDisabled: isCampaignNewbornDisabled,
    confirmDeleteFolder: confirmDeleteFolderWithInvalidation,
    runCampaignHeaderAction: runCampaignHeaderAction
  };

  win.PAE = Object.assign({}, win.PAE || {}, studioBaseExports);
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
