/**
 * Pin Arbitrage Engine — Unified Zero-404 Navigation Kernel (`window.PAE.nav`)
 * (`public/shell/pae-nav.js`)
 *
 * Browser script #7 under `public/shell/*.js`, concatenated into `/pae-shell.js`
 * by `src/ui/shell-asset.mjs`. Preserves `?folder_id=&keyword=` context and enforces
 * Zero-404 routing across pins, creators, domains, and keywords.
 */
(function initPaeNav(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  var NUMERIC_PIN_ID_RE = /^[0-9]{10,30}$/;

  function readLocationContext() {
    var out = { folder_id: '', keyword: '' };
    var loc = win.location;
    if (!loc) return out;
    var search = typeof loc.search === 'string' ? loc.search : '';
    if (search && typeof URLSearchParams === 'function') {
      try {
        var sp = new URLSearchParams(search);
        var qFolder = String(sp.get('folder_id') || '').trim();
        var qKeyword = String(sp.get('keyword') || '').trim();
        if (qFolder) out.folder_id = qFolder;
        if (qKeyword) out.keyword = qKeyword;
      } catch (_) {}
    }
    if (!out.folder_id && typeof loc.pathname === 'string') {
      var m = loc.pathname.match(/^\/campaigns\/([1-9]\d*)(?:\/|$)/i);
      if (m && m[1]) out.folder_id = m[1];
    }
    return out;
  }

  function resolveNavContext(opts) {
    var options = opts && typeof opts === 'object' ? opts : {};
    var fromLoc = options.preserveContext === false ? { folder_id: '', keyword: '' } : readLocationContext();
    var hasExplicitFolder = Object.prototype.hasOwnProperty.call(options, 'folder_id') || Object.prototype.hasOwnProperty.call(options, 'folderId');
    var hasExplicitKeyword = Object.prototype.hasOwnProperty.call(options, 'keyword');
    var rawFolder = hasExplicitFolder ? (options.folder_id !== undefined ? options.folder_id : options.folderId) : fromLoc.folder_id;
    var rawKeyword = hasExplicitKeyword ? options.keyword : fromLoc.keyword;
    return {
      folder_id: rawFolder == null ? '' : String(rawFolder).trim(),
      keyword: rawKeyword == null ? '' : String(rawKeyword).trim(),
      query: options.query && typeof options.query === 'object' ? options.query : null
    };
  }

  function buildContextParams(opts, keys) {
    var ctx = resolveNavContext(opts);
    var params = {};
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (ctx[k]) params[k] = ctx[k];
    }
    if (ctx.query) {
      var qKeys = Object.keys(ctx.query);
      for (var j = 0; j < qKeys.length; j++) {
        var qk = qKeys[j];
        var qv = ctx.query[qk];
        if (qv !== undefined && qv !== null && String(qv).trim() !== '') {
          params[qk] = String(qv).trim();
        }
      }
    }
    return params;
  }

  function appendQuery(basePath, params) {
    if (!params || typeof params !== 'object') return basePath;
    var pairs = [];
    var keys = Object.keys(params);
    for (var i = 0; i < keys.length; i++) {
      var k = String(keys[i] || '').trim();
      var v = String(params[keys[i]] == null ? '' : params[keys[i]]).trim();
      if (k && v) pairs.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    }
    if (pairs.length === 0) return basePath;
    return basePath + (basePath.indexOf('?') === -1 ? '?' : '&') + pairs.join('&');
  }

  function extractNumericPinId(pinIdOrObj) {
    var raw = (pinIdOrObj && typeof pinIdOrObj === 'object')
      ? (pinIdOrObj.pin_id || pinIdOrObj.candidate_pin_id || pinIdOrObj.seed_pin_id || pinIdOrObj.resolved_pin_id || pinIdOrObj.entity_key || pinIdOrObj.id || '')
      : pinIdOrObj;
    var clean = String(raw == null ? '' : raw).trim();
    return NUMERIC_PIN_ID_RE.test(clean) ? clean : '';
  }

  function pinHref(pinIdOrObj, opts) {
    var id = extractNumericPinId(pinIdOrObj);
    if (!id) return '#';
    var options = opts && typeof opts === 'object' ? opts : {};
    var hasNoDossier = options.hasDossier === false ||
      options.has_dossier === false ||
      options.in_workspace_db === false ||
      (pinIdOrObj && typeof pinIdOrObj === 'object' && (pinIdOrObj.has_dossier === false || pinIdOrObj.in_workspace_db === false));
    if (options.external === true || options.mode === 'badge' || options.target === 'pinterest' || hasNoDossier) {
      return 'https://www.pinterest.com/pin/' + encodeURIComponent(id) + '/';
    }
    return appendQuery('/pin/' + encodeURIComponent(id), buildContextParams(options, ['folder_id', 'keyword']));
  }

  function cleanCreatorHandle(handleOrObj) {
    var pae = win.PAE || {};
    if (typeof pae.resolveCanonicalCreatorHandle === 'function') {
      var resolved = pae.resolveCanonicalCreatorHandle(handleOrObj);
      if (resolved) return resolved;
    }
    if (!handleOrObj || typeof handleOrObj !== 'object') {
      return String(handleOrObj == null ? '' : handleOrObj).replace(/^@+/, '').trim();
    }
    var attr = (handleOrObj.creator_attribution && typeof handleOrObj.creator_attribution === 'object') ? handleOrObj.creator_attribution : {};
    var raw = handleOrObj.creator_username || handleOrObj.username || handleOrObj.handle || attr.username || attr.handle || '';
    return String(raw == null ? '' : raw).replace(/^@+/, '').trim();
  }

  function isPersonalSignal(src) {
    if (!src || typeof src !== 'object') return false;
    return Boolean(
      src.is_personal_account ||
      src.isPersonalAccount ||
      String(src.profile_status || '').trim().toLowerCase() === 'personal' ||
      String(src.account_kind || '').trim().toLowerCase() === 'personal' ||
      String(src.account_type || '').trim().toLowerCase() === 'personal' ||
      String(src.account_classification || '').trim().toLowerCase() === 'personal'
    );
  }

  function isCreatorPersonal(handleOrObj, opts) {
    var obj = (handleOrObj && typeof handleOrObj === 'object') ? handleOrObj : {};
    var o = (opts && typeof opts === 'object') ? opts : {};
    var attr = (obj.creator_attribution && typeof obj.creator_attribution === 'object') ? obj.creator_attribution
      : ((o.creator_attribution && typeof o.creator_attribution === 'object') ? o.creator_attribution : null);
    return isPersonalSignal(o) || isPersonalSignal(obj) || isPersonalSignal(attr);
  }

  function isCreatorTracked(handleOrObj, opts) {
    var o = (opts && typeof opts === 'object') ? opts : {};
    var obj = (handleOrObj && typeof handleOrObj === 'object') ? handleOrObj : {};
    var attr = (obj.creator_attribution && typeof obj.creator_attribution === 'object') ? obj.creator_attribution
      : ((o.creator_attribution && typeof o.creator_attribution === 'object') ? o.creator_attribution : {});
    if (o.tracked === false || o.has_creator_studio === false || obj.has_creator_studio === false || attr.has_creator_studio === false) {
      return false;
    }
    var status = String(o.profile_status || attr.profile_status || obj.profile_status || '').trim().toLowerCase();
    var hasStudioSignal = Boolean(
      o.tracked === true || o.has_creator_studio === true || o.is_tracked_in_workspace || o.is_campaign_tracked || o.is_tracked || o.is_owned || o.is_watchlisted ||
      attr.has_creator_studio === true || attr.is_tracked_in_workspace || attr.is_campaign_tracked || attr.is_tracked || attr.is_owned || attr.is_watchlisted ||
      obj.has_creator_studio === true || obj.is_tracked_in_workspace || obj.is_campaign_tracked || obj.is_tracked || obj.is_owned || obj.is_watchlisted || obj.competitor_id
    );
    if (!hasStudioSignal) return false;
    if (status === 'unhydrated' || status === 'untracked' || status === 'auto_discovered') {
      return Boolean(o.has_creator_studio === true || attr.has_creator_studio === true || obj.has_creator_studio === true || o.tracked === true);
    }
    return true;
  }

  function creatorHref(handleOrObj, opts) {
    var user = cleanCreatorHandle(handleOrObj);
    var options = opts && typeof opts === 'object' ? opts : {};
    if (!user) return options.fallback || '/creators';
    if (options.external === true || isCreatorPersonal(handleOrObj, options) || !isCreatorTracked(handleOrObj, options)) {
      return 'https://www.pinterest.com/' + encodeURIComponent(user) + '/';
    }
    var sub = options.subPath ? ('/' + String(options.subPath).replace(/^\/+/, '')) : '';
    var base = '/creators/@' + encodeURIComponent(user) + sub;
    return appendQuery(base, buildContextParams(options, ['folder_id', 'keyword']));
  }

  function isLinklessDomainInput(domainOrObj, rawText) {
    if (domainOrObj && typeof domainOrObj === 'object' && domainOrObj.is_linkless === true) return true;
    return !rawText || rawText === 'uploaded by user' || rawText === 'uploaded-by-user' || rawText === 'uploaded by pinner' || rawText === 'organic' || /\s/.test(rawText);
  }

  function domainHref(domainOrObj, opts) {
    var options = opts && typeof opts === 'object' ? opts : {};
    var rawText = (domainOrObj && typeof domainOrObj === 'object')
      ? String(domainOrObj.clean_domain || domainOrObj.domain || '').trim().toLowerCase()
      : String(domainOrObj == null ? '' : domainOrObj).trim().toLowerCase();
    var ctx = resolveNavContext(options);
    if (isLinklessDomainInput(domainOrObj, rawText)) {
      var linklessBase = (options.campaignScoped && ctx.folder_id)
        ? ('/campaigns/' + encodeURIComponent(ctx.folder_id) + '/domains')
        : '/domains';
      var linklessParams = buildContextParams(options, (options.campaignScoped && ctx.folder_id) ? ['keyword'] : ['folder_id', 'keyword']);
      linklessParams.domain_type = 'linkless';
      return appendQuery(linklessBase, linklessParams);
    }
    var pae = win.PAE || {};
    var dom = typeof pae.extractCleanDomain === 'function' ? pae.extractCleanDomain(domainOrObj) : rawText;
    if (!dom) return appendQuery('/domains', buildContextParams(options, ['folder_id', 'keyword']));
    if (options.campaignScoped && ctx.folder_id) {
      return appendQuery('/campaigns/' + encodeURIComponent(ctx.folder_id) + '/domains/' + encodeURIComponent(dom), buildContextParams(options, ['keyword']));
    }
    return appendQuery('/domains/' + encodeURIComponent(dom), buildContextParams(options, ['folder_id', 'keyword']));
  }

  function keywordHref(slugOrTerm, opts) {
    var options = opts && typeof opts === 'object' ? opts : {};
    var pae = win.PAE || {};
    var params = buildContextParams(options, options.includeKeywordParam ? ['folder_id', 'keyword'] : ['folder_id']);
    if (typeof pae.keywordHref === 'function') {
      return pae.keywordHref(slugOrTerm, params);
    }
    var raw = (slugOrTerm && typeof slugOrTerm === 'object') ? (slugOrTerm.canonical_keyword || slugOrTerm.slug || slugOrTerm.keyword || '') : slugOrTerm;
    var clean = String(raw == null ? '' : raw).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return appendQuery(clean ? ('/keywords/' + encodeURIComponent(clean)) : '/keywords', params);
  }

  function isExternal(href) {
    return typeof href === 'string' && /^https?:\/\//i.test(href);
  }

  function creatorLinkMeta(handleOrObj, opts) {
    var href = creatorHref(handleOrObj, opts);
    var ext = isExternal(href);
    return {
      href: href,
      isExternal: ext,
      target: ext ? '_blank' : null,
      rel: ext ? 'noopener noreferrer' : null
    };
  }

  var navApi = {
    pinHref: pinHref,
    creatorHref: creatorHref,
    domainHref: domainHref,
    keywordHref: keywordHref,
    creatorLinkMeta: creatorLinkMeta,
    isExternal: isExternal
  };

  win.PAE = Object.assign({}, win.PAE || {}, { nav: navApi });
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
