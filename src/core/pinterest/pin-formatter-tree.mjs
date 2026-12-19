/**
 * src/core/pinterest/pin-formatter-tree.mjs
 *
 * Redux/Relay object-tree lookup and rich-metadata / SEO-taxonomy extraction helpers
 * split out of `src/core/pinterest/pin-formatter.mjs` to stay below `< 390 LOC`.
 */

import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { cleanDecodedText } from './pin-formatter-helpers.mjs';

function isPinCandidate(o) {
  if (!o || typeof o !== 'object') return false;
  return Boolean(
    o.title !== undefined ||
    o.description !== undefined ||
    o.images ||
    o.images_orig ||
    o.aggregated_pin_data ||
    o.aggregatedStats ||
    o.aggregatedPinData ||
    o.board ||
    o.pinner ||
    o.save_count !== undefined ||
    o.saveCount !== undefined ||
    o.repin_count !== undefined ||
    o.repinCount !== undefined ||
    o.pinJoin
  );
}

/**
 * Recursively search a Pinterest JSON/Redux/Relay object tree for a pin matching pinId.
 */
export function findPinInTree(obj, pinId, depth = 0) {
  if (depth > 20 || !obj || typeof obj !== 'object') return null;

  const pIdStr = toSafePrimitiveString(pinId);
  if (!pIdStr) return null;
  const idMatch =
    (obj.id && toSafePrimitiveString(obj.id) === pIdStr) ||
    (obj.pin_id && toSafePrimitiveString(obj.pin_id) === pIdStr) ||
    (obj.entityId && toSafePrimitiveString(obj.entityId) === pIdStr) ||
    (obj.node_id && toSafePrimitiveString(obj.node_id) === pIdStr);

  if (idMatch && isPinCandidate(obj)) {
    return obj;
  }

  if (Object.prototype.hasOwnProperty.call(obj, pIdStr) && isPinCandidate(obj[pIdStr])) {
    return obj[pIdStr];
  }

  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = findPinInTree(item, pinId, depth + 1);
      if (found) return found;
    }
    return null;
  }

  for (const key of Object.keys(obj)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const found = findPinInTree(obj[key], pinId, depth + 1);
    if (found) return found;
  }

  return null;
}

function isForbiddenRichKey(rk) {
  if (rk === '__proto__' || rk === 'constructor' || rk === 'prototype') return true;
  const stripped = rk.replace(/[\u0000-\u001F\u007F]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '').trim();
  return stripped === '__proto__' || stripped === 'constructor' || stripped === 'prototype';
}

function copySafeRich(src) {
  const clean = {};
  for (const [rk, rv] of Object.entries(src)) {
    if (isForbiddenRichKey(rk)) continue;
    clean[rk] = rv;
  }
  return clean;
}

export function extractRichAndTaxonomyFields(pin) {
  const richMetadata = (pin.rich_metadata && typeof pin.rich_metadata === 'object' && !Array.isArray(pin.rich_metadata)) ? {
    ...copySafeRich(pin.rich_metadata),
    ...(pin.rich_metadata.title !== undefined ? { title: cleanDecodedText(pin.rich_metadata.title) } : {}),
    ...(pin.rich_metadata.description !== undefined ? { description: cleanDecodedText(pin.rich_metadata.description) } : {}),
    ...(pin.rich_metadata.site_name !== undefined ? { site_name: cleanDecodedText(pin.rich_metadata.site_name) } : {}),
    url: sanitizeDestinationUrl(toSafePrimitiveString(pin.rich_metadata.url))
  } : (pin.richMetadata ? {
    site_name: cleanDecodedText(pin.richMetadata.siteName || ''),
    title: cleanDecodedText(pin.richMetadata.title || ''),
    description: cleanDecodedText(pin.richMetadata.description || ''),
    url: sanitizeDestinationUrl(toSafePrimitiveString(pin.richMetadata.url)),
    article_published_at: pin.article_published_at || pin.richMetadata.article?.datePublished || null,
    type: pin.richMetadata.type || (pin.richMetadata.article ? 'article' : null)
  } : null);

  const categoryBreadcrumbs = Array.isArray(pin.pinJoin?.seoBreadcrumbs)
    ? pin.pinJoin.seoBreadcrumbs.map((b) => cleanDecodedText(b?.name)).filter(Boolean)
    : (Array.isArray(pin.seo_breadcrumbs) ? pin.seo_breadcrumbs.map((b) => cleanDecodedText(b)).filter(Boolean) : []);

  const seoRelatedInterests = Array.isArray(pin.pinJoin?.seoRelatedInterests)
    ? pin.pinJoin.seoRelatedInterests
      .map((i) => ({ name: cleanDecodedText(i?.name), url: sanitizeHttpUrl(i?.url || '', { allowRelative: true }) }))
      .filter((i) => i.name)
    : (Array.isArray(pin.seo_related_interests)
      ? pin.seo_related_interests.map((i) => (i && typeof i === 'object'
        ? {
            ...copySafeRich(i),
            ...(i.name !== undefined ? { name: cleanDecodedText(i.name) } : {}),
            url: sanitizeHttpUrl(toSafePrimitiveString(i.url), { allowRelative: true })
          }
        : cleanDecodedText(i)))
      : []);

  return { richMetadata, categoryBreadcrumbs, seoRelatedInterests };
}
