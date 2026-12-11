/**
 * Pin Arbitrage Engine — Safe UI API Client & Request Gate (`public/pae-shell.js`)
 *
 * Concatenated with `public/shell/pae-sanitize.js` and `public/shell/pae-feedback.js`
 * by `src/ui/shell-asset.mjs` to serve `/pae-shell.js`.
 *
 * Security invariant: Browser JS NEVER reads or injects API keys from localStorage;
 * authentication is enforced via HttpOnly session cookie (pae_session) + CSRF meta token.
 */
(function initPaeShell(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  var CSRF_MUTATING_METHODS = { POST: true, PUT: true, PATCH: true, DELETE: true };

  function createRequestGate() {
    var seq = 0;
    var activeController = null;
    return {
      next: function() {
        seq += 1;
        var mySeq = seq;
        if (activeController && typeof activeController.abort === 'function') {
          try { activeController.abort(); } catch (_) {}
        }
        activeController = typeof AbortController !== 'undefined' ? new AbortController() : null;
        var sig = activeController ? activeController.signal : undefined;
        return {
          seq: mySeq,
          signal: sig,
          isCurrent: function() {
            return mySeq === seq && !(sig && sig.aborted);
          },
          abort: function() {
            if (mySeq === seq && activeController && typeof activeController.abort === 'function') {
              try { activeController.abort(); } catch (_) {}
            }
          }
        };
      },
      abort: function() {
        seq += 1;
        if (activeController && typeof activeController.abort === 'function') {
          try { activeController.abort(); } catch (_) {}
        }
        activeController = null;
      },
      currentSeq: function() {
        return seq;
      }
    };
  }

  function readCsrfMetaToken() {
    var doc = (win && win.document) || (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof doc.querySelector !== 'function') return '';
    try {
      var meta = doc.querySelector('meta[name="csrf-token"]');
      if (!meta) return '';
      var val = typeof meta.getAttribute === 'function' ? meta.getAttribute('content') : meta.content;
      return String(val || '').trim();
    } catch (_) {
      return '';
    }
  }

  function attachCsrfHeaderIfMissing(opts, token) {
    if (!token) return;
    var existing = opts.headers;
    if (existing && typeof existing.has === 'function' && typeof existing.set === 'function') {
      var clonedHeaders = typeof Headers === 'function' ? new Headers(existing) : existing;
      if (!clonedHeaders.has('x-csrf-token')) {
        clonedHeaders.set('x-csrf-token', token);
      }
      opts.headers = clonedHeaders;
      return;
    }
    if (Array.isArray(existing)) {
      var hasCsrfPair = false;
      var copiedPairs = [];
      for (var i = 0; i < existing.length; i++) {
        var pair = existing[i];
        copiedPairs.push(pair);
        if (Array.isArray(pair) && String(pair[0] || '').toLowerCase() === 'x-csrf-token' && pair[1] !== undefined) {
          hasCsrfPair = true;
        }
      }
      if (!hasCsrfPair) {
        copiedPairs.push(['x-csrf-token', token]);
      }
      opts.headers = copiedPairs;
      return;
    }
    var plainHeaders = Object.assign({}, existing || {});
    var hasExplicitCsrf = false;
    var keys = Object.keys(plainHeaders);
    for (var k = 0; k < keys.length; k++) {
      if (keys[k].toLowerCase() === 'x-csrf-token' && plainHeaders[keys[k]] !== undefined) {
        hasExplicitCsrf = true;
        break;
      }
    }
    if (!hasExplicitCsrf) {
      plainHeaders['x-csrf-token'] = token;
    }
    opts.headers = plainHeaders;
  }

  function isAuthConfig503(status, data, text) {
    if (status !== 503) return false;
    var code = data && (data.error || data.code);
    if (code === 'AUTH_NOT_CONFIGURED' || code === 'AUTH_MISCONFIGURED') return true;
    if (text && (
      text.indexOf('API_SECRET_KEY is not configured') !== -1 ||
      text.indexOf('AUTH_NOT_CONFIGURED') !== -1 ||
      text.indexOf('AUTH_MISCONFIGURED') !== -1
    )) {
      return true;
    }
    return false;
  }

  async function safeApiFetch(url, options) {
    var opts = options ? Object.assign({}, options) : {};
    var timeoutMs = opts.timeout || 15000;
    var maxRetries = typeof opts.retries === 'number' && Number.isFinite(opts.retries) ? Math.max(0, Math.floor(opts.retries)) : 0;
    var retryDelay = opts.retryDelay || 1000;
    var callerSignal = opts.signal;
    delete opts.timeout;
    delete opts.retries;
    delete opts.retryDelay;

    var method = String(opts.method || 'GET').trim().toUpperCase();
    if (CSRF_MUTATING_METHODS[method]) {
      var csrfToken = readCsrfMetaToken();
      if (csrfToken) {
        attachCsrfHeaderIfMissing(opts, csrfToken);
      }
    }

    function createAttemptSignal() {
      var timerId = null;
      var cleanupFn = function() {};
      var timeoutSig = null;

      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        timeoutSig = AbortSignal.timeout(timeoutMs);
      } else if (typeof AbortController !== 'undefined') {
        var timeoutController = new AbortController();
        timerId = setTimeout(function() {
          timerId = null;
          try { timeoutController.abort(new Error('Request timed out after ' + timeoutMs + 'ms')); } catch (_) {}
        }, timeoutMs);
        timeoutSig = timeoutController.signal;
        cleanupFn = function() {
          if (timerId !== null) {
            clearTimeout(timerId);
            timerId = null;
          }
        };
      }

      if (callerSignal && timeoutSig) {
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
          return { signal: AbortSignal.any([callerSignal, timeoutSig]), cleanup: cleanupFn };
        }
        if (typeof AbortController !== 'undefined') {
          var combined = new AbortController();
          var onCallerAbort = function() { try { combined.abort(callerSignal.reason); } catch (_) {} };
          var onTimeoutAbort = function() { try { combined.abort(timeoutSig.reason); } catch (_) {} };
          if (callerSignal.aborted) {
            onCallerAbort();
          } else {
            callerSignal.addEventListener('abort', onCallerAbort, { once: true });
          }
          if (timeoutSig.aborted) {
            onTimeoutAbort();
          } else {
            timeoutSig.addEventListener('abort', onTimeoutAbort, { once: true });
          }
          var prevCleanup = cleanupFn;
          return {
            signal: combined.signal,
            cleanup: function() {
              prevCleanup();
              try { callerSignal.removeEventListener('abort', onCallerAbort); } catch (_) {}
              try { timeoutSig.removeEventListener('abort', onTimeoutAbort); } catch (_) {}
            }
          };
        }
      }
      return { signal: callerSignal || timeoutSig, cleanup: cleanupFn };
    }

    function abortAwareSleep(ms) {
      return new Promise(function(resolve, reject) {
        if (callerSignal && callerSignal.aborted) {
          var abortErr = new Error('The operation was aborted.');
          abortErr.name = 'AbortError';
          reject(abortErr);
          return;
        }
        var onAbort = null;
        var tid = setTimeout(function() {
          if (callerSignal && onAbort) {
            try { callerSignal.removeEventListener('abort', onAbort); } catch (_) {}
          }
          resolve();
        }, ms);
        if (callerSignal) {
          onAbort = function() {
            clearTimeout(tid);
            var abortErr = new Error('The operation was aborted.');
            abortErr.name = 'AbortError';
            reject(abortErr);
          };
          callerSignal.addEventListener('abort', onAbort, { once: true });
        }
      });
    }

    var rawRes;
    var parsedData = null;
    var rawText = '';
    var isJson = false;
    var attempt = 0;

    while (true) {
      var attemptOpts = Object.assign({}, opts);
      var attemptSig = createAttemptSignal();
      if (attemptSig.signal) attemptOpts.signal = attemptSig.signal;
      parsedData = null;
      rawText = '';
      isJson = false;

      try {
        rawRes = await win.fetch(url, attemptOpts);
      } catch (networkErr) {
        attemptSig.cleanup();
        if (callerSignal && callerSignal.aborted) {
          throw networkErr;
        }
        var isTimeout = Boolean(networkErr && (networkErr.name === 'TimeoutError' || /timeout|aborted/i.test(String(networkErr.message || ''))));
        if (attempt < maxRetries) {
          attempt++;
          await abortAwareSleep(retryDelay);
          continue;
        }
        if (isTimeout) {
          throw new Error('Request timed out after ' + Math.round(timeoutMs / 1000) + 's. Please retry.');
        }
        throw networkErr;
      }

      try {
        var contentType = (rawRes.headers && typeof rawRes.headers.get === 'function' && rawRes.headers.get('content-type')) || '';
        isJson = contentType.indexOf('application/json') !== -1;

        if (isJson) {
          try {
            parsedData = await rawRes.json();
          } catch (jsonErr) {
            parsedData = {
              success: false,
              error: 'Failed to parse JSON response: ' + jsonErr.message,
              status: rawRes.status
            };
          }
        } else {
          try {
            rawText = await rawRes.text();
          } catch (_) {}
        }
      } finally {
        attemptSig.cleanup();
      }

      var isAuth503 = isAuthConfig503(rawRes.status, parsedData, rawText);
      var isNonRetryable503 = isAuth503 || (rawRes.status === 503 && parsedData && (parsedData.error === 'GITHUB_TOKEN_MISSING' || parsedData.code === 'GITHUB_TOKEN_MISSING'));
      if (!rawRes.ok && !isNonRetryable503 && (rawRes.status === 502 || rawRes.status === 503 || rawRes.status === 504) && attempt < maxRetries) {
        attempt++;
        await abortAwareSleep(retryDelay);
        continue;
      }
      break;
    }

    var isAuthNotConfigured = isAuthConfig503(rawRes.status, parsedData, rawText);
    var auth503Code = (
      (parsedData && (parsedData.error === 'AUTH_MISCONFIGURED' || parsedData.code === 'AUTH_MISCONFIGURED')) ||
      (rawText && rawText.indexOf('AUTH_MISCONFIGURED') !== -1)
    ) ? 'AUTH_MISCONFIGURED' : 'AUTH_NOT_CONFIGURED';
    var isColdStartOrGateway = !isAuthNotConfigured && (rawRes.status === 502 || rawRes.status === 503 || rawRes.status === 504);

    if (!parsedData) {
      parsedData = {
        success: rawRes.ok,
        error: isAuthNotConfigured
          ? auth503Code
          : (isColdStartOrGateway
            ? ('Upstream gateway unavailable (HTTP ' + rawRes.status + '). Please retry in a few seconds.')
            : (rawRes.ok ? null : (rawText || ('HTTP ' + rawRes.status + ': ' + (rawRes.statusText || 'Error'))))),
        message: isAuthNotConfigured
          ? 'Server authentication is unavailable (HTTP 503). Verify server authentication configuration.'
          : (isColdStartOrGateway
            ? ('Upstream gateway unavailable (HTTP ' + rawRes.status + '). Please retry in a few seconds.')
            : rawText),
        raw_text: rawText,
        status: rawRes.status
      };
    } else if (!rawRes.ok) {
      if (isAuthNotConfigured) {
        parsedData.error = parsedData.error || auth503Code;
        parsedData.message = parsedData.message || 'Server authentication is unavailable (HTTP 503). Verify server authentication configuration.';
      } else if (rawRes.status === 401) {
        parsedData.error = parsedData.error || 'UNAUTHORIZED';
        parsedData.message = parsedData.message || 'Authentication required (HTTP 401).';
      }
    }

    if (rawRes.status === 401 && win.location && typeof win.location.pathname === 'string' && win.location.pathname !== '/login') {
      var loginRedirectUrl = '/login?next=' + encodeURIComponent(win.location.pathname + (win.location.search || ''));
      try {
        if (typeof win.location.assign === 'function') {
          win.location.assign(loginRedirectUrl);
        } else {
          win.location.href = loginRedirectUrl;
        }
      } catch (_) {}
    }

    var wrapper = {
      ok: rawRes.ok,
      status: rawRes.status,
      statusText: rawRes.statusText,
      headers: rawRes.headers,
      url: rawRes.url,
      redirected: rawRes.redirected,
      type: rawRes.type,
      data: parsedData,
      raw: rawRes,
      json: async function() { return parsedData; },
      text: async function() { return rawText || (typeof parsedData === 'string' ? parsedData : JSON.stringify(parsedData)); },
      clone: function() { return Object.assign({}, wrapper); }
    };
    return wrapper;
  }

  var RESERVED_KW_SEGMENTS = {
    discovery: 1, 'discovery-hub': 1, folders: 1, folder: 1, 'campaign-folders': 1, export: 1, sync: 1,
    batch: 1, api: 1, add: 1, manage: 1, import: 1, domains: 1, domain: 1, keywords: 1, keyword: 1,
    accounts: 1, creators: 1, creator: 1, pinarchive: 1, fleet: 1, pin: 1, pins: 1, board: 1, boards: 1,
    feed: 1, search: 1, topics: 1, 'all-pins': 1, 'winning-pins': 1, links: 1, overview: 1,
    dashboard: 1, 'related-pins': 1, related_pins: 1, seeds: 1, intersections: 1, archive: 1, explorer: 1,
    settings: 1, admin: 1, health: 1, 'favicon.ico': 1, 'robots.txt': 1, assets: 1, static: 1, vendor: 1,
    pulse: 1, '24h': 1, newborn: 1, radar: 1, discover: 1, campaigns: 1, watchlist: 1, login: 1, logout: 1,
    new: 1, edit: 1, create: 1, update: 1, delete: 1, taxonomy: 1, intake: 1, trends: 1, typeahead: 1,
    'visual-search': 1, expansions: 1, 'related-interests': 1, compare: 1, serp: 1
  };

  function safeDecodeUri(raw, fallback) {
    if (raw === null || raw === undefined) return fallback !== undefined ? String(fallback) : '';
    var str = typeof raw === 'string' ? raw : (typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : '');
    if (!str) return fallback !== undefined ? String(fallback) : '';
    if (str.indexOf('%') === -1) return str;
    try { return decodeURIComponent(str); } catch (_) { return fallback !== undefined ? String(fallback) : str; }
  }

  function toCanonicalKeywordSlug(raw) {
    var cand = (raw && typeof raw === 'object') ? String(raw.canonical_keyword || raw.slug || raw.keyword || '') : (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : '');
    if (!cand) return '';
    var dec = safeDecodeUri(cand, cand);
    if (win.PAE && typeof win.PAE.decodeHtmlEntities === 'function') dec = win.PAE.decodeHtmlEntities(dec);
    dec = dec.trim();
    if (!dec) return '';
    if (typeof dec.normalize === 'function') dec = dec.normalize('NFKD');
    return dec.replace(/[\u0300-\u036f]+/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 255).replace(/^-+|-+$/g, '');
  }

  function isReservedKeywordRouteSegment(segment) {
    var norm = safeDecodeUri(segment, '').trim().toLowerCase();
    return !norm || Object.prototype.hasOwnProperty.call(RESERVED_KW_SEGMENTS, norm);
  }

  function keywordHref(slugOrTerm, queryParams) {
    var slug = toCanonicalKeywordSlug(slugOrTerm);
    var pairs = [];
    var pushPair = function(k, v) {
      var key = String(k || '').trim();
      var val = String(v == null ? '' : v).trim();
      if (key && val) pairs.push(encodeURIComponent(key) + '=' + encodeURIComponent(val));
    };
    if (queryParams && typeof queryParams === 'object') {
      if (typeof queryParams.forEach === 'function') {
        queryParams.forEach(function(v, k) { pushPair(k, v); });
      } else {
        var keys = Object.keys(queryParams);
        for (var i = 0; i < keys.length; i++) pushPair(keys[i], queryParams[keys[i]]);
      }
    }
    if (!slug) return pairs.length ? ('/keywords?' + pairs.join('&')) : '/keywords';
    if (isReservedKeywordRouteSegment(slug)) {
      var resPairs = pairs.filter(function(p) { return p.indexOf('q=') !== 0; });
      resPairs.unshift('q=' + encodeURIComponent(slug));
      return '/keywords?' + resPairs.join('&');
    }
    return '/keywords/' + encodeURIComponent(slug) + (pairs.length ? ('?' + pairs.join('&')) : '');
  }

  win.PAE = Object.assign({}, win.PAE || {}, {
    apiFetch: safeApiFetch,
    safeApiFetch: safeApiFetch,
    createRequestGate: createRequestGate,
    safeDecodeUri: safeDecodeUri,
    toCanonicalKeywordSlug: toCanonicalKeywordSlug,
    isReservedKeywordRouteSegment: isReservedKeywordRouteSegment,
    keywordHref: keywordHref
  });

  if (!win.safeApiFetch) win.safeApiFetch = safeApiFetch;
  if (!win.apiFetch) win.apiFetch = safeApiFetch;

  win.__paeShellInstalled = true;

  setTimeout(function() {
    if (
      typeof document !== 'undefined' &&
      document.body &&
      typeof document.body.hasAttribute === 'function' &&
      document.body.hasAttribute('x-cloak') &&
      typeof document.body.removeAttribute === 'function'
    ) {
      document.body.removeAttribute('x-cloak');
    }
  }, 1200);
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
