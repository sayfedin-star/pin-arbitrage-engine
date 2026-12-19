/**
 * Pin Arbitrage Engine — Reactive Campaign Header Bus (`[B5]`)
 * (`public/shell/pae-header-bus.js`)
 *
 * Standalone browser script concatenated into `/pae-shell.js` by `src/ui/shell-asset.mjs`.
 * Synchronizes `activeFolder` / `foldersList` / `folders` header counts across Campaign Rooms
 * on `pae:campaign-counts-updated` events while strictly enforcing `folder_id` isolation.
 */
(function initPaeHeaderBus(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  var HEADER_COUNTER_KEYS = [
    'unique_pins_count',
    'promoted_ads_count',
    'keyword_count',
    'taxonomy_terms_count',
    'discovered_creator_count',
    'domain_count',
    'pinned_domain_count',
    'newborn_inbox_count',
    'pin_graph_seeds_count'
  ];

  function invalidateFoldersBootstrap() {
    if (win.PAE && typeof win.PAE.invalidateBootstrap === 'function') {
      try { win.PAE.invalidateBootstrap('folders'); } catch (_) {}
    }
  }

  function emitCampaignCountsUpdated(detail) {
    if (!detail || typeof detail !== 'object') return false;
    var fid = detail.folder_id == null ? '' : String(detail.folder_id).trim();
    if (!fid) return false;
    invalidateFoldersBootstrap();
    var payload = Object.assign({}, detail, {
      folder_id: fid,
      workspace_id: Number(detail.workspace_id || win.__PAE_ACTIVE_WORKSPACE_ID__ || 0) || null
    });
    if (typeof win.dispatchEvent === 'function') {
      var ev = null;
      if (typeof CustomEvent === 'function') {
        ev = new CustomEvent('pae:campaign-counts-updated', { detail: payload });
      } else if (typeof win.CustomEvent === 'function') {
        ev = new win.CustomEvent('pae:campaign-counts-updated', { detail: payload });
      } else {
        ev = { type: 'pae:campaign-counts-updated', detail: payload };
      }
      try {
        win.dispatchEvent(ev);
        return true;
      } catch (_) {}
    }
    return false;
  }

  function mergeHeaderCounts(existingFolder, detailFolder, detailCounts) {
    var out = {};
    var sources = [
      existingFolder && existingFolder.header_counts,
      detailFolder,
      detailFolder && detailFolder.header_counts,
      detailCounts
    ];
    for (var s = 0; s < sources.length; s++) {
      var src = sources[s];
      if (!src || typeof src !== 'object') continue;
      for (var k = 0; k < HEADER_COUNTER_KEYS.length; k++) {
        var key = HEADER_COUNTER_KEYS[k];
        if (src[key] !== undefined && src[key] !== null) out[key] = src[key];
      }
    }
    return out;
  }

  function buildUpdatedFolder(existingFolder, detail, mergedCounts, currentId) {
    var next = Object.assign(
      {},
      existingFolder && typeof existingFolder === 'object' ? existingFolder : {},
      detail.folder && typeof detail.folder === 'object' ? detail.folder : {}
    );
    if (next.id === undefined || next.id === null || next.id === '') {
      next.id = Number.isFinite(Number(currentId)) && /^\d+$/.test(currentId) ? Number(currentId) : currentId;
    }
    for (var i = 0; i < HEADER_COUNTER_KEYS.length; i++) {
      var k = HEADER_COUNTER_KEYS[i];
      if (mergedCounts[k] !== undefined) next[k] = mergedCounts[k];
    }
    if (mergedCounts.discovered_creator_count !== undefined && next.creator_count === undefined) {
      next.creator_count = mergedCounts.discovered_creator_count;
    }
    next.header_counts = mergedCounts;
    return next;
  }

  function updateFolderList(ctx, listKey, currentId, detail, mergedCounts) {
    var arr = ctx[listKey];
    if (!Array.isArray(arr) || arr.length === 0) return null;
    var matchedExisting = null;
    var replaced = false;
    var nextArr = new Array(arr.length);
    for (var i = 0; i < arr.length; i++) {
      var item = arr[i];
      if (item && String(item.id) === currentId) {
        matchedExisting = item;
        nextArr[i] = buildUpdatedFolder(item, detail, mergedCounts, currentId);
        replaced = true;
      } else {
        nextArr[i] = item;
      }
    }
    if (!replaced) return null;
    var wasFrozen = Object.isFrozen(arr);
    ctx[listKey] = (wasFrozen && win.PAE && typeof win.PAE.freezeRows === 'function')
      ? win.PAE.freezeRows(nextArr)
      : nextArr;
    return matchedExisting;
  }

  function applyCampaignCountsEvent(ctx, detail, fallbackFolderId) {
    if (!ctx || typeof ctx !== 'object' || !detail || typeof detail !== 'object') return false;
    var activeWid = Number(win.__PAE_ACTIVE_WORKSPACE_ID__ || 0) || null;
    var eventWid = Number(detail.workspace_id || 0) || null;
    if (activeWid && eventWid && eventWid !== activeWid) return false;
    var rawCtxId = ctx.activeFolderId || ctx.scopedFolderId || (ctx.activeFolder && ctx.activeFolder.id) || fallbackFolderId || '';
    var currentId = String(rawCtxId == null ? '' : rawCtxId).trim();
    var eventFolderId = detail.folder_id == null ? '' : String(detail.folder_id).trim();
    if (!currentId || !eventFolderId || eventFolderId !== currentId) return false;

    invalidateFoldersBootstrap();

    var baseFolder = (ctx.activeFolder && typeof ctx.activeFolder === 'object' && String(ctx.activeFolder.id || currentId) === currentId)
      ? ctx.activeFolder
      : null;
    var mergedCounts = mergeHeaderCounts(baseFolder, detail.folder, detail.header_counts);
    var matchedFromList = null;
    var listKeys = ['foldersList', 'folders', 'allFolders'];
    for (var li = 0; li < listKeys.length; li++) {
      var hit = updateFolderList(ctx, listKeys[li], currentId, detail, mergedCounts);
      if (hit && !matchedFromList) matchedFromList = hit;
    }

    var desc = Object.getOwnPropertyDescriptor(ctx, 'activeFolder');
    if (!desc || desc.writable || typeof desc.set === 'function') {
      var seed = baseFolder || matchedFromList;
      if (!seed && detail.folder && typeof detail.folder === 'object') seed = detail.folder;
      var updated = buildUpdatedFolder(seed, detail, mergedCounts, currentId);
      if (Object.keys(mergedCounts).length > 0 || detail.folder) {
        ctx.activeFolder = updated;
      }
    }
    return true;
  }

  win.PAE = Object.assign({}, win.PAE || {}, {
    emitCampaignCountsUpdated: emitCampaignCountsUpdated,
    applyCampaignCountsEvent: applyCampaignCountsEvent
  });
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
