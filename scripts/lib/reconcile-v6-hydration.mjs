/**
 * scripts/lib/reconcile-v6-hydration.mjs
 *
 * Modular Zero-Cookie PinResource/Pidgets Batch Hydration & Non-Destructive
 * Master Catalog (`universal_master_pins`) Backfill Helper (`< 420 LOC`).
 * ZERO COOKIES (`workspace_settings.pinterest_cookie_enc` never touched), ZERO DDL,
 * 0 `campaign_tracked_pins` or `workspace_watchlist` inserts, preserves non-null velocities/deltas.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import {
  liveMasterPinPredicateSql,
  isPinTombstoned,
  buildCanonicalTombstoneMetadata
} from '../../src/lib/live-pin-sql.mjs';
import {
  sleep,
  randomJitterMs,
  fetchPinFromPinResource,
  fetchPinsBatchFromPidgets
} from '../../src/core/pinterest/index.mjs';
import { normalizeCanonicalCreationMethod, toSafePrimitiveString } from '../../src/domain/normalizers.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS, normalizeExternalDomain } from '../../src/domain/pin-intelligence.mjs';
import { buildStage1DeepDnaMetaPatch } from '../../src/modules/workspaces/settings-helpers.mjs';
import {
  extractAuthenticPinTitle,
  isAiVisionCaptionTitle
} from '../../src/domain/pin-title-engine.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../src/domain/wire-sanitizer.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import {
  PLACEHOLDER_PIN_TITLE_RE,
  PLACEHOLDER_PIN_TITLE_SQL_RE,
  AI_VISION_SQL_PREFILTER_RE,
  purgeAiVisionCaptionsTx,
  cleanRedundantSeoDescriptionsTx
} from './reconcile-v6-cleanup.mjs';

export { purgeAiVisionCaptionsTx, cleanRedundantSeoDescriptionsTx };

const SNOWFLAKE_RE = /^\d{10,30}$/;

const toNonNegInt = (raw) => (raw !== null && raw !== undefined && raw !== '' && Number.isFinite(Number(raw)) && Number(raw) >= 0 ? Math.round(Number(raw)) : null);
const toIsoOrNull = (raw) => { if (!raw) return null; const d = raw instanceof Date ? raw : new Date(raw); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
const safeHexColor = (raw, fb = '#888888') => (/^#[0-9a-f]{3,8}$/i.test(toSafePrimitiveString(raw).trim()) ? toSafePrimitiveString(raw).trim() : fb);
const cleanStr = (raw) => toSafePrimitiveString(raw || '').trim() || null;

function normalizeAnnotationsList(raw) {
  const out = [];
  const seen = new Set();
  for (const item of (Array.isArray(raw) ? raw : [])) {
    const label = typeof item === 'string' ? item.trim() : toSafePrimitiveString(item?.name || item?.label || item?.tag || item?.term).trim();
    if (!label || label.length < 2 || /^\[object\s+/i.test(label)) continue;
    const k = label.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(label.slice(0, 100));
    if (out.length >= MAX_VISUAL_ANNOTATION_TAGS) break;
  }
  return out;
}

export function normalizePinResourceDetails(formatted) {
  if (!formatted || typeof formatted !== 'object') return null;
  const pinId = String(formatted.pin_id || formatted.id || '').trim();
  if (!SNOWFLAKE_RE.test(pinId)) return null;

  const repins = toNonNegInt(formatted.repin_count ?? formatted.repins);
  const saves = toNonNegInt(formatted.save_count ?? formatted.saves);
  const reactions = (formatted.reactions && typeof formatted.reactions === 'object' && !Array.isArray(formatted.reactions))
    ? formatted.reactions
    : ((formatted.reaction_counts && typeof formatted.reaction_counts === 'object' && !Array.isArray(formatted.reaction_counts)) ? formatted.reaction_counts : {});
  const explicitReaction = toNonNegInt(formatted.reaction_count);
  const reactionCount = explicitReaction !== null
    ? explicitReaction
    : Object.values(reactions).reduce((acc, v) => acc + (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : 0), 0);

  const titleInfo = extractAuthenticPinTitle(formatted, { allowSlugFallback: true, allowTagFallback: false, decodeEntities: true });
  const destinationUrl = sanitizeDestinationUrl(formatted.destination_url || formatted.link || '') || '';
  const cleanDomain = normalizeExternalDomain(formatted.clean_domain || formatted.domain || formatted.link_domain || '', {
    fallbackUrl: destinationUrl
  }) || '';
  const annotations = normalizeAnnotationsList(formatted.visual_annotations ?? formatted.annotations ?? formatted.tags);
  const createdIso = toIsoOrNull(formatted.created_at_pinterest || formatted.created_at);
  const creationMethod = normalizeCanonicalCreationMethod(formatted.creation_method || formatted.method || '', { isHydrated: true }) || 'pinterest_platform';

  return {
    id: pinId,
    pin_id: pinId,
    title: titleInfo.title || null,
    title_tier: titleInfo.title_tier,
    auto_alt_text: titleInfo.auto_alt_text || null,
    description: toSafePrimitiveString(formatted.description || '').trim(),
    alt_text: toSafePrimitiveString(formatted.alt_text || '').trim(),
    annotations,
    visual_annotations: annotations,
    creation_method: creationMethod,
    image_url: sanitizeHttpUrl(formatted.image_url || '', { allowRelative: false }) || '',
    dominant_color: safeHexColor(formatted.dominant_color),
    creator_username: cleanStr(formatted.creator_username),
    pinner_username: cleanStr(formatted.pinner_username),
    origin_creator_username: cleanStr(formatted.origin_creator_username),
    board_id: cleanStr(formatted.board_id),
    board_name: cleanStr(formatted.board_name),
    board_url: sanitizeHttpUrl(formatted.board_url || '', { allowRelative: true, pinterestBase: true }) || null,
    is_video: Boolean(formatted.is_video),
    is_carousel: Boolean(formatted.is_carousel),
    is_product: Boolean(formatted.is_product),
    is_repin: Boolean(formatted.is_repin),
    image_signature: cleanStr(formatted.image_signature),
    destination_url: destinationUrl,
    domain: cleanDomain,
    is_linkless: !destinationUrl && !cleanDomain,
    pin_created_at: createdIso,
    created_at_pinterest: createdIso,
    saves,
    repins,
    comment_count: toNonNegInt(formatted.comment_count ?? formatted.comments),
    share_count: toNonNegInt(formatted.share_count ?? formatted.shares),
    reactions,
    reaction_count: reactionCount,
    is_hydrated: Boolean(saves !== null || repins !== null || annotations.length > 0 || createdIso)
  };
}

export async function upsertMasterCatalogNonDestructiveTx(tx, rawRows = [], { dryRun = false } = {}) {
  const dedup = new Map();
  const tombstoneById = new Map();
  for (const r of (Array.isArray(rawRows) ? rawRows : [])) {
    const pid = String(r?.pin_id || r?.id || r?.candidate_pin_id || '').trim();
    if (!SNOWFLAKE_RE.test(pid)) continue;
    if (isPinTombstoned(r) || isPinTombstoned(r?.metadata_patch)) {
      tombstoneById.set(pid, {
        pin_id: pid,
        meta_patch: buildCanonicalTombstoneMetadata({}, r?.metadata_patch?.deleted_at || r?.deleted_at || new Date().toISOString())
      });
      continue;
    }
    const destUrl = sanitizeDestinationUrl(r.destination_url || r.link || '') || null;
    const cleanDomain = normalizeExternalDomain(r.clean_domain || r.domain || '', {
      fallbackUrl: destUrl || ''
    }) || null;
    const rawTitle = toSafePrimitiveString(r.title || '').trim();
    const safeTitle = rawTitle && !isAiVisionCaptionTitle(rawTitle) && !PLACEHOLDER_PIN_TITLE_RE.test(rawTitle) ? rawTitle.slice(0, 240) : null;
    const anns = normalizeAnnotationsList(r.visual_annotations ?? r.annotations ?? r.tags);
    const saves = toNonNegInt(r.save_count ?? r.saves);
    const repins = toNonNegInt(r.repin_count ?? r.repins);
    const createdIso = toIsoOrNull(r.created_at_pinterest ?? r.pin_created_at);
    const rawMethod = toSafePrimitiveString(r.creation_method || '').trim();
    const creationMethod = rawMethod ? (normalizeCanonicalCreationMethod(rawMethod, { isHydrated: true }) || 'pinterest_platform') : 'pinterest_platform';
    dedup.set(pid, {
      pin_id: pid, title: safeTitle, description: cleanStr(r.description), visual_annotations: anns,
      save_count: saves, repin_count: repins, comment_count: toNonNegInt(r.comment_count),
      share_count: toNonNegInt(r.share_count), reaction_count: toNonNegInt(r.reaction_count),
      created_at_pinterest: createdIso, creation_method: creationMethod,
      clean_domain: cleanDomain, destination_url: destUrl, is_linkless: !destUrl && !cleanDomain,
      image_url: sanitizeHttpUrl(r.image_url || '', { allowRelative: false }) || null,
      dominant_color: safeHexColor(r.dominant_color, null),
      creator_username: cleanStr(r.creator_username), pinner_username: cleanStr(r.pinner_username),
      origin_creator_username: cleanStr(r.origin_creator_username),
      board_id: cleanStr(r.board_id), board_name: cleanStr(r.board_name),
      board_url: sanitizeHttpUrl(r.board_url || '', { allowRelative: true, pinterestBase: true }) || null,
      image_signature: cleanStr(r.image_signature),
      is_video: Boolean(r.is_video), is_carousel: Boolean(r.is_carousel),
      is_product: Boolean(r.is_product), is_repin: Boolean(r.is_repin),
      is_hydrated: Boolean(r.is_hydrated || saves !== null || repins !== null || anns.length > 0 || createdIso),
      metadata_patch: (r.metadata_patch && typeof r.metadata_patch === 'object' && !Array.isArray(r.metadata_patch)) ? r.metadata_patch : {}
    });
  }
  const rows = Array.from(dedup.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
  const tombstoneRows = Array.from(tombstoneById.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
  if ((rows.length === 0 && tombstoneRows.length === 0) || dryRun) return 0;

  let totalUpserted = 0;
  if (tombstoneRows.length > 0) {
    for (let i = 0; i < tombstoneRows.length; i += 250) {
      const tChunk = tombstoneRows.slice(i, i + 250);
      const tRes = await tx`
        WITH updated AS (
          UPDATE universal_master_pins ump
          SET
            daily_save_velocity = NULL, daily_repin_velocity = NULL,
            delta_saves_24h = NULL, delta_repins_24h = NULL,
            gains_5d = NULL, gains_7d = NULL, gains_10d = NULL, gains_15d = NULL,
            metadata = (CASE WHEN jsonb_typeof(ump.metadata) = 'object' THEN ump.metadata ELSE '{}'::jsonb END)
              || x.meta_patch
              || CASE WHEN jsonb_typeof(ump.metadata) = 'object' AND NULLIF(BTRIM(ump.metadata->>'deleted_at'), '') IS NOT NULL
                   THEN jsonb_build_object('deleted_at', ump.metadata->>'deleted_at') ELSE '{}'::jsonb END,
            updated_at = NOW()
          FROM jsonb_to_recordset(${jsonbParam(tx, tChunk)}) AS x(pin_id text, meta_patch jsonb)
          WHERE ump.pin_id = x.pin_id
          RETURNING 1
        ) SELECT COUNT(*)::int AS cnt FROM updated;
      `;
      totalUpserted += Number(tRes?.[0]?.cnt || 0);
    }
  }
  for (let i = 0; i < rows.length; i += 250) {
    const chunk = rows.slice(i, i + 250);
    const res = await tx`
      WITH incoming AS (
        SELECT * FROM jsonb_to_recordset(${jsonbParam(tx, chunk)}) AS x(
          pin_id text, title text, description text, visual_annotations jsonb,
          save_count bigint, repin_count bigint, comment_count integer, share_count integer, reaction_count integer,
          created_at_pinterest text, creation_method text, clean_domain text, destination_url text, is_linkless boolean,
          image_url text, dominant_color text, creator_username text, pinner_username text, origin_creator_username text,
          board_id text, board_name text, board_url text, image_signature text,
          is_video boolean, is_carousel boolean, is_product boolean, is_repin boolean, is_hydrated boolean,
          metadata_patch jsonb
        ) ORDER BY pin_id ASC
      ),
      upserted AS (
        INSERT INTO universal_master_pins (
          pin_id, title, description, visual_annotations, save_count, repin_count, comment_count, share_count, reaction_count,
          created_at_pinterest, creation_method, domain, clean_domain, destination_url, is_linkless,
          image_url, dominant_color, creator_username, pinner_username, origin_creator_username,
          board_id, board_name, board_url, image_signature,
          is_video, is_carousel, is_product, is_repin, is_hydrated,
          first_discovered_pillar, first_discovered_at, updated_at, metadata
        )
        SELECT
          pin_id, COALESCE(title, ''), COALESCE(description, ''), COALESCE(visual_annotations, '[]'::jsonb),
          save_count, repin_count, COALESCE(comment_count, 0), COALESCE(share_count, 0), COALESCE(reaction_count, 0),
          NULLIF(BTRIM(created_at_pinterest), '')::timestamptz, COALESCE(NULLIF(BTRIM(creation_method), ''), 'pinterest_platform'),
          clean_domain, clean_domain, destination_url, COALESCE(is_linkless, TRUE),
          COALESCE(image_url, ''), COALESCE(dominant_color, '#888888'),
          creator_username, pinner_username, origin_creator_username, board_id, board_name, board_url, image_signature,
          COALESCE(is_video, FALSE), COALESCE(is_carousel, FALSE), COALESCE(is_product, FALSE),
          COALESCE(is_repin, FALSE), COALESCE(is_hydrated, FALSE), 'related', NOW(), NOW(),
          COALESCE(metadata_patch, '{}'::jsonb)
        FROM incoming
        ON CONFLICT (pin_id) DO UPDATE SET
          title = CASE WHEN NULLIF(BTRIM(EXCLUDED.title), '') IS NOT NULL AND (NULLIF(BTRIM(universal_master_pins.title), '') IS NULL OR universal_master_pins.title ~* ${AI_VISION_SQL_PREFILTER_RE} OR BTRIM(universal_master_pins.title) ~* ${PLACEHOLDER_PIN_TITLE_SQL_RE}) THEN EXCLUDED.title ELSE universal_master_pins.title END,
          description = CASE WHEN NULLIF(BTRIM(universal_master_pins.description), '') IS NULL AND NULLIF(BTRIM(EXCLUDED.description), '') IS NOT NULL THEN EXCLUDED.description ELSE universal_master_pins.description END,
          visual_annotations = CASE WHEN jsonb_array_length(COALESCE(universal_master_pins.visual_annotations, '[]'::jsonb)) = 0 AND jsonb_array_length(COALESCE(EXCLUDED.visual_annotations, '[]'::jsonb)) > 0 THEN EXCLUDED.visual_annotations ELSE universal_master_pins.visual_annotations END,
          save_count = COALESCE(universal_master_pins.save_count, EXCLUDED.save_count),
          repin_count = COALESCE(universal_master_pins.repin_count, EXCLUDED.repin_count),
          comment_count = GREATEST(COALESCE(universal_master_pins.comment_count, 0), COALESCE(EXCLUDED.comment_count, 0)),
          share_count = GREATEST(COALESCE(universal_master_pins.share_count, 0), COALESCE(EXCLUDED.share_count, 0)),
          reaction_count = GREATEST(COALESCE(universal_master_pins.reaction_count, 0), COALESCE(EXCLUDED.reaction_count, 0)),
          created_at_pinterest = COALESCE(universal_master_pins.created_at_pinterest, EXCLUDED.created_at_pinterest),
          creation_method = CASE WHEN COALESCE(NULLIF(BTRIM(universal_master_pins.creation_method), ''), 'unhydrated_stub') IN ('unhydrated_stub', 'pinterest_platform') AND NULLIF(BTRIM(EXCLUDED.creation_method), '') IS NOT NULL AND EXCLUDED.creation_method NOT IN ('unhydrated_stub', 'pinterest_platform') THEN EXCLUDED.creation_method ELSE COALESCE(NULLIF(BTRIM(universal_master_pins.creation_method), ''), EXCLUDED.creation_method) END,
          domain = COALESCE(NULLIF(BTRIM(universal_master_pins.domain), ''), EXCLUDED.domain),
          clean_domain = COALESCE(NULLIF(BTRIM(universal_master_pins.clean_domain), ''), EXCLUDED.clean_domain),
          destination_url = COALESCE(NULLIF(BTRIM(universal_master_pins.destination_url), ''), EXCLUDED.destination_url),
          is_linkless = CASE WHEN COALESCE(NULLIF(BTRIM(universal_master_pins.clean_domain), ''), EXCLUDED.clean_domain) IS NOT NULL OR COALESCE(NULLIF(BTRIM(universal_master_pins.destination_url), ''), EXCLUDED.destination_url) IS NOT NULL THEN FALSE ELSE COALESCE(universal_master_pins.is_linkless, EXCLUDED.is_linkless) END,
          image_url = COALESCE(NULLIF(BTRIM(universal_master_pins.image_url), ''), EXCLUDED.image_url),
          dominant_color = CASE WHEN COALESCE(NULLIF(BTRIM(universal_master_pins.dominant_color), ''), '#888888') = '#888888' AND COALESCE(NULLIF(BTRIM(EXCLUDED.dominant_color), ''), '#888888') <> '#888888' THEN EXCLUDED.dominant_color ELSE universal_master_pins.dominant_color END,
          creator_username = COALESCE(NULLIF(BTRIM(universal_master_pins.creator_username), ''), EXCLUDED.creator_username),
          pinner_username = COALESCE(NULLIF(BTRIM(universal_master_pins.pinner_username), ''), EXCLUDED.pinner_username),
          origin_creator_username = COALESCE(NULLIF(BTRIM(universal_master_pins.origin_creator_username), ''), EXCLUDED.origin_creator_username),
          board_id = COALESCE(NULLIF(BTRIM(universal_master_pins.board_id), ''), EXCLUDED.board_id),
          board_name = COALESCE(NULLIF(BTRIM(universal_master_pins.board_name), ''), EXCLUDED.board_name),
          board_url = COALESCE(NULLIF(BTRIM(universal_master_pins.board_url), ''), EXCLUDED.board_url),
          image_signature = COALESCE(NULLIF(BTRIM(universal_master_pins.image_signature), ''), EXCLUDED.image_signature),
          is_video = COALESCE(universal_master_pins.is_video, FALSE) OR COALESCE(EXCLUDED.is_video, FALSE),
          is_carousel = COALESCE(universal_master_pins.is_carousel, FALSE) OR COALESCE(EXCLUDED.is_carousel, FALSE),
          is_product = COALESCE(universal_master_pins.is_product, FALSE) OR COALESCE(EXCLUDED.is_product, FALSE),
          is_repin = COALESCE(universal_master_pins.is_repin, FALSE) OR COALESCE(EXCLUDED.is_repin, FALSE),
          is_hydrated = COALESCE(universal_master_pins.is_hydrated, FALSE) OR COALESCE(EXCLUDED.is_hydrated, FALSE),
          metadata = (CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN universal_master_pins.metadata ELSE '{}'::jsonb END)
            || (CASE WHEN jsonb_typeof(EXCLUDED.metadata) = 'object' THEN EXCLUDED.metadata ELSE '{}'::jsonb END),
          updated_at = NOW()
        WHERE ${liveMasterPinPredicateSql(tx, 'universal_master_pins')}
          AND ((NULLIF(BTRIM(EXCLUDED.title), '') IS NOT NULL AND (NULLIF(BTRIM(universal_master_pins.title), '') IS NULL OR universal_master_pins.title ~* ${AI_VISION_SQL_PREFILTER_RE} OR BTRIM(universal_master_pins.title) ~* ${PLACEHOLDER_PIN_TITLE_SQL_RE}))
           OR (NULLIF(BTRIM(universal_master_pins.description), '') IS NULL AND NULLIF(BTRIM(EXCLUDED.description), '') IS NOT NULL)
           OR (jsonb_array_length(COALESCE(universal_master_pins.visual_annotations, '[]'::jsonb)) = 0 AND jsonb_array_length(COALESCE(EXCLUDED.visual_annotations, '[]'::jsonb)) > 0)
           OR (universal_master_pins.save_count IS NULL AND EXCLUDED.save_count IS NOT NULL)
           OR (universal_master_pins.repin_count IS NULL AND EXCLUDED.repin_count IS NOT NULL)
           OR (universal_master_pins.created_at_pinterest IS NULL AND EXCLUDED.created_at_pinterest IS NOT NULL)
           OR (NULLIF(BTRIM(universal_master_pins.clean_domain), '') IS NULL AND EXCLUDED.clean_domain IS NOT NULL)
           OR (NULLIF(BTRIM(universal_master_pins.destination_url), '') IS NULL AND EXCLUDED.destination_url IS NOT NULL)
           OR (NULLIF(BTRIM(universal_master_pins.image_url), '') IS NULL AND NULLIF(BTRIM(EXCLUDED.image_url), '') IS NOT NULL)
           OR (NULLIF(BTRIM(universal_master_pins.creator_username), '') IS NULL AND EXCLUDED.creator_username IS NOT NULL)
           OR (COALESCE(NULLIF(BTRIM(universal_master_pins.creation_method), ''), 'unhydrated_stub') IN ('unhydrated_stub', 'pinterest_platform') AND NULLIF(BTRIM(EXCLUDED.creation_method), '') IS NOT NULL AND EXCLUDED.creation_method NOT IN ('unhydrated_stub', 'pinterest_platform'))
           OR (COALESCE(universal_master_pins.is_hydrated, FALSE) = FALSE AND COALESCE(EXCLUDED.is_hydrated, FALSE) = TRUE)
           OR (NULLIF(EXCLUDED.metadata->>'deep_dna_checked_at', '') IS NOT NULL AND EXCLUDED.metadata->>'deep_dna_checked_at' IS DISTINCT FROM universal_master_pins.metadata->>'deep_dna_checked_at')
           OR (NULLIF(EXCLUDED.metadata->>'empty_annotation_retried_at', '') IS NOT NULL AND EXCLUDED.metadata->>'empty_annotation_retried_at' IS DISTINCT FROM universal_master_pins.metadata->>'empty_annotation_retried_at'))
        RETURNING 1
      )
      SELECT COUNT(*)::int AS cnt FROM upserted;
    `;
    totalUpserted += Number(res?.[0]?.cnt || 0);
  }
  return totalUpserted;
}

export async function hydrateGraphCandidatesZeroCookie(sql, {
  dryRun = false, skipNetwork = false, maxPins = 1000, concurrency = 6,
  fetchBatchPidgets = fetchPinsBatchFromPidgets, fetchPinResource = fetchPinFromPinResource
} = {}) {
  if (skipNetwork) return { skipped: true, scanned: 0, pidgets_hits: 0, pin_resource_hits: 0, hydrated_records: [] };
  const lim = Math.max(1, Math.min(2000, Number(maxPins) || 1000));
  const candidates = await sql`
    SELECT DISTINCT ON (cgn.candidate_pin_id)
      cgn.candidate_pin_id,
      COALESCE(NULLIF(BTRIM(ump.title), ''), NULLIF(BTRIM(cgn.title), '')) AS existing_title,
      COALESCE(NULLIF(BTRIM(ump.destination_url), ''), NULLIF(BTRIM(cgn.destination_url), '')) AS existing_dest,
      COALESCE(NULLIF(BTRIM(ump.clean_domain), ''), NULLIF(BTRIM(cgn.domain), '')) AS existing_domain,
      COALESCE(ump.save_count, cgn.saves) AS existing_saves, COALESCE(ump.repin_count, cgn.repins) AS existing_repins,
      COALESCE(ump.created_at_pinterest, cgn.pin_created_at) AS existing_created_at,
      COALESCE(ump.image_url, cgn.image_url) AS existing_image_url,
      COALESCE(ump.dominant_color, cgn.dominant_color) AS existing_color,
      COALESCE(ump.creator_username, cgn.creator_username) AS existing_creator,
      COALESCE(ump.metadata, '{}'::jsonb) AS existing_metadata,
      (ump.pin_id IS NOT NULL) AS is_cataloged,
      (jsonb_typeof(ump.visual_annotations) = 'array' AND jsonb_array_length(ump.visual_annotations) > 0) AS existing_has_anns
    FROM candidate_graph_nodes cgn
    LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
    WHERE cgn.candidate_pin_id ~ '^[0-9]{10,30}$'
      AND ${liveMasterPinPredicateSql(sql, 'ump')}
      AND (
        ump.pin_id IS NULL
        OR COALESCE(NULLIF(BTRIM(ump.title), ''), NULLIF(BTRIM(cgn.title), '')) IS NULL
        OR COALESCE(ump.title, '') ~* ${AI_VISION_SQL_PREFILTER_RE}
        OR COALESCE(cgn.title, '') ~* ${AI_VISION_SQL_PREFILTER_RE}
        OR BTRIM(COALESCE(ump.title, '')) ~* ${PLACEHOLDER_PIN_TITLE_SQL_RE}
        OR BTRIM(COALESCE(cgn.title, '')) ~* ${PLACEHOLDER_PIN_TITLE_SQL_RE}
        OR (jsonb_array_length(COALESCE(ump.visual_annotations, '[]'::jsonb)) = 0 AND (
          NULLIF(COALESCE(ump.metadata->>'deep_dna_checked_at', ''), '') IS NULL
          OR (NULLIF(COALESCE(ump.metadata->>'empty_annotation_retried_at', ''), '') IS NULL
            AND COALESCE(ump.metadata->>'deep_dna_checked_at', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
            AND (ump.metadata->>'deep_dna_checked_at')::timestamptz < NOW() - INTERVAL '7 days')))
        OR COALESCE(BTRIM(ump.creation_method), '') IN ('', 'unhydrated_stub')
        OR COALESCE(ump.created_at_pinterest, cgn.pin_created_at) IS NULL
        OR COALESCE(ump.save_count, cgn.saves) IS NULL
        OR COALESCE(ump.repin_count, cgn.repins) IS NULL
      )
    ORDER BY cgn.candidate_pin_id ASC, cgn.saves DESC NULLS LAST, cgn.extracted_at DESC NULLS LAST
    LIMIT ${lim};
  `;
  const list = Array.isArray(candidates) ? candidates : [];
  if (dryRun || list.length === 0) return { skipped: false, scanned: list.length, pidgets_hits: 0, pin_resource_hits: 0, hydrated_records: [] };

  let pidgetsMap = new Map();
  try {
    const resMap = await fetchBatchPidgets(list.map((c) => String(c.candidate_pin_id)), { timeoutMs: 10000 });
    if (resMap instanceof Map) pidgetsMap = resMap;
  } catch (err) {
    console.warn(`[reconcile-v6-hydration] Pidgets batch warning: ${redactSecrets(err?.message || String(err))}`);
  }

  const hydratedRecords = [];
  const deadCandidatePinIds = [];
  const catalogedDeadPatches = [];
  let pidgetsHits = 0; let pinResourceHits = 0;
  const effConc = Math.max(1, Math.min(8, Number(concurrency) || 6));
  for (let i = 0; i < list.length; i += effConc) {
    await Promise.all(list.slice(i, i + effConc).map(async (row) => {
      const cid = String(row.candidate_pin_id);
      const p = pidgetsMap.get(cid);
      const hasPidgets = Boolean(p && !p.is_missing && !p.is_transient_error);
      if (hasPidgets) pidgetsHits += 1;
      let details = null; let pinResourceChecked = false; let isConfirmedDeleted = false;
      try {
        const rawRes = await fetchPinResource(cid, { returnEnvelope: true });
        if (rawRes && typeof rawRes === 'object' && 'ok' in rawRes) {
          const st = Number(rawRes.status || 0);
          if (rawRes.ok === false && !rawRes.rate_limited && st !== 429 && (rawRes.confirmed_deleted === true || st === 404 || st === 410)) isConfirmedDeleted = true;
          else if (rawRes.ok === true && rawRes.pin) details = normalizePinResourceDetails(rawRes.pin);
        } else { details = normalizePinResourceDetails(rawRes); }
        if (details) { pinResourceChecked = true; pinResourceHits += 1; }
      } catch (err) {
        console.warn(`[reconcile-v6-hydration] PinResource(${cid}) warning: ${redactSecrets(err?.message || String(err))}`);
      }
      const existingMeta = (row.existing_metadata && typeof row.existing_metadata === 'object' && !Array.isArray(row.existing_metadata)) ? row.existing_metadata : {};
      const nowIso = new Date().toISOString();
      if (isConfirmedDeleted) {
        deadCandidatePinIds.push(cid);
        if (row.is_cataloged === true) {
          catalogedDeadPatches.push({ pin_id: cid, meta_patch: buildCanonicalTombstoneMetadata({}, existingMeta.deleted_at || nowIso) });
        }
        return;
      }
      const stage1Patch = buildStage1DeepDnaMetaPatch({ pinResourceChecked, hadAnnotations: row.existing_has_anns === true || (Array.isArray(details?.visual_annotations) && details.visual_annotations.length > 0), prevDeepDnaCheckedAt: existingMeta.deep_dna_checked_at || null, prevEmptyAnnotationRetriedAt: existingMeta.empty_annotation_retried_at || null, nowIso });
      const existingTitleClean = toSafePrimitiveString(row.existing_title || '').trim();
      const usableExistingTitle = existingTitleClean && !isAiVisionCaptionTitle(existingTitleClean) && !PLACEHOLDER_PIN_TITLE_RE.test(existingTitleClean) ? existingTitleClean : '';
      const mergedInput = {
        pin_id: cid,
        title: details?.title || p?.title || usableExistingTitle || '',
        description: details?.description || p?.description || '',
        destination_url: details?.destination_url || p?.destination_url || p?.link || row.existing_dest || '',
        domain: details?.domain || p?.domain || row.existing_domain || ''
      };
      const titleEval = extractAuthenticPinTitle(mergedInput, { allowSlugFallback: true, allowTagFallback: false, decodeEntities: true });
      const destUrl = sanitizeDestinationUrl(mergedInput.destination_url) || '';
      const cleanDomain = normalizeExternalDomain(mergedInput.domain, { fallbackUrl: destUrl }) || '';
      const saves = details?.saves ?? toNonNegInt(p?.saves ?? p?.save_count) ?? toNonNegInt(row.existing_saves);
      const repins = details?.repins ?? toNonNegInt(p?.repins ?? p?.repin_count) ?? toNonNegInt(row.existing_repins);
      const createdAt = details?.pin_created_at || toIsoOrNull(p?.created_at_pinterest || p?.created_at) || toIsoOrNull(row.existing_created_at);
      if (details || hasPidgets || titleEval.title) {
        hydratedRecords.push({
          ...(details || {}), pin_id: cid, title: titleEval.title || null,
          description: details?.description || toSafePrimitiveString(p?.description || '').trim() || '',
          destination_url: destUrl || null, domain: cleanDomain || null, clean_domain: cleanDomain || null,
          is_linkless: !destUrl && !cleanDomain, saves, save_count: saves, repins, repin_count: repins,
          pin_created_at: createdAt, created_at_pinterest: createdAt,
          image_url: details?.image_url || sanitizeHttpUrl(p?.image_url || row.existing_image_url || '', { allowRelative: false }) || null,
          dominant_color: details?.dominant_color || p?.dominant_color || row.existing_color || '#888888',
          creator_username: details?.creator_username || cleanStr(p?.creator_username || row.existing_creator),
          visual_annotations: details?.visual_annotations || [],
          creation_method: details?.creation_method || 'pinterest_platform',
          is_hydrated: Boolean(details?.is_hydrated || saves !== null || repins !== null || createdAt),
          metadata_patch: stage1Patch
        });
      }
    }));
    if (i + effConc < list.length) await sleep(randomJitterMs(100, 220));
  }
  const uniqueDeadIds = Array.from(new Set(deadCandidatePinIds)).sort((a, b) => a.localeCompare(b));
  if (uniqueDeadIds.length > 0 && typeof sql === 'function') {
    if (catalogedDeadPatches.length > 0) {
      await upsertMasterCatalogNonDestructiveTx(sql, catalogedDeadPatches.map((d) => ({ pin_id: d.pin_id, is_deleted: true, metadata_patch: d.meta_patch })));
    }
    await sql`DELETE FROM candidate_graph_nodes WHERE candidate_pin_id = ANY(${uniqueDeadIds}::text[]);`;
  }
  return { skipped: false, scanned: list.length, pidgets_hits: pidgetsHits, pin_resource_hits: pinResourceHits, pruned_404_count: uniqueDeadIds.length, hydrated_records: hydratedRecords };
}
