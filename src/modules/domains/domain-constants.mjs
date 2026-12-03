/**
 * src/modules/domains/domain-constants.mjs
 *
 * Canonical Domain Visibility Policy & option-preset alias delegating to
 * `src/domain/pin-intelligence.mjs`.
 *
 * Product Visibility Policy:
 * Keep 100% of external websites visible (`youtube.com`, `facebook.com`, `instagram.com`,
 * `tiktok.com`, `amazon.com`, `etsy.com`, `amzn.to`, `bit.ly`, and all other external domains).
 * Exclude ONLY Pinterest's own internal hosts (`pinterest.*`, `pinimg.*`, `pin.it`).
 */

import {
  normalizeCleanDomain as canonicalNormalizeCleanDomain
} from '../../domain/pin-intelligence.mjs';

export const PINTEREST_INTERNAL_DOMAIN_SQL_REGEX = '(^|\\.)(pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$';
const PINTEREST_INTERNAL_DOMAIN_JS_REGEX = /(?:^|\.)(?:pinterest\.[a-z.]+|pinimg\.[a-z.]+|pin\.it)$/i;

/**
 * Returns true ONLY for Pinterest's own internal hosts (`pinterest.*`, `pinimg.*`, `pin.it`).
 * External websites (YouTube, Amazon, Etsy, Instagram, shorteners, etc.) always return false.
 */
export function isPinterestInternalDomain(rawInput) {
  if (!rawInput) return false;
  const clean = String(rawInput)
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/^www\./, '');
  if (!clean) return false;
  return PINTEREST_INTERNAL_DOMAIN_JS_REGEX.test(clean);
}

/**
 * Preset alias for Domain Intelligence Studio (`strictFqdn: true, excludeInternal: true`).
 */
export function normalizeCleanDomain(rawInput, options = {}) {
  return canonicalNormalizeCleanDomain(rawInput, {
    strictFqdn: true,
    excludeInternal: true,
    ...options
  });
}
