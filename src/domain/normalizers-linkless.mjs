/**
 * Domain Linkless, Hostname & Image Signature Normalizers (`src/domain/normalizers-linkless.mjs`)
 *
 * Layer-0 pure leaf (zero internal imports, `< 160 NL`) serving as SSOT for:
 * - Deterministic hostname extraction (`extractCandidateHostname`, preserving `xn--` punycode hosts)
 * - Pinterest internal host regex (`PINTEREST_INTERNAL_REGEX_SOURCE`, `PINTEREST_INTERNAL_HOST_RE`)
 * - Placeholder/organic linkless domain lists & predicates (`isOrganicLinklessDomain`, `deriveIsLinkless`)
 * - Canonical 32-hex Pinterest image signature regex & extractor (`IMAGE_SIG_RE`, `extractImageSignature`)
 *
 * Re-exported via `src/domain/normalizers.mjs` and `src/domain/pin-intelligence-domain.mjs`.
 */

function toSafeString(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return '';
}

export const LINKLESS_DOMAIN_SENTINEL = 'uploaded by user';

/**
 * Canonical 32-char lowercase hex Pinterest image signature (MD5/content hash from pinimg URLs).
 */
export const IMAGE_SIG_RE = /^[0-9a-f]{32}$/;

/**
 * Canonical Pinterest-internal host regex source matching `pin.it`, `pinimg.*`, regional `pinterest.*`
 * (including multi-label ccTLDs like `pinterest.co.uk` and punycode TLDs like `pinterest.xn--...`),
 * while preserving all external domains (including `xn--` IDN punycode hosts).
 */
export const PINTEREST_INTERNAL_REGEX_SOURCE =
  '(^|\\.)(pinterest\\.([a-z]{2,}(\\.[a-z]{2,})*|xn--[a-z0-9-]{1,58}[a-z0-9])|pinimg\\.([a-z]{2,}(\\.[a-z]{2,})*|xn--[a-z0-9-]{1,58}[a-z0-9])|pin\\.it)$';

export const PINTEREST_INTERNAL_HOST_RE = new RegExp(PINTEREST_INTERNAL_REGEX_SOURCE, 'i');

export const PLACEHOLDER_DOMAIN_LIST = Object.freeze([
  LINKLESS_DOMAIN_SENTINEL,
  'uploaded by pinner',
  'uploaded-by-user',
  'organic',
  'unknown',
  'n/a',
  'none',
  'null',
  'undefined',
  'localhost'
]);

const ORGANIC_LINKLESS_DOMAIN_SET = new Set(PLACEHOLDER_DOMAIN_LIST);
const IMAGE_SIG_FROM_URL_RE = /\/([0-9a-f]{32})(?:--[^/?#.]+)?(?:\.[a-z0-9]+)+(?:[?#]|$)/i;
const HTTP_URL_SCHEME_RE = /^https?:\/\/[^\s/?#]/i;

/**
 * Deterministic candidate hostname extractor in 1:1 parity with PG16 `canonicalExternalDomainSqlExpr`:
 * trims ASCII whitespace, lowercases, strips `http(s)://`, path/query/hash, `user:pass@` credentials,
 * trailing numeric `:port`, trailing dots, and leading `www.` while preserving `xn--` punycode hosts.
 */
export function extractCandidateHostname(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  return trimmed
    .replace(/^https?:\/\//, '')
    .replace(/[/?#][\s\S]*$/, '')
    .replace(/^[\s\S]*@/, '')
    .replace(/:[0-9]*$/, '')
    .replace(/\.+$/, '')
    .replace(/^www\./, '');
}

/**
 * Returns true when `rawDomain` is empty, one of Pinterest's organic/linkless placeholders
 * (`Uploaded by user`, `uploaded-by-user`, `uploaded by pinner`, `organic`, `localhost`, etc.),
 * or a Pinterest internal host (`pinterest.*`, `pinimg.*`, `pin.it`).
 * Preserves external `xn--` IDN punycode hosts as non-linkless (`false`).
 */
export function isOrganicLinklessDomain(rawDomain) {
  const raw = toSafeString(rawDomain).trim().toLowerCase();
  if (!raw || ORGANIC_LINKLESS_DOMAIN_SET.has(raw)) return true;
  const host = extractCandidateHostname(raw);
  if (!host || ORGANIC_LINKLESS_DOMAIN_SET.has(host)) return true;
  return PINTEREST_INTERNAL_HOST_RE.test(host);
}

/**
 * Authoritative JS-side mirror of `pae_sync_clean_domain()` for `is_linkless`.
 * A real non-empty external `destination_url` or non-organic external domain (including `xn--` punycode)
 * is NEVER linkless; an absent/invalid/Pinterest-internal `destination_url` paired with an
 * empty/organic/internal domain IS linkless.
 */
export function deriveIsLinkless({
  domain = '',
  destination_url = '',
  destinationUrl = ''
} = {}) {
  const dest = toSafeString(destination_url || destinationUrl).trim();
  if (HTTP_URL_SCHEME_RE.test(dest)) {
    const destHost = extractCandidateHostname(dest);
    if (destHost && !isOrganicLinklessDomain(destHost)) {
      return false;
    }
  }
  const cleanDom = toSafeString(domain).trim();
  if (cleanDom && !isOrganicLinklessDomain(cleanDom)) {
    return false;
  }
  return true;
}

/**
 * Extracts a canonical lowercase 32-hex Pinterest `image_signature` from explicit fields first,
 * then falls back to parsing `i.pinimg.com/.../<32-hex>[--slug][.<frame>].<ext>` URLs so every pin
 * (images, video thumbnails, and SEO-slugged CDN paths) has a deterministic signature matching `chk_ksgu_image_sig`.
 */
export function extractImageSignature(rawPinOrUrl, fallbackImageUrl = '') {
  const matchSig = (raw) => {
    const s = toSafeString(raw).trim();
    if (!s) return null;
    const lower = s.toLowerCase();
    if (IMAGE_SIG_RE.test(lower)) return lower;
    const m = s.match(IMAGE_SIG_FROM_URL_RE);
    return m ? m[1].toLowerCase() : null;
  };

  if (typeof rawPinOrUrl === 'string') {
    const hit = matchSig(rawPinOrUrl);
    if (hit) return hit;
  } else if (rawPinOrUrl && typeof rawPinOrUrl === 'object') {
    const explicitHit = matchSig(rawPinOrUrl.image_signature || rawPinOrUrl.imageSignature);
    if (explicitHit) return explicitHit;
    const urlCandidates = [
      fallbackImageUrl,
      rawPinOrUrl.image_url,
      rawPinOrUrl.imageUrl,
      rawPinOrUrl.images?.orig?.url,
      rawPinOrUrl.images_orig?.url,
      rawPinOrUrl.images?.['736x']?.url,
      rawPinOrUrl.images?.['564x']?.url,
      rawPinOrUrl.images?.['474x']?.url,
      rawPinOrUrl.images?.['236x']?.url,
      rawPinOrUrl.image_large_url,
      rawPinOrUrl.image
    ];
    for (const candidate of urlCandidates) {
      const hit = matchSig(candidate);
      if (hit) return hit;
    }
  }
  return matchSig(fallbackImageUrl);
}
