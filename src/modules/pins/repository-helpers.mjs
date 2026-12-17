/**
 * src/modules/pins/repository-helpers.mjs
 *
 * Extracted Layer L3 SQL projection helper for `ingestPinsBatch` (`< 150 LOC`, 0 SCCs):
 * - `buildUmpMetadataOnConflictSql`: `ON CONFLICT (pin_id) DO UPDATE SET metadata = CASE ... END`
 */

import { tombstoneStripKeysSql } from './tombstone.mjs';

export function buildUmpMetadataOnConflictSql(tx, { isLiveSync, stripForbiddenMetaFrag }) {
  return tx`
          CASE
            WHEN COALESCE(EXCLUDED.metadata->>'is_deleted', 'false') = 'true' THEN
              ((CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN universal_master_pins.metadata ELSE '{}'::jsonb END)
                - ${tombstoneStripKeysSql(tx)})
              || jsonb_build_object(
                'is_deleted', true,
                'deleted_status', CASE
                  WHEN jsonb_typeof(universal_master_pins.metadata) = 'object'
                    AND LOWER(BTRIM(COALESCE(universal_master_pins.metadata->>'deleted_status', ''))) = 'deleted_410'
                  THEN 'deleted_410'
                  ELSE COALESCE(NULLIF(BTRIM(EXCLUDED.metadata->>'deleted_status'), ''), 'archived_404')
                END,
                'deleted_at', COALESCE(
                  CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN NULLIF(BTRIM(universal_master_pins.metadata->>'deleted_at'), '') ELSE NULL END,
                  NULLIF(BTRIM(EXCLUDED.metadata->>'deleted_at'), ''),
                  to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                )
              )
            ELSE (
            (
              (
                CASE WHEN EXCLUDED.last_scraped_at IS NOT NULL
                  THEN (
                    (CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN universal_master_pins.metadata ELSE '{}'::jsonb END)
                    - ARRAY['is_deleted','deleted_status','deleted_at']::text[]
                  ) - CASE
                    WHEN LOWER(BTRIM(COALESCE(universal_master_pins.metadata->>'status', ''))) IN ('archived_404', 'deleted_404', 'deleted_410')
                    THEN 'status' ELSE ''
                  END
                  ELSE (CASE WHEN jsonb_typeof(universal_master_pins.metadata) = 'object' THEN universal_master_pins.metadata ELSE '{}'::jsonb END)
                END
              )
              - ARRAY['rich_metadata','story_pin_data','carousel_data','embed_data','native_pin_stats','pin_join_annotations','shopping_data','videos','images','raw_pin']::text[]
              - ${stripForbiddenMetaFrag}
            )
            || (COALESCE(EXCLUDED.metadata, '{}'::jsonb) - ${stripForbiddenMetaFrag})
            || jsonb_build_object(
                 'reactions', CASE
                   WHEN jsonb_typeof(EXCLUDED.metadata->'reactions') = 'object' AND EXCLUDED.metadata->'reactions' <> '{}'::jsonb THEN EXCLUDED.metadata->'reactions'
                   WHEN jsonb_typeof(universal_master_pins.metadata->'reactions') = 'object' AND universal_master_pins.metadata->'reactions' <> '{}'::jsonb THEN universal_master_pins.metadata->'reactions'
                   ELSE '{}'::jsonb
                 END,
                 'title_tier', GREATEST(
                   CASE WHEN (universal_master_pins.metadata->>'title_tier') ~ '^\\d+$' THEN (universal_master_pins.metadata->>'title_tier')::int ELSE 0 END,
                   CASE WHEN (EXCLUDED.metadata->>'title_tier') ~ '^\\d+$' THEN (EXCLUDED.metadata->>'title_tier')::int ELSE 0 END
                 )
               )
            || CASE
                 WHEN jsonb_typeof(universal_master_pins.metadata->'annotations_with_links') = 'array'
                   AND jsonb_array_length(universal_master_pins.metadata->'annotations_with_links') > 0
                 THEN jsonb_build_object('annotations_with_links', universal_master_pins.metadata->'annotations_with_links')
                 ELSE '{}'::jsonb
               END
            || CASE
                 WHEN COALESCE(NULLIF(universal_master_pins.metadata->>'creation_method', ''), NULLIF(universal_master_pins.metadata->>'method', '')) IS NOT NULL
                  AND LOWER(TRIM(COALESCE(NULLIF(universal_master_pins.metadata->>'creation_method', ''), NULLIF(universal_master_pins.metadata->>'method', '')))) NOT IN ('pinterest_platform', 'unhydrated_stub', 'idea_pin')
                  AND (COALESCE(NULLIF(EXCLUDED.metadata->>'creation_method', ''), NULLIF(EXCLUDED.metadata->>'method', '')) IS NULL
                       OR LOWER(TRIM(COALESCE(NULLIF(EXCLUDED.metadata->>'creation_method', ''), NULLIF(EXCLUDED.metadata->>'method', '')))) IN ('pinterest_platform', 'unhydrated_stub'))
                 THEN jsonb_build_object(
                   'creation_method', COALESCE(NULLIF(universal_master_pins.metadata->>'creation_method', ''), NULLIF(universal_master_pins.metadata->>'method', '')),
                   'method', COALESCE(NULLIF(universal_master_pins.metadata->>'creation_method', ''), NULLIF(universal_master_pins.metadata->>'method', ''))
                 )
                 ELSE '{}'::jsonb
               END
            || CASE
                 WHEN ${isLiveSync} = TRUE AND COALESCE(universal_master_pins.save_count, 0) > 0
                  AND universal_master_pins.last_scraped_at IS NOT NULL
                  AND (universal_master_pins.last_scraped_at AT TIME ZONE 'UTC')::date = (NOW() AT TIME ZONE 'UTC')::date
                  AND ((EXCLUDED.save_count IS NOT NULL AND universal_master_pins.save_count IS DISTINCT FROM EXCLUDED.save_count)
                       OR (EXCLUDED.repin_count IS NOT NULL AND universal_master_pins.repin_count IS DISTINCT FROM EXCLUDED.repin_count))
                 THEN jsonb_build_object('intraday_snapshots', (
                   SELECT COALESCE(jsonb_agg(elem ORDER BY ord), '[]'::jsonb) FROM (
                     SELECT elem, ord FROM jsonb_array_elements(
                       (CASE WHEN jsonb_typeof(universal_master_pins.metadata->'intraday_snapshots') = 'array' THEN universal_master_pins.metadata->'intraday_snapshots' ELSE '[]'::jsonb END)
                       || jsonb_build_array(jsonb_build_object(
                         'id', 'intra_' || (FLOOR(EXTRACT(EPOCH FROM universal_master_pins.last_scraped_at) * 1000))::bigint::text || '_' || (FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000) % 10000)::int::text,
                         'snapshot_date', ((NOW() AT TIME ZONE 'UTC')::date)::text,
                         'recorded_at', to_char(universal_master_pins.last_scraped_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                         'save_count', COALESCE(universal_master_pins.save_count, 0), 'repin_count', universal_master_pins.repin_count,
                         'comment_count', COALESCE(universal_master_pins.comment_count, 0), 'share_count', COALESCE(universal_master_pins.share_count, 0)
                       ))
                     ) WITH ORDINALITY AS t(elem, ord) ORDER BY ord DESC LIMIT 24
                   ) recent_intra
                 )) ELSE '{}'::jsonb
               END
          ) - CASE WHEN ${isLiveSync} = TRUE THEN 'deleted_snapshot_dates' ELSE '' END
            || CASE
                 WHEN ${isLiveSync} = TRUE THEN jsonb_build_object('deleted_snapshot_dates', (
                   SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb)
                   FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(universal_master_pins.metadata->'deleted_snapshot_dates') = 'array' THEN universal_master_pins.metadata->'deleted_snapshot_dates' ELSE '[]'::jsonb END) AS elem
                   WHERE elem <> (NOW() AT TIME ZONE 'UTC')::date::text
                 )) ELSE '{}'::jsonb
               END
          END
  `;
}
