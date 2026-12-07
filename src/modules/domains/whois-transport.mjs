/**
 * src/modules/domains/whois-transport.mjs
 *
 * Bounded JSON response reader, SQL LIKE escaper, SSRF-guarded Socket WHOIS / HTTPS RDAP
 * transports, and 4-tier external domain registration date resolver.
 * Extracted from src/modules/domains/whois-age-service.mjs.
 */

import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { escapeSqlWildcards } from '../../utils.mjs';
import { connectSafeTcpSocket, safeExternalFetch } from '../../lib/net-guard.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactDomain, redactText } from '../../lib/ci-redaction.mjs';

export const CRT_SH_MAX_BYTES = 2 * 1024 * 1024; // 2 MB hard cap for crt.sh JSON responses

/**
 * Reads and parses a JSON HTTP response while enforcing a strict maximum byte limit
 * before calling `JSON.parse()` so multi-megabyte `crt.sh` payloads cannot spike heap memory.
 *
 * @param {Response} res
 * @param {number} [maxBytes=CRT_SH_MAX_BYTES]
 * @returns {Promise<any>}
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

/**
 * Escapes SQL LIKE/ILIKE wildcard characters (%, _, \) in user search strings
 */
export function escapeSqlLike(str) {
  if (!str || typeof str !== 'string') return '';
  return escapeSqlWildcards(str.trim().toLowerCase());
}

const WHOIS_SERVERS = {
  me: 'whois.nic.me',
  co: 'whois.nic.co',
  io: 'whois.nic.io',
  ai: 'whois.nic.ai',
  ca: 'whois.cira.ca',
  uk: 'whois.nic.uk',
  de: 'whois.denic.de',
  fr: 'whois.nic.fr',
  app: 'whois.nic.google',
  dev: 'whois.nic.google'
};

/**
 * Direct Socket WHOIS for ccTLDs (.me, .co, .io, .ai, etc.)
 * Connects via SSRF-guarded `connectSafeTcpSocket` directly to the verified IP on port 43.
 */
export async function queryWhoisSocket(cleanDomain, socketOpts = {}) {
  try {
    if (!cleanDomain || typeof net.createConnection !== 'function') return null;

    const tld = cleanDomain.split('.').pop().toLowerCase();
    if (!/^[a-z]{2,24}$/.test(tld)) return null;

    const host = WHOIS_SERVERS[tld] || `whois.nic.${tld}`;
    const MAX_BUFFER_BYTES = 64 * 1024; // 64KB protection ceiling
    const socket = await connectSafeTcpSocket({
      host,
      port: 43,
      timeoutMs: 3500,
      ...socketOpts
    });

    return await new Promise((resolve) => {
      let resolved = false;
      let timer = null;
      const decoder = new StringDecoder('utf8');
      let buffer = '';

      const done = (result) => {
        if (resolved) return;
        resolved = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        try {
          socket.removeAllListeners();
          socket.destroy();
        } catch (_) {}
        resolve(result);
      };

      timer = setTimeout(() => {
        done(buffer || null);
      }, 3500);
      timer?.unref?.();

      socket.on('data', (chunk) => {
        if (buffer.length < MAX_BUFFER_BYTES) {
          buffer += decoder.write(chunk);
          if (buffer.length >= MAX_BUFFER_BYTES) {
            done(buffer.slice(0, MAX_BUFFER_BYTES));
          }
        }
      });

      socket.on('end', () => {
        buffer += decoder.end();
        done(buffer || null);
      });

      socket.on('error', () => {
        done(null);
      });

      try {
        socket.write(`${cleanDomain}\r\n`);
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

    let createdAt = null;
    let updatedAt = null;
    let expiresAt = null;

    if (Array.isArray(data.events)) {
      const regEvent = data.events.find(e => e.eventAction === 'registration' || e.eventAction === 'created');
      const updEvent = data.events.find(e => e.eventAction === 'last changed' || e.eventAction === 'last update');
      const expEvent = data.events.find(e => e.eventAction === 'expiration');
      if (regEvent?.eventDate) createdAt = regEvent.eventDate;
      if (updEvent?.eventDate) updatedAt = updEvent.eventDate;
      if (expEvent?.eventDate) expiresAt = expEvent.eventDate;
    }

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

/**
 * Multi-tier registration date resolver (Authoritative Registry RDAP -> Socket WHOIS / HTTPS RDAP -> Domainee -> crt.sh).
 */
export async function resolveDomainRegistrationDates(cleanDomain, { fetchImpl = safeExternalFetch, skipSocketWhois = false } = {}) {
  let created = null;
  let updated = null;
  let expires = null;
  let ageDays = null;
  let ageYears = null;
  let source = 'domainee';

  const tld = cleanDomain.split('.').pop();

  // Tier 1: Direct Authoritative Registry RDAP (Sub-second latency, zero Cloudflare blocking)
  let directRdapUrl = null;
  if (tld === 'com') directRdapUrl = `https://rdap.verisign.com/com/v1/domain/${encodeURIComponent(cleanDomain)}`;
  else if (tld === 'net') directRdapUrl = `https://rdap.verisign.com/net/v1/domain/${encodeURIComponent(cleanDomain)}`;
  else if (tld === 'org') directRdapUrl = `https://rdap.publicinterestregistry.org/rdap/domain/${encodeURIComponent(cleanDomain)}`;
  else if (['info', 'pro', 'mobi', 'live', 'life'].includes(tld)) directRdapUrl = `https://rdap.identitydigital.services/rdap/domain/${encodeURIComponent(cleanDomain)}`;

  if (directRdapUrl) {
    try {
      const rdapRes = await fetchImpl(directRdapUrl, {
        headers: {
          'Accept': 'application/rdap+json, application/json',
          'User-Agent': 'Mozilla/5.0 (compatible; PinArbitrageEngine/1.0)'
        },
        timeoutMs: 6000,
        maxRedirects: 5
      });
      if (rdapRes.ok) {
        const rdap = await readBoundedJsonResponse(rdapRes, 512 * 1024);
        const events = Array.isArray(rdap?.events) ? rdap.events : [];
        const regEvent = events.find(e => e.eventAction === 'registration');
        const updEvent = events.find(e => e.eventAction === 'last changed');
        const expEvent = events.find(e => e.eventAction === 'expiration');
        if (regEvent?.eventDate) {
          created = regEvent.eventDate;
          updated = updEvent?.eventDate || null;
          expires = expEvent?.eventDate || null;
          source = (tld === 'com' || tld === 'net') ? 'verisign' : (tld === 'org' ? 'pir' : 'identity_digital');
        }
      } else if (rdapRes.body) {
        await rdapRes.body.cancel().catch(() => {});
      }
    } catch (_) {}
  }

  // Tier 2: Direct Socket WHOIS or HTTPS RDAP for ccTLDs (.me, .co, .io, .ai, etc.)
  if (!created && !skipSocketWhois) {
    try {
      const whoisRaw = await queryWhoisSocket(cleanDomain);
      if (whoisRaw) {
        const regMatch = whoisRaw.match(/(?:Creation Date|Created On|Registration Time|Registered on|registered):\s*([^\r\n]+)/i);
        const updMatch = whoisRaw.match(/(?:Updated Date|Last Updated On|Last Modified):\s*([^\r\n]+)/i);
        const expMatch = whoisRaw.match(/(?:Registry Expiry Date|Registrar Registration Expiration Date|Expiration Date|Expires on):\s*([^\r\n]+)/i);
        if (regMatch?.[1]) {
          const parsed = new Date(regMatch[1].trim());
          if (!isNaN(parsed.getTime())) {
            created = parsed.toISOString();
            updated = (updMatch?.[1] && !isNaN(new Date(updMatch[1].trim()).getTime())) ? new Date(updMatch[1].trim()).toISOString() : null;
            expires = (expMatch?.[1] && !isNaN(new Date(expMatch[1].trim()).getTime())) ? new Date(expMatch[1].trim()).toISOString() : null;
            source = 'whois_socket';
          }
        }
      }
      if (!created) {
        const rdap = await queryWhoisHttpsRdap(cleanDomain);
        if (rdap?.createdAt) {
          const parsed = new Date(rdap.createdAt);
          if (!isNaN(parsed.getTime())) {
            created = parsed.toISOString();
            updated = (rdap.updatedAt && !isNaN(new Date(rdap.updatedAt).getTime())) ? new Date(rdap.updatedAt).toISOString() : null;
            expires = (rdap.expiresAt && !isNaN(new Date(rdap.expiresAt).getTime())) ? new Date(rdap.expiresAt).toISOString() : null;
            source = 'https_rdap';
          }
        }
      }
    } catch (_) {}
  }

  // Tier 3: Primary Multi-TLD Resolver Gateway (api.domainee.dev)
  if (!created) {
    try {
      const apiUrl = `https://api.domainee.dev/v1/tools/domain-age-checker?domain=${encodeURIComponent(`http://${cleanDomain}/`)}`;
      const res = await fetchImpl(apiUrl, {
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'Mozilla/5.0 (compatible; PinArbitrageEngine/1.0)'
        },
        timeoutMs: 6000,
        maxRedirects: 4
      });

      if (res.ok) {
        const payload = await readBoundedJsonResponse(res, 512 * 1024);
        const d = payload?.data || payload;
        if (payload?.ok !== false && d?.created) {
          created = d.created;
          updated = d.updated || null;
          expires = d.expires || null;
          ageDays = Number(d.ageDays) > 0 ? Math.round(Number(d.ageDays)) : null;
          ageYears = Number(d.ageYears) > 0 ? Number(Number(d.ageYears).toFixed(2)) : null;
          source = 'domainee';
        }
      } else if (res.body) {
        await res.body.cancel().catch(() => {});
      }
    } catch (_) {}
  }

  // Tier 4: Certificate Transparency Logs (crt.sh) - Crucial for privacy-protected domains
  if (!created) {
    let crtRes;
    try {
      const crtUrl = `https://crt.sh/?q=${encodeURIComponent(cleanDomain)}&output=json`;
      crtRes = await fetchImpl(crtUrl, {
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'Mozilla/5.0 (compatible; PinArbitrageEngine/1.0)'
        },
        timeoutMs: 7000,
        maxRedirects: 4
      });
      if (crtRes.ok) {
        const certs = await readBoundedJsonResponse(crtRes, CRT_SH_MAX_BYTES);
        if (Array.isArray(certs) && certs.length > 0) {
          const nowMs = Date.now();
          const validDates = certs
            .map(c => c.not_before)
            .filter(Boolean)
            .map(d => new Date(d).getTime())
            .filter(t => !isNaN(t) && t >= 1356998400000 && t <= nowMs) // 2013 onwards
            .sort((a, b) => a - b);
          if (validDates.length > 0) {
            created = new Date(validDates[0]).toISOString();
            source = 'crt_sh';
          }
        }
      } else if (crtRes.body) {
        await crtRes.body.cancel().catch(() => {});
      }
    } catch (crtErr) {
      if (crtErr?.code === 'RESPONSE_TOO_LARGE') {
        console.warn(`[whois-age-service] Skipped oversized crt.sh payload for ${redactDomain(cleanDomain)}: ${redactSecrets(redactText(crtErr?.message || String(crtErr), { domains: [cleanDomain] }))}`);
      }
    } finally {
      if (crtRes?.body && !crtRes.bodyUsed) {
        await crtRes.body.cancel().catch(() => {});
      }
    }
  }

  return { created, updated, expires, ageDays, ageYears, source };
}
