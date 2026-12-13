/**
 * Pin Arbitrage Engine — Reusable Client Table Helpers & Mixin
 * (`public/shell/pae-table-mixin.js`)
 *
 * Standalone browser script concatenated into `/pae-shell.js` by `src/ui/shell-asset.mjs`.
 * Provides pure sorting, pagination, bulk-selection, filter-reset, and formula-safe CSV
 * export helpers on `window.PAE.Table` and `window.PAE.createTableMixin()`.
 */
(function initPaeTableMixin(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  var DEFAULT_ASC_COLS = ['keyword', 'domain', 'name', 'title', 'username', 'handle'];

  function paeToggleSort(currentCol, currentDir, nextCol, options) {
    var opts = options && typeof options === 'object' ? options : {};
    var defaultCol = typeof opts.defaultCol === 'string' && opts.defaultCol ? opts.defaultCol : 'default';
    var defaultDir = opts.defaultDir === 'asc' ? 'asc' : 'desc';
    var ascCols = Array.isArray(opts.ascDefaultCols) ? opts.ascDefaultCols : DEFAULT_ASC_COLS;
    var target = String(nextCol || '').trim();
    if (!target || target === defaultCol) {
      return { sortBy: defaultCol, sortDir: defaultDir };
    }
    if (currentCol === target) {
      return { sortBy: target, sortDir: currentDir === 'asc' ? 'desc' : 'asc' };
    }
    var initialDir = ascCols.indexOf(target) !== -1 ? 'asc' : (opts.initialDir === 'asc' ? 'asc' : 'desc');
    return { sortBy: target, sortDir: initialDir };
  }

  function paeGetSortIndicator(activeCol, activeDir, col) {
    if (activeCol !== col) return '\u21C5';
    return activeDir === 'asc' ? '\u2191' : '\u2193';
  }

  function paeGetAriaSort(activeCol, activeDir, col) {
    if (activeCol !== col) return 'none';
    return activeDir === 'asc' ? 'ascending' : 'descending';
  }

  function paeTotalPages(totalItems, pageSize) {
    var total = Math.max(0, Math.floor(Number(totalItems) || 0));
    var size = Math.max(1, Math.floor(Number(pageSize) || 10));
    return Math.max(1, Math.ceil(total / size));
  }

  function paeClampPage(currentPage, totalPages) {
    var total = Math.max(1, Math.floor(Number(totalPages) || 1));
    var cur = Math.max(1, Math.floor(Number(currentPage) || 1));
    return Math.min(cur, total);
  }

  function paePaginateRows(rows, currentPage, pageSize) {
    var list = Array.isArray(rows) ? rows : [];
    var size = Math.max(1, Math.floor(Number(pageSize) || 10));
    var totalPages = paeTotalPages(list.length, size);
    var page = paeClampPage(currentPage, totalPages);
    var startIdx = (page - 1) * size;
    var items = list.slice(startIdx, startIdx + size);
    return {
      items: items,
      page: page,
      pageSize: size,
      total: list.length,
      totalPages: totalPages,
      start: list.length > 0 ? (startIdx + 1) : 0,
      end: Math.min(list.length, startIdx + size),
      hasPrev: page > 1,
      hasNext: page < totalPages
    };
  }

  function paeSlicePage(rows, currentPage, pageSize) {
    return paePaginateRows(rows, currentPage, pageSize).items;
  }

  function paeFormatPageRange(totalItems, currentPage, pageSize) {
    var total = Math.max(0, Math.floor(Number(totalItems) || 0));
    if (total === 0) return 'Showing 0 of 0';
    var size = Math.max(1, Math.floor(Number(pageSize) || 10));
    var totalPages = paeTotalPages(total, size);
    var page = paeClampPage(currentPage, totalPages);
    var start = (page - 1) * size + 1;
    var end = Math.min(total, start + size - 1);
    return 'Showing ' + start + '\u2013' + end + ' of ' + total;
  }

  function paeBuildPaginationItems(currentPage, totalPages, maxButtons) {
    var total = Math.max(1, Math.floor(Number(totalPages) || 1));
    var cur = paeClampPage(currentPage, total);
    var cap = Math.max(5, Math.floor(Number(maxButtons) || 7));
    if (total <= cap) {
      var simple = [];
      for (var i = 1; i <= total; i++) {
        simple.push({ key: 'p-' + i, page: i, label: String(i), isEllipsis: false });
      }
      return simple;
    }
    var tokens = [1];
    var start = Math.max(2, cur - 1);
    var end = Math.min(total - 1, cur + 1);
    if (start > 2) tokens.push('left');
    for (var p = start; p <= end; p++) tokens.push(p);
    if (end < total - 1) tokens.push('right');
    tokens.push(total);
    return tokens.map(function(tok) {
      return typeof tok === 'number'
        ? { key: 'p-' + tok, page: tok, label: String(tok), isEllipsis: false }
        : { key: 'e-' + tok, page: null, label: '...', isEllipsis: true };
    });
  }

  function normalizeSelectionId(val) {
    return val === null || val === undefined ? '' : String(val).trim();
  }

  function buildSelectionSet(list) {
    var set = {};
    if (!Array.isArray(list)) return set;
    for (var i = 0; i < list.length; i++) {
      var id = normalizeSelectionId(list[i]);
      if (id) set[id] = true;
    }
    return set;
  }

  function paeToggleSelectId(selectedList, id) {
    var list = Array.isArray(selectedList) ? selectedList.slice() : [];
    var target = normalizeSelectionId(id);
    if (!target) return list;
    var out = [];
    var existed = false;
    for (var i = 0; i < list.length; i++) {
      var cur = normalizeSelectionId(list[i]);
      if (cur === target) {
        existed = true;
      } else if (cur) {
        out.push(list[i]);
      }
    }
    if (!existed) out.push(id);
    return out;
  }

  function paeIsAllVisibleSelected(selectedList, visibleIds) {
    if (!Array.isArray(visibleIds) || visibleIds.length === 0) return false;
    var selectedSet = buildSelectionSet(selectedList);
    var checkedCount = 0;
    for (var i = 0; i < visibleIds.length; i++) {
      var id = normalizeSelectionId(visibleIds[i]);
      if (!id) continue;
      checkedCount++;
      if (!selectedSet[id]) return false;
    }
    return checkedCount > 0;
  }

  function paeToggleSelectAllVisible(selectedList, visibleIds) {
    var list = Array.isArray(selectedList) ? selectedList.slice() : [];
    if (!Array.isArray(visibleIds) || visibleIds.length === 0) return list;
    var visibleSet = buildSelectionSet(visibleIds);
    if (paeIsAllVisibleSelected(list, visibleIds)) {
      return list.filter(function(item) {
        return !visibleSet[normalizeSelectionId(item)];
      });
    }
    var seen = buildSelectionSet(list);
    for (var i = 0; i < visibleIds.length; i++) {
      var raw = visibleIds[i];
      var key = normalizeSelectionId(raw);
      if (key && !seen[key]) {
        seen[key] = true;
        list.push(raw);
      }
    }
    return list;
  }

  function paeClearSelection() {
    return [];
  }

  function cloneFilterDefault(val) {
    if (Array.isArray(val)) return val.slice();
    if (val && typeof val === 'object') return Object.assign({}, val);
    return val;
  }

  function paeResetFilters(target, defaults) {
    if (!target || typeof target !== 'object' || !defaults || typeof defaults !== 'object') return target;
    var keys = Object.keys(defaults);
    for (var i = 0; i < keys.length; i++) {
      target[keys[i]] = cloneFilterDefault(defaults[keys[i]]);
    }
    return target;
  }

  function csvSafeCellFallback(val) {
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

  function paeExportCsv(filename, rows, options) {
    if (win.PAE && typeof win.PAE.downloadCsv === 'function') {
      return win.PAE.downloadCsv(filename, rows, options);
    }
    var opts = options && typeof options === 'object' ? options : {};
    var list = Array.isArray(rows) ? rows : [];
    var lines = [];
    if (Array.isArray(opts.headers) && opts.headers.length > 0) {
      lines.push(opts.headers.map(csvSafeCellFallback).join(','));
    }
    for (var i = 0; i < list.length; i++) {
      var row = list[i];
      if (Array.isArray(row)) {
        lines.push(row.map(csvSafeCellFallback).join(','));
      } else if (row && typeof row === 'object') {
        var cols = Array.isArray(opts.columns) && opts.columns.length > 0 ? opts.columns : Object.keys(row);
        if (i === 0 && lines.length === 0 && opts.includeHeaders !== false) {
          lines.push(cols.map(csvSafeCellFallback).join(','));
        }
        lines.push(cols.map(function(col) { return csvSafeCellFallback(row[col]); }).join(','));
      } else {
        lines.push(csvSafeCellFallback(row));
      }
    }
    return lines.join('\n');
  }

  var tableApi = {
    paeToggleSort: paeToggleSort,
    paeGetSortIndicator: paeGetSortIndicator,
    paeGetAriaSort: paeGetAriaSort,
    paeTotalPages: paeTotalPages,
    paeClampPage: paeClampPage,
    paePaginateRows: paePaginateRows,
    paeSlicePage: paeSlicePage,
    paeFormatPageRange: paeFormatPageRange,
    paeBuildPaginationItems: paeBuildPaginationItems,
    paeToggleSelectId: paeToggleSelectId,
    paeIsAllVisibleSelected: paeIsAllVisibleSelected,
    paeToggleSelectAllVisible: paeToggleSelectAllVisible,
    paeClearSelection: paeClearSelection,
    paeResetFilters: paeResetFilters,
    paeExportCsv: paeExportCsv
  };

  function createTableMixin() {
    return {
      paeToggleSort: paeToggleSort,
      paeGetSortIndicator: paeGetSortIndicator,
      paeGetAriaSort: paeGetAriaSort,
      paeTotalPages: paeTotalPages,
      paeClampPage: paeClampPage,
      paePaginateRows: paePaginateRows,
      paeSlicePage: paeSlicePage,
      paeFormatPageRange: paeFormatPageRange,
      paeBuildPaginationItems: paeBuildPaginationItems,
      paeToggleSelectId: paeToggleSelectId,
      paeIsAllVisibleSelected: paeIsAllVisibleSelected,
      paeToggleSelectAllVisible: paeToggleSelectAllVisible,
      paeClearSelection: paeClearSelection,
      paeResetFilters: function(defaults) {
        return paeResetFilters(this, defaults);
      },
      paeExportCsv: paeExportCsv
    };
  }

  var tableExports = {
    Table: tableApi,
    createTableMixin: createTableMixin
  };

  win.PAE = Object.assign({}, win.PAE || {}, tableExports);
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
