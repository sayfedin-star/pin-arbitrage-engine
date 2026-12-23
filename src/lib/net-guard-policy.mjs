/**
 * src/lib/net-guard-policy.mjs
 *
 * SSRF IP BlockList, Hostname & URL Policy Validation, and Safe DNS Resolution.
 */

import net from 'node:net';
import {
  createAbortError,
  resolveHostViaCares,
  resolveHostViaCustomLookup
} from './net-guard-dns.mjs';

export class SsrfBlockedError extends Error {
  constructor(message, { host = '', address = '', reason = 'SSRF_BLOCKED' } = {}) {
    super(message);
    this.name = 'SsrfBlockedError';
    this.code = 'SSRF_BLOCKED';
    this.reason = reason;
    this.host = host;
    this.address = address;
  }
}

// Separate IPv4 and IPv6 BlockLists so `::ffff:0:0/96` blocks all IPv4-mapped IPv6
// literals without causing Node's BlockList.check(ipv4, 'ipv4') to reject public IPv4s.
const IPV4_BLOCKLIST = new net.BlockList();
IPV4_BLOCKLIST.addSubnet('0.0.0.0', 8, 'ipv4');         // "This" network (RFC 1122)
IPV4_BLOCKLIST.addSubnet('10.0.0.0', 8, 'ipv4');        // Private-Use (RFC 1918)
IPV4_BLOCKLIST.addSubnet('100.64.0.0', 10, 'ipv4');     // CGNAT Shared Space (RFC 6598)
IPV4_BLOCKLIST.addSubnet('127.0.0.0', 8, 'ipv4');       // Loopback (RFC 1122)
IPV4_BLOCKLIST.addSubnet('169.254.0.0', 16, 'ipv4');    // Link-Local & Cloud Metadata (RFC 3927)
IPV4_BLOCKLIST.addSubnet('172.16.0.0', 12, 'ipv4');     // Private-Use (RFC 1918)
IPV4_BLOCKLIST.addSubnet('192.0.0.0', 24, 'ipv4');      // IETF Protocol Assignments (RFC 6890)
IPV4_BLOCKLIST.addSubnet('192.0.2.0', 24, 'ipv4');      // TEST-NET-1 Documentation (RFC 5737)
IPV4_BLOCKLIST.addSubnet('192.88.99.0', 24, 'ipv4');    // 6to4 Relay Anycast (RFC 7526)
IPV4_BLOCKLIST.addSubnet('192.168.0.0', 16, 'ipv4');    // Private-Use (RFC 1918)
IPV4_BLOCKLIST.addSubnet('198.18.0.0', 15, 'ipv4');     // Benchmarking (RFC 2544)
IPV4_BLOCKLIST.addSubnet('198.51.100.0', 24, 'ipv4');   // TEST-NET-2 Documentation (RFC 5737)
IPV4_BLOCKLIST.addSubnet('203.0.113.0', 24, 'ipv4');    // TEST-NET-3 Documentation (RFC 5737)
IPV4_BLOCKLIST.addSubnet('224.0.0.0', 4, 'ipv4');       // Multicast (RFC 5771)
IPV4_BLOCKLIST.addSubnet('240.0.0.0', 4, 'ipv4');       // Reserved & Broadcast 255.255.255.255

const IPV6_BLOCKLIST = new net.BlockList();
IPV6_BLOCKLIST.addAddress('::', 'ipv6');                // Unspecified (RFC 4291)
IPV6_BLOCKLIST.addAddress('::1', 'ipv6');               // Loopback (RFC 4291)
IPV6_BLOCKLIST.addSubnet('::', 96, 'ipv6');             // Deprecated IPv4-compatible IPv6
IPV6_BLOCKLIST.addSubnet('::ffff:0:0', 96, 'ipv6');     // IPv4-mapped IPv6 (RFC 4291)
IPV6_BLOCKLIST.addSubnet('::ffff:0:0:0', 96, 'ipv6');   // SIIT IPv4-translated IPv6 (RFC 2765)
IPV6_BLOCKLIST.addSubnet('64:ff9b::', 96, 'ipv6');      // NAT64 Well-Known Prefix (RFC 6052)
IPV6_BLOCKLIST.addSubnet('64:ff9b:1::', 48, 'ipv6');    // NAT64 Local-Use Prefix (RFC 8215)
IPV6_BLOCKLIST.addSubnet('100::', 64, 'ipv6');          // Discard-Only Prefix (RFC 6666)
IPV6_BLOCKLIST.addSubnet('2001::', 32, 'ipv6');         // Teredo Tunneling (RFC 4380)
IPV6_BLOCKLIST.addSubnet('2001:2::', 48, 'ipv6');       // Benchmarking (RFC 5180)
IPV6_BLOCKLIST.addSubnet('2001:10::', 28, 'ipv6');      // ORCHID (RFC 4843)
IPV6_BLOCKLIST.addSubnet('2001:20::', 28, 'ipv6');      // ORCHIDv2 (RFC 7343)
IPV6_BLOCKLIST.addSubnet('2001:db8::', 32, 'ipv6');     // Documentation (RFC 3849)
IPV6_BLOCKLIST.addSubnet('2002::', 16, 'ipv6');         // 6to4 Tunneling (RFC 3056)
IPV6_BLOCKLIST.addSubnet('fc00::', 7, 'ipv6');          // Unique Local Address ULA (RFC 4193)
IPV6_BLOCKLIST.addSubnet('fe80::', 10, 'ipv6');         // Link-Local Unicast (RFC 4291)
IPV6_BLOCKLIST.addSubnet('fec0::', 10, 'ipv6');         // Deprecated Site-Local
IPV6_BLOCKLIST.addSubnet('ff00::', 8, 'ipv6');          // Multicast (RFC 4291)

const BLOCKED_EXACT_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'wpad'
]);

const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.lan',
  '.home',
  '.corp',
  '.arpa',
  '.onion',
  '.invalid',
  '.test',
  '.example'
];

export function normalizeHostLiteral(rawHost) {
  if (!rawHost || typeof rawHost !== 'string') return '';
  return rawHost.trim().replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
}

/**
 * Checks whether an IPv4 or IPv6 literal is private, loopback, link-local, CGNAT,
 * NAT64, 6to4, Teredo, IPv4-mapped IPv6, multicast, reserved, or malformed.
 */
function isBlockedIp(rawIp) {
  if (!rawIp || typeof rawIp !== 'string') return true;
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!cleaned) return true;

  const ipVersion = net.isIP(cleaned);
  if (ipVersion === 4) {
    return IPV4_BLOCKLIST.check(cleaned, 'ipv4');
  }
  if (ipVersion === 6) {
    return IPV6_BLOCKLIST.check(cleaned, 'ipv6') || IPV4_BLOCKLIST.check(cleaned, 'ipv6');
  }
  return true;
}

/**
 * Checks whether a hostname is internal, single-label, or uses a blocked local/reserved TLD.
 */
function isBlockedHostname(rawHost) {
  const host = normalizeHostLiteral(rawHost);
  if (!host) return true;

  const ipVer = net.isIP(host.split('%')[0]);
  if (ipVer !== 0) {
    return isBlockedIp(host);
  }

  if (BLOCKED_EXACT_HOSTS.has(host)) return true;
  if (!host.includes('.')) return true;
  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) return true;
  }
  // Reject non-standard octal/hex/integer IPv4 encodings (e.g. 0x7f000001, 2130706433, 0177.0.0.1)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return true;
  const labels = host.split('.');
  if (labels.every((lbl) => /^(?:0x[0-9a-f]+|\d+)$/i.test(lbl))) return true;

  return false;
}

/**
 * Validates URL syntax, scheme (`http:` / `https:`), absence of credentials, and safe hostname.
 */
export function validateSafeExternalUrl(rawUrl) {
  let parsed;
  try {
    parsed = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(String(rawUrl || ''));
  } catch (_) {
    return { safe: false, reason: 'Invalid URL' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { safe: false, reason: 'Unsupported protocol' };
  }
  if (parsed.username || parsed.password) {
    return { safe: false, reason: 'Embedded credentials rejected' };
  }

  const host = normalizeHostLiteral(parsed.hostname);
  if (!host) {
    return { safe: false, reason: 'Empty hostname' };
  }
  if (net.isIP(host.split('%')[0]) !== 0) {
    if (isBlockedIp(host)) {
      return { safe: false, reason: 'Private or reserved IP rejected', host };
    }
    return { safe: true, url: parsed.toString(), parsed, host, isIpLiteral: true };
  }

  if (isBlockedHostname(host)) {
    return { safe: false, reason: 'Internal or reserved hostname rejected', host };
  }

  return { safe: true, url: parsed.toString(), parsed, host, isIpLiteral: false };
}

const DEFAULT_DNS_TIMEOUT_MS = 5000;

function createDnsLookupFailedError(host, err) {
  return new SsrfBlockedError(`DNS lookup failed for ${host}: ${err?.message || err || 'no records'}`, {
    host,
    reason: 'DNS_LOOKUP_FAILED'
  });
}

function validateResolvedRecords(host, records) {
  const ipv4 = [];
  const ipv6 = [];
  for (const rec of records) {
    const address = String(rec?.address || '').trim();
    const family = rec?.family === 6 || net.isIP(address) === 6 ? 6 : 4;
    if (!address || isBlockedIp(address)) {
      throw new SsrfBlockedError(`Hostname ${host} resolved to blocked IP ${address || 'invalid'}`, {
        host,
        address,
        reason: 'RESOLVED_TO_BLOCKED_IP'
      });
    }
    if (family === 4) ipv4.push({ address, family });
    else ipv6.push({ address, family });
  }
  return [...ipv4, ...ipv6];
}

/**
 * Resolves DNS via non-blocking c-ares (`dns.Resolver` `resolve4` + `resolve6` by default,
 * or injected `lookupFn` for tests) under a bounded `timeoutMs`/`signal` deadline and
 * validates EVERY returned address against `isBlockedIp`.
 */
export async function resolveAndValidateHost(
  rawHost,
  { lookupFn = null, timeoutMs = DEFAULT_DNS_TIMEOUT_MS, signal = null, resolverServers = null } = {}
) {
  const host = normalizeHostLiteral(rawHost);
  if (!host) {
    throw new SsrfBlockedError('Empty target hostname', { host, reason: 'EMPTY_HOST' });
  }

  const ipVer = net.isIP(host.split('%')[0]);
  if (ipVer !== 0) {
    if (isBlockedIp(host)) {
      throw new SsrfBlockedError(`Blocked unsafe IP literal: ${host}`, {
        host,
        address: host,
        reason: 'BLOCKED_IP_LITERAL'
      });
    }
    return [{ address: host.split('%')[0], family: ipVer }];
  }

  if (isBlockedHostname(host)) {
    throw new SsrfBlockedError(`Blocked internal or reserved hostname: ${host}`, {
      host,
      reason: 'BLOCKED_HOSTNAME'
    });
  }

  if (signal?.aborted) throw createAbortError(signal);

  const rawRecords = typeof lookupFn === 'function'
    ? await resolveHostViaCustomLookup(host, lookupFn, {
        timeoutMs,
        signal,
        createLookupFailedError: createDnsLookupFailedError
      })
    : await resolveHostViaCares(host, {
        timeoutMs,
        signal,
        resolverServers,
        validateRecords: (recs) => validateResolvedRecords(host, recs),
        createLookupFailedError: createDnsLookupFailedError
      });

  const records = Array.isArray(rawRecords)
    ? rawRecords
    : (rawRecords && typeof rawRecords === 'object' && rawRecords.address
      ? [rawRecords]
      : (typeof rawRecords === 'string' ? [{ address: rawRecords, family: net.isIP(rawRecords) || 4 }] : []));

  if (records.length === 0) {
    throw new SsrfBlockedError(`DNS resolution returned zero records for ${host}`, {
      host,
      reason: 'EMPTY_DNS_RECORDS'
    });
  }

  return validateResolvedRecords(host, records);
}
