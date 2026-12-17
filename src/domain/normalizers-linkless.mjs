/**
 * Domain Linkless & Image Signature Normalizers (`src/domain/normalizers-linkless.mjs`)
 *
 * Layer-0 pure leaf extracted from `src/domain/normalizers.mjs` to keep both modules
 * comfortably below `< 400 LOC`. Re-exported cleanly from `src/domain/normalizers.mjs`.
 */

function toSafeString(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return '';
}

export const LINKLESS_DOMAIN_SENTINEL = 'uploaded by user';

const ORGANIC_LINKLESS_DOMAIN_SET = new Set([
  LINKLESS_DOMAIN_SENTINEL,
  'uploaded-by-user',
  'uploaded by pinner',
  'organic',
  'none',
  'null',
  'undefined',
  'unknown',
  'n/a',
  'localhost'
]);

const PINTEREST_INTERNAL_HOST_RE = /(?:^|\.)(?:pinterest\.[a-z.]+|pinimg\.[a-z.]+|pin\.it)$/i;
const IMAGE_SIG_HEX_RE = /^[0-9a-f]{32}$/i;
const IMAGE_SIG_FROM_URL_RE = /\/([0-9a-f]{32})(?:--[^/?#.]+)?(?:\.[a-z0-9]+)+(?:[?#]|$)/i;

/**
 * Returns true when `rawDomain` is empty, one of Pinterest's organic/linkless placeholders
 * (`Uploaded by user`, `uploaded-by-user`, `uploaded by pinner`, `organic`, etc.),
 * or a Pinterest internal host (`pinterest.*`, `pinimg.*`, `pin.it`).
 */
export function isOrganicLinklessDomain(rawDomain) {
  const raw = toSafeString(rawDomain).trim().toLowerCase();
  if (!raw || ORGANIC_LINKLESS_DOMAIN_SET.has(raw)) return true;
  const host = raw
    .replace(/^https?:\/\//, '')
    .split(/[/?#:]/)[0]
    .replace(/\.+$/, '')
    .replace(/^www\./, '')
    .trim();
  if (!host || ORGANIC_LINKLESS_DOMAIN_SET.has(host)) return true;
  return PINTEREST_INTERNAL_HOST_RE.test(host);
}

/**
 * Authoritative JS-side mirror of `pae_sync_clean_domain()` for `is_linkless`.
 * A real non-empty external `destination_url` or non-organic external domain is NEVER linkless;
 * an absent/invalid/Pinterest-internal `destination_url` paired with an empty/organic/internal domain IS linkless.
 */
export function deriveIsLinkless({
  domain = '',
  destination_url = '',
  destinationUrl = ''
} = {}) {
  const dest = toSafeString(destination_url || destinationUrl).trim();
  const destMatch = dest.match(/^https?:\/\/(?:www\.)?([^/?#:\s]+)/i);
  if (destMatch && destMatch[1] && !isOrganicLinklessDomain(destMatch[1])) {
    return false;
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
  if (typeof rawPinOrUrl === 'string') {
    const trimmed = rawPinOrUrl.trim();
    if (IMAGE_SIG_HEX_RE.test(trimmed)) return trimmed.toLowerCase();
    const urlMatch = trimmed.match(IMAGE_SIG_FROM_URL_RE);
    if (urlMatch) return urlMatch[1].toLowerCase();
  } else if (rawPinOrUrl && typeof rawPinOrUrl === 'object') {
    const explicit = toSafeString(rawPinOrUrl.image_signature || rawPinOrUrl.imageSignature).trim();
    if (IMAGE_SIG_HEX_RE.test(explicit)) return explicit.toLowerCase();
    const explicitUrlMatch = explicit ? explicit.match(IMAGE_SIG_FROM_URL_RE) : null;
    if (explicitUrlMatch) return explicitUrlMatch[1].toLowerCase();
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
      const s = toSafeString(candidate).trim();
      if (!s) continue;
      if (IMAGE_SIG_HEX_RE.test(s)) return s.toLowerCase();
      const m = s.match(IMAGE_SIG_FROM_URL_RE);
      if (m) return m[1].toLowerCase();
    }
  }
  const fb = toSafeString(fallbackImageUrl).trim();
  if (fb) {
    if (IMAGE_SIG_HEX_RE.test(fb)) return fb.toLowerCase();
    const m = fb.match(IMAGE_SIG_FROM_URL_RE);
    if (m) return m[1].toLowerCase();
  }
  return null;
}
