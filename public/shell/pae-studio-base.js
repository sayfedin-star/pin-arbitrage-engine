/**
 * Pin Arbitrage Engine — Shared Studio Alpine Base Mixin & Visual Feed Mixin
 * (`public/shell/pae-studio-base.js`)
 *
 * Standalone browser script concatenated last into `/pae-shell.js` by `src/ui/shell-asset.mjs`.
 * Pure browser JS (`0` Node imports) wiring canonical formatters, table helpers, row freezing,
 * bootstrap accessors, and Quick Peek 50 visual feed helpers onto every Alpine studio instance.
 */
(function initPaeStudioBase(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  function getDoc(overrideDoc) { return overrideDoc || (win && win.document) || (typeof document !== 'undefined' ? document : null); }
  function scheduleStudioIconRefresh(ctx) { if (win.PAE && typeof win.PAE.scheduleIconRefresh === 'function') win.PAE.scheduleIconRefresh(ctx); }
  function isHttpUrl(url) { return typeof url === 'string' && /^https?:\/\//i.test(url); }
  function decodeEntityText(val) {
    if (val === null || val === undefined) return '';
    return (win.PAE && typeof win.PAE.decodeHtmlEntities === 'function') ? win.PAE.decodeHtmlEntities(String(val)) : String(val);
  }
  function paeCall(key, fallback) {
    return function() { return (win.PAE && typeof win.PAE[key] === 'function') ? win.PAE[key].apply(win.PAE, arguments) : fallback; };
  }

  function triggerDownloadAnchor(doc, href, downloadName) {
    var link = doc.createElement('a');
    link.href = href; link.target = '_blank'; link.rel = 'noopener noreferrer';
    if (downloadName) link.download = downloadName;
    doc.body.appendChild(link);
    if (typeof link.click === 'function') link.click();
    if (typeof doc.body.removeChild === 'function') doc.body.removeChild(link);
  }

  function downloadHdAsset(pinOrUrl, pinIdOrOpts, maybeOpts) {
    var opts = {}, rawUrl = '', pinId = '';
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
    var notifyErr = function(msg) { if (opts.notifyOnError && win.PAE && typeof win.PAE.toast === 'function') win.PAE.toast(msg, 'error'); };
    if (!rawUrl) { notifyErr('No image asset URL available for this pin.'); return false; }
    var pae = win.PAE || {};
    var safeUrlFn = typeof pae.safeUrl === 'function' ? pae.safeUrl : function() { return '#'; };
    var resolveLossless = typeof pae.resolveLosslessImageUrl === 'function' ? pae.resolveLosslessImageUrl : function() { return ''; };
    var resolveHd = typeof pae.resolveHdImageUrl === 'function' ? pae.resolveHdImageUrl : function() { return ''; };
    var safeOriginal = safeUrlFn(resolveLossless(rawUrl)), safeHd = safeUrlFn(resolveHd(rawUrl));
    var targetUrl = isHttpUrl(safeOriginal) ? safeOriginal : (isHttpUrl(safeHd) ? safeHd : '');
    if (!targetUrl) { notifyErr('Asset URL is invalid or unsafe to download.'); return false; }
    var doc = getDoc(opts.doc);
    if (!doc || !doc.body || typeof doc.createElement !== 'function') return false;
    try { triggerDownloadAnchor(doc, targetUrl, 'pin_' + (pinId || 'hd') + '_asset.jpg'); return true; }
    catch (_) { if (isHttpUrl(safeHd)) { triggerDownloadAnchor(doc, safeHd, ''); return true; } notifyErr('Could not trigger HD asset download.'); return false; }
  }

  function makeRequestGate() {
    if (win.PAE && typeof win.PAE.createRequestGate === 'function') return win.PAE.createRequestGate();
    var seq = 0;
    var activeController = null;
    function safeAbort() { if (activeController && typeof activeController.abort === 'function') { try { activeController.abort(); } catch (_) {} } }
    return {
      next: function() {
        var mySeq = ++seq;
        safeAbort();
        activeController = typeof AbortController !== 'undefined' ? new AbortController() : null;
        var sig = activeController ? activeController.signal : undefined;
        return { seq: mySeq, signal: sig, isCurrent: function() { return mySeq === seq && !(sig && sig.aborted); }, abort: function() { if (mySeq === seq) safeAbort(); } };
      },
      abort: function() { seq += 1; safeAbort(); activeController = null; },
      currentSeq: function() { return seq; }
    };
  }

  function getBootstrapFoldersList() {
    var slice = (win.PAE && typeof win.PAE.getBootstrapSlice === 'function')
      ? win.PAE.getBootstrapSlice('folders')
      : (win.__PAE_SSR_BOOTSTRAP__ && win.__PAE_SSR_BOOTSTRAP__.slices ? win.__PAE_SSR_BOOTSTRAP__.slices.folders : null);
    return Array.isArray(slice) ? slice : (slice && Array.isArray(slice.folders) ? slice.folders : []);
  }

  function resolveBootstrapFolder(folderId) {
    var fid = String(folderId == null ? '' : folderId).trim();
    if (!fid) return null;
    var list = getBootstrapFoldersList();
    for (var i = 0; i < list.length; i++) { if (list[i] && String(list[i].id) === fid) return list[i]; }
    return null;
  }

  function isCampaignNewbornDisabled(folderId, activeFolder, foldersList) {
    var fid = String(folderId == null ? '' : folderId).trim();
    if (activeFolder && typeof activeFolder === 'object' && (!fid || String(activeFolder.id || '') === fid) && typeof activeFolder.newborn_crawl_enabled === 'boolean') {
      return activeFolder.newborn_crawl_enabled === false;
    }
    if (fid && Array.isArray(foldersList)) {
      for (var i = 0; i < foldersList.length; i++) {
        if (foldersList[i] && String(foldersList[i].id) === fid && typeof foldersList[i].newborn_crawl_enabled === 'boolean') return foldersList[i].newborn_crawl_enabled === false;
      }
    }
    var bootFolder = resolveBootstrapFolder(fid);
    return Boolean(bootFolder && typeof bootFolder.newborn_crawl_enabled === 'boolean' && bootFolder.newborn_crawl_enabled === false);
  }

  function invalidateAllClientNavigationCaches() {
    if (win.PAE && typeof win.PAE.invalidateBootstrap === 'function') { try { win.PAE.invalidateBootstrap(); } catch (_) {} }
    if (win.PAE && typeof win.PAE.clearPrefetchState === 'function') { try { win.PAE.clearPrefetchState(); } catch (_) {} }
  }

  async function confirmDeleteFolderWithInvalidation(folderId, executeFn) {
    var cleanId = String(folderId || '').trim();
    if (!cleanId) return false;
    var confirmFn = (win.PAE && typeof win.PAE.confirm === 'function') ? win.PAE.confirm : null;
    var confirmed = confirmFn ? Boolean(await confirmFn({ title: 'Delete Campaign Folder', message: 'Delete this campaign folder? Tracked keywords and pin history will remain intact.', confirmLabel: 'Delete Folder', cancelLabel: 'Keep Folder', destructive: true })) : false;
    if (!confirmed) return false;
    if (typeof executeFn === 'function') return executeFn(cleanId);
    var fetcher = (win.PAE && typeof win.PAE.safeApiFetch === 'function') ? win.PAE.safeApiFetch : (win.safeApiFetch || fetch);
    var notify = function(msg, kind) { if (win.PAE && typeof win.PAE.toast === 'function') win.PAE.toast(msg, kind); };
    try {
      var res = await fetcher('/api/folders/' + encodeURIComponent(cleanId), { method: 'DELETE' });
      if (!res || !res.ok) { notify('Failed to delete folder: ' + ((res && res.data && (res.data.message || res.data.error)) || ('HTTP ' + (res ? res.status : 'ERR'))), 'error'); return false; }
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
    var toastFn = function(msg, type) { if (win.PAE && typeof win.PAE.toast === 'function') win.PAE.toast(String(msg || ''), type || defaultToastType); };
    var tableMixin = (win.PAE && typeof win.PAE.createTableMixin === 'function') ? win.PAE.createTableMixin() : {};

    var baseMethods = {
      toggleTheme: function() { this.isDark = (win.PAE && typeof win.PAE.toggleTheme === 'function') ? Boolean(win.PAE.toggleTheme()) : !this.isDark; if (onToggleTheme) onToggleTheme.call(this, this.isDark); },
      toggleSidebar: function() { this.isSidebarCollapsed = (win.PAE && typeof win.PAE.toggleSidebar === 'function') ? Boolean(win.PAE.toggleSidebar()) : !this.isSidebarCollapsed; if (onToggleSidebar) onToggleSidebar.call(this, this.isSidebarCollapsed); },
      safeColor: function(color, fallback) { var fb = fallback === undefined ? defaultColorFallback : fallback; return (win.PAE && typeof win.PAE.safeColor === 'function') ? win.PAE.safeColor(color, fb) : fb; },
      safeUrl: paeCall('safeUrl', '#'), safeImg: paeCall('safeImageUrl', ''), keywordHref: paeCall('keywordHref', '/keywords'),
      pinDossierHref: paeCall('pinDossierHref', '#'), externalPinterestPinUrl: paeCall('externalPinterestPinUrl', '#'),
      externalPinterestSearchUrl: paeCall('externalPinterestSearchUrl', 'https://www.pinterest.com/'),
      externalPinterestProfileUrl: paeCall('externalPinterestProfileUrl', 'https://www.pinterest.com/'),
      creatorProfileHref: paeCall('creatorProfileHref', '/creators'), sanitizeCsvCell: paeCall('sanitizeCsvCell', '""'),
      formatNumberSafe: paeCall('formatNumberSafe', '0'), isAtMetricCap: paeCall('isAtMetricCap', false),
      formatEnrollmentSourceBadge: paeCall('formatEnrollmentSourceBadge', 'Manual +Track'),
      fmtNum: function(val, fmtOpts) { return (win.PAE && typeof win.PAE.formatCeilingMetric === 'function') ? win.PAE.formatCeilingMetric(val, fmtOpts || { compact: true }) : '\u2014'; },
      formatCompactNum: function(val, decimals) { return (win.PAE && typeof win.PAE.formatCompactNum === 'function') ? win.PAE.formatCompactNum(val, decimals) : ((win.PAE && typeof win.PAE.formatNumber === 'function') ? win.PAE.formatNumber(val, { compact: true, decimals: decimals }) : '\u2014'); },
      formatVelocityPill: function(val, pillOpts) { return (win.PAE && typeof win.PAE.formatVelocityPill === 'function') ? win.PAE.formatVelocityPill(val, pillOpts || (compactVelocityPill ? { compact: true } : undefined)) : '\u2014'; },
      formatLive24hVelocity: function(val) { var src = val !== undefined ? val : (this && typeof this.getLive24hVelocityNum === 'function' ? this.getLive24hVelocityNum() : null); return (win.PAE && typeof win.PAE.formatLive24hVelocity === 'function') ? win.PAE.formatLive24hVelocity(src) : '\u2014'; },
      formatStrictUniversalAge: function(raw) { var src = raw !== undefined ? raw : (this && this.dossier && this.dossier.creative ? this.dossier.creative.created_at_pinterest : null); return (win.PAE && typeof win.PAE.formatStrictUniversalAge === 'function') ? win.PAE.formatStrictUniversalAge(src) : '\u2014'; },
      formatPublishedUtc: function(raw) { var src = raw !== undefined ? raw : (this && this.dossier && this.dossier.creative ? this.dossier.creative.created_at_pinterest : null); return (win.PAE && typeof win.PAE.formatPublishedUtc === 'function') ? win.PAE.formatPublishedUtc(src) : '\u2014'; },
      formatRelativeTime: paeCall('formatRelativeTime', 'Never'), formatScheduleTimestamp: paeCall('formatScheduleTimestamp', 'Never'),
      formatPinMethod: paeCall('formatPinMethod', 'Standard'), computePinAgeDays: paeCall('computePinAgeDays', null),
      getPinAgeBadgeFromDays: paeCall('getPinAgeBadgeFromDays', null), getPinAgeBadge: paeCall('getPinAgeBadge', null),
      handlePinImgError: function(img) { if (win.PAE && typeof win.PAE.handlePinImgError === 'function') win.PAE.handlePinImgError(img); },
      downloadHdAsset: downloadHdAsset, createRequestGate: makeRequestGate, freezeRows: paeCall('freezeRows', []),
      freezeShallow: function(obj) { return (win.PAE && typeof win.PAE.freezeShallow === 'function') ? win.PAE.freezeShallow(obj) : obj; },
      getBootstrapSlice: paeCall('getBootstrapSlice', null),
      invalidateBootstrap: function(slice) { if (win.PAE && typeof win.PAE.invalidateBootstrap === 'function') win.PAE.invalidateBootstrap(slice); },
      isCampaignNewbornDisabled: function(folderId) {
        var fid = (folderId !== undefined && folderId !== null && folderId !== '') ? folderId : (this ? (this.activeFolderId || this.scopedFolderId || (this.activeFolder && this.activeFolder.id) || '') : '');
        return isCampaignNewbornDisabled(fid, this ? this.activeFolder : null, this ? (this.foldersList || this.folders || this.allFolders || null) : null);
      },
      toast: toastFn, decodeText: decodeEntityText
    };
    var dashFns = [
      'formatNumber', 'formatCeilingMetric', 'formatCeilingDelta', 'formatUrlPinAgeLabel',
      'formatNullableCount', 'formatReach', 'formatCreatorMetric', 'formatKeywordSearchVolume',
      'formatPinTaxVolume', 'formatPinTaxBubbleVol', 'formatPinsPerUrl',
      'formatSignedDelta', 'formatSignedPct', 'formatTrendDeltaPct', 'formatSignedGrowth',
      'fmtSigned', 'formatDelta', 'formatVelocity', 'formatVelocitySafe', 'formatRelatedVelocity',
      'formatUniversalAge', 'formatAge', 'formatDomainAge', 'formatAgeDays', 'formatAgeRange',
      'formatRootAge', 'formatPinAgeLabel', 'formatDate', 'formatShortDate',
      'formatLocaleDate', 'formatSnapshotDate', 'formatShortTimestamp', 'formatCookieCheckedAt', 'formatPromotedDate'
    ];
    for (var di = 0; di < dashFns.length; di++) baseMethods[dashFns[di]] = paeCall(dashFns[di], '\u2014');
    var emptyFns = [
      'safeDecodeUri', 'cleanHandle', 'resolveCanonicalCreatorHandle', 'extractCleanDomain',
      'formatUtcDateOnly', 'getPinMethodBadgeClass', 'resolvePinImageUrl', 'resolveHdImageUrl', 'resolveLosslessImageUrl'
    ];
    for (var ei = 0; ei < emptyFns.length; ei++) baseMethods[emptyFns[ei]] = paeCall(emptyFns[ei], '');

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

  function normalizeSlugSegment(str) { return str ? String(str).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') : ''; }

  function createVisualFeedMixin(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var toastMethodName = typeof opts.toastMethodName === 'string' && opts.toastMethodName ? opts.toastMethodName : 'showToast';
    var feedGate = makeRequestGate();

    function notify(ctx, msg, kind) {
      if (kind === 'error' && typeof opts.onError === 'function') { opts.onError.call(ctx, msg); return; }
      if (ctx && typeof ctx[toastMethodName] === 'function') ctx[toastMethodName](msg, kind || 'info');
      else if (ctx && typeof ctx.toast === 'function') ctx.toast(msg, kind || 'info');
      else if (win.PAE && typeof win.PAE.toast === 'function') win.PAE.toast(msg, kind || 'info');
    }
    function defaultFeedMeta() {
      return {
        competitor_id: null, is_tracked_in_workspace: false, is_enrolled_competitor: false,
        preview_only: true, is_personal_account: false, account_classification: '',
        can_track_creator: false, can_track_pins: false
      };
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

    function resolveAvailFolders(ctx) {
      var list = (ctx && Array.isArray(ctx.foldersList) && ctx.foldersList.length && ctx.foldersList)
        || (ctx && Array.isArray(ctx.folders) && ctx.folders.length && ctx.folders)
        || (ctx && Array.isArray(ctx.campaigns) && ctx.campaigns.length && ctx.campaigns)
        || (ctx && Array.isArray(ctx.visualFeedFolders) && ctx.visualFeedFolders.length && ctx.visualFeedFolders)
        || getBootstrapFoldersList();
      return Array.isArray(list) ? list : [];
    }
    function syncTrackFolder(ctx) {
      var avail = resolveAvailFolders(ctx);
      var cur = String(ctx.visualFeedTrackFolderId || '').trim();
      if (cur && avail.some(function(f) { return f && String(f.id) === cur; })) return avail;
      ctx.visualFeedTrackFolderId = String(ctx.scopedFolderId || ctx.folderFilter || (avail[0] && avail[0].id) || '').trim();
      return avail;
    }

    async function fetchVisualFeed(ctx, url, fallbackErrorMsg, isBoard) {
      var req = feedGate.next();
      ctx.visualFeedError = ''; ctx.visualFeedPins = []; ctx.visualFeedTrackBusy = {};
      ctx.isVisualFeedLoading = true; ctx.isVisualFeedModalOpen = true;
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
          var isPers = Boolean(data.is_personal_account), srcUser = data.creator || data.user || null;
          if (srcUser || data.is_personal_account !== undefined) {
            ctx.visualFeedUser = Object.assign({}, ctx.visualFeedUser || {}, srcUser || {}, {
              full_name: (srcUser && (srcUser.full_name || srcUser.display_name)) || (ctx.visualFeedUser && ctx.visualFeedUser.full_name) || ('@' + ctx.visualFeedUsername),
              image_medium_url: (srcUser && (srcUser.image_xlarge_url || srcUser.image_medium_url || srcUser.image_small_url || srcUser.avatar_url)) || (ctx.visualFeedUser && ctx.visualFeedUser.image_medium_url) || ''
            }, data.is_personal_account !== undefined ? { is_personal_account: isPers, account_classification: data.account_classification || (isPers ? 'personal' : '') } : {});
          }
          var compId = data.competitor_id || (srcUser && (srcUser.competitor_id || srcUser.id)) || null;
          var isEnrolled = Boolean(!isPers && (data.is_enrolled_competitor || (compId && data.is_tracked_in_workspace !== false)));
          ctx.visualFeedMeta = {
            competitor_id: compId, is_tracked_in_workspace: Boolean(data.is_tracked_in_workspace),
            is_enrolled_competitor: isEnrolled, preview_only: Boolean(data.preview_only),
            is_personal_account: isPers, account_classification: data.account_classification || (isPers ? 'personal' : ''),
            can_track_creator: Boolean(!isPers && !isEnrolled && data.can_track_creator),
            can_track_pins: Boolean(!isPers && (data.can_track_pins === true || isEnrolled))
          };
          if (isBoard && data.board && data.board.name) ctx.boardFeedModalTitle = decodeEntityText(data.board.name);
          var availFolders = syncTrackFolder(ctx);
          if (ctx.visualFeedMeta.can_track_creator && !availFolders.length && !ctx._visualFeedFoldersFetched) {
            try {
              var fRes = await apiFetch('/api/folders', req.signal ? { signal: req.signal } : {});
              if (req.isCurrent() && fRes && fRes.ok) {
                ctx._visualFeedFoldersFetched = true;
                var fData = await readJsonData(fRes);
                if (req.isCurrent()) {
                  var fetched = Array.isArray(fData) ? fData : (Array.isArray(fData.folders) ? fData.folders : []);
                  if (fetched.length) { ctx.visualFeedFolders = fetched; syncTrackFolder(ctx); }
                }
              }
            } catch (_) {}
          }
          ctx.visualFeedError = '';
        } else {
          ctx.visualFeedError = (data && (data.message || data.error)) || fallbackErrorMsg;
          notify(ctx, ctx.visualFeedError, 'error');
        }
      } catch (err) {
        if ((req.signal && req.signal.aborted) || (err && (err.name === 'AbortError' || err.code === 20)) || !req.isCurrent()) return;
        ctx.visualFeedError = fallbackErrorMsg.replace(/\.$/, '') + ': ' + ((err && err.message) || 'Network error');
        notify(ctx, ctx.visualFeedError, 'error');
      } finally { if (req.isCurrent()) { ctx.isVisualFeedLoading = false; scheduleStudioIconRefresh(ctx); } }
    }

    return {
      isVisualFeedModalOpen: false, isVisualFeedLoading: false, visualFeedError: '',
      visualFeedUsername: '', visualFeedUser: null, visualFeedPins: [],
      visualFeedDisplayLimit: 50, visualFeedMeta: defaultFeedMeta(),
      visualFeedTrackBusy: {}, isVisualFeedEnrollingCreator: false, boardFeedModalTitle: '',
      visualFeedTrackFolderId: '', visualFeedFolders: [], _visualFeedFoldersFetched: false,

      getVisualFeedFolders: function() { return resolveAvailFolders(this); },
      getVisualFeedVisiblePins: function() {
        var lim = Number(this.visualFeedDisplayLimit) || 50;
        return Array.isArray(this.visualFeedPins) ? this.visualFeedPins.slice(0, lim) : [];
      },
      setVisualFeedDisplayLimit: function(limit) {
        this.visualFeedDisplayLimit = (limit === 10 || limit === 25 || limit === 50) ? limit : 50;
        scheduleStudioIconRefresh(this);
      },

      openCreatorVisualFeed: async function(username, contextOrOpts) {
        var cleanUser = String(username || '').replace(/^@+/, '').trim();
        if (!cleanUser) return;
        var isObj = Boolean(contextOrOpts && typeof contextOrOpts === 'object');
        var displayName = isObj ? (contextOrOpts.displayName || contextOrOpts.display_name || '') : (typeof contextOrOpts === 'string' ? contextOrOpts : '');
        var pinId = isObj ? String(contextOrOpts.pinId || contextOrOpts.pin_id || '').trim() : '';
        var domain = isObj ? String(contextOrOpts.domain || '').trim() : '';
        var reqLimit = isObj && contextOrOpts.limit != null ? Number(contextOrOpts.limit) : null;
        this.boardFeedModalTitle = '';
        this.visualFeedUsername = cleanUser;
        this.visualFeedDisplayLimit = (reqLimit === 10 || reqLimit === 25 || reqLimit === 50) ? reqLimit : 50;
        this.visualFeedMeta = defaultFeedMeta();
        this.visualFeedUser = { username: cleanUser, full_name: displayName ? decodeEntityText(displayName) : ('@' + cleanUser) };
        var qp = [];
        if (reqLimit && Number.isFinite(reqLimit) && reqLimit > 0) qp.push('limit=' + encodeURIComponent(String(reqLimit)));
        if (pinId) qp.push('pin_id=' + encodeURIComponent(pinId));
        if (domain) qp.push('domain=' + encodeURIComponent(domain));
        var url = '/api/creators/' + encodeURIComponent(cleanUser) + '/latest-pins' + (qp.length ? ('?' + qp.join('&')) : '');
        await fetchVisualFeed(this, url, 'Could not load visual feed.', false);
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
        this.visualFeedDisplayLimit = 50;
        this.visualFeedMeta = defaultFeedMeta();
        this.visualFeedUser = {
          username: cleanUser,
          full_name: (creatorObj && creatorObj.display_name) ? decodeEntityText(creatorObj.display_name) : ('@' + cleanUser),
          image_medium_url: (creatorObj && creatorObj.avatar_url) || ''
        };
        this.boardFeedModalTitle = decodeEntityText(title);
        var url = '/api/creators/' + encodeURIComponent(cleanUser) + '/boards/' + encodeURIComponent(cleanBoardId) + '/latest-pins' + (slug ? ('?slug=' + encodeURIComponent(slug)) : '');
        await fetchVisualFeed(this, url, 'Could not load board visual feed.', true);
      },

      toggleQuickPeekPinTrack: async function(pin) {
        var meta = this.visualFeedMeta || {};
        if (!pin || meta.is_personal_account || !meta.can_track_pins) return false;
        var pid = String(pin.pin_id || pin.id || '').trim();
        if (!pid || (this.visualFeedTrackBusy && this.visualFeedTrackBusy[pid])) return false;
        var nextBusy = Object.assign({}, this.visualFeedTrackBusy || {});
        nextBusy[pid] = true;
        this.visualFeedTrackBusy = nextBusy;
        var action = pin.is_tracked_daily ? 'unenroll' : 'enroll';
        try {
          var body = { pin_id: pid, mode: 'quick_peek_pin', action: action, username: this.visualFeedUsername };
          if (meta.competitor_id) body.competitor_id = meta.competitor_id;
          var res = await getFetcher()('/api/creators/tracked-pins/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
          var data = await readJsonData(res);
          if (res.ok && data && data.success !== false) {
            var nextTracked = typeof data.is_tracked_daily === 'boolean' ? data.is_tracked_daily : (action === 'enroll');
            var nextInDb = typeof data.in_workspace_db === 'boolean' ? data.in_workspace_db : (nextTracked ? true : Boolean(pin.in_workspace_db));
            this.visualFeedPins = (this.visualFeedPins || []).map(function(row) {
              return String(row.pin_id || row.id || '') !== pid ? row : Object.assign({}, row, { is_tracked_daily: nextTracked, in_workspace_db: nextInDb, enrollment_source: data.enrollment_source || (nextTracked ? 'manual_filter' : null) });
            });
            notify(this, nextTracked ? 'Pin added to Tracked Daily.' : 'Pin removed from Tracked Daily.', nextTracked ? 'success' : 'info');
            if (typeof this.fetchCreatorTrackedPins === 'function' && this.activeCreator && String(this.activeCreator.username || '').toLowerCase() === this.visualFeedUsername.toLowerCase()) this.fetchCreatorTrackedPins();
            return true;
          }
          notify(this, (data && (data.message || data.error)) || 'Could not update pin tracking.', 'error');
          return false;
        } catch (err) {
          notify(this, 'Network error: ' + ((err && err.message) || 'Unknown error'), 'error');
          return false;
        } finally {
          var cleared = Object.assign({}, this.visualFeedTrackBusy || {});
          delete cleared[pid];
          this.visualFeedTrackBusy = cleared;
          scheduleStudioIconRefresh(this);
        }
      },

      trackCreatorFromVisualFeed: async function() {
        var meta = this.visualFeedMeta || {};
        if (!this.visualFeedUsername || meta.is_personal_account || !meta.can_track_creator || this.isVisualFeedEnrollingCreator) return false;
        var avail = resolveAvailFolders(this);
        var fid = Number(this.visualFeedTrackFolderId || this.scopedFolderId || this.folderFilter || (avail[0] && avail[0].id) || 0);
        if (!Number.isInteger(fid) || fid <= 0) {
          notify(this, 'Create a campaign first to track business competitors, or use + Watchlist.', 'warning');
          return false;
        }
        this.isVisualFeedEnrollingCreator = true;
        try {
          var body = { username: this.visualFeedUsername, folder_id: fid, is_active: true, add_to_watchlist: false };
          var res = await getFetcher()('/api/creators', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
          var data = await readJsonData(res);
          if (res.ok && data && data.success !== false) {
            var compId = (data.competitor && data.competitor.id) || data.competitor_id || data.id || meta.competitor_id || null;
            this.visualFeedMeta = Object.assign({}, meta, { competitor_id: compId, is_tracked_in_workspace: true, is_enrolled_competitor: true, preview_only: false, can_track_creator: false, can_track_pins: true });
            notify(this, 'Enrolled @' + this.visualFeedUsername + ' — per-pin tracking unlocked.', 'success');
            return true;
          }
          notify(this, (data && (data.message || data.error)) || 'Could not track creator.', 'error');
          return false;
        } catch (err) {
          notify(this, 'Network error: ' + ((err && err.message) || 'Unknown error'), 'error');
          return false;
        } finally {
          this.isVisualFeedEnrollingCreator = false;
          scheduleStudioIconRefresh(this);
        }
      },

      closeVisualFeedModal: function() { feedGate.abort(); this.isVisualFeedModalOpen = false; this.isVisualFeedLoading = false; this.visualFeedError = ''; }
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

  win.PAE = Object.assign({}, win.PAE || {}, {
    createStudioBaseMethods: createStudioBaseMethods,
    createVisualFeedMixin: createVisualFeedMixin,
    downloadHdAsset: downloadHdAsset,
    resolveBootstrapFolder: resolveBootstrapFolder,
    isCampaignNewbornDisabled: isCampaignNewbornDisabled,
    confirmDeleteFolder: confirmDeleteFolderWithInvalidation,
    runCampaignHeaderAction: runCampaignHeaderAction
  });
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
