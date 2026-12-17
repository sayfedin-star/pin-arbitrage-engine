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
      return pae.resolveCanonicalCreatorHandle(handleOrObj);
    }
    var raw = (handleOrObj && typeof handleOrObj === 'object') ? (handleOrObj.creator_username || handleOrObj.username || '') : handleOrObj;
    return String(raw == null ? '' : raw).replace(/^@+/, '').trim();
  }

  function isCreatorPersonal(handleOrObj, opts) {
    var obj = (handleOrObj && typeof handleOrObj === 'object') ? handleOrObj : {};
    var o = (opts && typeof opts === 'object') ? opts : {};
    return Boolean(
      o.is_personal_account || o.isPersonalAccount || o.profile_status === 'personal' || o.account_kind === 'personal' ||
      obj.is_personal_account || obj.isPersonalAccount || obj.profile_status === 'personal' || obj.account_kind === 'personal'
    );
  }

  function isCreatorTracked(handleOrObj, opts) {
    var o = (opts && typeof opts === 'object') ? opts : {};
    if (o.tracked === false) return false;
    var obj = (handleOrObj && typeof handleOrObj === 'object') ? handleOrObj : {};
    return Boolean(
      o.tracked === true || o.has_creator_studio || o.is_tracked_in_workspace || o.is_campaign_tracked || o.is_tracked || o.is_owned || o.is_watchlisted ||
      obj.has_creator_studio || obj.is_tracked_in_workspace || obj.is_campaign_tracked || obj.is_tracked || obj.is_owned || obj.is_watchlisted || obj.competitor_id
    );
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

  function domainHref(domainOrObj, opts) {
    var options = opts && typeof opts === 'object' ? opts : {};
    var rawText = (domainOrObj && typeof domainOrObj === 'object')
      ? String(domainOrObj.clean_domain || domainOrObj.domain || '').trim().toLowerCase()
      : String(domainOrObj == null ? '' : domainOrObj).trim().toLowerCase();
    var isUploadedBucket = rawText === 'uploaded by user' || Boolean(domainOrObj && typeof domainOrObj === 'object' && domainOrObj.is_linkless && !rawText);
    var pae = win.PAE || {};
    var dom = isUploadedBucket
      ? 'uploaded by user'
      : (typeof pae.extractCleanDomain === 'function' ? pae.extractCleanDomain(domainOrObj) : rawText);
    var ctx = resolveNavContext(options);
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
