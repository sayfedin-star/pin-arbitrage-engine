/**
 * src/modules/domains/whois-transport.mjs
 *
 * Bounded JSON response reader, SQL LIKE escaper, SSRF-guarded Socket WHOIS / HTTPS RDAP
 * transports, and 4-tier external domain registration date resolver.
 * Extracted from src/modules/domains/whois-age-service.mjs.
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { safeExternalFetch } from '../../lib/net-guard.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactDomain, redactText } from '../../lib/ci-redaction.mjs';
import { resolveDirectRdapEndpoint } from './rdap-registry-map.mjs';
import {
  CRT_SH_MAX_BYTES,
  readBoundedJsonResponse,
  isLinklessDomainToken,
  parseValidRegDateIso,
  parseOptionalDateIso,
  extractRdapEventDates,
  queryWhoisSocket,
  queryWhoisHttpsRdap
} from './whois-wire-probes.mjs';

/**
 * Escapes SQL LIKE/ILIKE wildcard characters (%, _, \) in user search strings
 */
export function escapeSqlLike(str) {
  if (!str || typeof str !== 'string') return '';
  return escapeSqlWildcards(str.trim().toLowerCase());
}

function isAbortOnlyError(err, depth = 0) {
  if (!err || depth > 4) return false;
  if (err.name === 'AbortError' && String(err.code || '').toUpperCase() !== 'ETIMEDOUT') return true;
  if (err.cause && isAbortOnlyError(err.cause, depth + 1)) return true;
  return false;
}

function isIpv6EnetsUnreachableError(err, depth = 0) {
  if (!err || depth > 4) return false;
  if (String(err.code || '').toUpperCase() === 'ENETUNREACH') return true;
  if (err.cause && isIpv6EnetsUnreachableError(err.cause, depth + 1)) return true;
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors.every((inner) => isIpv6EnetsUnreachableError(inner, depth + 1));
  }
  return false;
}

/**
 * Multi-tier registration date resolver:
 * Tier 1: SSRF-guarded HTTPS RDAP primary (authoritative registry RDAP -> rdap.org HTTPS RDAP)
 * Tier 2: SSRF-guarded port-43 TLD Socket WHOIS fallback
 * Tier 3: Fallback multi-TLD gateway (api.domainee.dev)
 * Tier 4: Bounded 2 MiB Certificate Transparency (crt.sh) earliest-cert lower-bound fallback ONLY
 *         when registrar dates are unavailable/redacted.
 */
export async function resolveDomainRegistrationDates(
  cleanDomain,
  { fetchImpl = safeExternalFetch, queryWhoisSocketFn = queryWhoisSocket, skipSocketWhois = false } = {}
) {
  if (!cleanDomain || isLinklessDomainToken(cleanDomain)) {
    return { created: null, updated: null, expires: null, ageDays: null, ageYears: null, source: null };
  }

  let created = null;
  let updated = null;
  let expires = null;
  let ageDays = null;
  let ageYears = null;
  let source = null;
  let receivedAnyResponse = false;
  let transportFailureCount = 0;
  let nonOutageAbortCount = 0;

  const trackedFetchImpl = async (url, init) => {
    try {
      const res = await fetchImpl(url, init);
      if (res && (Number(res.status) > 0 || res.ok === true)) {
        receivedAnyResponse = true;
      }
      return res;
    } catch (err) {
      if (isAbortOnlyError(err)) nonOutageAbortCount += 1;
      else if (!isIpv6EnetsUnreachableError(err)) transportFailureCount += 1;
      throw err;
    }
  };

  // Tier 1a: Direct Authoritative Registry HTTPS RDAP (sub-second latency, zero Cloudflare blocking)
  const directRdap = resolveDirectRdapEndpoint(cleanDomain);

  if (directRdap) {
    try {
      const rdapRes = await trackedFetchImpl(directRdap.url, {
        headers: {
          'Accept': 'application/rdap+json, application/json',
          'User-Agent': 'Mozilla/5.0 (compatible; PinArbitrageEngine/1.0)'
        },
        timeoutMs: 6000,
        maxRedirects: 5
      });
      if (rdapRes.ok) {
        const rdap = await readBoundedJsonResponse(rdapRes, 512 * 1024);
        const dates = extractRdapEventDates(rdap?.events);
        const validCreated = parseValidRegDateIso(dates.createdAt);
        if (validCreated) {
          created = validCreated;
          updated = parseOptionalDateIso(dates.updatedAt);
          expires = parseOptionalDateIso(dates.expiresAt);
          source = directRdap.source;
        }
      } else if (rdapRes.body && !rdapRes.bodyUsed) {
        await rdapRes.body.cancel().catch(() => {});
      }
    } catch (_) {}
  }

  // Tier 1b: SSRF-guarded HTTPS RDAP Primary Bootstrap (rdap.org) for ccTLDs / unmapped registries / direct fallback
  if (!created) {
    try {
      const rdap = await queryWhoisHttpsRdap(cleanDomain, { fetchImpl: trackedFetchImpl });
      const validCreated = parseValidRegDateIso(rdap?.createdAt);
      if (validCreated) {
        created = validCreated;
        updated = parseOptionalDateIso(rdap?.updatedAt);
        expires = parseOptionalDateIso(rdap?.expiresAt);
        source = 'https_rdap';
      }
    } catch (_) {}
  }

  // Tier 2: SSRF-guarded Direct Port-43 TLD Socket WHOIS fallback
  if (!created && !skipSocketWhois) {
    try {
      const whoisRaw = await queryWhoisSocketFn(cleanDomain);
      if (typeof whoisRaw === 'string' && whoisRaw.trim().length > 0) {
        receivedAnyResponse = true;
        const regMatch = whoisRaw.match(/(?:^|\n)\s*(?:Creation Date|Created On|Registration Time|Registered on|Domain Registration Date|registered|created):\s*([^\r\n]+)/i);
        const updMatch = whoisRaw.match(/(?:^|\n)\s*(?:Updated Date|Last Updated On|Last Modified|Last Updated|Changed):\s*([^\r\n]+)/i);
        const expMatch = whoisRaw.match(/(?:^|\n)\s*(?:Registry Expiry Date|Registrar Registration Expiration Date|Expiration Date|Expiry Date|Expires on|Renewal Date|paid-till):\s*([^\r\n]+)/i);
        const validCreated = parseValidRegDateIso(regMatch?.[1]);
        if (validCreated) {
          created = validCreated;
          updated = parseOptionalDateIso(updMatch?.[1]);
          expires = parseOptionalDateIso(expMatch?.[1]);
          source = 'whois_socket';
        }
      }
    } catch (sockErr) {
      if (isAbortOnlyError(sockErr)) nonOutageAbortCount += 1;
      else if (!isIpv6EnetsUnreachableError(sockErr)) transportFailureCount += 1;
    }
  }

  // Tier 3: Fallback Multi-TLD Resolver Gateway (api.domainee.dev)
  if (!created) {
    try {
      const apiUrl = `https://api.domainee.dev/v1/tools/domain-age-checker?domain=${encodeURIComponent(`http://${cleanDomain}/`)}`;
      const res = await trackedFetchImpl(apiUrl, {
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
        const validCreated = payload?.ok !== false ? parseValidRegDateIso(d?.created) : null;
        if (validCreated) {
          created = validCreated;
          updated = parseOptionalDateIso(d.updated);
          expires = parseOptionalDateIso(d.expires);
          ageDays = Number(d.ageDays) > 0 ? Math.round(Number(d.ageDays)) : null;
          ageYears = Number(d.ageYears) > 0 ? Number(Number(d.ageYears).toFixed(2)) : null;
          source = 'domainee';
        }
      } else if (res.body && !res.bodyUsed) {
        await res.body.cancel().catch(() => {});
      }
    } catch (_) {}
  }

  // Tier 4: Bounded 2 MiB Certificate Transparency Logs (crt.sh) earliest-certificate lower-bound fallback
  // ONLY invoked when registrar dates across Tiers 1-3 are unavailable or redacted.
  if (!created) {
    let crtRes;
    try {
      const crtUrl = `https://crt.sh/?q=${encodeURIComponent(cleanDomain)}&output=json`;
      crtRes = await trackedFetchImpl(crtUrl, {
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
      } else if (crtRes.body && !crtRes.bodyUsed) {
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

  const out = { created, updated, expires, ageDays, ageYears, source };
  Object.defineProperty(out, '_transport', {
    value: {
      gotResponse: receivedAnyResponse,
      zeroResponseTransportError: !receivedAnyResponse && transportFailureCount > 0 && nonOutageAbortCount === 0
    },
    enumerable: false
  });
  return out;
}
