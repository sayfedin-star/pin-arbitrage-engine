/**
 * src/core/pinterest/aimd-controller.mjs
 *
 * Layer-2 Per-Host Additive-Increase / Multiplicative-Decrease (AIMD)
 * Concurrency Controller for Pinterest Origins (abortable queue, zero L3/L4 imports).
 */

import { sleepAbortable } from '../../utils.mjs';

const DEFAULT_HOST = 'www.pinterest.com';
const WIDGETS_HOST = 'widgets.pinterest.com';
const HEALTHY_WINDOW_SIZE = 20;
const P95_LATENCY_CEILING_MS = 1500;
const AUTH_WWW_JITTER_MIN_MS = 150;
const AUTH_WWW_JITTER_MAX_MS = 350;
const WIDGETS_PACING_NORMAL_MIN_MS = 650;
const WIDGETS_PACING_NORMAL_MAX_MS = 720;
const WIDGETS_PACING_DEGRADED_MIN_MS = 1050;
const WIDGETS_PACING_DEGRADED_MAX_MS = 1200;
const WIDGETS_LATENCY_WINDOW_SIZE = 8;
const WIDGETS_P95_STEPDOWN_MS = 1000;
const WIDGETS_P95_RECOVER_MS = 800;

const DEFAULT_HOST_PROFILES = Object.freeze({
  'widgets.pinterest.com': Object.freeze({ start: 2, min: 1, max: 2 }),
  'www.pinterest.com': Object.freeze({ start: 4, min: 1, max: 8 }),
  www_auth: Object.freeze({ start: 1, min: 1, max: 1 }),
  'trends.pinterest.com': Object.freeze({ start: 2, min: 1, max: 4 }),
  'api.pinterest.com': Object.freeze({ start: 2, min: 1, max: 4 })
});

const HOST_ALIASES = Object.freeze({
  pidgets: 'widgets.pinterest.com',
  widgets: 'widgets.pinterest.com',
  'widgets.pinterest.com': 'widgets.pinterest.com',
  www: 'www.pinterest.com',
  'www.pinterest.com': 'www.pinterest.com',
  'pinterest.com': 'www.pinterest.com',
  www_auth: 'www_auth',
  trends: 'trends.pinterest.com',
  'trends.pinterest.com': 'trends.pinterest.com',
  api: 'api.pinterest.com',
  'api.pinterest.com': 'api.pinterest.com'
});

function computeP95(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return sorted[idx];
}

function isTimeoutSignal(statusOrReason) {
  if (typeof statusOrReason === 'string') {
    const clean = statusOrReason.trim().toLowerCase();
    return (
      clean === 'timeout' || clean === 'aborterror' || clean === 'timeouterror' ||
      clean === 'etimedout' || clean === 'und_err_connect_timeout' || clean.includes('timeout')
    );
  }
  if (statusOrReason && typeof statusOrReason === 'object') {
    const name = String(statusOrReason.name || '');
    const code = String(statusOrReason.code || '');
    const msg = String(statusOrReason.message || '').toLowerCase();
    return (
      name === 'AbortError' || name === 'TimeoutError' ||
      code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || msg.includes('timeout')
    );
  }
  return false;
}

class AimdConcurrencyController {
  constructor(options = {}) {
    const isDeterministicTest = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
    this.healthyWindowSize = Math.max(1, Number(options.healthyWindowSize) || HEALTHY_WINDOW_SIZE);
    this.p95ThresholdMs = Math.max(1, Number(options.p95ThresholdMs) || P95_LATENCY_CEILING_MS);
    this.widgetsLatencyWindowSize = Math.max(1, Number(options.widgetsLatencyWindowSize) || WIDGETS_LATENCY_WINDOW_SIZE);
    this.widgetsP95StepDownMs = Math.max(1, Number(options.widgetsP95StepDownMs) || WIDGETS_P95_STEPDOWN_MS);
    this.widgetsP95RecoverMs = Math.max(1, Number(options.widgetsP95RecoverMs) || WIDGETS_P95_RECOVER_MS);
    this.enableHostPacing = options.enableHostPacing !== undefined
      ? Boolean(options.enableHostPacing)
      : !isDeterministicTest;
    this._nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
    this._sleepFn = typeof options.sleepFn === 'function' ? options.sleepFn : null;
    this._randomFn = typeof options.randomFn === 'function' ? options.randomFn : Math.random;
    this.profiles = { ...DEFAULT_HOST_PROFILES };

    if (options.profiles && typeof options.profiles === 'object') {
      for (const [key, cfg] of Object.entries(options.profiles)) {
        const canonical = this.resolveHost(key);
        if (cfg && typeof cfg === 'object') {
          const min = Math.max(1, Math.floor(Number(cfg.min) || 1));
          const max = Math.max(min, Math.floor(Number(cfg.max) || min));
          const start = Math.min(max, Math.max(min, Math.floor(Number(cfg.start) || min)));
          this.profiles[canonical] = Object.freeze({ start, min, max });
        }
      }
    }

    this._states = new Map();
    this._nextSlotMs = new Map();
    for (const host of Object.keys(this.profiles)) {
      this._states.set(host, this._createHostState(host));
    }
  }

  _createHostState(host) {
    const profile = this.profiles[host] || this.profiles[DEFAULT_HOST];
    return {
      host,
      start: profile.start,
      min: profile.min,
      max: profile.max,
      limit: profile.start,
      inFlight: 0,
      queue: [],
      consecutiveHealthy: 0,
      latencies: [],
      pacingDegraded: false,
      totalSuccess: 0,
      totalThrottles: 0,
      lastAdjustmentAt: null
    };
  }

  resolveHost(urlOrHost) {
    if (!urlOrHost || typeof urlOrHost !== 'string') return DEFAULT_HOST;
    const raw = urlOrHost.trim().toLowerCase();
    if (!raw) return DEFAULT_HOST;
    if (HOST_ALIASES[raw]) return HOST_ALIASES[raw];

    let hostname = raw;
    try {
      const parsed = new URL(raw.includes('://') ? raw : `https://${raw}`);
      hostname = parsed.hostname.toLowerCase();
    } catch (_) {
      hostname = raw.split('/')[0].split(':')[0];
    }

    if (HOST_ALIASES[hostname]) return HOST_ALIASES[hostname];
    if (hostname.startsWith('widgets.')) return 'widgets.pinterest.com';
    if (hostname.startsWith('trends.')) return 'trends.pinterest.com';
    if (hostname.startsWith('api.')) return 'api.pinterest.com';
    return DEFAULT_HOST;
  }

  _getState(urlOrHost) {
    const host = this.resolveHost(urlOrHost);
    let state = this._states.get(host);
    if (!state) {
      state = this._createHostState(host);
      this._states.set(host, state);
    }
    return state;
  }

  _makeRelease(state) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.inFlight = Math.max(0, state.inFlight - 1);
      this._drain(state);
    };
  }

  _drain(state) {
    while (state.inFlight < state.limit && state.queue.length > 0) {
      const waiter = state.queue.shift();
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      state.inFlight += 1;
      waiter.resolve(this._makeRelease(state));
    }
  }

  getLimit(urlOrHost) {
    return this._getState(urlOrHost).limit;
  }

  recordSuccess(urlOrHost, latencyMs = 0, status = 200) {
    const state = this._getState(urlOrHost);
    const code = Number(status);
    if (!Number.isFinite(code) || code < 200 || code >= 300) return state.limit;

    const lat = Number(latencyMs);
    state.totalSuccess += 1;
    state.consecutiveHealthy += 1;
    state.latencies.push(Number.isFinite(lat) && lat >= 0 ? lat : 0);

    if (state.host === WIDGETS_HOST) {
      if (state.latencies.length > this.widgetsLatencyWindowSize) {
        state.latencies.shift();
      }
      if (state.latencies.length >= this.widgetsLatencyWindowSize) {
        const p95 = computeP95(state.latencies);
        if (p95 >= this.widgetsP95StepDownMs) {
          if (state.limit > state.min || !state.pacingDegraded) {
            state.limit = state.min;
            state.pacingDegraded = true;
            state.lastAdjustmentAt = Number(this._nowFn());
          }
          state.consecutiveHealthy = 0;
          state.latencies = [];
        } else if (p95 < this.widgetsP95RecoverMs && (state.limit < state.max || state.pacingDegraded)) {
          state.limit = Math.min(state.max, state.limit + 1);
          if (state.limit >= state.max) state.pacingDegraded = false;
          state.lastAdjustmentAt = Number(this._nowFn());
          state.consecutiveHealthy = 0;
          state.latencies = [];
          this._drain(state);
        }
      }
      return state.limit;
    }

    if (state.consecutiveHealthy >= this.healthyWindowSize) {
      const p95 = computeP95(state.latencies.slice(-this.healthyWindowSize));
      if (p95 < this.p95ThresholdMs && state.limit < state.max) {
        state.limit = Math.min(state.max, state.limit + 1);
        state.lastAdjustmentAt = Number(this._nowFn());
        this._drain(state);
      }
      state.consecutiveHealthy = 0;
      state.latencies = [];
    }
    return state.limit;
  }

  recordFailure(urlOrHost, statusOrReason = 429) {
    const state = this._getState(urlOrHost);
    const isNumeric = (
      typeof statusOrReason === 'number' ||
      (typeof statusOrReason === 'string' && /^\d+$/.test(statusOrReason.trim()))
    );
    const code = isNumeric ? Number(statusOrReason) : null;

    // HTTP 401, 412, and 404 MUST NOT reduce concurrency;
    // isolated HTTP 403 on the public-widget Pidgets host (`widgets.pinterest.com`) signals a
    // private/widget-restricted resource and MUST NOT throttle public-widget concurrency.
    if (code === 401 || code === 412 || code === 404) return state.limit;
    if (code === 403 && state.host === 'widgets.pinterest.com') return state.limit;

    const isThrottle = Boolean(
      code === 429 || code === 503 || code === 403 ||
      (code !== null && code >= 500 && code <= 599) ||
      isTimeoutSignal(statusOrReason)
    );
    if (!isThrottle) return state.limit;

    state.limit = Math.max(state.min, Math.floor(state.limit * 0.5));
    if (state.host === WIDGETS_HOST) state.pacingDegraded = true;
    state.consecutiveHealthy = 0;
    state.latencies = [];
    state.totalThrottles += 1;
    state.lastAdjustmentAt = Number(this._nowFn());
    return state.limit;
  }

  acquire(urlOrHost, signal = null) {
    if (signal?.aborted) {
      return Promise.reject(signal.reason || new DOMException('The operation was aborted.', 'AbortError'));
    }
    const state = this._getState(urlOrHost);
    if (state.inFlight < state.limit) {
      state.inFlight += 1;
      return Promise.resolve(this._makeRelease(state));
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, signal, onAbort: null };
      if (signal) {
        waiter.onAbort = () => {
          const idx = state.queue.indexOf(waiter);
          if (idx !== -1) state.queue.splice(idx, 1);
          reject(signal.reason || new DOMException('The operation was aborted.', 'AbortError'));
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      state.queue.push(waiter);
    });
  }

  async run(urlOrHost, fn, signal = null) {
    const release = await this.acquire(urlOrHost, signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  getSnapshot() {
    const snapshot = {};
    for (const [host, state] of this._states.entries()) {
      snapshot[host] = {
        limit: state.limit,
        min: state.min,
        max: state.max,
        start: state.start,
        inFlight: state.inFlight,
        queued: state.queue.length,
        consecutiveHealthy: state.consecutiveHealthy,
        p95LatencyMs: computeP95(state.latencies),
        pacingDegraded: Boolean(state.pacingDegraded),
        nextSlotMs: this._nextSlotMs.get(host) || 0,
        totalSuccess: state.totalSuccess,
        totalThrottles: state.totalThrottles,
        lastAdjustmentAt: state.lastAdjustmentAt
      };
    }
    return snapshot;
  }

  resolveAimdLane(urlOrHost, isAuthCookie = false) {
    const host = this.resolveHost(urlOrHost);
    return (isAuthCookie && host === DEFAULT_HOST) ? 'www_auth' : host;
  }

  getHostPacingRangeMs(urlOrHost) {
    const host = this.resolveHost(urlOrHost);
    if (host === 'www_auth') {
      return { minMs: AUTH_WWW_JITTER_MIN_MS, maxMs: AUTH_WWW_JITTER_MAX_MS };
    }
    if (host === WIDGETS_HOST) {
      const state = this._getState(host);
      return (state.pacingDegraded || (state.max > state.min && state.limit <= state.min))
        ? { minMs: WIDGETS_PACING_DEGRADED_MIN_MS, maxMs: WIDGETS_PACING_DEGRADED_MAX_MS }
        : { minMs: WIDGETS_PACING_NORMAL_MIN_MS, maxMs: WIDGETS_PACING_NORMAL_MAX_MS };
    }
    return null;
  }

  async paceHostRequest(laneOrUrl, {
    pacingKey = null,
    minMs = undefined,
    maxMs = undefined,
    signal = null,
    sleepFn = null,
    nowFn = null,
    randomFn = null,
    enableHostPacing = undefined
  } = {}) {
    const host = this.resolveHost(laneOrUrl);
    const range = this.getHostPacingRangeMs(host);
    if (!range) return 0;
    if (signal?.aborted) {
      throw signal.reason || new DOMException('The operation was aborted.', 'AbortError');
    }
    const slotKey = typeof pacingKey === 'string' && pacingKey.trim() ? pacingKey.trim() : host;
    const effMin = minMs !== undefined && Number.isFinite(Number(minMs)) ? Number(minMs) : range.minMs;
    const effMax = maxMs !== undefined && Number.isFinite(Number(maxMs)) ? Number(maxMs) : range.maxMs;
    const low = Math.max(0, Math.min(effMin, effMax));
    const high = Math.max(low, Math.max(effMin, effMax));
    const effRandom = typeof randomFn === 'function' ? randomFn : this._randomFn;
    const r = Number(effRandom());
    const clampedR = Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0;
    const intervalMs = low + Math.floor(clampedR * (high - low + 1));

    const effNow = typeof nowFn === 'function' ? nowFn : this._nowFn;
    const now = Number(effNow());
    const prevSlot = this._nextSlotMs.get(slotKey) || 0;
    const waitMs = Math.max(0, prevSlot - now);
    this._nextSlotMs.set(slotKey, Math.max(now, prevSlot) + intervalMs);
    if (this._nextSlotMs.size > 64) {
      for (const [k, ts] of this._nextSlotMs.entries()) if (ts <= now && k !== slotKey) this._nextSlotMs.delete(k);
    }

    if (waitMs > 0) {
      const effSleep = typeof sleepFn === 'function' ? sleepFn : this._sleepFn;
      if (typeof effSleep === 'function') {
        await effSleep(waitMs, signal);
      } else {
        const allowWallClockSleep = Boolean(enableHostPacing !== undefined ? enableHostPacing : this.enableHostPacing);
        if (allowWallClockSleep) {
          await sleepAbortable(waitMs, signal);
        }
      }
    }
    return waitMs;
  }

  async paceAuthRequest(laneOrUrl, opts = {}) {
    if (this.resolveHost(laneOrUrl) !== 'www_auth') return 0;
    return this.paceHostRequest('www_auth', opts);
  }

  reset(urlOrHost = null) {
    if (!urlOrHost) {
      this._nextSlotMs.clear();
    } else {
      const rawKey = typeof urlOrHost === 'string' ? urlOrHost.trim() : '';
      const host = this.resolveHost(urlOrHost);
      this._nextSlotMs.delete(host);
      if (rawKey) this._nextSlotMs.delete(rawKey);
      const prefix = `${host}:`;
      for (const key of Array.from(this._nextSlotMs.keys())) {
        if (key.startsWith(prefix)) this._nextSlotMs.delete(key);
      }
    }
    const targets = urlOrHost ? [this._getState(urlOrHost)] : Array.from(this._states.values());
    for (const state of targets) {
      state.limit = state.start;
      state.consecutiveHealthy = 0;
      state.latencies = [];
      state.pacingDegraded = false;
      state.totalSuccess = 0;
      state.totalThrottles = 0;
      state.lastAdjustmentAt = null;
      this._drain(state);
    }
  }
}

export const globalPinterestAimdController = new AimdConcurrencyController();
