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

  function isBlankInput(val) { return val === null || val === undefined || val === '' || (typeof val === 'string' && val.trim() === ''); }
  function isZeroBaselineInfinity(val) { return val === Infinity || (typeof val === 'string' && val.trim().toLowerCase() === 'infinity'); }
  function parseOptionalFiniteNumber(val) { if (isBlankInput(val) || typeof val === 'boolean') return null; var n = Number(val); return Number.isFinite(n) ? n : null; }
  function parseOptionalTimestamp(val) {
    if (isBlankInput(val) || typeof val === 'boolean') return null;
    if (typeof val === 'number') return Number.isFinite(val) ? val : null;
    var ms = Date.parse(String(val)); return Number.isFinite(ms) ? ms : null;
  }
  function compareNullable(a, b, dir) {
    var na = parseOptionalFiniteNumber(a), nb = parseOptionalFiniteNumber(b);
    if (na === null && nb === null) return 0;
    if (na === null) return 1;
    if (nb === null) return -1;
    return (dir === 'asc' || dir === 1) ? (na - nb) : (nb - na);
  }
  function compareNullableDate(a, b, dir) { return compareNullable(parseOptionalTimestamp(a), parseOptionalTimestamp(b), dir); }
  function parseNonNegInt(val) { var n = parseOptionalFiniteNumber(val); return n !== null && n >= 0 ? Math.round(n) : null; }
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
    var univAge = (win.PAE && typeof win.PAE.formatUniversalAge === 'function') ? win.PAE.formatUniversalAge : function() { return EM_DASH; };
    var ageDays = (win.PAE && typeof win.PAE.formatAgeDays === 'function') ? win.PAE.formatAgeDays : function() { return EM_DASH; };
    if (pinCount <= 1) {
      var singleAge = item.latest_pin_age_days != null ? item.latest_pin_age_days
        : (item.newest_pin_at || item.oldest_pin_at || item.created_at_pinterest || item.age_span_days);
      var lbl = univAge(singleAge);
      return lbl === EM_DASH ? EM_DASH : (lbl + ' old');
    }
    var latestLbl = univAge(item.latest_pin_age_days != null ? item.latest_pin_age_days : item.newest_pin_at);
    var spanLbl = ageDays(item.age_span_days);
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
  function formatNullableMetric(val, suffix, options) {
    var empty = (options && typeof options.empty === 'string') ? options.empty : EM_DASH;
    var n = parseOptionalFiniteNumber(val);
    if (n === null) return empty;
    var formatted = (options && options.ceiling) ? formatCeilingMetric(n, options) : formatNumber(n, options);
    return formatted === EM_DASH ? empty : ((options && options.prefix ? options.prefix : '') + formatted + (suffix || ''));
  }
  function formatNullableParts(parts, sep, emptyLabel) {
    var out = [];
    for (var i = 0; i < (parts ? parts.length : 0); i++) {
      var item = parts[i], txt = !item ? '' : (typeof item === 'string' ? item : formatNullableMetric(item[0], item[1], item[2] ? Object.assign({ empty: '' }, item[2]) : { empty: '' }));
      if (txt && txt !== EM_DASH) out.push(txt);
    }
    return out.length ? out.join(sep || ' \u00b7 ') : (typeof emptyLabel === 'string' ? emptyLabel : EM_DASH);
  }
  function formatReach(val) { return fmtNum(val); }
  function formatCreatorMetric(val) { return formatCeilingMetric(val); }
  function formatKeywordSearchVolume(kwOrVal) {
    if (kwOrVal && typeof kwOrVal === 'object') {
      var fields = [kwOrVal.search_volume, kwOrVal.leaf_search_volume, kwOrVal.monthly_volume];
      for (var i = 0; i < fields.length; i++) {
        var v = parseNonNegInt(fields[i]);
        if (v !== null && v > 0) return formatNumber(v);
      }
      return EM_DASH;
    }
    var n = parseNonNegInt(kwOrVal);
    return (n !== null && n > 0) ? formatNumber(n) : EM_DASH;
  }
  function formatNon100Pct(pct, numerator, denominator) {
    var hasDen = denominator !== null && denominator !== undefined && denominator !== '' && Number.isFinite(Number(denominator));
    var den = hasDen ? Number(denominator) : 0;
    var hasNum = numerator !== null && numerator !== undefined && numerator !== '' && Number.isFinite(Number(numerator));
    var num = hasNum ? Number(numerator) : 0;
    if (hasDen && den <= 0) return '0%';
    if (hasDen && hasNum && den > 0) {
      if (num >= den) return '100%';
      if (num <= 0) return '0%';
      var rPct = Math.min(99.9, Math.floor(((num / den) * 100 + 1e-9) * 10) / 10);
      if (rPct >= 100) rPct = 99.9;
      return (Number.isInteger(rPct) ? String(rPct) : rPct.toFixed(1).replace(/\.0$/, '')) + '%';
    }
    if (isBlankInput(pct)) return '0%';
    var val = Number(pct);
    if (!Number.isFinite(val) || val <= 0) return '0%';
    if (val >= 100) return '100%';
    var fPct = Math.min(99.9, Math.floor((val + 1e-9) * 10) / 10);
    if (fPct >= 100) fPct = 99.9;
    return (Number.isInteger(fPct) ? String(fPct) : fPct.toFixed(1).replace(/\.0$/, '')) + '%';
  }
  function formatPinCreationMethod(pin) {
    var raw = '';
    if (typeof pin === 'string') {
      raw = pin.trim();
    } else if (pin && typeof pin === 'object') {
      var meta = (pin.metadata && typeof pin.metadata === 'object') ? pin.metadata : {};
      raw = String(pin.creation_method || pin.raw_creation_method || pin.method || meta.creation_method || meta.method || pin.upload_provenance || meta.upload_provenance || '').trim();
    }
    var low = raw.toLowerCase();
    if (!low || /^(unknown|unhydrated_stub|pinterest_platform|pinner_web|uploaded|uploaded_by_user|direct_upload|organic_pin|idea_pin|story_pin|video|video_pin|carousel|product|product_pin|standard|standard_image)$/.test(low)) {
      return 'Pinterest Platform';
    }
    var known = [
      ['tailwind', 'Tailwind'], ['canva', 'Canva'], ['metricool', 'Metricool'], ['later', 'Later'],
      ['buffer', 'Buffer'], ['publer', 'Publer'], ['hootsuite', 'Hootsuite'], ['shopify', 'Shopify'],
      ['schedule', 'Scheduled'], ['api', 'API'], ['ios', 'iOS Share'], ['android', 'Android Share']
    ];
    for (var i = 0; i < known.length; i++) {
      if (low.indexOf(known[i][0]) !== -1) return known[i][1];
    }
    if (/bookmark|scraped|browser|extension|web_saved/.test(low)) return 'Web Saved';
    if (/rss|catalog|feed/.test(low)) return 'Feed Import';
    return raw.replace(/[_-]+/g, ' ').replace(/\b\w/g, function(c) { return c.toUpperCase(); });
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
  function formatSignedGrowth(val, options) { return formatSignedDelta(val, options && typeof options === 'object' ? Object.assign({ compact: true }, options) : { compact: true }); }
  function fmtSigned(val) { return formatSignedDelta(val, { compact: true }); }
  function formatDelta(val, suffix) { return formatSignedDelta(val, { suffix: typeof suffix === 'string' ? suffix : '' }); }
  function formatVelocity(vel, suffix) {
    var sfx = suffix || '/d', num = parseOptionalFiniteNumber(vel);
    if (num === null) return EM_DASH;
    var abs = Math.abs(num), isInt = Number.isInteger(num), disp = isInt ? Math.round(abs) : Number(abs.toFixed(1));
    return disp === 0 ? ('0' + sfx) : ((num > 0 ? '+' : '-') + (isInt ? String(disp) : disp.toFixed(1)) + sfx);
  }
  function formatVelocityPill(val, options) {
    var opts = options && typeof options === 'object' ? options : {}, emptyLabel = typeof opts.emptyLabel === 'string' ? opts.emptyLabel : EM_DASH;
    if (parseOptionalFiniteNumber(val) === null) return opts.isDay1Blocked ? (opts.day1Label || 'Day 1') : emptyLabel;
    return formatSignedDelta(val, { suffix: typeof opts.suffix === 'string' ? opts.suffix : '/d', compact: Boolean(opts.compact), emptyLabel: emptyLabel });
  }
  function formatVelocitySafe(val, pinOrOpts) {
    if (parseOptionalFiniteNumber(val) === null) {
      if (pinOrOpts && typeof pinOrOpts === 'object') {
        if (pinOrOpts.is_day1_blocked) return pinOrOpts.day1Label || 'Day 1';
        if (typeof pinOrOpts.emptyLabel === 'string') return pinOrOpts.emptyLabel;
      }
      return EM_DASH;
    }
    return formatVelocity(val);
  }
  function formatLive24hVelocity(val) { return formatVelocity(val, '/d'); }
  function formatRelatedVelocity(val) {
    var num = parseOptionalFiniteNumber(val);
    if (num === null) return EM_DASH;
    var abs = Math.abs(num), isInt = Math.abs(abs - Math.round(abs)) < 0.05, rounded = isInt ? Math.round(abs) : Number(abs.toFixed(1));
    if (rounded === 0) return '0/d';
    var fmt = isInt ? formatNumber(rounded) : rounded.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    return (num > 0 ? '+' : '-') + fmt + '/d';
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
    parseOptionalFiniteNumber: parseOptionalFiniteNumber, parseOptionalTimestamp: parseOptionalTimestamp,
    compareNullable: compareNullable, compareNullableDate: compareNullableDate,
    formatNumber: formatNumber, formatNumberSafe: formatNumberSafe, formatCompactNum: formatCompactNum, formatCeilingMetric: formatCeilingMetric,
    isAtMetricCap: isAtMetricCap, formatCeilingDelta: formatCeilingDelta, formatUrlPinAgeLabel: formatUrlPinAgeLabel,
    formatEnrollmentSourceBadge: formatEnrollmentSourceBadge, extractCleanDomain: extractCleanDomain,
    fmtNum: fmtNum, formatNullableCount: formatNullableCount, formatNullableMetric: formatNullableMetric, formatNullableParts: formatNullableParts,
    formatReach: formatReach, formatCreatorMetric: formatCreatorMetric, formatKeywordSearchVolume: formatKeywordSearchVolume,
    formatNon100Pct: formatNon100Pct, formatPinCreationMethod: formatPinCreationMethod,
    formatPinTaxVolume: formatPinTaxVolume, formatPinTaxBubbleVol: formatPinTaxBubbleVol, formatPinsPerUrl: formatPinsPerUrl,
    formatSignedPct: formatSignedPct, formatTrendDeltaPct: formatTrendDeltaPct, formatSignedGrowth: formatSignedGrowth,
    fmtSigned: fmtSigned, formatSignedDelta: formatSignedDelta, formatDelta: formatDelta,
    formatVelocity: formatVelocity, formatVelocityPill: formatVelocityPill, formatVelocitySafe: formatVelocitySafe,
    formatLive24hVelocity: formatLive24hVelocity, formatRelatedVelocity: formatRelatedVelocity,
    safeDecodeUri: safeDecodeUri, toCanonicalKeywordSlug: toCanonicalKeywordSlug,
    isReservedKeywordRouteSegment: isReservedKeywordRouteSegment, keywordHref: keywordHref,
    pinDossierHref: pinDossierHref, externalPinterestPinUrl: externalPinterestPinUrl,
    externalPinterestSearchUrl: externalPinterestSearchUrl, externalPinterestProfileUrl: externalPinterestProfileUrl,
    creatorProfileHref: creatorProfileHref, cleanHandle: cleanHandle, resolveCanonicalCreatorHandle: resolveCanonicalCreatorHandle
  };

  win.PAEFormatters = Object.assign({}, win.PAEFormatters || {}, formatterExports);
  win.PAE = Object.assign({}, win.PAE || {}, formatterExports);
  var globalFormatterNames = ['formatNumber', 'formatNumberSafe', 'formatCompactNum', 'formatCeilingMetric', 'isAtMetricCap', 'formatCeilingDelta', 'formatSignedDelta', 'formatVelocity'];
  for (var gi = 0; gi < globalFormatterNames.length; gi++) {
    if (!win[globalFormatterNames[gi]]) win[globalFormatterNames[gi]] = formatterExports[globalFormatterNames[gi]];
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
