/**
 * Pin Arbitrage Engine — Unified Age & Date Formatters
 * (`public/shell/pae-dates.js`)
 *
 * Standalone browser script concatenated into `/pae-shell.js` by `src/ui/shell-asset.mjs`.
 */
(function initPaeDates(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  var EM_DASH = '\u2014';
  var EN_DASH = '\u2013';

  function isBlankInput(val) {
    return val === null || val === undefined || val === '' || (typeof val === 'string' && val.trim() === '');
  }

  function formatIntFallback(val) {
    if (win.PAE && typeof win.PAE.formatNumber === 'function') return win.PAE.formatNumber(val);
    var n = Number(val);
    return Number.isFinite(n) ? (Math.round(n) || 0).toLocaleString('en-US') : EM_DASH;
  }

  function toDaysFromInput(daysOrDate) {
    if (isBlankInput(daysOrDate)) return null;
    if (typeof daysOrDate === 'number') return Number.isFinite(daysOrDate) ? daysOrDate : null;
    if (typeof daysOrDate === 'string' && /^-?\d+(\.\d+)?$/.test(daysOrDate.trim())) {
      var parsedNum = Number(daysOrDate);
      return Number.isFinite(parsedNum) ? parsedNum : null;
    }
    var ms = new Date(daysOrDate).getTime();
    return Number.isNaN(ms) ? null : Math.max(0, Math.floor((Date.now() - ms) / 86400000));
  }

  function formatAgeDaysRounded(days) {
    var rounded = Math.round(days);
    return rounded >= 365 ? ((days / 365).toFixed(1) + 'y') : (rounded + 'd');
  }

  function formatUniversalAge(daysOrDate) {
    var days = toDaysFromInput(daysOrDate);
    if (days === null || !Number.isFinite(days)) return EM_DASH;
    if (days < 0) days = 0;
    return formatAgeDaysRounded(days);
  }

  function formatStrictUniversalAge(daysOrDate) {
    var days = toDaysFromInput(daysOrDate);
    if (days === null || !Number.isFinite(days)) return EM_DASH;
    var diffDays = Math.max(0, Math.floor(days));
    return diffDays >= 365 ? ((diffDays / 365).toFixed(1) + 'y') : (diffDays + 'd');
  }

  function formatAge(daysOrDate, options) {
    if (options && options.months === true) {
      var days = toDaysFromInput(daysOrDate);
      if (days === null || !Number.isFinite(days)) return EM_DASH;
      var d = Math.max(0, Math.floor(days));
      if (d < 30) return d + 'd';
      if (d < 365) return Math.floor(d / 30) + 'mo';
      return (d / 365).toFixed(1) + 'y';
    }
    return formatUniversalAge(daysOrDate);
  }

  function formatAgeDays(days, options) {
    var emptyLabel = (options && typeof options.emptyLabel === 'string') ? options.emptyLabel : EM_DASH;
    if (isBlankInput(days)) return emptyLabel;
    var n = Number(days);
    return (!Number.isFinite(n) || n < 0) ? emptyLabel : formatUniversalAge(Math.floor(n));
  }

  function formatDomainAge(daysOrFacts, options) {
    if (daysOrFacts && typeof daysOrFacts === 'object') {
      if (daysOrFacts.age_years != null && Number.isFinite(Number(daysOrFacts.age_years))) {
        var yr = Number(daysOrFacts.age_years).toFixed(1) + ' yrs';
        return daysOrFacts.domain_created_at ? (yr + ' (' + String(daysOrFacts.domain_created_at).slice(0, 4) + ')') : yr;
      }
      if (daysOrFacts.age_days != null && Number.isFinite(Number(daysOrFacts.age_days))) return formatIntFallback(daysOrFacts.age_days) + ' days';
      return daysOrFacts.age_status || 'unchecked';
    }
    return formatAgeDays(daysOrFacts, options);
  }

  function formatAgeRange(minDays, maxDays, newestIso, oldestIso) {
    var lo = !isBlankInput(minDays) && Number.isFinite(Number(minDays)) ? Number(minDays) : null;
    var hi = !isBlankInput(maxDays) && Number.isFinite(Number(maxDays)) ? Number(maxDays) : null;
    if (lo === null && newestIso) { var tn = new Date(newestIso).getTime(); if (Number.isFinite(tn)) lo = Math.max(0, Math.floor((Date.now() - tn) / 86400000)); }
    if (hi === null && oldestIso) { var to = new Date(oldestIso).getTime(); if (Number.isFinite(to)) hi = Math.max(0, Math.floor((Date.now() - to) / 86400000)); }
    if (lo === null && hi === null) return EM_DASH;
    if (lo === null) lo = hi;
    if (hi === null) hi = lo;
    if (lo > hi) { var tmp = lo; lo = hi; hi = tmp; }
    return lo === hi ? formatAgeDays(lo) : (formatAgeDays(lo) + EN_DASH + formatAgeDays(hi));
  }

  function computePinAgeDays(iso) {
    if (!iso) return null;
    var t = new Date(iso).getTime();
    if (!Number.isFinite(t)) return null;
    var days = (Date.now() - t) / 86400000;
    return days >= 0 ? Math.max(0.05, Number(days.toFixed(1))) : null;
  }

  function formatRootAge(ageDays) {
    if (isBlankInput(ageDays)) return EM_DASH;
    var n = Number(ageDays);
    if (!Number.isFinite(n) || n < 0) return EM_DASH;
    if (n < 1) return Math.max(1, Math.round(n * 24)) + 'h';
    return formatAgeDaysRounded(n);
  }

  function formatPinAgeLabel(pin) {
    if (!pin || typeof pin !== 'object') return EM_DASH;
    var rawDays = pin.pin_age_days !== undefined ? pin.pin_age_days : pin.age_days;
    if (!isBlankInput(rawDays)) return formatUniversalAge(Number(rawDays));
    return pin.created_at_pinterest ? formatUniversalAge(pin.created_at_pinterest) : EM_DASH;
  }

  function getPinAgeBadgeFromDays(days, dateStr) {
    if (!isBlankInput(days) && Number.isFinite(Number(days))) {
      var diffDays = Math.max(0, Math.floor(Number(days)));
      var dateNote = dateStr ? (' (' + String(dateStr).slice(0, 10) + ')') : '';
      return {
        label: diffDays >= 365 ? formatAgeDays(diffDays) : (diffDays + 'd'),
        title: 'Created ' + diffDays + ' days ago' + dateNote,
        class: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 border border-slate-200 dark:border-slate-700'
      };
    }
    return getPinAgeBadge(dateStr);
  }

  function getPinAgeBadge(dateStr) {
    if (!dateStr) return null;
    var d = new Date(dateStr);
    return Number.isNaN(d.getTime()) ? null : getPinAgeBadgeFromDays(Math.max(0, Math.floor((Date.now() - d.getTime()) / 86400000)), dateStr);
  }

  function formatDate(date) {
    if (!date) return EM_DASH;
    try { var d = new Date(date); return Number.isNaN(d.getTime()) ? String(date).slice(0, 10) : d.toISOString().slice(0, 10); } catch (_) { return String(date).slice(0, 10); }
  }
  function formatShortDate(raw) {
    if (!raw) return EM_DASH;
    var d = new Date(raw);
    return Number.isNaN(d.getTime()) ? EM_DASH : d.toISOString().slice(0, 10);
  }
  function formatUtcDateOnly(iso) {
    if (!iso) return '';
    try { var d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10); } catch (_) { return ''; }
  }
  function formatLocaleDate(date, emptyLabel) {
    var fb = typeof emptyLabel === 'string' ? emptyLabel : EM_DASH;
    if (!date) return fb;
    var dt = new Date(date);
    if (Number.isNaN(dt.getTime())) return fb;
    try { return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }); } catch (_) { return dt.toISOString().slice(0, 10); }
  }
  function formatSnapshotDate(dateStr) { return formatLocaleDate(dateStr, EM_DASH); }
  function formatPublishedUtc(raw) {
    if (!raw || typeof raw === 'boolean') return EM_DASH;
    var d = new Date(raw);
    if (Number.isNaN(d.getTime())) return EM_DASH;
    return String(d.getUTCFullYear()).padStart(4, '0') + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0') + ' ' + String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0') + ' UTC';
  }
  function formatShortTimestamp(iso) {
    if (!iso) return EM_DASH;
    try { var d = new Date(iso); return Number.isNaN(d.getTime()) ? EM_DASH : (d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) + ' ' + d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC'); } catch (_) { return EM_DASH; }
  }
  function formatRelativeTime(d, emptyLabel) {
    if (!d) return typeof emptyLabel === 'string' ? emptyLabel : 'Never';
    var dt = new Date(d);
    if (Number.isNaN(dt.getTime())) return EM_DASH;
    var diffMin = Math.floor((Date.now() - dt.getTime()) / 60000);
    if (diffMin < 1) return 'Just now';
    if (diffMin < 60) return diffMin + 'm ago';
    var hrs = Math.floor(diffMin / 60);
    return hrs < 24 ? (hrs + 'h ago') : (Math.floor(hrs / 24) + 'd ago');
  }
  function formatCookieCheckedAt(iso) {
    if (!iso) return EM_DASH;
    try { var dt = new Date(iso); return Number.isNaN(dt.getTime()) ? String(iso) : (dt.toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC'); } catch (_) { return String(iso); }
  }
  function formatPromotedDate(iso) {
    var ms = iso ? Date.parse(iso) : NaN;
    if (!Number.isFinite(ms)) return EM_DASH;
    try { return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }); } catch (_) { return formatDate(iso); }
  }
  function formatScheduleTimestamp(iso, emptyLabel) {
    var fb = typeof emptyLabel === 'string' ? emptyLabel : 'Never';
    var ms = iso ? Date.parse(iso) : NaN;
    if (!Number.isFinite(ms)) return fb;
    try { return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }); } catch (_) { return String(iso).slice(0, 10); }
  }

  var dateExports = {
    formatUniversalAge: formatUniversalAge, formatStrictUniversalAge: formatStrictUniversalAge, formatAge: formatAge,
    formatDomainAge: formatDomainAge, formatAgeDays: formatAgeDays, formatAgeRange: formatAgeRange,
    computePinAgeDays: computePinAgeDays, formatRootAge: formatRootAge, formatPinAgeLabel: formatPinAgeLabel,
    getPinAgeBadgeFromDays: getPinAgeBadgeFromDays, getPinAgeBadge: getPinAgeBadge,
    formatDate: formatDate, formatShortDate: formatShortDate, formatUtcDateOnly: formatUtcDateOnly,
    formatLocaleDate: formatLocaleDate, formatSnapshotDate: formatSnapshotDate,
    formatPublishedUtc: formatPublishedUtc, formatUtcDateTime: formatPublishedUtc,
    formatShortTimestamp: formatShortTimestamp, formatRelativeTime: formatRelativeTime,
    formatCookieCheckedAt: formatCookieCheckedAt, formatPromotedDate: formatPromotedDate,
    formatScheduleTimestamp: formatScheduleTimestamp
  };

  win.PAEFormatters = Object.assign({}, win.PAEFormatters || {}, dateExports);
  win.PAE = Object.assign({}, win.PAE || {}, dateExports);
  if (!win.formatUniversalAge) win.formatUniversalAge = formatUniversalAge;
  if (!win.formatAge) win.formatAge = formatAge;
  if (!win.formatDate) win.formatDate = formatDate;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
