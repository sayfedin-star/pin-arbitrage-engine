/**
 * Pin Arbitrage Engine — Shared Formatters, L0-Parity Entity Decoder & Pin Image Ladder
 * (`public/shell/pae-sanitize.js`)
 *
 * Standalone browser script concatenated into `/pae-shell.js` by `src/ui/shell-asset.mjs`.
 */
(function initPaeSanitize(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  var HTML_NAMED_ENTITIES = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    rsquo: '\u2019',
    lsquo: '\u2018',
    rdquo: '\u201D',
    ldquo: '\u201C',
    ndash: '\u2013',
    mdash: '\u2014',
    hellip: '\u2026',
    copy: '\u00A9',
    reg: '\u00AE',
    trade: '\u2122'
  };

  function toSafePrimitiveString(value) {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    return '';
  }

  function escapeHtml(str) {
    return toSafePrimitiveString(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Single-pass HTML entity decoder in strict parity with src/domain/normalizers.mjs (L0).
  function decodeHtmlEntities(raw) {
    var str = toSafePrimitiveString(raw);
    if (!str || str.indexOf('&') === -1) return str;
    return str.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g, function(match, dec, hex, named) {
      if (dec !== undefined) {
        var cpDec = parseInt(dec, 10);
        if (Number.isInteger(cpDec) && cpDec > 0 && cpDec <= 0x10FFFF && !(cpDec >= 0xD800 && cpDec <= 0xDFFF)) {
          try { return String.fromCodePoint(cpDec); } catch (_) { return match; }
        }
        return match;
      }
      if (hex !== undefined) {
        var cpHex = parseInt(hex, 16);
        if (Number.isInteger(cpHex) && cpHex > 0 && cpHex <= 0x10FFFF && !(cpHex >= 0xD800 && cpHex <= 0xDFFF)) {
          try { return String.fromCodePoint(cpHex); } catch (_) { return match; }
        }
        return match;
      }
      if (named !== undefined) {
        var lower = named.toLowerCase();
        if (Object.prototype.hasOwnProperty.call(HTML_NAMED_ENTITIES, lower)) {
          return HTML_NAMED_ENTITIES[lower];
        }
      }
      return match;
    });
  }

  // Deterministic interest-term slugifier in 1:1 parity with src/domain/interest-slug.mjs (L0).
  function slugifyInterestTerm(raw) {
    var decoded = decodeHtmlEntities(raw);
    if (!decoded) return '';
    var normalized = decoded.replace(/\u00B4+/g, '').toLowerCase();
    if (typeof normalized.normalize === 'function') {
      normalized = normalized.normalize('NFKD');
    }
    return normalized
      .replace(/[\u0300-\u036f]+/g, '')
      .replace(/['\u2019\u2018\u201B\u02BC`\u00B4]+/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  function safeUrl(url) {
    if (!url || typeof url !== 'string') return '#';
    var trimmed = url.replace(/[\u0000-\u001F\u007F]/g, '').trim().replace(/'/g, '%27');
    if (!trimmed || /["<>]/.test(trimmed)) return '#';
    if (trimmed.indexOf('//') === 0 || trimmed.indexOf('/\\') === 0) return '#';
    if (trimmed.indexOf('/') === 0) return trimmed;
    if (/^https?:\/\//i.test(trimmed)) {
      if (typeof URL === 'function') {
        try {
          var parsed = new URL(trimmed);
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            return trimmed;
          }
          return '#';
        } catch (_) {
          return '#';
        }
      }
      if (/^https?:\/\/[^/\s"<>]+/i.test(trimmed)) {
        return trimmed;
      }
    }
    return '#';
  }

  function safeImageUrl(url) {
    var safe = safeUrl(url);
    return /^https?:\/\//i.test(safe) ? safe : '';
  }

  function safeColor(color, fallback) {
    var rawFb = typeof fallback === 'string' ? fallback.trim() : '';
    var fb = /^#[0-9a-fA-F]{6}$/.test(rawFb)
      ? rawFb
      : (/^#[0-9a-fA-F]{3}$/.test(rawFb)
        ? ('#' + rawFb[1] + rawFb[1] + rawFb[2] + rawFb[2] + rawFb[3] + rawFb[3])
        : '#cbd5e1');
    if (!color || typeof color !== 'string') return fb;
    var s = color.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(s)) return s;
    if (/^#[0-9a-fA-F]{3}$/.test(s)) {
      return '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
    }
    return fb;
  }

  function sanitizeCsvCell(val) {
    var str = String(val == null ? '' : val);
    var code = str.charCodeAt(0);
    if (code === 61 || code === 43 || code === 45 || code === 64 || code === 9 || code === 10 || code === 13) {
      str = "'" + str;
    }
    return '"' + str.replace(/"/g, '""') + '"';
  }

  function formatNumber(val, options) {
    if (val === null || val === undefined || val === '') return '—';
    if (typeof val === 'string' && val.trim() === '') return '—';
    if (typeof val === 'object' && val !== null) {
      val = val.saves != null ? val.saves : (val.count != null ? val.count : (val.value != null ? val.value : (val.number != null ? val.number : null)));
      if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) return '—';
    }
    var num = Number(val);
    if (!Number.isFinite(num)) return '—';
    var isCompact = options === true || Boolean(options && options.compact);
    if (isCompact) {
      var abs = Math.abs(num);
      var sign = num < 0 ? '-' : '';
      var dec = (options && typeof options === 'object' && options.decimals !== undefined) ? options.decimals : 1;
      if (abs >= 1000000000) return sign + (abs / 1000000000).toFixed(dec).replace(/\.0+$/, '') + 'B';
      if (abs >= 1000000) return sign + (abs / 1000000).toFixed(dec).replace(/\.0+$/, '') + 'M';
      if (abs >= 1000) return sign + (abs / 1000).toFixed(dec).replace(/\.0+$/, '') + 'K';
      var compRounded = Math.round(abs);
      if (compRounded === 0) return '0';
      return sign + compRounded.toLocaleString('en-US');
    }
    var rounded = Math.round(num) || 0;
    return rounded.toLocaleString('en-US');
  }

  function formatCompactNum(val, decimals) {
    return formatNumber(val, { compact: true, decimals: decimals !== undefined ? decimals : 1 });
  }

  function formatCeilingMetric(val, options) {
    if (val === null || val === undefined || val === '') return '—';
    if (typeof val === 'string' && val.trim() === '') return '—';
    var num = Number(val);
    if (!Number.isFinite(num)) return '—';
    if (num >= 10000001) return '10M+';
    var opts = options || {};
    return formatNumber(num, opts.compact ? { compact: true, decimals: opts.decimals } : undefined);
  }

  function formatSignedDelta(val, options) {
    if (val === null || val === undefined || val === '') return '—';
    if (typeof val === 'string' && val.trim() === '') return '—';
    var num = Number(val);
    if (!Number.isFinite(num)) return '—';
    var opts = options || {};
    var suffix = typeof opts.suffix === 'string' ? opts.suffix : '';
    var compact = Boolean(opts.compact);
    var shouldRound = opts.round !== false;
    var absVal = shouldRound ? Math.round(Math.abs(num)) : Math.abs(num);
    if (absVal === 0) return '0' + suffix;
    var formatted = compact
      ? formatNumber(absVal, { compact: true })
      : (shouldRound ? formatNumber(absVal) : absVal.toLocaleString('en-US'));
    return (num > 0 ? '+' : '-') + formatted + suffix;
  }

  function formatUniversalAge(daysOrDate) {
    if (daysOrDate === null || daysOrDate === undefined || daysOrDate === '') return '—';
    var days = null;
    if (typeof daysOrDate === 'number') {
      days = daysOrDate;
    } else if (typeof daysOrDate === 'string' && /^-?\d+(\.\d+)?$/.test(daysOrDate.trim())) {
      days = Number(daysOrDate);
    } else {
      var t = new Date(daysOrDate).getTime();
      if (!Number.isNaN(t)) {
        days = Math.max(0, Math.floor((Date.now() - t) / 86400000));
      }
    }
    if (days === null || !Number.isFinite(days)) return '—';
    if (days < 0) days = 0;
    if (days >= 365) return (days / 365.25).toFixed(1) + 'y';
    return Math.round(days) + 'd';
  }

  function formatVelocity(vel, suffix) {
    var sfx = suffix || '/d';
    if (vel === null || vel === undefined || vel === '') return '—';
    if (typeof vel === 'string' && vel.trim() === '') return '—';
    var num = Number(vel);
    if (!Number.isFinite(num)) return '—';
    var abs = Math.abs(num);
    var isInt = Number.isInteger(num);
    var disp = isInt ? Math.round(abs) : Number(abs.toFixed(1));
    if (disp === 0) return '0' + sfx;
    var fmt = isInt ? String(disp) : disp.toFixed(1);
    return (num > 0 ? '+' : '-') + fmt + sfx;
  }

  var INTERNAL_DOMAIN_RE = /^(?:uploaded by user|uploaded by pinner|uploaded-by-user|organic|none|null|undefined|unknown|n\/a|localhost|(?:[a-z0-9-]+\.)*(?:pinterest\.(?:[a-z.]+|xn--[a-z0-9-]{1,58}[a-z0-9])|pinimg\.(?:[a-z.]+|xn--[a-z0-9-]{1,58}[a-z0-9])|pin\.it|local|internal|lan|home|corp|test|example|invalid|arpa|onion|localhost))$/i;
  var FQDN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,58}[a-z0-9])$/;

  function hasExternalHost(val, requireHttp) {
    var s = toSafePrimitiveString(val).trim();
    if (!s || (requireHttp && !/^https?:\/\//i.test(s))) return false;
    var low = s.toLowerCase();
    if (INTERNAL_DOMAIN_RE.test(low)) return false;
    var host = low.replace(/^https?:\/\//, '').replace(/[/?#][\s\S]*$/, '').replace(/^[\s\S]*@/, '').replace(/:[0-9]*$/, '').replace(/\.+$/, '').replace(/^www\./, '');
    if (!host || host.length > 253 || INTERNAL_DOMAIN_RE.test(host)) return false;
    return FQDN_RE.test(host);
  }

  function hasVideoObjSignal(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    if (v.video_list && typeof v.video_list === 'object' && Object.keys(v.video_list).length > 0) return true;
    if (v.videoList && typeof v.videoList === 'object' && Object.keys(v.videoList).length > 0) return true;
    return Number(v.duration || 0) > 0 || Boolean(toSafePrimitiveString(v.url || v.v_720p_url || v.v_hls_url).trim());
  }

  function hasValidVideoSignal(pin) {
    if (!pin || typeof pin !== 'object' || Array.isArray(pin)) return false;
    var meta = (pin.metadata && typeof pin.metadata === 'object' && !Array.isArray(pin.metadata)) ? pin.metadata : {};
    if (pin.is_video === true || pin.isVideo === true || pin.isVideoPin === true || meta.is_video === true || meta.isVideo === true || pin.videos === true || meta.videos === true) return true;
    if (toSafePrimitiveString(pin.video_url || pin.videoUrl || meta.video_url || meta.videoUrl).trim()) return true;
    var vs = toSafePrimitiveString(pin.video_status || meta.video_status).trim().toLowerCase();
    if (vs && vs !== 'none' && vs !== 'false' && vs !== 'null') return true;
    if (hasVideoObjSignal(pin.videos) || hasVideoObjSignal(meta.videos)) return true;
    var sp = pin.story_pin_data || pin.storyPinData || meta.story_pin_data || null;
    if (sp && typeof sp === 'object' && !Array.isArray(sp)) {
      if (Number(sp.total_video_duration || 0) > 0) return true;
      if (Array.isArray(sp.pages)) {
        for (var i = 0; i < sp.pages.length; i++) {
          var blks = sp.pages[i] && sp.pages[i].blocks;
          for (var j = 0; Array.isArray(blks) && j < blks.length; j++) {
            if (hasVideoObjSignal(blks[j] && blks[j].video)) return true;
          }
        }
      }
    }
    return false;
  }

  function isTrueIdeaPin(pin) {
    if (!pin || typeof pin !== 'object' || Array.isArray(pin)) return false;
    var meta = (pin.metadata && typeof pin.metadata === 'object' && !Array.isArray(pin.metadata)) ? pin.metadata : {};
    if (pin.is_linkless === false) return false;
    var doms = [pin.clean_domain, pin.domain, pin.link_domain, meta.clean_domain, meta.domain];
    for (var i = 0; i < doms.length; i++) { if (hasExternalHost(doms[i], false)) return false; }
    var isGoLinkless = pin.is_go_linkless === true || pin.isGoLinkless === true || meta.is_go_linkless === true || meta.isGoLinkless === true;
    if (!isGoLinkless) {
      var urls = [pin.destination_url, pin.outbound_url, pin.article_url, pin.link, pin.tracked_link, pin.utm_link, meta.destination_url, meta.outbound_url, meta.article_url, meta.link];
      for (var j = 0; j < urls.length; j++) { if (hasExternalHost(urls[j], true)) return false; }
    }
    var sp = pin.story_pin_data || pin.storyPinData || meta.story_pin_data || null;
    if (sp && typeof sp === 'object' && !Array.isArray(sp)) {
      if ((Array.isArray(sp.pages) && sp.pages.length > 0) || Number(sp.page_count || 0) > 0 || toSafePrimitiveString(sp.id).trim() || Number(sp.total_video_duration || 0) > 0 || (sp.metadata && typeof sp.metadata === 'object' && Object.keys(sp.metadata).length > 0)) return true;
    }
    if (toSafePrimitiveString(pin.story_pin_data_id || pin.storyPinDataId || meta.story_pin_data_id).trim()) return true;
    if (pin.is_story_pin === true || pin.isStoryPin === true || pin.is_idea_pin === true || pin.isIdeaPin === true || meta.is_story_pin === true || meta.is_idea_pin === true) return true;
    var mCands = [pin.creation_method, pin.creationMethod, pin.raw_creation_method, pin.method, pin.upload_provenance, meta.creation_method, meta.method, meta.upload_provenance];
    for (var k = 0; k < mCands.length; k++) {
      var low = toSafePrimitiveString(mCands[k]).trim().toLowerCase();
      if (low === 'idea_pin' || low === 'story_pin') return true;
    }
    if (pin.is_linkless === true || meta.is_linkless === true) {
      if (toSafePrimitiveString(meta.format).trim().toUpperCase() === 'IDEA PIN' || toSafePrimitiveString(pin.format).trim().toUpperCase() === 'IDEA PIN') return true;
    }
    return false;
  }

  var FORMAT_TITLES = { 'VIDEO PIN': 'Video Pin', 'IDEA PIN': 'Idea Pin', 'PRODUCT PIN': 'Product Pin', CAROUSEL: 'Carousel', 'STANDARD IMAGE': 'Standard Image' };

  function resolvePinFormat(pin, opts) {
    var rec = (pin && typeof pin === 'object' && !Array.isArray(pin)) ? pin : {};
    var meta = (rec.metadata && typeof rec.metadata === 'object' && !Array.isArray(rec.metadata)) ? rec.metadata : {};
    var rawMethod = toSafePrimitiveString(rec.creation_method || rec.creationMethod || rec.raw_creation_method || rec.method || meta.creation_method || meta.method).trim().toLowerCase();
    var rawFmt = toSafePrimitiveString(rec.format || meta.format).trim().toLowerCase();
    var upper = 'STANDARD IMAGE';
    if (hasValidVideoSignal(rec) || (rec.is_video !== false && (rawFmt.indexOf('video') !== -1 || rawMethod === 'video'))) upper = 'VIDEO PIN';
    else if (isTrueIdeaPin(rec)) upper = 'IDEA PIN';
    else if (rec.is_product === true || rec.isProduct === true || meta.is_product === true || rawFmt.indexOf('product') !== -1 || rawMethod.indexOf('product') !== -1) upper = 'PRODUCT PIN';
    else if (rec.is_carousel === true || rec.isCarousel === true || meta.is_carousel === true || rawMethod.indexOf('carousel') !== -1 || rawFmt.indexOf('carousel') !== -1) upper = 'CAROUSEL';
    return (opts && opts.style === 'title') ? FORMAT_TITLES[upper] : upper;
  }

  function formatPinMethod(methodOrPin, maybePin) {
    var pin = (maybePin && typeof maybePin === 'object') ? maybePin : (methodOrPin && typeof methodOrPin === 'object' ? methodOrPin : null);
    var m = typeof methodOrPin === 'string'
      ? methodOrPin
      : (pin ? (pin.creation_method || (pin.metadata && (pin.metadata.creation_method || pin.metadata.method)) || '') : '');
    if (pin && hasValidVideoSignal(pin)) return 'Video';
    if (pin && (pin.is_carousel === true || (pin.metadata && pin.metadata.is_carousel === true))) return 'Carousel';
    if (pin && (pin.is_product === true || (pin.metadata && pin.metadata.is_product === true))) return 'Product';
    m = String(m || '').toLowerCase().trim();
    if (m.indexOf('carousel') !== -1) return 'Carousel';
    if (m.indexOf('video') !== -1) return 'Video';
    if (m.indexOf('idea') !== -1 || m.indexOf('story') !== -1) return (pin && !isTrueIdeaPin(pin)) ? 'Standard' : 'Idea Pin';
    if (m.indexOf('product') !== -1 || m.indexOf('shopping') !== -1) return 'Product';
    if (pin && isTrueIdeaPin(pin)) return 'Idea Pin';
    return 'Standard';
  }

  function getPinMethodBadgeClass() {
    return 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700';
  }

  function formatDate(date) {
    if (!date) return '—';
    try {
      var d = new Date(date);
      if (Number.isNaN(d.getTime())) return String(date).slice(0, 10);
      return d.toISOString().slice(0, 10);
    } catch (_) {
      return String(date).slice(0, 10);
    }
  }

  var SVG_PLACEHOLDER = 'data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%2260%22 height=%2290%22 viewBox=%220 0 60 90%22><rect width=%2260%22 height=%2290%22 rx=%224%22 fill=%22%231e293b%22/><text x=%2250%25%22 y=%2250%25%22 dominant-baseline=%22middle%22 text-anchor=%22middle%22 fill=%22%2394a3b8%22 font-family=%22monospace%22 font-size=%2210%22>PIN</text></svg>';
  var PIN_IMG_LADDER_DOWN = ['/originals/', '/1200x/', '/736x/', '/564x/', '/474x/', '/236x/'];
  var PIN_IMG_LADDER_UP = ['/236x/', '/474x/', '/736x/', '/originals/'];

  function resolvePinImageUrl(url, tier) {
    var targetTier = tier || '236x';
    if (!url || typeof url !== 'string') return SVG_PLACEHOLDER;
    var safe = safeUrl(url);
    if (!safe || safe === '#') return SVG_PLACEHOLDER;
    if (safe.indexOf('pinimg.com') === -1) return safe;
    return safe.replace(/\/(236x|474x|564x|736x|1200x|originals)\//, '/' + targetTier + '/');
  }

  function resolveHdImageUrl(url) {
    if (!url || typeof url !== 'string') return '';
    var safe = safeUrl(url);
    if (!safe || safe === '#') return '';
    return safe.replace(/\/(236x|474x|564x|736x)\//, '/1200x/');
  }

  function resolveLosslessImageUrl(url) {
    if (!url || typeof url !== 'string') return '';
    var safe = safeUrl(url);
    if (!safe || safe === '#') return '';
    return safe.replace(/\/(236x|474x|564x|736x|1200x)\//, '/originals/');
  }

  function handlePinImgError(img) {
    if (!img) return;
    var currentSrc = String(img.src || '');
    if (!img._paeTriedUrls) img._paeTriedUrls = {};
    if (currentSrc) img._paeTriedUrls[currentSrc] = true;
    img._errStep = (img._errStep || 0) + 1;
    if (img.dataset) img.dataset.paeImgFallbackStep = String(img._errStep);

    if (img._errStep > 5 || currentSrc.indexOf('pinimg.com') === -1 || currentSrc === SVG_PLACEHOLDER) {
      img.onerror = null;
      img.src = SVG_PLACEHOLDER;
      return;
    }

    if (!img._paeLadderDir) {
      img._paeLadderDir = (currentSrc.indexOf('/236x/') !== -1 || currentSrc.indexOf('/474x/') !== -1) ? 'up' : 'down';
    }
    var ladder = img._paeLadderDir === 'up' ? PIN_IMG_LADDER_UP : PIN_IMG_LADDER_DOWN;
    var curIdx = -1;
    for (var i = 0; i < ladder.length; i++) {
      if (currentSrc.indexOf(ladder[i]) !== -1) {
        curIdx = i;
        break;
      }
    }

    if (curIdx !== -1) {
      for (var j = curIdx + 1; j < ladder.length; j++) {
        var candidate = currentSrc.replace(ladder[curIdx], ladder[j]);
        if (candidate !== currentSrc && !img._paeTriedUrls[candidate]) {
          img._paeTriedUrls[candidate] = true;
          img.src = candidate;
          return;
        }
      }
    }

    img.onerror = null;
    img.src = SVG_PLACEHOLDER;
  }

  var sharedFormatters = {
    escapeHtml: escapeHtml,
    decodeHtmlEntities: decodeHtmlEntities,
    slugifyInterestTerm: slugifyInterestTerm,
    safeUrl: safeUrl,
    safeImageUrl: safeImageUrl,
    safeColor: safeColor,
    sanitizeCsvCell: sanitizeCsvCell,
    formatNumber: formatNumber,
    formatCompactNum: formatCompactNum,
    formatCeilingMetric: formatCeilingMetric,
    formatSignedDelta: formatSignedDelta,
    formatUniversalAge: formatUniversalAge,
    formatAge: formatUniversalAge,
    formatVelocity: formatVelocity,
    isTrueIdeaPin: isTrueIdeaPin,
    hasValidVideoSignal: hasValidVideoSignal,
    resolvePinFormat: resolvePinFormat,
    formatPinMethod: formatPinMethod,
    getPinMethodBadgeClass: getPinMethodBadgeClass,
    formatDate: formatDate
  };

  win.PAEFormatters = Object.assign({}, win.PAEFormatters || {}, sharedFormatters);
  win.PAE = Object.assign({}, win.PAE || {}, sharedFormatters, {
    resolvePinImageUrl: resolvePinImageUrl,
    resolveHdImageUrl: resolveHdImageUrl,
    resolveLosslessImageUrl: resolveLosslessImageUrl,
    handlePinImgError: handlePinImgError
  });

  if (!win.paeSafeUrl) win.paeSafeUrl = safeUrl;
  if (!win.slugifyInterestTerm) win.slugifyInterestTerm = slugifyInterestTerm;
  if (!win.safeUrl) win.safeUrl = safeUrl;
  if (!win.safeImageUrl) win.safeImageUrl = safeImageUrl;
  if (!win.escapeHtml) win.escapeHtml = escapeHtml;
  if (!win.safeColor) win.safeColor = safeColor;
  if (!win.sanitizeCsvCell) win.sanitizeCsvCell = sanitizeCsvCell;
  if (!win.formatNumber) win.formatNumber = formatNumber;
  if (!win.formatCompactNum) win.formatCompactNum = formatCompactNum;
  if (!win.formatCeilingMetric) win.formatCeilingMetric = formatCeilingMetric;
  if (!win.formatSignedDelta) win.formatSignedDelta = formatSignedDelta;
  if (!win.formatUniversalAge) win.formatUniversalAge = formatUniversalAge;
  if (!win.formatAge) win.formatAge = formatUniversalAge;
  if (!win.formatVelocity) win.formatVelocity = formatVelocity;
  if (!win.isTrueIdeaPin) win.isTrueIdeaPin = isTrueIdeaPin;
  if (!win.resolvePinFormat) win.resolvePinFormat = resolvePinFormat;
  if (!win.formatPinMethod) win.formatPinMethod = formatPinMethod;
  if (!win.getPinMethodBadgeClass) win.getPinMethodBadgeClass = getPinMethodBadgeClass;
  if (!win.formatDate) win.formatDate = formatDate;
  if (!win.resolvePinImageUrl) win.resolvePinImageUrl = resolvePinImageUrl;
  if (!win.resolveHdImageUrl) win.resolveHdImageUrl = resolveHdImageUrl;
  if (!win.resolveLosslessImageUrl) win.resolveLosslessImageUrl = resolveLosslessImageUrl;
  if (!win.handlePinImgError) win.handlePinImgError = handlePinImgError;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
