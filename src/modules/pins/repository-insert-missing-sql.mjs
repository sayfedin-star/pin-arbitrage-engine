/**
 * src/modules/pins/repository-insert-missing-sql.mjs
 *
 * Shared UMP metadata-strip / visual-annotation-cap SQL helpers and lock-free Phase-1A
 * `ON CONFLICT (pin_id) DO NOTHING` stub inserter (`< 100 LOC`, 0 SCCs).
 *
 * PostgreSQL 16 acquires a blocking `FOR NO KEY UPDATE` row lock BEFORE evaluating `DO UPDATE ... WHERE`,
 * whereas `ON CONFLICT (pin_id) DO NOTHING` checks uniqueness and skips committed existing rows with
 * zero row-lock convoy serialization and zero `pins_daily_metrics` writes for unhydrated stubs.
 */

import { jsonbParam } from '../../db/client.mjs';
import { makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import { FORBIDDEN_UMP_METADATA_KEYS } from '../../domain/pin-intelligence-meta.mjs';
import { buildDomainOfficialUsernameFromMetaSql } from './repository-upsert-meta-sql.mjs';

export const TOAST_BLOAT_ARRAY_LITERAL = "ARRAY['rich_metadata','story_pin_data','carousel_data','embed_data','native_pin_stats','pin_join_annotations','shopping_data','videos','images','raw_pin']::text[]";
export const FORBIDDEN_META_ARRAY_LITERAL = `ARRAY[${FORBIDDEN_UMP_METADATA_KEYS.map((k) => `'${k}'`).join(',')}]::text[]`;

export function buildCapVisualAnnotationsSql(tx, colExpr) {
  const col = makeRawSqlFragment(tx, colExpr);
  return tx`CASE
    WHEN jsonb_typeof(${col}) <> 'array' THEN '[]'::jsonb
    WHEN jsonb_array_length(${col}) > 9 THEN COALESCE((
      SELECT jsonb_agg(e.val ORDER BY e.ord)
      FROM jsonb_array_elements(${col}) WITH ORDINALITY AS e(val, ord)
      WHERE e.ord <= 9
    ), '[]'::jsonb)
    ELSE ${col}
  END`;
}

export function executeUmpInsertMissingOnlyBatchSql(tx, rows) {
  const stripToastMetaFrag = makeRawSqlFragment(tx, TOAST_BLOAT_ARRAY_LITERAL);
  const stripForbiddenMetaFrag = makeRawSqlFragment(tx, FORBIDDEN_META_ARRAY_LITERAL);
  const insertVaCapSql = buildCapVisualAnnotationsSql(tx, 'rb.visual_annotations');
  const insertOfficialUserSql = buildDomainOfficialUsernameFromMetaSql(tx, 'rb.metadata');
  const safeRows = Array.isArray(rows)
    ? rows.map((r) => (r && r.was_live_scraped !== true ? { ...r, is_hydrated: false } : r))
    : rows;

  return tx`
    WITH raw_batch AS (
      SELECT * FROM jsonb_to_recordset(${jsonbParam(tx, safeRows)}) AS u(
        pin_id text, creator_username text, pinner_username text, origin_creator_username text,
        board_id text, board_name text, board_slug text, board_url text, board_order_modified_at text,
        title text, domain text, clean_domain text, destination_url text, is_linkless boolean,
        image_url text, description text, alt_text text, dominant_color text,
        visual_annotations jsonb, created_at_pinterest text,
        save_count bigint, repin_count bigint, has_explicit_repins boolean,
        comment_count int, share_count int, reaction_count int,
        is_hydrated boolean, daily_save_velocity double precision, daily_repin_velocity double precision,
        delta_saves_24h bigint, delta_repins_24h bigint,
        gains_7d bigint,
        is_product boolean, is_video boolean, is_carousel boolean, has_ai_disclosure boolean, is_repin boolean,
        creation_method text, upload_provenance text, image_signature text, seo_noindex_reason text,
        canonical_pin_id text, root_pin_id text, root_age_verified boolean,
        first_discovered_pillar text, was_live_scraped boolean,
        pin_status text, deleted_at text, metadata jsonb
      )
    )
    INSERT INTO universal_master_pins (
      pin_id, creator_username, pinner_username, origin_creator_username, domain_official_username,
      board_id, board_name, board_slug, board_url, board_order_modified_at,
      title, domain, clean_domain, destination_url, is_linkless,
      image_url, description, alt_text, dominant_color, visual_annotations, created_at_pinterest,
      save_count, repin_count, comment_count, share_count, reaction_count, is_hydrated,
      daily_save_velocity, daily_repin_velocity, delta_saves_24h, delta_repins_24h,
      gains_7d,
      is_product, is_video, is_carousel, has_ai_disclosure, is_repin,
      creation_method, upload_provenance, image_signature, seo_noindex_reason,
      canonical_pin_id, root_pin_id, root_age_verified,
      first_discovered_pillar, first_discovered_at, last_scraped_at, updated_at, pin_status, deleted_at, metadata
    )
    SELECT
      rb.pin_id, rb.creator_username, rb.pinner_username, rb.origin_creator_username, ${insertOfficialUserSql},
      rb.board_id, rb.board_name, rb.board_slug, rb.board_url,
      NULLIF(TRIM(rb.board_order_modified_at), '')::timestamptz,
      rb.title, NULLIF(BTRIM(rb.domain), ''), NULLIF(BTRIM(rb.clean_domain), ''),
      rb.destination_url, COALESCE(rb.is_linkless, FALSE),
      rb.image_url, rb.description, rb.alt_text, rb.dominant_color, ${insertVaCapSql},
      NULLIF(TRIM(rb.created_at_pinterest), '')::timestamptz,
      rb.save_count,
      CASE
        WHEN rb.repin_count IS NULL THEN NULL::bigint
        WHEN rb.repin_count > 0 THEN rb.repin_count
        WHEN rb.repin_count = 0 AND COALESCE(rb.has_explicit_repins, FALSE) = TRUE THEN 0::bigint
        ELSE NULL::bigint
      END,
      rb.comment_count, rb.share_count, rb.reaction_count,
      COALESCE(rb.is_hydrated, FALSE),
      rb.daily_save_velocity, rb.daily_repin_velocity, rb.delta_saves_24h, rb.delta_repins_24h,
      rb.gains_7d,
      COALESCE(rb.is_product, FALSE), COALESCE(rb.is_video, FALSE), COALESCE(rb.is_carousel, FALSE),
      COALESCE(rb.has_ai_disclosure, FALSE), COALESCE(rb.is_repin, FALSE),
      rb.creation_method, COALESCE(NULLIF(TRIM(rb.upload_provenance), ''), 'UNKNOWN'),
      rb.image_signature, NULLIF(TRIM(rb.seo_noindex_reason), ''),
      NULLIF(NULLIF(TRIM(rb.canonical_pin_id), ''), rb.pin_id),
      NULLIF(NULLIF(TRIM(rb.root_pin_id), ''), rb.pin_id),
      COALESCE(rb.root_age_verified, FALSE),
      rb.first_discovered_pillar, NOW(),
      CASE WHEN rb.was_live_scraped = TRUE THEN NOW() ELSE NULL END,
      NOW(), 'live', NULL::timestamptz,
      (COALESCE(rb.metadata, '{}'::jsonb) - ${stripToastMetaFrag} - ${stripForbiddenMetaFrag} - '__pae_exp_repin')
    FROM raw_batch rb
    WHERE COALESCE(rb.pin_status, 'live') = 'live'
      AND COALESCE(rb.metadata->>'is_deleted', 'false') <> 'true'
    ORDER BY rb.pin_id ASC
    ON CONFLICT (pin_id) DO NOTHING
    RETURNING pin_id, TRUE AS is_insert;
  `;
}
