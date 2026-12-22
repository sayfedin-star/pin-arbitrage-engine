/**
 * src/modules/creators/boards-upsert-sql.mjs
 *
 * Layer-4 Canonical `competitor_boards` Batch Upsert SSOT (`<= 125 NL`, `S4`, 0 SCCs).
 * Unifies `boards-service.mjs`, `boards-metadata-sync.mjs`, and `competitors-sync-persist.mjs`:
 * - Non-empty `board_vase` preservation on metadata merge (`jsonb_strip_nulls` + array guard)
 * - UTC-anchored daily `pin_count_delta`, `follower_count_delta`, `section_count_delta`,
 *   `prev_pin_count`, `prev_last_pinned_at`, and `is_new_board` rollovers
 * - HOT-safe `WHERE ... IS DISTINCT FROM` guard eliminating redundant dead-tuple rewrites
 */

import { chunkArray } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import {
  clampPgInt4,
  clampPgVarchar,
  stripPgNulAndLoneSurrogates,
  toSafePgIsoTimestamp
} from '../../domain/pg-payload-guards.mjs';

/**
 * Deduplicates and deterministically sorts `records` by `board_id ASC`, then upserts them
 * into `competitor_boards` in bounded `jsonb_to_recordset` chunks using `tx` (never root `sql`).
 */
export async function upsertCompetitorBoardsBatchTx(
  tx,
  competitorId,
  records = [],
  {
    forceRefresh = false,
    includeMetadata = true,
    includeIsNewBoard = false,
    chunkSize = 200
  } = {}
) {
  const numericId = Number(competitorId);
  if (typeof tx !== 'function' || !Number.isInteger(numericId) || numericId <= 0 || !Array.isArray(records) || records.length === 0) {
    return { syncedCount: 0, newBoardsCount: 0, rows: [] };
  }

  const dedupedMap = new Map();
  for (const r of records) {
    const boardId = clampPgVarchar(r?.board_id, 64, { trim: true });
    if (!boardId || boardId === 'undefined') continue;
    dedupedMap.set(boardId, {
      board_id: boardId,
      name: clampPgVarchar(r.name ?? '', 255),
      url: stripPgNulAndLoneSurrogates(r.url ?? ''),
      pin_count: clampPgInt4(r.pin_count, { fallback: 0, min: 0 }),
      follower_count: clampPgInt4(r.follower_count, { fallback: 0, min: 0 }),
      section_count: clampPgInt4(r.section_count, { fallback: 0, min: 0 }),
      last_pinned_at: toSafePgIsoTimestamp(r.last_pinned_at),
      board_created_at: toSafePgIsoTimestamp(r.board_created_at),
      is_new_board: Boolean(includeIsNewBoard && r.is_new_board),
      metadata: (includeMetadata && r.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata)) ? r.metadata : {}
    });
  }
  const sorted = Array.from(dedupedMap.values()).sort((a, b) => a.board_id.localeCompare(b.board_id));
  if (sorted.length === 0) return { syncedCount: 0, newBoardsCount: 0, rows: [] };

  const force = Boolean(forceRefresh);
  const safeChunkSize = Math.max(1, Math.min(500, Math.trunc(Number(chunkSize) || 200)));
  const mergedMetaExpr = () => tx`(
    (CASE WHEN jsonb_typeof(competitor_boards.metadata) = 'object' THEN competitor_boards.metadata ELSE '{}'::jsonb END)
    || jsonb_strip_nulls(EXCLUDED.metadata)
    || CASE
         WHEN jsonb_typeof(competitor_boards.metadata->'board_vase') = 'array'
           AND jsonb_array_length(competitor_boards.metadata->'board_vase') > 0
           AND (EXCLUDED.metadata->'board_vase' IS NULL OR jsonb_array_length(EXCLUDED.metadata->'board_vase') = 0)
         THEN jsonb_build_object('board_vase', competitor_boards.metadata->'board_vase')
         ELSE '{}'::jsonb
       END
  )`;

  let syncedCount = 0;
  let newBoardsCount = 0;
  const allRows = [];

  for (const chunk of chunkArray(sorted, safeChunkSize)) {
    const metaSetSql = includeMetadata ? tx`, metadata = ${mergedMetaExpr()}` : tx``;
    const metaDistinctSql = includeMetadata ? tx` OR (${mergedMetaExpr()}) IS DISTINCT FROM competitor_boards.metadata` : tx``;
    const upserted = await tx`
      INSERT INTO competitor_boards (
        competitor_id, board_id, name, url, pin_count, follower_count, section_count,
        last_pinned_at, board_created_at, is_new_board, first_indexed_at, last_metadata_synced_at,
        metadata, created_at, updated_at
      )
      SELECT
        ${numericId}, x.board_id, x.name, x.url,
        COALESCE(x.pin_count, 0), COALESCE(x.follower_count, 0), COALESCE(x.section_count, 0),
        x.last_pinned_at, x.board_created_at, COALESCE(x.is_new_board, FALSE),
        NOW(), NOW(), COALESCE(x.metadata, '{}'::jsonb), COALESCE(x.board_created_at, NOW()), NOW()
      FROM jsonb_to_recordset(${jsonbParam(tx, chunk)}) AS x(
        board_id VARCHAR(64), name VARCHAR(255), url TEXT, pin_count INT, follower_count INT,
        section_count INT, last_pinned_at TIMESTAMPTZ, board_created_at TIMESTAMPTZ,
        is_new_board BOOLEAN, metadata JSONB
      )
      ON CONFLICT (competitor_id, board_id) DO UPDATE SET
        name = EXCLUDED.name,
        url = EXCLUDED.url,
        prev_pin_count = CASE
          WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          THEN competitor_boards.pin_count ELSE COALESCE(competitor_boards.prev_pin_count, competitor_boards.pin_count)
        END,
        pin_count_delta = CASE
          WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          THEN EXCLUDED.pin_count - COALESCE(competitor_boards.pin_count, 0)
          WHEN competitor_boards.prev_pin_count IS NOT NULL THEN EXCLUDED.pin_count - competitor_boards.prev_pin_count
          ELSE COALESCE(competitor_boards.pin_count_delta, 0) + (EXCLUDED.pin_count - COALESCE(competitor_boards.pin_count, 0))
        END,
        follower_count_delta = CASE
          WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          THEN EXCLUDED.follower_count - COALESCE(competitor_boards.follower_count, 0)
          ELSE COALESCE(competitor_boards.follower_count_delta, 0) + (EXCLUDED.follower_count - COALESCE(competitor_boards.follower_count, 0))
        END,
        section_count_delta = CASE
          WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          THEN EXCLUDED.section_count - COALESCE(competitor_boards.section_count, 0)
          ELSE COALESCE(competitor_boards.section_count_delta, 0) + (EXCLUDED.section_count - COALESCE(competitor_boards.section_count, 0))
        END,
        prev_last_pinned_at = CASE
          WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          THEN competitor_boards.last_pinned_at ELSE competitor_boards.prev_last_pinned_at
        END,
        pin_count = EXCLUDED.pin_count,
        follower_count = EXCLUDED.follower_count,
        section_count = EXCLUDED.section_count,
        last_pinned_at = COALESCE(EXCLUDED.last_pinned_at, competitor_boards.last_pinned_at),
        board_created_at = COALESCE(EXCLUDED.board_created_at, competitor_boards.board_created_at),
        is_new_board = CASE
          WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          THEN FALSE ELSE COALESCE(competitor_boards.is_new_board, FALSE)
        END,
        last_metadata_synced_at = NOW()${metaSetSql},
        updated_at = NOW()
      WHERE ${force} = TRUE
        OR competitor_boards.last_metadata_synced_at IS NULL
        OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
        OR competitor_boards.name IS DISTINCT FROM EXCLUDED.name
        OR competitor_boards.url IS DISTINCT FROM EXCLUDED.url
        OR competitor_boards.pin_count IS DISTINCT FROM EXCLUDED.pin_count
        OR competitor_boards.follower_count IS DISTINCT FROM EXCLUDED.follower_count
        OR competitor_boards.section_count IS DISTINCT FROM EXCLUDED.section_count
        OR COALESCE(EXCLUDED.last_pinned_at, competitor_boards.last_pinned_at) IS DISTINCT FROM competitor_boards.last_pinned_at
        OR COALESCE(EXCLUDED.board_created_at, competitor_boards.board_created_at) IS DISTINCT FROM competitor_boards.board_created_at${metaDistinctSql}
      RETURNING id, is_new_board;
    `;
    if (Array.isArray(upserted)) {
      syncedCount += upserted.length;
      for (const r of upserted) {
        allRows.push(r);
        if (r?.is_new_board === true) newBoardsCount += 1;
      }
    }
  }

  return { syncedCount, newBoardsCount, rows: allRows };
}
