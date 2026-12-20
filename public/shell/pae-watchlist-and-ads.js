/**
 * Pin Arbitrage Engine — Shared Watchlist Toggle Mixin, Visual Feed Normalizers & Asset Helpers
 * (`public/shell/pae-watchlist-and-ads.js`)
 *
 * Standalone browser script concatenated into `/pae-shell.js` by `src/ui/shell-asset.mjs`
 * after `pae-request.js`, `pae-table-mixin.js`, and `pae-header-bus.js` and before `pae-studio-base.js`.
 */
(function initPaeWatchlistAndAds(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  function getDoc(overrideDoc) {
    return overrideDoc || (win && win.document) || (typeof document !== 'undefined' ? document : null);
  }

  function isHttpUrl(url) {
    return typeof url === 'string' && /^https?:\/\//i.test(url);
  }

  function normalizeWatchlistEntityKey(entityType, entityKey) {
    var type = String(entityType || '').trim().toLowerCase();
    var raw = String(entityKey == null ? '' : entityKey).trim();
    if (!type || !raw) return '';
    if (type === 'creator') return raw.replace(/^@+/, '').trim().toLowerCase();
    if (type === 'domain') {
      if (win.PAE && typeof win.PAE.extractCandidateHostname === 'function') {
        return win.PAE.extractCandidateHostname(raw);
      }
      return raw.toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#][\s\S]*$/, '').replace(/\.+$/, '').replace(/^www\./, '');
    }
    return raw;
  }

  function buildWatchlistKey(entityType, entityKey) {
    var type = String(entityType || '').trim().toLowerCase();
    var norm = normalizeWatchlistEntityKey(type, entityKey);
    return (type && norm) ? (type + ':' + norm) : '';
  }

  function hydrateWatchlistKeys(itemsOrRes, seedMap) {
    var out = seedMap && typeof seedMap === 'object' ? Object.assign({}, seedMap) : {};
    var items = Array.isArray(itemsOrRes)
      ? itemsOrRes
      : (itemsOrRes && Array.isArray(itemsOrRes.items) ? itemsOrRes.items : []);
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it || typeof it !== 'object') continue;
      var k = buildWatchlistKey(it.entity_type || it.entityType, it.entity_key || it.entityKey);
      if (k) out[k] = true;
    }
    return out;
  }

  function isPersonalAccountRejection(status, data) {
    if (Number(status) === 422 && data && typeof data === 'object') {
      if (data.is_personal_account === true) return true;
      if (String(data.account_classification || '').trim().toLowerCase() === 'personal') return true;
      var txt422 = [data.code, data.error, data.message].filter(Boolean).join(' ');
      if (/personal/i.test(txt422)) return true;
    }
    if (!data || typeof data !== 'object') return false;
    if (data.is_personal_account === true) return true;
    if (String(data.account_classification || '').trim().toLowerCase() === 'personal') return true;
    var errCode = String(data.error || data.code || '');
    return /personal/i.test(errCode);
  }

  function formatWatchlistEntityLabel(entityType, normKey, displayName) {
    if (displayName && String(displayName).trim()) return String(displayName).trim();
    if (entityType === 'creator') return '@' + normKey;
    return normKey;
  }

  function createWatchlistToggleMixin(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var toastMethodName = typeof opts.toastMethodName === 'string' && opts.toastMethodName ? opts.toastMethodName : 'showToast';
    var notify = function(ctx, msg, kind) {
      if (ctx && typeof ctx[toastMethodName] === 'function') ctx[toastMethodName](msg, kind || 'info');
      else if (ctx && typeof ctx.toast === 'function') ctx.toast(msg, kind || 'info');
      else if (win.PAE && typeof win.PAE.toast === 'function') win.PAE.toast(msg, kind || 'info');
    };
    var resolveFolderId = function(ctx, callOpts) {
      var raw = (callOpts && callOpts.folderId !== undefined ? callOpts.folderId : null)
        || (typeof opts.getFolderId === 'function' ? opts.getFolderId.call(ctx) : null)
        || (ctx && (ctx.scopedFolderId || ctx.selectedFolderId || ctx.activeFolderId))
        || 0;
      var num = Number(raw);
      return Number.isInteger(num) && num > 0 ? num : null;
    };

    return {
      watchlistKeys: {},
      watchlistBusy: {},

      isWatched: function(entityType, entityKey) {
        var k = buildWatchlistKey(entityType, entityKey);
        return Boolean(k && this.watchlistKeys && this.watchlistKeys[k]);
      },

      isWatchlisted: function(entityType, entityKey) {
        return this.isWatched(entityType, entityKey);
      },

      isWatchlistBusy: function(entityType, entityKey) {
        var k = buildWatchlistKey(entityType, entityKey);
        return Boolean(k && this.watchlistBusy && this.watchlistBusy[k]);
      },

      hydrateWatchlistKeys: function(itemsOrRes, merge) {
        this.watchlistKeys = hydrateWatchlistKeys(itemsOrRes, merge ? this.watchlistKeys : null);
        return this.watchlistKeys;
      },

      setWatchlistKeyState: function(entityType, entityKey, watched) {
        var k = buildWatchlistKey(entityType, entityKey);
        if (!k) return false;
        var next = Object.assign({}, this.watchlistKeys || {});
        if (watched) next[k] = true;
        else delete next[k];
        this.watchlistKeys = next;
        return Boolean(watched);
      },

      toggleWatchlistEntity: async function(entityType, entityKey, optsOrDisplayName, sweepMode) {
        var type = String(entityType || '').trim().toLowerCase();
        var normKey = normalizeWatchlistEntityKey(type, entityKey);
        if (!type || !normKey) return false;
        if (type === 'domain' && win.PAE && typeof win.PAE.isOrganicDomain === 'function' && win.PAE.isOrganicDomain(normKey)) {
          return false;
        }
        var compKey = type + ':' + normKey;
        if (this.watchlistBusy && this.watchlistBusy[compKey]) return false;

        var callOpts = (optsOrDisplayName && typeof optsOrDisplayName === 'object')
          ? optsOrDisplayName
          : { displayName: typeof optsOrDisplayName === 'string' ? optsOrDisplayName : '', sweepMode: sweepMode };
        var alreadyWatched = Boolean(this.watchlistKeys && this.watchlistKeys[compKey]);
        var folderId = resolveFolderId(this, callOpts);

        var busyNext = Object.assign({}, this.watchlistBusy || {});
        busyNext[compKey] = true;
        this.watchlistBusy = busyNext;

        try {
          var res;
          if (alreadyWatched) {
            var delUrl = '/api/watchlist?entity_type=' + encodeURIComponent(type) + '&entity_key=' + encodeURIComponent(normKey);
            res = await win.PAE.apiJson(delUrl, { method: 'DELETE' });
          } else {
            var body = { entity_type: type, entity_key: normKey };
            var effSweep = callOpts.sweepMode || sweepMode || opts.defaultSweepMode || '';
            if (type === 'creator' || effSweep) {
              body.sweep_mode = effSweep === 'full_sweep' ? 'full_sweep' : 'metrics_only';
            }
            var notes = String(callOpts.notes || callOpts.displayName || '').trim();
            if (notes && notes.toLowerCase() !== normKey.toLowerCase()) body.notes = notes;
            if (folderId) body.added_from_folder_id = folderId;
            res = await win.PAE.apiJson('/api/watchlist', { method: 'POST', json: body });
          }

          if (!res.ok) {
            if (!alreadyWatched && type === 'creator' && (res.status === 422 || isPersonalAccountRejection(res.status, res.data))) {
              notify(this, (res.data && res.data.message) || 'Personal Pinterest accounts cannot be added to Watchlist.', 'warning');
              if (typeof opts.onPersonalAccount === 'function') opts.onPersonalAccount.call(this, normKey, res.data);
              if (typeof this.markCreatorPersonal === 'function') this.markCreatorPersonal(normKey);
              return false;
            }
            var errMsg = (res.data && (res.data.message || res.data.error)) || res.error || (alreadyWatched ? 'Could not remove from Watchlist.' : 'Could not add to Watchlist.');
            notify(this, errMsg, 'error');
            return false;
          }

          var nextWatched = !alreadyWatched;
          this.setWatchlistKeyState(type, normKey, nextWatched);
          var label = formatWatchlistEntityLabel(type, normKey, callOpts.displayName);
          notify(this, nextWatched ? ('Added ' + label + ' to Watchlist.') : ('Removed ' + label + ' from Watchlist.'), nextWatched ? 'success' : 'info');

          var shouldEmitCounts = callOpts.emitCampaignCounts !== undefined ? Boolean(callOpts.emitCampaignCounts) : Boolean(opts.emitCampaignCounts);
          if (shouldEmitCounts && folderId && win.PAE && typeof win.PAE.emitCampaignCountsUpdated === 'function') {
            win.PAE.emitCampaignCountsUpdated({
              folder_id: folderId,
              action: nextWatched ? 'watchlist_added' : 'watchlist_removed',
              entity_type: type,
              entity_key: normKey
            });
          }
          var detail = { entityType: type, entityKey: normKey, watched: nextWatched, folderId: folderId, data: res.data };
          if (typeof opts.onChanged === 'function') opts.onChanged.call(this, detail);
          if (typeof callOpts.onChanged === 'function') callOpts.onChanged.call(this, detail);
          return true;
        } finally {
          var cleared = Object.assign({}, this.watchlistBusy || {});
          delete cleared[compKey];
          this.watchlistBusy = cleared;
          if (win.PAE && typeof win.PAE.scheduleIconRefresh === 'function') win.PAE.scheduleIconRefresh(this);
        }
      },

      toggleWatchlist: function(entityType, entityKey, optsOrDisplayName, sweepMode) {
        return this.toggleWatchlistEntity(entityType, entityKey, optsOrDisplayName, sweepMode);
      }
    };
  }

  function dedupeVisualFeedPins(pins) {
    var seen = new Set();
    return (Array.isArray(pins) ? pins : []).filter(function(p) {
      var pid = String((p && (p.id || p.pin_id)) || '').trim();
      if (!pid) return true;
      if (seen.has(pid)) return false;
      seen.add(pid);
      return true;
    });
  }

  function normalizeVisualFeedMeta(data, fallback) {
    var d = data && typeof data === 'object' ? data : {};
    var fb = fallback && typeof fallback === 'object' ? fallback : {};
    var isPers = Boolean(d.is_personal_account);
    var srcUser = d.creator || d.user || null;
    var srcBoard = d.board && typeof d.board === 'object' ? d.board : null;
    var compId = d.competitor_id
      || (srcBoard && srcBoard.competitor_id)
      || (srcUser && (srcUser.competitor_id || srcUser.id))
      || (fb.isBoard && fb.competitorId ? fb.competitorId : null)
      || null;
    var isEnrolled;
    if (typeof d.is_enrolled_competitor === 'boolean') {
      isEnrolled = Boolean(!isPers && d.is_enrolled_competitor);
    } else if (fb.isBoard && typeof fb.isEnrolled === 'boolean') {
      isEnrolled = Boolean(!isPers && (fb.isEnrolled || (compId && d.is_tracked_in_workspace === true)));
    } else {
      isEnrolled = Boolean(!isPers && compId && d.is_tracked_in_workspace !== false);
    }
    var canTrackPins = typeof d.can_track_pins === 'boolean'
      ? Boolean(!isPers && d.can_track_pins)
      : Boolean(!isPers && isEnrolled);
    return {
      competitor_id: compId,
      is_tracked_in_workspace: typeof d.is_tracked_in_workspace === 'boolean' ? d.is_tracked_in_workspace : Boolean(isEnrolled),
      is_enrolled_competitor: isEnrolled,
      preview_only: typeof d.preview_only === 'boolean' ? d.preview_only : Boolean(!isEnrolled),
      is_personal_account: isPers,
      account_classification: d.account_classification || (isPers ? 'personal' : ''),
      can_track_creator: Boolean(!isPers && !isEnrolled && d.can_track_creator),
      can_track_pins: canTrackPins
    };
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

  async function runCampaignHeaderAction(state, kind, fid, nbDisabled, toastFn) {
    if (!fid || !state) return;
    var isHunt = kind === 'hunt';
    var toast = function(m, t) { if (typeof toastFn === 'function') toastFn(m, t); else if (win.PAE && typeof win.PAE.toast === 'function') win.PAE.toast(m, t); };
    if (isHunt && nbDisabled) { toast('Newborn discovery crawl is disabled for this campaign. Enable it in Campaign Settings to run a hunt.', 'warning'); return; }
    if ((isHunt && state.hdrHunting) || (!isHunt && state.hdrAuditing)) return;
    if (isHunt) state.hdrHunting = true; else state.hdrAuditing = true;
    var res = await win.PAE.apiJson('/api/folders/' + encodeURIComponent(fid) + (isHunt ? '/newborn-hunt' : '/dispatch-audit'), { method: 'POST', json: {} });
    if (isHunt) state.hdrHunting = false; else state.hdrAuditing = false;
    if (res.ok || res.status === 202) toast((res.data && res.data.message) || (isHunt ? 'Newborn hunt queued for this campaign' : 'Fleet audit dispatched for this campaign'), 'success');
    else toast(res.error || ('Request failed (HTTP ' + res.status + ')'), res.status === 409 ? 'warning' : 'error');
  }

  win.PAE = Object.assign({}, win.PAE || {}, {
    normalizeWatchlistEntityKey: normalizeWatchlistEntityKey,
    buildWatchlistKey: buildWatchlistKey,
    hydrateWatchlistKeys: hydrateWatchlistKeys,
    isPersonalAccountRejection: isPersonalAccountRejection,
    createWatchlistToggleMixin: createWatchlistToggleMixin,
    dedupeVisualFeedPins: dedupeVisualFeedPins,
    normalizeVisualFeedMeta: normalizeVisualFeedMeta,
    downloadHdAsset: downloadHdAsset,
    runCampaignHeaderAction: runCampaignHeaderAction
  });
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
