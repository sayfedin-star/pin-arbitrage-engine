/**
 * src/modules/related-pins/graph-writer-normalize.mjs
 *
 * Pure normalization & deduplication helpers extracted from `graph-writer.mjs`
 * so both modules remain strictly `< 450 LOC`.
 */

import { toNullableNumber } from '../../lib/validators.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { extractAuthenticPinTitle, isAiVisionCaptionTitle } from '../../domain/pin-title-engine.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { extractDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { decodeWireTextOnce, isWireDecoded, markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import {
  clampPgVarchar,
  clampPgBigInt,
  toSafePgIsoTimestamp,
  isValidNumericPinId,
  stripPgNulAndLoneSurrogates
} from '../../domain/pg-payload-guards.mjs';
import { sanitizeDestinationUrl } from '../../core/pinterest/pins.mjs';

function normalizeComparableText(str) {
  return String(str || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function suppressDuplicateOrAiOcr(rawOcr, title) {
  const cleaned = String(rawOcr || '').trim();
  if (!cleaned || isAiVisionCaptionTitle(cleaned)) return null;
  const normTitle = normalizeComparableText(title);
  if (normTitle && normalizeComparableText(cleaned) === normTitle) return null;
  return cleaned;
}

/**
 * Extract creator attribution, destination URL, and cleaned domain from a raw Pinterest pin payload.
 */
export function extractCreatorAndLinkMeta(rawPin, { rawText = false } = {}) {
  const pin = rawPin && typeof rawPin === 'object' ? rawPin : {};
  const rawCreator =
    pin.pinner?.username ||
    pin.origin_pinner?.username ||
    pin.native_creator?.username ||
    pin.creator_username ||
    '';
  const creatorUsername = clampPgVarchar(toSafePrimitiveString(rawCreator).trim().replace(/^@+/, ''), 100, { trim: true });

  const rawCreatorName =
    pin.pinner?.full_name ||
    pin.origin_pinner?.full_name ||
    pin.native_creator?.full_name ||
    pin.creator_name ||
    '';
  const skipDecode = rawText === true || isWireDecoded(pin);
  const creatorName = clampPgVarchar(decodeWireTextOnce(rawCreatorName, skipDecode), 255, { trim: true });

  const destinationUrl = sanitizeDestinationUrl(toSafePrimitiveString(pin.link || pin.destination_url || '').trim()) || '';

  const rawDomainVal = pin.domain || pin.link_domain?.id || pin.link_domain || '';
  const rawDomain = typeof rawDomainVal === 'string' ? rawDomainVal.trim() : '';
  const cleanDomain = normalizeExternalDomain(rawDomain, { fallbackUrl: destinationUrl }) || null;
  const domain = clampPgVarchar(cleanDomain || '', 255, { trim: true });
  const domainOfficialUser = extractDomainOfficialUser(pin);

  const out = {
    creator_username: creatorUsername,
    creator_name: creatorName,
    destination_url: destinationUrl,
    clean_domain: cleanDomain,
    domain,
    domain_official_user: domainOfficialUser
  };
  return rawText === true ? out : markWireDecoded(out);
}

function parseNullableInt(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return clampPgBigInt(Math.round(n), { fallback: null, min: 0 });
}

/**
 * Normalize a raw candidate graph edge into a canonical `candidate_graph_nodes` payload record.
 * Preserves `saves = null` when explicit saves are omitted and strips AI captions from `title`/`ocr_text`.
 */
function normalizeCandidateGraphEdge(edge, { defaultSeedPinId = '', rawText = false } = {}) {
  if (!edge || typeof edge !== 'object') return null;

  const seedPinId = stripPgNulAndLoneSurrogates(edge.seed_pin_id || defaultSeedPinId).trim();
  const candidatePinId = stripPgNulAndLoneSurrogates(edge.candidate_pin_id).trim();
  if (!isValidNumericPinId(seedPinId) || !isValidNumericPinId(candidatePinId) || seedPinId === candidatePinId) return null;

  const rawColor = typeof edge.dominant_color === 'string' ? clampPgVarchar(edge.dominant_color, 32, { trim: true }) : '';
  const dominantColor = (rawColor && rawColor.toLowerCase() !== '#888888') ? rawColor : null;

  const rawDomain = typeof edge.domain === 'string' ? edge.domain.trim() : '';
  const destinationUrl = typeof edge.destination_url === 'string'
    ? (sanitizeDestinationUrl(edge.destination_url.trim()) || '')
    : '';
  const cleanDomain = normalizeExternalDomain(edge.clean_domain || '', { fallbackUrl: '' })
    || normalizeExternalDomain(rawDomain, { fallbackUrl: destinationUrl })
    || null;
  const domain = clampPgVarchar(cleanDomain || '', 255, { trim: true });

  const skipDecode = rawText === true || isWireDecoded(edge);
  const creatorUsername = clampPgVarchar(toSafePrimitiveString(edge.creator_username).trim().replace(/^@+/, ''), 100, { trim: true });
  const creatorName = clampPgVarchar(decodeWireTextOnce(edge.creator_name || '', skipDecode), 255, { trim: true });

  const rawOcr = typeof edge.ocr_text === 'string' ? decodeWireTextOnce(edge.ocr_text, skipDecode).trim() : '';
  const nonAiOcr = rawOcr && !isAiVisionCaptionTitle(rawOcr) ? rawOcr : '';

  const titleInfo = extractAuthenticPinTitle(
    {
      ...edge,
      pin_id: candidatePinId,
      title: typeof edge.title === 'string' ? edge.title : '',
      ocr_text: nonAiOcr,
      destination_url: destinationUrl
    },
    { allowSlugFallback: true, allowTagFallback: false, decodeEntities: !skipDecode }
  );

  const finalTitle = clampPgVarchar(titleInfo.title, 500);
  const ocrText = suppressDuplicateOrAiOcr(nonAiOcr, finalTitle);

  const saves = parseNullableInt(edge.saves);
  const repins = parseNullableInt(edge.repins);

  const normalized = {
    seed_pin_id: clampPgVarchar(seedPinId, 64),
    candidate_pin_id: clampPgVarchar(candidatePinId, 64),
    title: finalTitle,
    title_tier: titleInfo.title_tier,
    image_url: typeof edge.image_url === 'string' ? edge.image_url.trim() : '',
    dominant_color: dominantColor,
    aspect_ratio: toNullableNumber(edge.aspect_ratio),
    saves,
    repins,
    save_rate: toNullableNumber(edge.save_rate),
    domain,
    destination_url: destinationUrl,
    is_product: Boolean(edge.is_product),
    ocr_text: ocrText,
    pin_created_at: toSafePgIsoTimestamp(edge.pin_created_at),
    age_days: toNullableNumber(edge.age_days),
    daily_velocity: toNullableNumber(edge.daily_velocity),
    provenance_engine: clampPgVarchar(typeof edge.provenance_engine === 'string' ? edge.provenance_engine : '', 64, { trim: true }) || 'P2P_TWO_TOWER',
    individual_prod_score: toNullableNumber(edge.individual_prod_score),
    recgpt_transition_score: toNullableNumber(edge.recgpt_transition_score),
    sequence_role: clampPgVarchar(typeof edge.sequence_role === 'string' ? edge.sequence_role : '', 64, { trim: true }) || 'DIRECT_MATCH',
    is_video: Boolean(edge.is_video),
    creator_username: creatorUsername,
    creator_name: creatorName,
    domain_official_user: extractDomainOfficialUser(edge)
  };
  return rawText === true ? normalized : markWireDecoded(normalized);
}

/**
 * Deduplicate edges in-memory via Map keyed by `(seed_pin_id, candidate_pin_id)` and
 * sort deterministically ascending by `(seed_pin_id, candidate_pin_id)` to prevent
 * PostgreSQL SQLSTATE 21000 cardinality violations and 40P01 lock-order deadlocks.
 */
export function deduplicateAndSortCandidateEdges(edges, options = {}) {
  if (!Array.isArray(edges) || edges.length === 0) return [];
  const edgeMap = new Map();

  for (const raw of edges) {
    const normalized = normalizeCandidateGraphEdge(raw, options);
    if (!normalized) continue;

    const key = `${normalized.seed_pin_id}:${normalized.candidate_pin_id}`;
    if (!edgeMap.has(key)) {
      edgeMap.set(key, normalized);
      continue;
    }

    const existing = edgeMap.get(key);
    const incomingHasHigherSaves =
      normalized.saves !== null && (existing.saves === null || normalized.saves > existing.saves);
    const primary = incomingHasHigherSaves ? normalized : existing;
    const secondary = incomingHasHigherSaves ? existing : normalized;
    const bestTitle = (secondary.title && Number(secondary.title_tier || 0) > Number(primary.title_tier || 0))
      ? secondary.title
      : (primary.title || secondary.title);
    const bestTitleTier = Math.max(Number(primary.title_tier || 0), Number(secondary.title_tier || 0));

    edgeMap.set(key, {
      ...primary,
      title: bestTitle,
      title_tier: bestTitleTier,
      image_url: primary.image_url || secondary.image_url,
      dominant_color: primary.dominant_color || secondary.dominant_color,
      domain: primary.domain || secondary.domain,
      destination_url: primary.destination_url || secondary.destination_url,
      creator_username: primary.creator_username || secondary.creator_username,
      creator_name: primary.creator_name || secondary.creator_name,
      domain_official_user: primary.domain_official_user || secondary.domain_official_user || null,
      ocr_text: suppressDuplicateOrAiOcr(primary.ocr_text || secondary.ocr_text || '', bestTitle),
      saves: primary.saves !== null ? primary.saves : secondary.saves,
      repins: primary.repins !== null && secondary.repins !== null
        ? Math.max(primary.repins, secondary.repins)
        : (primary.repins !== null ? primary.repins : secondary.repins),
      pin_created_at: primary.pin_created_at || secondary.pin_created_at || null,
      age_days: primary.age_days ?? secondary.age_days ?? null,
      is_product: Boolean(primary.is_product || secondary.is_product),
      is_video: Boolean(primary.is_video || secondary.is_video)
    });
  }

  return Array.from(edgeMap.values()).sort((a, b) => {
    const seedCmp = a.seed_pin_id.localeCompare(b.seed_pin_id);
    if (seedCmp !== 0) return seedCmp;
    return a.candidate_pin_id.localeCompare(b.candidate_pin_id);
  });
}
