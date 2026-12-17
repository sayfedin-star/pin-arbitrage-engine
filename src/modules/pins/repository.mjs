/**
 * src/modules/pins/repository.mjs
 *
 * Layer L3 Atomic Batch Writer (`ingestPinsBatch` - Unified CTE SSOT, `< 100 LOC`).
 * Orchestrates `universal_master_pins`, `pins_daily_metrics`, `keyword_serp_positions`,
 * `competitor_board_pins`, and K7 4-table guest signature promotion in a single transaction.
 */

import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';
import { prepareBatchIngestionPayload } from './ingest-normalizer.mjs';
import {
  displaceTombstonedSerpPositionsTx,
  applyLiveTombstoneOverrides
} from './tombstone.mjs';
import { executeUmpUpsertBatchSql } from './repository-upsert-sql.mjs';
import {
  upsertSerpPositionsBatch,
  upsertCompetitorBoardPinsBatch,
  promoteUnresolvedGuestPinsBatch
} from './batch-writer-joins.mjs';

/**
 * Atomic Batch Ingest (`ingestPinsBatch`)
 *
 * @param {Function} sql - Unified PostgreSQL client
 * @param {Array<object>} pins - Array of pins from crawlers/scrapers
 * @param {string|object} [accountUsernameOrOptions={}] - Account username or options object
 * @param {object} [maybeOptions={}] - Additional options when username is passed as string
 * @returns {Promise<{ ok: boolean, ingested: number, inserted: number, updated: number, added: number, filtered: number, total: number }>}
 */
export async function ingestPinsBatch(sql, pins = [], accountUsernameOrOptions = {}, maybeOptions = {}) {
  if (!Array.isArray(pins) || pins.length === 0) {
    return { ok: true, ingested: 0, inserted: 0, updated: 0, added: 0, filtered: 0, total: 0 };
  }

  const { rows, serpRows, competitorRows, filteredCount, options } = prepareBatchIngestionPayload(
    pins,
    accountUsernameOrOptions,
    maybeOptions
  );

  if (rows.length === 0 && serpRows.length === 0 && competitorRows.length === 0) {
    return { ok: true, ingested: 0, inserted: 0, updated: 0, added: 0, filtered: filteredCount, total: pins.length };
  }

  const isLiveSync = Boolean(options.isLiveSync);
  applyLiveTombstoneOverrides(pins, rows, { isLiveSync });

  const executeAtomicBatch = async (tx) => {
    const res = rows.length > 0 ? await executeUmpUpsertBatchSql(tx, rows, { isLiveSync }) : [];

    if (!options.skipSerpUpsert && serpRows.length > 0) {
      await upsertSerpPositionsBatch(tx, serpRows);
    }
    const tombstonedPinIds = rows.filter((r) => isPinTombstoned(r)).map((r) => r.pin_id);
    if (tombstonedPinIds.length > 0) {
      await displaceTombstonedSerpPositionsTx(tx, tombstonedPinIds);
    }
    if (competitorRows.length > 0) {
      await upsertCompetitorBoardPinsBatch(tx, competitorRows);
    }
    const liveRowsForPromo = rows.filter(
      (r) => !isPinTombstoned(r) && typeof r.image_signature === 'string' && IMAGE_SIG_RE.test(r.image_signature)
    );
    if (!options.skipGuestPromotion && liveRowsForPromo.length > 0) {
      await promoteUnresolvedGuestPinsBatch(tx, liveRowsForPromo);
    }

    return res;
  };

  const res = options.inTransaction
    ? await executeAtomicBatch(sql)
    : (typeof sql.begin === 'function'
      ? await sql.begin(executeAtomicBatch)
      : (typeof sql.transaction === 'function' ? await sql.transaction(executeAtomicBatch) : await executeAtomicBatch(sql)));

  const inserted = Array.isArray(res) ? res.filter((r) => r.is_insert).length : 0;
  const updated = Array.isArray(res) ? res.filter((r) => !r.is_insert).length : 0;
  return { ok: true, ingested: Array.isArray(res) ? res.length : 0, inserted, updated, added: inserted, filtered: filteredCount, total: pins.length };
}
