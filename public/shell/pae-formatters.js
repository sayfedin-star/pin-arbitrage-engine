/**
 * Pin Arbitrage Engine — Unified Studio Formatters & Canonical Link Builders
 * (`public/shell/pae-formatters.js`)
 *
 * Standalone browser script concatenated into `/pae-shell.js` right after `pae-sanitize.js`.
 * Unifies number/ceiling, unclamped signed %/trend growth, velocity, age/date, and canonical
 * Pinterest/studio URL formatting across all studios without breaking `PAEFormatters` parity.
 */
(function initPaeFormatters(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  var ZERO_BASELINE_GROWTH_SENTINEL = 1000000000;
  var TEN_MILLION_CLAMP = 10000000;
  var TEN_MILLION_SENTINEL = 10000001;
  var EM_DASH = '\u2014';
  var EN_DASH = '\u2013';

  function isBlankInput(val) { return val === null || val === undefined || val === '' || (typeof val === 'string' && val.trim() === ''); }
  function isZeroBaselineInfinity(val) { return val === Infinity || (typeof val === 'string' && val.trim().toLowerCase() === 'infinity'); }
  function parseNonNegInt(val) {
    if (isBlankInput(val)) return null;
    var n = Number(val);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
  }
  function decodeTextSafe(raw) {
    if (raw === null || raw === undefined) return '';
    var s = String(raw);
    return (win.PAE && typeof win.PAE.decodeHtmlEntities === 'function') ? win.PAE.decodeHtmlEntities(s) : s;
  }

  function formatNumber(val, options) {
    if (isBlankInput(val)) return EM_DASH;
    if (typeof val === 'object' && val !== null) {
      val = val.saves != null ? val.saves : (val.count != null ? val.count : (val.value != null ? val.value : (val.number != null ? val.number : null)));
      if (isBlankInput(val)) return EM_DASH;
    }
    var num = Number(val);
    if (!Number.isFinite(num)) return EM_DASH;
    if (options === true || Boolean(options && options.compact)) {
      var abs = Math.abs(num);
      var sign = num < 0 ? '-' : '';
      var dec = (options && typeof options === 'object' && options.decimals !== undefined) ? options.decimals : 1;
      if (abs >= 1000000000) return sign + (abs / 1000000000).toFixed(dec).replace(/\.0+$/, '') + 'B';
      if (abs >= 1000000) return sign + (abs / 1000000).toFixed(dec).replace(/\.0+$/, '') + 'M';
      if (abs >= 1000) return sign + (abs / 1000).toFixed(dec).replace(/\.0+$/, '') + 'K';
      var compRounded = Math.round(abs);
      return compRounded === 0 ? '0' : (sign + compRounded.toLocaleString('en-US'));
    }
    return (Math.round(num) || 0).toLocaleString('en-US');
  }

  function formatNumberSafe(val) {
    if (isBlankInput(val)) return '0';
    var num = Number(val);
    return Number.isFinite(num) ? (Math.round(num) || 0).toLocaleString('en-US') : '0';
  }
  function isTenMillionClampSentinel(val) {
    if (isBlankInput(val)) return false;
    if (typeof val === 'string') {
      var trimmed = val.trim().toLowerCase().replace(/,/g, '');
      if (trimmed === '10m+' || trimmed === '10.0m+' || trimmed === '10000000+' || trimmed === '10000001+') return true;
    }
    var num = Number(val);
    return Number.isFinite(num) && (num === TEN_MILLION_CLAMP || num === TEN_MILLION_SENTINEL);
  }
  function isAtMetricCap(val, explicitFlag) {
    var num = Number(val);
    if (!isBlankInput(val) && Number.isFinite(num) && num > TEN_MILLION_SENTINEL) return false;
    if (explicitFlag === true) return true;
    return isTenMillionClampSentinel(val);
  }
  function formatCeilingDelta(deltaVal, metricVal, options) {
    var opts = typeof options === 'string' ? { suffix: options } : (options && typeof options === 'object' ? options : {});
    if (isAtMetricCap(metricVal, opts.atCap) || (opts.prevVal !== undefined && isAtMetricCap(opts.prevVal))) {
      return opts.capLabel || EM_DASH;
    }
    return formatDelta(deltaVal, typeof opts.suffix === 'string' ? opts.suffix : '');
  }
  function formatUrlPinAgeLabel(item) {
    if (!item || typeof item !== 'object') return EM_DASH;
    if (typeof item.pin_age_label === 'string' && item.pin_age_label.trim()) return item.pin_age_label.trim();
    var pinCount = Number(item.pin_count || 0);
    if (pinCount <= 1) {
      var singleAge = item.latest_pin_age_days != null ? item.latest_pin_age_days
        : (item.newest_pin_at || item.oldest_pin_at || item.created_at_pinterest || item.age_span_days);
      var lbl = formatUniversalAge(singleAge);
      return lbl === EM_DASH ? EM_DASH : (lbl + ' old');
    }
    var latestLbl = formatUniversalAge(item.latest_pin_age_days != null ? item.latest_pin_age_days : item.newest_pin_at);
    var spanLbl = formatAgeDays(item.age_span_days);
    if (latestLbl !== EM_DASH && spanLbl !== EM_DASH) return 'Latest: ' + latestLbl + ' old \u00b7 Span: ' + spanLbl;
    return spanLbl;
  }
  function formatEnrollmentSourceBadge(source) {
    var s = String(source || '').trim().toLowerCase();
    if (!s || s === 'manual_filter' || s === 'manual' || s === 'quick_peek_pin' || s === 'manual_track') return 'Manual +Track';
    if (s === 'auto_serp' || s === 'auto_newborn' || s === 'auto' || s === 'auto_top20') return 'Auto Top-20';
    return s.replace(/_/g, ' ');
  }
  function extractCleanDomain(rawOrObj) {
    var raw = (rawOrObj && typeof rawOrObj === 'object')
      ? (rawOrObj.primary_verified_domain || rawOrObj.website_domain || rawOrObj.bio_domain || rawOrObj.domain || rawOrObj.website_url || rawOrObj.destination_url || '')
      : (rawOrObj == null ? '' : String(rawOrObj));
    var s = String(raw || '').trim();
    if (!s) return '';
    try {
      var u = new URL(/^https?:\/\//i.test(s) ? s : ('https://' + s));
      return u.hostname.toLowerCase().replace(/^www\./, '');
    } catch (_) {
      return s.toLowerCase().replace(/^https?:\/\/(?:www\.)?/i, '').split(/[/?#]/)[0].replace(/:\d+$/, '').replace(/^www\./, '');
    }
  }
  function formatCompactNum(val, decimals) { return formatNumber(val, { compact: true, decimals: decimals !== undefined ? decimals : 1 }); }
  function formatCeilingMetric(val, options) {
    if (isBlankInput(val)) return EM_DASH;
    if (isTenMillionClampSentinel(val)) return '10M+';
    var num = Number(val);
    if (!Number.isFinite(num)) return EM_DASH;
    var opts = options || {};
    return formatNumber(num, opts.compact ? { compact: true, decimals: opts.decimals } : undefined);
  }
  function fmtNum(val, options) { return formatCeilingMetric(val, options || { compact: true }); }
  function formatNullableCount(val) { return formatNumber(val); }
  function formatReach(val) { return fmtNum(val); }
  function formatCreatorMetric(val) { return formatCeilingMetric(val); }
  function formatKeywordSearchVolume(kwOrVal) {
    var n = parseNonNegInt((kwOrVal && typeof kwOrVal === 'object') ? kwOrVal.search_volume : kwOrVal);
    return n !== null ? formatNumber(n) : EM_DASH;
  }
  function formatPinTaxVolume(vol, status, hasMapping) {
    var num = parseNonNegInt(vol);
    if (num !== null) return formatNumber(num);
    var st = String(status || '').trim().toLowerCase();
    if (st === 'mapped' || hasMapping === true) return EM_DASH;
    return (st === 'unmapped' || st === 'not_found') ? 'Unmapped' : 'Pending';
  }
  function formatPinTaxBubbleVol(cap) {
    if (!cap) return EM_DASH;
    if (cap.is_needs_sync) return cap.status_label || 'Pending';
    var num = parseNonNegInt(cap.max_search_volume);
    return num !== null ? (formatNumber(num) + ' vol') : formatPinTaxVolume(null, cap.taxonomy_status || 'mapped', true);
  }
  function formatPinsPerUrl(val, suffix) {
    if (isBlankInput(val)) return EM_DASH;
    var n = Number(val);
    return (!Number.isFinite(n) || n <= 0) ? EM_DASH : (n + (suffix !== undefined ? String(suffix) : 'x'));
  }

  function formatTrendDeltaPct(val) {
    if (isBlankInput(val)) return EM_DASH;
    if (isZeroBaselineInfinity(val)) return '+10,000%+';
    var n = Number(val);
    if (!Number.isFinite(n)) return EM_DASH;
    var rounded = Math.round(n);
    if (rounded === ZERO_BASELINE_GROWTH_SENTINEL) return '+10,000%+';
    if (rounded === 0) return '0%';
    return (rounded > 0 ? '+' : '') + rounded.toLocaleString('en-US') + '%';
  }
  function formatSignedPct(val) { return formatTrendDeltaPct(val); }

  function formatSignedDelta(val, suffixOrOptions) {
    var opts = typeof suffixOrOptions === 'string'
      ? { suffix: suffixOrOptions, round: false }
      : (suffixOrOptions && typeof suffixOrOptions === 'object' ? suffixOrOptions : {});
    var emptyLabel = typeof opts.emptyLabel === 'string' ? opts.emptyLabel : EM_DASH;
    var suffix = typeof opts.suffix === 'string' ? opts.suffix : '';
    if (isBlankInput(val)) return emptyLabel;
    if (suffix === '%' || opts.percent === true) return formatTrendDeltaPct(val);
    if (isZeroBaselineInfinity(val)) return '+10,000%+';
    var num = Number(val);
    if (!Number.isFinite(num)) return emptyLabel;
    if (Math.round(num) === ZERO_BASELINE_GROWTH_SENTINEL) return '+10,000%+';
    var shouldRound = opts.round !== false;
    var absVal = shouldRound ? Math.round(Math.abs(num)) : Math.abs(num);
    if (absVal === 0) return '0' + suffix;
    var formatted = Boolean(opts.compact)
      ? formatNumber(absVal, { compact: true })
      : (shouldRound ? formatNumber(absVal) : absVal.toLocaleString('en-US'));
    return (num > 0 ? '+' : '-') + formatted + suffix;
  }
  function formatSignedGrowth(val, options) {
    return formatSignedDelta(val, options && typeof options === 'object' ? Object.assign({ compact: true }, options) : { compact: true });
  }
  function fmtSigned(val) { return formatSignedDelta(val, { compact: true }); }
  function formatDelta(val, suffix) { return formatSignedDelta(val, { suffix: typeof suffix === 'string' ? suffix : '' }); }

  function formatVelocity(vel, suffix) {
    var sfx = suffix || '/d';
    if (isBlankInput(vel)) return EM_DASH;
    var num = Number(vel);
    if (!Number.isFinite(num)) return EM_DASH;
    var abs = Math.abs(num);
    var isInt = Number.isInteger(num);
    var disp = isInt ? Math.round(abs) : Number(abs.toFixed(1));
    return disp === 0 ? ('0' + sfx) : ((num > 0 ? '+' : '-') + (isInt ? String(disp) : disp.toFixed(1)) + sfx);
  }
  function formatVelocityPill(val, options) {
    var opts = options && typeof options === 'object' ? options : {};
    var emptyLabel = typeof opts.emptyLabel === 'string' ? opts.emptyLabel : EM_DASH;
    if (isBlankInput(val)) return opts.isDay1Blocked ? (opts.day1Label || 'Day 1') : emptyLabel;
    return formatSignedDelta(val, { suffix: typeof opts.suffix === 'string' ? opts.suffix : '/d', compact: Boolean(opts.compact), emptyLabel: emptyLabel });
  }
  function formatVelocitySafe(val, pinOrOpts) {
    if (isBlankInput(val)) {
      if (pinOrOpts && typeof pinOrOpts === 'object') {
        if (pinOrOpts.is_day1_blocked) return pinOrOpts.day1Label || 'Day 1';
        if (typeof pinOrOpts.emptyLabel === 'string') return pinOrOpts.emptyLabel;
      }
      return EM_DASH;
    }
    return formatVelocity(val);
  }
  function formatLive24hVelocity(val) {
    if (isBlankInput(val)) return EM_DASH;
    var num = Number(val);
    if (!Number.isFinite(num)) return EM_DASH;
    if (num === 0) return '0/d';
    var fmt = Number.isInteger(num) ? String(num) : num.toFixed(1);
    return (num > 0 ? ('+' + fmt) : fmt) + '/d';
  }
  function formatRelatedVelocity(val) {
    if (isBlankInput(val)) return EM_DASH;
    var num = Number(val);
    if (!Number.isFinite(num)) return EM_DASH;
    var abs = Math.abs(num);
    var isInt = Math.abs(abs - Math.round(abs)) < 0.05;
    var rounded = isInt ? Math.round(abs) : Number(abs.toFixed(1));
    if (rounded === 0) return '0/d';
    var fmt = isInt ? formatNumber(rounded) : rounded.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    return (num > 0 ? '+' : '-') + fmt + '/d';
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
  function formatUniversalAge(daysOrDate) {
    var days = toDaysFromInput(daysOrDate);
    if (days === null || !Number.isFinite(days)) return EM_DASH;
    if (days < 0) days = 0;
    return days >= 365 ? ((days / 365.25).toFixed(1) + 'y') : (Math.round(days) + 'd');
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
      if (daysOrFacts.age_days != null && Number.isFinite(Number(daysOrFacts.age_days))) return formatNumber(daysOrFacts.age_days) + ' days';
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
    return n >= 365 ? ((n / 365).toFixed(1) + 'y') : (Math.round(n) + 'd');
  }
  function formatPinAgeLabel(pin) {
    if (!pin || typeof pin !== 'object') return EM_DASH;
    var rawDays = pin.pin_age_days !== undefined ? pin.pin_age_days : pin.age_days;
    if (!isBlankInput(rawDays)) return formatUniversalAge(Number(rawDays));
    return pin.created_at_pinterest ? formatUniversalAge(pin.created_at_pinterest) : EM_DASH;
  }
  function getPinAgeBadge(dateStr) {
    if (!dateStr) return null;
    var d = new Date(dateStr);
    return Number.isNaN(d.getTime()) ? null : getPinAgeBadgeFromDays(Math.max(0, Math.floor((Date.now() - d.getTime()) / 86400000)), dateStr);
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
    try { return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }); } catch (_) { return dt.toISOString().slice(0, 10); }
  }
  function formatSnapshotDate(dateStr) { return formatLocaleDate(dateStr, EM_DASH); }
  function formatPublishedUtc(raw) {
    if (!raw) return EM_DASH;
    var d = new Date(raw);
    if (Number.isNaN(d.getTime())) return EM_DASH;
    return String(d.getUTCFullYear()).padStart(4, '0') + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0') + ' ' + String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0') + ' UTC';
  }
  function formatShortTimestamp(iso) {
    if (!iso) return EM_DASH;
    try { var d = new Date(iso); return Number.isNaN(d.getTime()) ? EM_DASH : (d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })); } catch (_) { return EM_DASH; }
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
    try { var dt = new Date(iso); return Number.isNaN(dt.getTime()) ? String(iso) : dt.toLocaleString(); } catch (_) { return String(iso); }
  }
  function formatPromotedDate(iso) {
    var ms = iso ? Date.parse(iso) : NaN;
    if (!Number.isFinite(ms)) return EM_DASH;
    try { return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); } catch (_) { return formatDate(iso); }
  }
  function formatScheduleTimestamp(iso, emptyLabel) {
    var fb = typeof emptyLabel === 'string' ? emptyLabel : 'Never';
    var ms = iso ? Date.parse(iso) : NaN;
    if (!Number.isFinite(ms)) return fb;
    try { return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); } catch (_) { return String(iso).slice(0, 10); }
  }

  var RESERVED_KW_SEGMENTS = Object.create(null);
  'discovery,discovery-hub,folders,folder,campaign-folders,export,sync,batch,api,add,manage,import,domains,domain,keywords,keyword,accounts,creators,creator,pinarchive,fleet,pin,pins,board,boards,feed,search,topics,all-pins,winning-pins,links,overview,dashboard,related-pins,related_pins,seeds,intersections,archive,explorer,settings,admin,health,favicon.ico,robots.txt,assets,static,vendor,pulse,24h,newborn,radar,discover,campaigns,watchlist,login,logout,new,edit,create,update,delete,taxonomy,intake,trends,typeahead,visual-search,expansions,related-interests,compare,serp'.split(',').forEach(function(seg) { RESERVED_KW_SEGMENTS[seg] = 1; });

  function safeDecodeUri(raw, fallback) {
    var fb = fallback !== undefined ? String(fallback) : '';
    var str = typeof raw === 'string' ? raw : (typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : '');
    if (!str) return fb;
    if (str.indexOf('%') === -1) return str;
    try { return decodeURIComponent(str); } catch (_) { return fallback !== undefined ? fb : str; }
  }
  function toCanonicalKeywordSlug(raw) {
    var cand = (raw && typeof raw === 'object') ? String(raw.keyword_slug || raw.canonical_keyword || raw.slug || raw.keyword || raw.active_keyword || '') : (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : '');
    if (!cand) return '';
    var dec = decodeTextSafe(safeDecodeUri(cand, cand)).trim();
    if (!dec) return '';
    if (typeof dec.normalize === 'function') dec = dec.normalize('NFKD');
    return dec.replace(/[\u0300-\u036f]+/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 255).replace(/^-+|-+$/g, '');
  }
  function isReservedKeywordRouteSegment(segment) {
    var norm = safeDecodeUri(segment, '').trim().toLowerCase();
    return !norm || Boolean(RESERVED_KW_SEGMENTS[norm]);
  }
  function encodeQueryPairs(queryParams) {
    var pairs = [];
    var pushPair = function(k, v) { var key = String(k || '').trim(); var val = String(v == null ? '' : v).trim(); if (key && val) pairs.push(encodeURIComponent(key) + '=' + encodeURIComponent(val)); };
    if (queryParams && typeof queryParams === 'object') {
      if (typeof queryParams.forEach === 'function') queryParams.forEach(function(v, k) { pushPair(k, v); });
      else { var keys = Object.keys(queryParams); for (var i = 0; i < keys.length; i++) pushPair(keys[i], queryParams[keys[i]]); }
    }
    return pairs;
  }
  function keywordHref(slugOrTerm, queryParams) {
    var slug = toCanonicalKeywordSlug(slugOrTerm);
    var pairs = encodeQueryPairs(queryParams);
    if (!slug) return pairs.length ? ('/keywords?' + pairs.join('&')) : '/keywords';
    if (isReservedKeywordRouteSegment(slug)) {
      var resPairs = pairs.filter(function(p) { return p.indexOf('q=') !== 0; });
      resPairs.unshift('q=' + encodeURIComponent(slug));
      return '/keywords?' + resPairs.join('&');
    }
    return '/keywords/' + encodeURIComponent(slug) + (pairs.length ? ('?' + pairs.join('&')) : '');
  }
  function extractPinId(pinIdOrObj) {
    var raw = (pinIdOrObj && typeof pinIdOrObj === 'object') ? (pinIdOrObj.pin_id || pinIdOrObj.candidate_pin_id || pinIdOrObj.seed_pin_id || pinIdOrObj.entity_key || pinIdOrObj.id || '') : pinIdOrObj;
    return String(raw == null ? '' : raw).trim();
  }
  function pinDossierHref(pinIdOrObj, queryParams) {
    var id = extractPinId(pinIdOrObj);
    if (!id) return '#';
    var pairs = encodeQueryPairs(queryParams);
    return '/pin/' + encodeURIComponent(id) + (pairs.length ? ('?' + pairs.join('&')) : '');
  }
  function externalPinterestPinUrl(pinIdOrObj) { var id = extractPinId(pinIdOrObj); return id ? ('https://www.pinterest.com/pin/' + encodeURIComponent(id) + '/') : '#'; }
  function externalPinterestSearchUrl(term) { var clean = decodeTextSafe(term).trim(); return clean ? ('https://www.pinterest.com/search/pins/?q=' + encodeURIComponent(clean)) : 'https://www.pinterest.com/'; }
  function cleanHandle(raw) { return String(raw == null ? '' : raw).replace(/^@+/, '').trim(); }
  function resolveCanonicalCreatorHandle(pinOrHandle) {
    if (typeof pinOrHandle === 'string' || typeof pinOrHandle === 'number') return cleanHandle(pinOrHandle);
    if (!pinOrHandle || typeof pinOrHandle !== 'object') return '';
    var raw = pinOrHandle.creator_username || (pinOrHandle.creator_summary && pinOrHandle.creator_summary.username) || (pinOrHandle.creative && (pinOrHandle.creative.origin_creator_username || pinOrHandle.creative.pinner_username)) || pinOrHandle.origin_creator_username || pinOrHandle.pinner_username || (pinOrHandle.metadata && pinOrHandle.metadata.pinner && pinOrHandle.metadata.pinner.username) || pinOrHandle.username || '';
    return cleanHandle(raw);
  }
  function creatorProfileHref(handleOrObj, subPath) {
    var user = resolveCanonicalCreatorHandle(handleOrObj);
    if (!user) return '/creators';
    var base = '/creators/@' + encodeURIComponent(user);
    var sub = String(subPath || '').replace(/^\/+/, '');
    return sub ? (base + '/' + sub) : base;
  }
  function externalPinterestProfileUrl(handleOrObj) { var user = resolveCanonicalCreatorHandle(handleOrObj); return user ? ('https://www.pinterest.com/' + encodeURIComponent(user) + '/') : 'https://www.pinterest.com/'; }

  var formatterExports = {
    formatNumber: formatNumber, formatNumberSafe: formatNumberSafe, formatCompactNum: formatCompactNum, formatCeilingMetric: formatCeilingMetric,
    isAtMetricCap: isAtMetricCap, formatCeilingDelta: formatCeilingDelta, formatUrlPinAgeLabel: formatUrlPinAgeLabel,
    formatEnrollmentSourceBadge: formatEnrollmentSourceBadge, extractCleanDomain: extractCleanDomain,
    fmtNum: fmtNum, formatNullableCount: formatNullableCount, formatReach: formatReach,
    formatCreatorMetric: formatCreatorMetric, formatKeywordSearchVolume: formatKeywordSearchVolume,
    formatPinTaxVolume: formatPinTaxVolume, formatPinTaxBubbleVol: formatPinTaxBubbleVol, formatPinsPerUrl: formatPinsPerUrl,
    formatSignedPct: formatSignedPct, formatTrendDeltaPct: formatTrendDeltaPct, formatSignedGrowth: formatSignedGrowth,
    fmtSigned: fmtSigned, formatSignedDelta: formatSignedDelta, formatDelta: formatDelta,
    formatVelocity: formatVelocity, formatVelocityPill: formatVelocityPill, formatVelocitySafe: formatVelocitySafe,
    formatLive24hVelocity: formatLive24hVelocity, formatRelatedVelocity: formatRelatedVelocity,
    formatUniversalAge: formatUniversalAge, formatStrictUniversalAge: formatStrictUniversalAge, formatAge: formatAge,
    formatDomainAge: formatDomainAge, formatAgeDays: formatAgeDays, formatAgeRange: formatAgeRange,
    computePinAgeDays: computePinAgeDays, formatRootAge: formatRootAge, formatPinAgeLabel: formatPinAgeLabel,
    getPinAgeBadgeFromDays: getPinAgeBadgeFromDays, getPinAgeBadge: getPinAgeBadge,
    formatDate: formatDate, formatShortDate: formatShortDate, formatUtcDateOnly: formatUtcDateOnly,
    formatLocaleDate: formatLocaleDate, formatSnapshotDate: formatSnapshotDate, formatPublishedUtc: formatPublishedUtc,
    formatShortTimestamp: formatShortTimestamp, formatRelativeTime: formatRelativeTime,
    formatCookieCheckedAt: formatCookieCheckedAt, formatPromotedDate: formatPromotedDate,
    formatScheduleTimestamp: formatScheduleTimestamp,
    safeDecodeUri: safeDecodeUri, toCanonicalKeywordSlug: toCanonicalKeywordSlug,
    isReservedKeywordRouteSegment: isReservedKeywordRouteSegment, keywordHref: keywordHref,
    pinDossierHref: pinDossierHref, externalPinterestPinUrl: externalPinterestPinUrl,
    externalPinterestSearchUrl: externalPinterestSearchUrl, externalPinterestProfileUrl: externalPinterestProfileUrl,
    creatorProfileHref: creatorProfileHref, cleanHandle: cleanHandle, resolveCanonicalCreatorHandle: resolveCanonicalCreatorHandle
  };

  win.PAEFormatters = Object.assign({}, win.PAEFormatters || {}, formatterExports);
  win.PAE = Object.assign({}, win.PAE || {}, formatterExports);
  var globalFormatterNames = ['formatNumber', 'formatNumberSafe', 'formatCompactNum', 'formatCeilingMetric', 'isAtMetricCap', 'formatCeilingDelta', 'formatSignedDelta', 'formatUniversalAge', 'formatAge', 'formatVelocity', 'formatDate'];
  for (var gi = 0; gi < globalFormatterNames.length; gi++) {
    if (!win[globalFormatterNames[gi]]) win[globalFormatterNames[gi]] = formatterExports[globalFormatterNames[gi]];
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
