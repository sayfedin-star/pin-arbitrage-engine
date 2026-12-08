/**
 * Shared Related Pins Graph Writer & Cleanup Core Module (`< 440 LOC`)
 *
 * Single SSOT for:
 *  - Extracting creator attribution & destination URL metadata from Pinterest pin objects
 *  - Deduplicating & deterministically sorting (seed_pin_id, candidate_pin_id) edge batches
 *  - Non-destructive batch upserts into unified `candidate_graph_nodes` (`deep` and `quick` modes)
 *    with L0 quality-tier title healing (heals `"."`/empty/AI captions, never clobbers authentic titles)
 *  - Orphan-safe edge pruning across `cluster_seeds`, `competitor_seed_pins`, and `campaign_pin_graph_seeds`
 */

import { chunkArray } from '../../utils.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence.mjs';
import { extractAuthenticPinTitle, isAiVisionCaptionTitle } from '../../domain/pin-title-engine.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded, markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import { sanitizeDestinationUrl } from '../../core/pinterest/pins.mjs';

const AI_VISION_SQL_RE =
  '^(?:(?:this is )?(?:an? )?(?:close[- ]?up |overhead |top[- ]?down )?(?:image|photo|picture|photograph|collage|screenshot|graphic|illustration|drawing|painting|poster|flyer|infographic|banner|sign|card|quote|meme|diagram|chart) (?:of|with|showing|featuring|depicting|containing|that says)\\y|(?:may be|might be) (?:an? )?image (?:of|with|containing)\\y|image may contain\\y|(?:someone|a person|a woman|a man|a girl|a boy|a child|a hand|hands|people) (?:is |are )?(?:holding|wearing|standing|sitting|making|pouring|cooking|baking|cutting|eating|drinking|showing|pointing|looking)\\y|someone is\\y|there (?:is|are) (?:a|an|some|two|three|four|five|several|many)\\y|(?:an? )?(?:close[- ]?up|view|shot) of\\y|.*(?:text that says|words that say|text reading)\\y)';
const SYNTHETIC_TITLE_SQL_RE =
  '^(\\[pin without title\\]|\\[video pin without title\\]|untitled( pin)?|pin( #?\\w+)?|pinterest( pin)?|not[\\s_-]?given|null|undefined|n/a|none|image|photo)$';
const PUNCT_ONLY_SQL_RE = '[[:space:][:punct:]…•·–—]+';
const HASHTAG_SQL_RE = '(^|[[:space:]])#[^[:space:]]+';

function buildTitleQualityConflictSql(sql) {
  return sql`CASE
    WHEN NULLIF(BTRIM(COALESCE(EXCLUDED.title, '')), '') IS NULL
      OR regexp_replace(BTRIM(COALESCE(EXCLUDED.title, '')), ${PUNCT_ONLY_SQL_RE}, '', 'g') = ''
      OR LOWER(BTRIM(COALESCE(EXCLUDED.title, ''))) ~ ${AI_VISION_SQL_RE}
      OR LOWER(BTRIM(COALESCE(EXCLUDED.title, ''))) ~ ${SYNTHETIC_TITLE_SQL_RE}
    THEN candidate_graph_nodes.title
    WHEN NULLIF(BTRIM(COALESCE(candidate_graph_nodes.title, '')), '') IS NULL
      OR regexp_replace(BTRIM(COALESCE(candidate_graph_nodes.title, '')), ${PUNCT_ONLY_SQL_RE}, '', 'g') = ''
      OR LOWER(BTRIM(COALESCE(candidate_graph_nodes.title, ''))) ~ ${AI_VISION_SQL_RE}
      OR LOWER(BTRIM(COALESCE(candidate_graph_nodes.title, ''))) ~ ${SYNTHETIC_TITLE_SQL_RE}
      OR (LENGTH(BTRIM(candidate_graph_nodes.title)) > 140 AND LENGTH(BTRIM(EXCLUDED.title)) <= 140)
      OR (candidate_graph_nodes.title ~ ${HASHTAG_SQL_RE} AND EXCLUDED.title !~ ${HASHTAG_SQL_RE})
    THEN EXCLUDED.title
    WHEN LENGTH(BTRIM(EXCLUDED.title)) > 140 OR EXCLUDED.title ~ ${HASHTAG_SQL_RE}
    THEN candidate_graph_nodes.title
    ELSE EXCLUDED.title
  END`;
}

/**
 * Normalize a Pinterest creator handle for case-insensitive, `@`-stripped comparison.
 */
export function normalizeCreatorHandle(username) {
  return String(username || '').trim().replace(/^@+/, '').trim().toLowerCase();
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
  const creatorUsername = toSafePrimitiveString(rawCreator).trim().replace(/^@+/, '').trim().slice(0, 100);

  const rawCreatorName =
    pin.pinner?.full_name ||
    pin.origin_pinner?.full_name ||
    pin.native_creator?.full_name ||
    pin.creator_name ||
    '';
  const skipDecode = rawText === true || isWireDecoded(pin);
  const creatorName = decodeWireTextOnce(rawCreatorName, skipDecode).trim().slice(0, 255);

  const destinationUrl = sanitizeDestinationUrl(toSafePrimitiveString(pin.link || pin.destination_url || '').trim()) || '';

  const rawDomainVal = pin.domain || pin.link_domain?.id || pin.link_domain || '';
  const rawDomain = typeof rawDomainVal === 'string' ? rawDomainVal.trim() : '';
  const cleanDomain = normalizeExternalDomain(rawDomain || destinationUrl) || null;
  const domain = (cleanDomain || rawDomain || '').slice(0, 255);

  const out = {
    creator_username: creatorUsername,
    creator_name: creatorName,
    destination_url: destinationUrl,
    clean_domain: cleanDomain,
    domain
  };
  return rawText === true ? out : markWireDecoded(out);
}

function parseNullableInt(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
}

/**
 * Normalize a raw candidate graph edge into a canonical `candidate_graph_nodes` payload record.
 * Preserves `saves = null` when explicit saves are omitted and strips AI captions from `title`/`ocr_text`.
 */
export function normalizeCandidateGraphEdge(edge, { defaultSeedPinId = '', rawText = false } = {}) {
  if (!edge || typeof edge !== 'object') return null;

  const seedPinId = String(edge.seed_pin_id || defaultSeedPinId || '').trim();
  const candidatePinId = String(edge.candidate_pin_id || '').trim();
  if (!seedPinId || !candidatePinId || seedPinId === candidatePinId) return null;

  const rawColor = typeof edge.dominant_color === 'string' ? edge.dominant_color.trim() : '';
  const dominantColor = (rawColor && rawColor.toLowerCase() !== '#888888') ? rawColor.slice(0, 32) : null;

  const rawDomain = typeof edge.domain === 'string' ? edge.domain.trim() : '';
  const destinationUrl = typeof edge.destination_url === 'string'
    ? (sanitizeDestinationUrl(edge.destination_url.trim()) || '')
    : '';
  const cleanDomain = edge.clean_domain || normalizeExternalDomain(rawDomain || destinationUrl) || null;
  const domain = (cleanDomain || rawDomain || '').slice(0, 255);

  const skipDecode = rawText === true || isWireDecoded(edge);
  const creatorUsername = toSafePrimitiveString(edge.creator_username).trim().replace(/^@+/, '').trim().slice(0, 100);
  const creatorName = decodeWireTextOnce(edge.creator_name || '', skipDecode).trim().slice(0, 255);

  const rawOcr = typeof edge.ocr_text === 'string' ? decodeWireTextOnce(edge.ocr_text, skipDecode).trim() : '';
  const ocrText = rawOcr && !isAiVisionCaptionTitle(rawOcr) ? rawOcr : '';

  const titleInfo = extractAuthenticPinTitle(
    {
      ...edge,
      pin_id: candidatePinId,
      title: typeof edge.title === 'string' ? edge.title : '',
      ocr_text: ocrText,
      destination_url: destinationUrl
    },
    { allowSlugFallback: true, allowTagFallback: false, decodeEntities: !skipDecode }
  );

  const saves = parseNullableInt(edge.saves);
  const repins = parseNullableInt(edge.repins);

  const normalized = {
    seed_pin_id: seedPinId.slice(0, 64),
    candidate_pin_id: candidatePinId.slice(0, 64),
    title: titleInfo.title.slice(0, 500),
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
    pin_created_at: edge.pin_created_at ? String(edge.pin_created_at).trim() : null,
    age_days: toNullableNumber(edge.age_days),
    daily_velocity: toNullableNumber(edge.daily_velocity),
    provenance_engine: typeof edge.provenance_engine === 'string' && edge.provenance_engine.trim()
      ? edge.provenance_engine.trim().slice(0, 64)
      : 'P2P_TWO_TOWER',
    individual_prod_score: toNullableNumber(edge.individual_prod_score),
    recgpt_transition_score: toNullableNumber(edge.recgpt_transition_score),
    sequence_role: typeof edge.sequence_role === 'string' && edge.sequence_role.trim()
      ? edge.sequence_role.trim().slice(0, 64)
      : 'DIRECT_MATCH',
    is_video: Boolean(edge.is_video),
    creator_username: creatorUsername,
    creator_name: creatorName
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
      ocr_text: primary.ocr_text || secondary.ocr_text,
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

/**
 * Batch upsert unified directed edges into `candidate_graph_nodes` (`quick` & `deep` modes).
 */
export async function upsertCandidateGraphEdges(sql, edges, {
  mode = 'quick',
  chunkSize = 50,
  defaultSeedPinId = '',
  queryWrapper = null,
  rawText = true
} = {}) {
  const prepared = deduplicateAndSortCandidateEdges(edges, { defaultSeedPinId, rawText });
  if (prepared.length === 0) return { upsertedCount: 0, batches: 0 };

  const execQuery = typeof queryWrapper === 'function' ? queryWrapper : (fn) => fn();
  const safeChunkSize = Math.max(1, Number(chunkSize) || 50);
  const chunks = chunkArray(prepared, safeChunkSize);

  for (const chunk of chunks) {
    const titleMergeSql = buildTitleQualityConflictSql(sql);
    if (mode === 'deep') {
      await execQuery(() => sql`
        INSERT INTO candidate_graph_nodes (
          seed_pin_id, candidate_pin_id, title, dominant_color, aspect_ratio,
          saves, repins, save_rate, domain, destination_url,
          is_product, ocr_text, extracted_at,
          pin_created_at, age_days, daily_velocity, provenance_engine,
          individual_prod_score, recgpt_transition_score, sequence_role,
          image_url, is_video,
          creator_username, creator_name
        )
        SELECT
          x.seed_pin_id,
          x.candidate_pin_id,
          x.title,
          COALESCE(NULLIF(x.dominant_color, ''), '#888888'),
          COALESCE(x.aspect_ratio, 0.56),
          x.saves,
          x.repins,
          COALESCE(x.save_rate, 0),
          x.domain,
          NULLIF(x.destination_url, ''),
          COALESCE(x.is_product, FALSE),
          x.ocr_text,
          NOW(),
          NULLIF(TRIM(COALESCE(x.pin_created_at, '')), '')::timestamptz,
          x.age_days,
          COALESCE(x.daily_velocity, 0),
          COALESCE(NULLIF(x.provenance_engine, ''), 'P2P_TWO_TOWER'),
          COALESCE(x.individual_prod_score, 0),
          COALESCE(x.recgpt_transition_score, 0),
          COALESCE(NULLIF(x.sequence_role, ''), 'DIRECT_MATCH'),
          x.image_url,
          COALESCE(x.is_video, FALSE),
          NULLIF(x.creator_username, ''),
          NULLIF(x.creator_name, '')
        FROM (
          SELECT * FROM jsonb_to_recordset(${jsonbParam(sql, chunk)}) AS raw(
            seed_pin_id varchar, candidate_pin_id varchar, title text, dominant_color varchar,
            aspect_ratio numeric, saves bigint, repins bigint, save_rate numeric, domain text,
            destination_url text, is_product boolean, ocr_text text, pin_created_at text,
            age_days numeric, daily_velocity numeric, provenance_engine varchar,
            individual_prod_score numeric, recgpt_transition_score numeric, sequence_role varchar,
            image_url text, is_video boolean, creator_username varchar, creator_name varchar
          ) ORDER BY raw.seed_pin_id ASC, raw.candidate_pin_id ASC
        ) x
        ON CONFLICT (seed_pin_id, candidate_pin_id) DO UPDATE SET
          title = ${titleMergeSql},
          dominant_color = COALESCE(NULLIF(NULLIF(EXCLUDED.dominant_color, ''), '#888888'), candidate_graph_nodes.dominant_color),
          aspect_ratio = COALESCE(EXCLUDED.aspect_ratio, candidate_graph_nodes.aspect_ratio),
          saves = CASE
            WHEN candidate_graph_nodes.saves IS NULL AND EXCLUDED.saves IS NULL THEN NULL
            ELSE GREATEST(COALESCE(candidate_graph_nodes.saves, 0), COALESCE(EXCLUDED.saves, 0))
          END,
          repins = CASE
            WHEN candidate_graph_nodes.repins IS NULL AND EXCLUDED.repins IS NULL THEN NULL
            ELSE GREATEST(COALESCE(candidate_graph_nodes.repins, 0), COALESCE(EXCLUDED.repins, 0))
          END,
          save_rate = CASE
            WHEN GREATEST(COALESCE(candidate_graph_nodes.repins, 0), COALESCE(EXCLUDED.repins, 0)) > 0
              AND GREATEST(COALESCE(candidate_graph_nodes.saves, 0), COALESCE(EXCLUDED.saves, 0)) > 0
              THEN ROUND((GREATEST(COALESCE(candidate_graph_nodes.repins, 0), COALESCE(EXCLUDED.repins, 0))::numeric / GREATEST(COALESCE(candidate_graph_nodes.saves, 0), COALESCE(EXCLUDED.saves, 0))::numeric) * 100, 2)
            ELSE COALESCE(EXCLUDED.save_rate, candidate_graph_nodes.save_rate)
          END,
          domain = COALESCE(NULLIF(EXCLUDED.domain, ''), candidate_graph_nodes.domain),
          destination_url = COALESCE(NULLIF(EXCLUDED.destination_url, ''), candidate_graph_nodes.destination_url),
          is_product = COALESCE(candidate_graph_nodes.is_product, FALSE) OR COALESCE(EXCLUDED.is_product, FALSE),
          ocr_text = CASE
            WHEN NULLIF(BTRIM(COALESCE(EXCLUDED.ocr_text, '')), '') IS NOT NULL THEN EXCLUDED.ocr_text
            WHEN LOWER(BTRIM(COALESCE(candidate_graph_nodes.ocr_text, ''))) ~ ${AI_VISION_SQL_RE} THEN ''
            ELSE candidate_graph_nodes.ocr_text
          END,
          extracted_at = NOW(),
          pin_created_at = COALESCE(EXCLUDED.pin_created_at, candidate_graph_nodes.pin_created_at),
          age_days = COALESCE(EXCLUDED.age_days, candidate_graph_nodes.age_days),
          daily_velocity = COALESCE(EXCLUDED.daily_velocity, candidate_graph_nodes.daily_velocity, 0),
          provenance_engine = COALESCE(NULLIF(EXCLUDED.provenance_engine, ''), candidate_graph_nodes.provenance_engine),
          individual_prod_score = EXCLUDED.individual_prod_score,
          recgpt_transition_score = EXCLUDED.recgpt_transition_score,
          sequence_role = COALESCE(NULLIF(EXCLUDED.sequence_role, ''), candidate_graph_nodes.sequence_role),
          image_url = COALESCE(NULLIF(EXCLUDED.image_url, ''), candidate_graph_nodes.image_url),
          is_video = COALESCE(candidate_graph_nodes.is_video, FALSE) OR COALESCE(EXCLUDED.is_video, FALSE),
          creator_username = COALESCE(NULLIF(EXCLUDED.creator_username, ''), candidate_graph_nodes.creator_username),
          creator_name = COALESCE(NULLIF(EXCLUDED.creator_name, ''), candidate_graph_nodes.creator_name);
      `);
    } else {
      await execQuery(() => sql`
        INSERT INTO candidate_graph_nodes (
          seed_pin_id, candidate_pin_id, title, image_url, dominant_color,
          saves, repins, domain, destination_url, is_product,
          pin_created_at, age_days,
          creator_username, creator_name, provenance_engine, extracted_at
        )
        SELECT
          x.seed_pin_id,
          x.candidate_pin_id,
          x.title,
          x.image_url,
          COALESCE(NULLIF(x.dominant_color, ''), '#888888'),
          x.saves,
          x.repins,
          x.domain,
          NULLIF(x.destination_url, ''),
          COALESCE(x.is_product, FALSE),
          NULLIF(x.pin_created_at, '')::timestamptz,
          x.age_days,
          NULLIF(x.creator_username, ''),
          NULLIF(x.creator_name, ''),
          COALESCE(NULLIF(x.provenance_engine, ''), 'P2P_TWO_TOWER'),
          NOW()
        FROM (
          SELECT *
          FROM jsonb_to_recordset(${jsonbParam(sql, chunk)}) AS raw(
            seed_pin_id varchar,
            candidate_pin_id varchar,
            title text,
            image_url text,
            dominant_color varchar,
            saves bigint,
            repins bigint,
            domain text,
            destination_url text,
            is_product boolean,
            pin_created_at text,
            age_days int,
            creator_username varchar,
            creator_name varchar,
            provenance_engine varchar
          )
          ORDER BY raw.seed_pin_id ASC, raw.candidate_pin_id ASC
        ) x
        ON CONFLICT (seed_pin_id, candidate_pin_id) DO UPDATE SET
          title = ${titleMergeSql},
          image_url = COALESCE(NULLIF(EXCLUDED.image_url, ''), candidate_graph_nodes.image_url),
          dominant_color = COALESCE(NULLIF(NULLIF(EXCLUDED.dominant_color, ''), '#888888'), candidate_graph_nodes.dominant_color),
          saves = CASE
            WHEN candidate_graph_nodes.saves IS NULL AND EXCLUDED.saves IS NULL THEN NULL
            ELSE GREATEST(COALESCE(candidate_graph_nodes.saves, 0), COALESCE(EXCLUDED.saves, 0))
          END,
          repins = CASE
            WHEN candidate_graph_nodes.repins IS NULL AND EXCLUDED.repins IS NULL THEN NULL
            ELSE GREATEST(COALESCE(candidate_graph_nodes.repins, 0), COALESCE(EXCLUDED.repins, 0))
          END,
          domain = COALESCE(NULLIF(EXCLUDED.domain, ''), candidate_graph_nodes.domain),
          destination_url = COALESCE(NULLIF(EXCLUDED.destination_url, ''), candidate_graph_nodes.destination_url),
          is_product = COALESCE(candidate_graph_nodes.is_product, FALSE) OR COALESCE(EXCLUDED.is_product, FALSE),
          pin_created_at = COALESCE(EXCLUDED.pin_created_at, candidate_graph_nodes.pin_created_at),
          age_days = COALESCE(EXCLUDED.age_days, candidate_graph_nodes.age_days),
          provenance_engine = COALESCE(NULLIF(EXCLUDED.provenance_engine, ''), candidate_graph_nodes.provenance_engine),
          creator_username = COALESCE(NULLIF(EXCLUDED.creator_username, ''), candidate_graph_nodes.creator_username),
          creator_name = COALESCE(NULLIF(EXCLUDED.creator_name, ''), candidate_graph_nodes.creator_name),
          extracted_at = NOW();
      `);
    }
  }

  return { upsertedCount: prepared.length, batches: chunks.length };
}

/**
 * Orphan-safe pruning of `candidate_graph_nodes` edges for given seed pin IDs.
 */
export async function pruneOrphanCandidateGraphNodes(sql, seedPinIds) {
  const list = Array.isArray(seedPinIds) ? seedPinIds : [seedPinIds];
  const cleanIds = [...new Set(list.map(id => String(id || '').trim()).filter(Boolean))];
  if (cleanIds.length === 0) return { prunedSeedIds: [] };

  await sql`
    DELETE FROM candidate_graph_nodes cgn
    WHERE cgn.seed_pin_id = ANY(${cleanIds}::varchar[])
      AND NOT EXISTS (
        SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = cgn.seed_pin_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM competitor_seed_pins csp WHERE csp.pin_id = cgn.seed_pin_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id = cgn.seed_pin_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM workspace_watchlist ww
        WHERE ww.entity_type = 'pin' AND ww.entity_key = cgn.seed_pin_id AND ww.last_swept_at IS NOT NULL
      );
  `;

  return { prunedSeedIds: cleanIds };
}
