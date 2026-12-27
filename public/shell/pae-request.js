/**
 * Pin Arbitrage Engine — Unified Client Request Kernel & Workspace-Epoch Guard
 * (`public/shell/pae-request.js`)
 *
 * Standalone browser script concatenated into `/pae-shell.js` by `src/ui/shell-asset.mjs`.
 * Consolidates workspace-epoch AbortController cancellation (R2-S5-P1-3), GET/HEAD-only
 * retries, CSRF + x-workspace-id stamping, strict non-2xx throwing `PAE.requestJson`
 * (R2-S5-P1-1), and envelope-returning `PAE.apiJson` on a single transport kernel.
 */
(function initPaeRequest(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  var CSRF_MUTATING_METHODS = { POST: true, PUT: true, PATCH: true, DELETE: true };
  var IDEMPOTENT_READ_METHODS = { GET: true, HEAD: true };
  var LONG_MUTATION_TIMEOUT_RE = /\/api\/(?:keywords\/intake|newborn\/cluster\/(?:build|enrich))(?:$|\?)/;

  var workspaceEpoch = 1;
  var epochController = typeof AbortController !== 'undefined' ? new AbortController() : null;

  function generateIdempotencyKey(prefix) {
    var pfx = String(prefix || 'req').replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 16) || 'req';
    if (win.crypto && typeof win.crypto.randomUUID === 'function') return pfx + '_' + win.crypto.randomUUID();
    return pfx + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  function makeAbortError(message, workspaceSwitched) {
    var err = new Error(message || 'The operation was aborted.');
    err.name = 'AbortError';
    err.aborted = true;
    if (workspaceSwitched) err.workspaceSwitched = true;
    return err;
  }

  function isAbortError(err, signal) {
    return Boolean((signal && signal.aborted) || (err && (err.name === 'AbortError' || err.aborted === true || err.code === 20)));
  }

  function composeSignals(signals) {
    var active = [];
    for (var i = 0; i < signals.length; i++) if (signals[i]) active.push(signals[i]);
    if (active.length === 0) return { signal: undefined, cleanup: function() {} };
    if (active.length === 1) return { signal: active[0], cleanup: function() {} };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
      return { signal: AbortSignal.any(active), cleanup: function() {} };
    }
    if (typeof AbortController === 'undefined') return { signal: active[0], cleanup: function() {} };
    var combined = new AbortController();
    var handlers = [];
    for (var j = 0; j < active.length; j++) {
      (function(sig) {
        var onAbort = function() { try { combined.abort(sig.reason || makeAbortError('The operation was aborted.')); } catch (_) {} };
        if (sig.aborted) onAbort();
        else if (typeof sig.addEventListener === 'function') { sig.addEventListener('abort', onAbort, { once: true }); handlers.push([sig, onAbort]); }
      })(active[j]);
    }
    return {
      signal: combined.signal,
      cleanup: function() {
        for (var k = 0; k < handlers.length; k++) { try { handlers[k][0].removeEventListener('abort', handlers[k][1]); } catch (_) {} }
      }
    };
  }

  function getWorkspaceEpoch() { return workspaceEpoch; }
  function getWorkspaceEpochSignal() { return epochController ? epochController.signal : null; }

  function notifyWorkspaceSwitch(newWorkspaceId) {
    var nextId = Number(newWorkspaceId);
    if (Number.isInteger(nextId) && nextId > 0) win.__PAE_ACTIVE_WORKSPACE_ID__ = nextId;
    workspaceEpoch += 1;
    var prevController = epochController;
    epochController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    if (prevController && typeof prevController.abort === 'function') {
      try { prevController.abort(makeAbortError('Workspace switched; stale request aborted.', true)); } catch (_) {}
    }
    if (win.PAE && typeof win.PAE.invalidateBootstrap === 'function') { try { win.PAE.invalidateBootstrap(); } catch (_) {} }
    if (win.PAE && typeof win.PAE.clearPrefetchState === 'function') { try { win.PAE.clearPrefetchState(); } catch (_) {} }
    return workspaceEpoch;
  }

  function createRequestGate() {
    var seq = 0, activeController = null, activeCleanup = null;
    function abortActive(reason) {
      if (activeCleanup) { try { activeCleanup(); } catch (_) {} activeCleanup = null; }
      if (activeController && typeof activeController.abort === 'function') {
        try { activeController.abort(makeAbortError(reason)); } catch (_) {}
      }
    }
    return {
      next: function() {
        var mySeq = ++seq;
        var reqEpoch = workspaceEpoch;
        abortActive('Superseded by newer request.');
        activeController = typeof AbortController !== 'undefined' ? new AbortController() : null;
        var gateSig = activeController ? activeController.signal : undefined;
        var composed = composeSignals([gateSig, getWorkspaceEpochSignal()]);
        activeCleanup = composed.cleanup;
        var sig = composed.signal;
        return {
          seq: mySeq, epoch: reqEpoch, signal: sig,
          isCurrent: function() { return mySeq === seq && reqEpoch === workspaceEpoch && !(sig && sig.aborted) && !(gateSig && gateSig.aborted); },
          abort: function() { if (mySeq === seq) abortActive('Request gate aborted.'); }
        };
      },
      abort: function() { seq += 1; abortActive('Request gate aborted.'); activeController = null; },
      currentSeq: function() { return seq; }
    };
  }

  function readCsrfMetaToken() {
    var doc = (win && win.document) || (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof doc.querySelector !== 'function') return '';
    try {
      var meta = doc.querySelector('meta[name="csrf-token"]');
      if (!meta) return '';
      return String((typeof meta.getAttribute === 'function' ? meta.getAttribute('content') : meta.content) || '').trim();
    } catch (_) { return ''; }
  }

  function attachHeaderIfMissing(opts, headerName, value) {
    if (!value) return;
    var lowerName = String(headerName).toLowerCase();
    var existing = opts.headers;
    if (existing && typeof existing.has === 'function' && typeof existing.set === 'function') {
      var cloned = typeof Headers === 'function' ? new Headers(existing) : existing;
      if (!cloned.has(lowerName)) cloned.set(lowerName, value);
      opts.headers = cloned;
      return;
    }
    if (Array.isArray(existing)) {
      var hasPair = false, pairs = [];
      for (var i = 0; i < existing.length; i++) {
        pairs.push(existing[i]);
        if (Array.isArray(existing[i]) && String(existing[i][0] || '').toLowerCase() === lowerName && existing[i][1] !== undefined) hasPair = true;
      }
      if (!hasPair) pairs.push([lowerName, value]);
      opts.headers = pairs;
      return;
    }
    var plain = Object.assign({}, existing || {});
    var keys = Object.keys(plain);
    for (var k = 0; k < keys.length; k++) {
      if (keys[k].toLowerCase() === lowerName && plain[keys[k]] !== undefined) return;
    }
    plain[lowerName] = value;
    opts.headers = plain;
  }

  function isAuthConfig503(status, data, text) {
    if (status !== 503) return false;
    var code = data && (data.error || data.code);
    if (code === 'AUTH_NOT_CONFIGURED' || code === 'AUTH_MISCONFIGURED') return true;
    return Boolean(text && (text.indexOf('API_SECRET_KEY is not configured') !== -1 || text.indexOf('AUTH_NOT_CONFIGURED') !== -1 || text.indexOf('AUTH_MISCONFIGURED') !== -1));
  }

  function isLogoutRequestUrl(rawUrl) {
    var s = typeof rawUrl === 'string' ? rawUrl : (rawUrl && typeof rawUrl.url === 'string' ? rawUrl.url : String(rawUrl || ''));
    if (!s) return false;
    try {
      var base = (win.location && /^https?:\/\//i.test(String(win.location.href || ''))) ? win.location.href : 'http://localhost';
      return new URL(s, base).pathname.replace(/\/+$/, '') === '/api/auth/logout';
    } catch (_) { return /^\/api\/auth\/logout(?:\/?$|[?#])/.test(s); }
  }

  function createTimeoutSignal(timeoutMs) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return { signal: AbortSignal.timeout(timeoutMs), cleanup: function() {} };
    }
    if (typeof AbortController === 'undefined') return { signal: null, cleanup: function() {} };
    var ctrl = new AbortController();
    var timerId = setTimeout(function() {
      timerId = null;
      try { ctrl.abort(new Error('Request timed out after ' + timeoutMs + 'ms')); } catch (_) {}
    }, timeoutMs);
    return { signal: ctrl.signal, cleanup: function() { if (timerId !== null) { clearTimeout(timerId); timerId = null; } } };
  }

  function abortAwareSleep(ms, cancelSignal) {
    return new Promise(function(resolve, reject) {
      if (cancelSignal && cancelSignal.aborted) { reject(makeAbortError('The operation was aborted.')); return; }
      var onAbort = null;
      var tid = setTimeout(function() {
        if (cancelSignal && onAbort) { try { cancelSignal.removeEventListener('abort', onAbort); } catch (_) {} }
        resolve();
      }, ms);
      if (cancelSignal && typeof cancelSignal.addEventListener === 'function') {
        onAbort = function() { clearTimeout(tid); reject(makeAbortError('The operation was aborted.')); };
        cancelSignal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  async function safeApiFetch(url, options) {
    var opts = options ? Object.assign({}, options) : {};
    var timeoutMs = opts.timeout || (LONG_MUTATION_TIMEOUT_RE.test(String(url || '')) ? 45000 : 15000);
    var retryDelay = opts.retryDelay || 1000;
    var callerSignal = opts.signal;
    var method = String(opts.method || 'GET').trim().toUpperCase();
    var isIdempotentRead = Boolean(IDEMPOTENT_READ_METHODS[method]);
    var requestedRetries = (typeof opts.retries === 'number' && Number.isFinite(opts.retries)) ? Math.max(0, Math.floor(opts.retries)) : 1;
    var effectiveRetries = isIdempotentRead ? requestedRetries : 0;
    var idemOpt = opts.idempotencyKey;
    delete opts.timeout; delete opts.retries; delete opts.retryDelay; delete opts.idempotencyKey;

    var activeWid = Number(win.__PAE_ACTIVE_WORKSPACE_ID__ || 0);
    if (Number.isInteger(activeWid) && activeWid > 0) attachHeaderIfMissing(opts, 'x-workspace-id', String(activeWid));

    if (CSRF_MUTATING_METHODS[method]) {
      if (win.PAE && typeof win.PAE.invalidateBootstrap === 'function') win.PAE.invalidateBootstrap();
      var csrfToken = readCsrfMetaToken();
      if (csrfToken) attachHeaderIfMissing(opts, 'x-csrf-token', csrfToken);
      if (idemOpt) attachHeaderIfMissing(opts, 'Idempotency-Key', idemOpt === true ? generateIdempotencyKey('pae') : String(idemOpt));
    }

    if (typeof win.fetch !== 'function') throw new TypeError('win.fetch is not a function');
    var reqEpoch = workspaceEpoch;
    var cancelGroup = composeSignals([callerSignal, getWorkspaceEpochSignal()]);
    var cancelSig = cancelGroup.signal;
    var rawRes, parsedData = null, rawText = '', attempt = 0;

    try {
      while (true) {
        if (reqEpoch !== workspaceEpoch || (cancelSig && cancelSig.aborted)) {
          throw makeAbortError('The operation was aborted.', reqEpoch !== workspaceEpoch);
        }
        var attemptOpts = Object.assign({}, opts);
        var timeoutPair = createTimeoutSignal(timeoutMs);
        var attemptPair = composeSignals([cancelSig, timeoutPair.signal]);
        if (attemptPair.signal) attemptOpts.signal = attemptPair.signal;
        parsedData = null;
        rawText = '';

        try {
          rawRes = await win.fetch(url, attemptOpts);
        } catch (networkErr) {
          attemptPair.cleanup();
          timeoutPair.cleanup();
          if (reqEpoch !== workspaceEpoch || (cancelSig && cancelSig.aborted) || isAbortError(networkErr)) {
            throw makeAbortError((networkErr && networkErr.message) || 'The operation was aborted.', reqEpoch !== workspaceEpoch);
          }
          var isTimeout = Boolean(networkErr && (networkErr.name === 'TimeoutError' || /timeout/i.test(String(networkErr.message || ''))));
          if (attempt < effectiveRetries) {
            attempt++;
            await abortAwareSleep(retryDelay, cancelSig);
            continue;
          }
          if (isTimeout) throw new Error('Request timed out after ' + Math.round(timeoutMs / 1000) + 's. Please retry.');
          throw networkErr;
        }

        try {
          var contentType = (rawRes.headers && typeof rawRes.headers.get === 'function' && rawRes.headers.get('content-type')) || '';
          if (contentType.indexOf('application/json') !== -1) {
            try { parsedData = await rawRes.json(); }
            catch (jsonErr) { parsedData = { success: false, error: 'Failed to parse JSON response: ' + jsonErr.message, status: rawRes.status }; }
          } else {
            try { rawText = await rawRes.text(); } catch (_) {}
          }
        } finally {
          attemptPair.cleanup();
          timeoutPair.cleanup();
        }

        if (reqEpoch !== workspaceEpoch || (cancelSig && cancelSig.aborted)) {
          throw makeAbortError('The operation was aborted.', reqEpoch !== workspaceEpoch);
        }

        var isAuth503 = isAuthConfig503(rawRes.status, parsedData, rawText);
        var isNonRetryable503 = isAuth503 || (rawRes.status === 503 && parsedData && (parsedData.error === 'GITHUB_TOKEN_MISSING' || parsedData.code === 'GITHUB_TOKEN_MISSING'));
        if (!rawRes.ok && !isNonRetryable503 && (rawRes.status === 502 || rawRes.status === 503 || rawRes.status === 504) && attempt < effectiveRetries) {
          attempt++;
          await abortAwareSleep(retryDelay, cancelSig);
          continue;
        }
        break;
      }
    } finally {
      cancelGroup.cleanup();
    }

    var isAuthNotConfigured = isAuthConfig503(rawRes.status, parsedData, rawText);
    var auth503Code = ((parsedData && (parsedData.error === 'AUTH_MISCONFIGURED' || parsedData.code === 'AUTH_MISCONFIGURED')) ||
      (rawText && rawText.indexOf('AUTH_MISCONFIGURED') !== -1)) ? 'AUTH_MISCONFIGURED' : 'AUTH_NOT_CONFIGURED';
    var isColdStartOrGateway = !isAuthNotConfigured && (rawRes.status === 502 || rawRes.status === 503 || rawRes.status === 504);

    if (!parsedData) {
      parsedData = {
        success: rawRes.ok,
        error: isAuthNotConfigured ? auth503Code : (isColdStartOrGateway
          ? ('Upstream gateway unavailable (HTTP ' + rawRes.status + '). Please retry in a few seconds.')
          : (rawRes.ok ? null : (rawText || ('HTTP ' + rawRes.status + ': ' + (rawRes.statusText || 'Error'))))),
        message: isAuthNotConfigured ? 'Server authentication is unavailable (HTTP 503). Verify server authentication configuration.'
          : (isColdStartOrGateway ? ('Upstream gateway unavailable (HTTP ' + rawRes.status + '). Please retry in a few seconds.') : rawText),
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

    if (rawRes.status === 401 && !isLogoutRequestUrl(url) && win.location && typeof win.location.pathname === 'string' && win.location.pathname !== '/login') {
      var loginRedirectUrl = '/login?next=' + encodeURIComponent(win.location.pathname + (win.location.search || ''));
      try {
        if (typeof win.location.assign === 'function') win.location.assign(loginRedirectUrl);
        else win.location.href = loginRedirectUrl;
      } catch (_) {}
    }

    var wrapper = {
      ok: rawRes.ok, status: rawRes.status, statusText: rawRes.statusText,
      headers: rawRes.headers, url: rawRes.url, redirected: rawRes.redirected,
      type: rawRes.type, data: parsedData, raw: rawRes,
      json: async function() { return parsedData; },
      text: async function() { return rawText || (typeof parsedData === 'string' ? parsedData : JSON.stringify(parsedData)); }
    };
    return wrapper;
  }

  function resolveTransportFetcher() {
    if (typeof win.safeApiFetch === 'function' && win.safeApiFetch !== safeApiFetch && win.safeApiFetch !== dispatchApiFetch) return win.safeApiFetch;
    if (typeof win.apiFetch === 'function' && win.apiFetch !== safeApiFetch && win.apiFetch !== dispatchApiFetch) return win.apiFetch;
    if (typeof win.safeApiFetch === 'function' && win.safeApiFetch !== dispatchApiFetch) return win.safeApiFetch;
    if (typeof win.apiFetch === 'function' && win.apiFetch !== dispatchApiFetch) return win.apiFetch;
    return safeApiFetch;
  }

  function dispatchApiFetch(url, options) {
    var fn = resolveTransportFetcher();
    return fn === safeApiFetch ? safeApiFetch(url, options) : fn(url, options);
  }

  async function requestJson(url, options) {
    var reqOpts = options && typeof options === 'object' ? Object.assign({}, options) : {};
    attachHeaderIfMissing(reqOpts, 'accept', 'application/json');
    if (reqOpts.idempotencyKey) {
      attachHeaderIfMissing(reqOpts, 'Idempotency-Key', reqOpts.idempotencyKey === true ? generateIdempotencyKey('pae') : String(reqOpts.idempotencyKey));
      delete reqOpts.idempotencyKey;
    }
    if (!reqOpts.timeout && LONG_MUTATION_TIMEOUT_RE.test(String(url || ''))) reqOpts.timeout = 45000;
    if (reqOpts.json !== undefined) {
      attachHeaderIfMissing(reqOpts, 'content-type', 'application/json');
      reqOpts.body = JSON.stringify(reqOpts.json);
      delete reqOpts.json;
    } else if (typeof reqOpts.body === 'string' && reqOpts.body.length > 0) {
      attachHeaderIfMissing(reqOpts, 'content-type', 'application/json');
    }
    var reqEpoch = workspaceEpoch;
    var sigPair = composeSignals([reqOpts.signal, getWorkspaceEpochSignal()]);
    if (sigPair.signal) reqOpts.signal = sigPair.signal;
    var res;
    try {
      res = await resolveTransportFetcher()(url, reqOpts);
    } catch (err) {
      if (reqEpoch !== workspaceEpoch || isAbortError(err, reqOpts.signal)) {
        throw makeAbortError((err && err.message) || 'The operation was aborted.', reqEpoch !== workspaceEpoch);
      }
      throw err;
    } finally {
      sigPair.cleanup();
    }
    if (reqEpoch !== workspaceEpoch || (reqOpts.signal && reqOpts.signal.aborted)) {
      throw makeAbortError('The operation was aborted.', reqEpoch !== workspaceEpoch);
    }
    var data = {};
    if (res && res.data && typeof res.data === 'object') data = res.data;
    else if (res && typeof res.json === 'function') {
      try { data = await res.json(); } catch (_) { data = {}; }
    }
    if (!res || !res.ok || (data && data.success === false)) {
      var status = res ? Number(res.status || 0) : 0;
      var httpErr = new Error(String((data && (data.message || data.error)) || ('HTTP ' + (status || 'ERR'))));
      httpErr.status = status;
      httpErr.data = data || {};
      httpErr.code = (data && (data.code || data.error)) || ('HTTP_' + (status || 'ERR'));
      throw httpErr;
    }
    return { ok: true, res: res, status: Number(res.status || 200), data: data || {} };
  }

  async function apiJson(url, options) {
    try {
      var out = await requestJson(url, options);
      return { ok: true, status: out.status, data: out.data, error: '', aborted: false };
    } catch (err) {
      if (isAbortError(err, options && options.signal)) {
        return { ok: false, status: 0, data: {}, error: '', aborted: true };
      }
      return {
        ok: false,
        status: Number((err && err.status) || 0),
        data: (err && err.data && typeof err.data === 'object') ? err.data : {},
        error: (err && err.message) || 'Network error',
        aborted: false
      };
    }
  }

  win.PAE = Object.assign({}, win.PAE || {}, {
    apiFetch: dispatchApiFetch, safeApiFetch: safeApiFetch, requestJson: requestJson, apiJson: apiJson,
    createRequestGate: createRequestGate, getWorkspaceEpoch: getWorkspaceEpoch,
    notifyWorkspaceSwitch: notifyWorkspaceSwitch, generateIdempotencyKey: generateIdempotencyKey
  });
  if (!win.safeApiFetch) win.safeApiFetch = safeApiFetch;
  if (!win.apiFetch) win.apiFetch = dispatchApiFetch;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
