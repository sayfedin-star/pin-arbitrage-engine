/**
 * src/modules/domains/whois-wire-probes.mjs
 *
 * Bounded JSON response reader, date parsers, and SSRF-guarded Socket WHOIS / HTTPS RDAP
 * low-level wire probes for `src/modules/domains/whois-transport.mjs`.
 */

import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { connectSafeTcpSocket, safeExternalFetch } from '../../lib/net-guard.mjs';

export const CRT_SH_MAX_BYTES = 2 * 1024 * 1024; // 2 MB hard cap for crt.sh JSON responses

const LINKLESS_DOMAIN_TOKENS = new Set([
  'uploaded by user',
  'uploaded by pinner',
  'uploaded-by-user',
  'organic'
]);

const WHOIS_SERVERS = {
  com: 'whois.verisign-grs.com',
  net: 'whois.verisign-grs.com',
  org: 'whois.pir.org',
  me: 'whois.nic.me',
  co: 'whois.nic.co',
  io: 'whois.nic.io',
  ai: 'whois.nic.ai',
  ca: 'whois.cira.ca',
  uk: 'whois.nic.uk',
  de: 'whois.denic.de',
  fr: 'whois.nic.fr',
  au: 'whois.auda.org.au',
  nl: 'whois.domain-registry.nl',
  eu: 'whois.eu',
  app: 'whois.nic.google',
  dev: 'whois.nic.google'
};

/**
 * Reads and parses a JSON HTTP response while enforcing a strict maximum byte limit
 * before calling `JSON.parse()` so multi-megabyte `crt.sh` payloads cannot spike heap memory.
 */
export async function readBoundedJsonResponse(res, maxBytes = CRT_SH_MAX_BYTES) {
  const limit = Math.max(1024, Number(maxBytes) || CRT_SH_MAX_BYTES);
  const contentLengthHeader = typeof res?.headers?.get === 'function'
    ? res.headers.get('content-length')
    : res?.headers?.['content-length'];
  const declaredLen = contentLengthHeader != null ? Number(contentLengthHeader) : NaN;
  if (Number.isFinite(declaredLen) && declaredLen > limit) {
    if (res?.body && typeof res.body.cancel === 'function') {
      await res.body.cancel().catch(() => {});
    }
    const err = new Error(`Response Content-Length (${declaredLen} bytes) exceeds ${limit}-byte cap.`);
    err.code = 'RESPONSE_TOO_LARGE';
    throw err;
  }

  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let totalBytes = 0;
    let text = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > limit) {
          await reader.cancel().catch(() => {});
          const err = new Error(`Streaming response exceeded ${limit}-byte cap (received > ${totalBytes} bytes).`);
          err.code = 'RESPONSE_TOO_LARGE';
          throw err;
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      return JSON.parse(text);
    } finally {
      reader.releaseLock?.();
    }
  }

  if (typeof res?.text === 'function') {
    const text = await res.text();
    const byteLen = Buffer.byteLength(text, 'utf8');
    if (byteLen > limit) {
      const err = new Error(`Response body (${byteLen} bytes) exceeds ${limit}-byte cap.`);
      err.code = 'RESPONSE_TOO_LARGE';
      throw err;
    }
    return JSON.parse(text);
  }

  return await res.json();
}

export function isLinklessDomainToken(raw) {
  if (typeof raw !== 'string') return false;
  return LINKLESS_DOMAIN_TOKENS.has(raw.trim().toLowerCase());
}

export function parseValidRegDateIso(raw, { minYear = 1985, nowMs = Date.now() } = {}) {
  if (!raw) return null;
  const parsed = new Date(typeof raw === 'string' ? raw.trim() : raw);
  const ts = parsed.getTime();
  if (!Number.isFinite(ts) || parsed.getUTCFullYear() < minYear || ts > nowMs + 86400000) {
    return null;
  }
  return parsed.toISOString();
}

export function parseOptionalDateIso(raw) {
  if (!raw) return null;
  const parsed = new Date(typeof raw === 'string' ? raw.trim() : raw);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

export function extractRdapEventDates(events) {
  const list = Array.isArray(events) ? events : [];
  const findByAction = (actions) => list.find((e) => actions.includes(String(e?.eventAction || '').trim().toLowerCase()));
  const regEvent = findByAction(['registration', 'created']);
  const updEvent = findByAction(['last changed', 'last update']);
  const expEvent = findByAction(['expiration']);
  return {
    createdAt: regEvent?.eventDate || null,
    updatedAt: updEvent?.eventDate || null,
    expiresAt: expEvent?.eventDate || null
  };
}

/**
 * Direct Socket WHOIS for ccTLDs (.me, .co, .io, .ai, etc.)
 * Connects via SSRF-guarded `connectSafeTcpSocket` directly to the verified IP on port 43.
 */
export async function queryWhoisSocket(cleanDomain, socketOpts = {}) {
  try {
    if (!cleanDomain || isLinklessDomainToken(cleanDomain) || typeof net.createConnection !== 'function') return null;

    const tld = cleanDomain.split('.').pop().toLowerCase();
    if (!/^[a-z]{2,24}$/.test(tld)) return null;

    const host = WHOIS_SERVERS[tld] || `whois.nic.${tld}`;
    const MAX_BUFFER_BYTES = 64 * 1024; // 64KB protection ceiling
    const readTimeoutMs = Number.isFinite(Number(socketOpts?.timeoutMs)) && Number(socketOpts.timeoutMs) > 0
      ? Math.trunc(Number(socketOpts.timeoutMs))
      : 3500;
    const socket = await connectSafeTcpSocket({
      host,
      port: 43,
      timeoutMs: readTimeoutMs,
      ...socketOpts
    });
    if (!socket || socket.destroyed) {
      try { socket?.destroy?.(); } catch (_) {}
      return null;
    }

    return await new Promise((resolve) => {
      let resolved = false;
      let timer = null;
      const decoder = new StringDecoder('utf8');
      let buffer = '';

      const onData = (chunk) => {
        if (buffer.length < MAX_BUFFER_BYTES) {
          buffer += decoder.write(chunk);
          if (buffer.length >= MAX_BUFFER_BYTES) {
            done(buffer.slice(0, MAX_BUFFER_BYTES));
          }
        }
      };

      const onEnd = () => {
        buffer += decoder.end();
        done(buffer || null);
      };

      const onError = () => {
        done(null);
      };

      const onClose = (hadError) => {
        if (hadError) {
          done(null);
          return;
        }
        buffer += decoder.end();
        done(buffer || null);
      };

      const cleanupListeners = () => {
        try {
          if (typeof socket.off === 'function') {
            socket.off('data', onData);
            socket.off('end', onEnd);
            socket.off('error', onError);
            socket.off('close', onClose);
          } else if (typeof socket.removeListener === 'function') {
            socket.removeListener('data', onData);
            socket.removeListener('end', onEnd);
            socket.removeListener('error', onError);
            socket.removeListener('close', onClose);
          } else {
            socket.removeAllListeners?.();
          }
        } catch (_) {}
      };

      function done(result) {
        if (resolved) return;
        resolved = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        cleanupListeners();
        try {
          if (!socket.destroyed) {
            socket.once?.('error', () => {});
            socket.destroy();
          }
        } catch (_) {}
        resolve(result);
      }

      if (socket.destroyed) {
        done(null);
        return;
      }

      timer = setTimeout(() => {
        done(buffer || null);
      }, readTimeoutMs);
      timer?.unref?.();

      socket.on('data', onData);
      socket.on('end', onEnd);
      socket.on('error', onError);
      socket.on('close', onClose);

      try {
        socket.write(`${cleanDomain}\r\n`);
        if (!resolved && socket.destroyed) {
          buffer += decoder.end();
          done(buffer || null);
        }
      } catch (_) {
        done(null);
      }
    });
  } catch (_) {
    return null;
  }
}

/**
 * HTTPS RDAP Domain Age & Registrar Lookup (`https://rdap.org/domain/<domain>`).
 * Guarded against DNS rebinding and unsafe cross-origin redirects via `safeExternalFetch`.
 */
export async function queryWhoisHttpsRdap(cleanDomain, { fetchImpl = safeExternalFetch } = {}) {
  try {
    if (!cleanDomain || isLinklessDomainToken(cleanDomain)) return null;
    const res = await fetchImpl(`https://rdap.org/domain/${encodeURIComponent(cleanDomain)}`, {
      headers: {
        'Accept': 'application/rdap+json, application/json',
        'User-Agent': 'Mozilla/5.0 (compatible; PinArbitrageEngine/1.0)'
      },
      timeoutMs: 6000,
      maxRedirects: 5
    });
    if (!res.ok) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      return null;
    }
    const data = await readBoundedJsonResponse(res, 512 * 1024);
    if (!data) return null;

    const { createdAt, updatedAt, expiresAt } = extractRdapEventDates(data.events);

    return {
      createdAt,
      updatedAt,
      expiresAt,
      raw: data
    };
  } catch (_) {
    return null;
  }
}
