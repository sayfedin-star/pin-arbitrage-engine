/**
 * src/modules/pins/related-pin-hydrator.mjs
 *
 * Pure Zero-Cookie Pidgets Hydration Service for Related Pins (`< 160 LOC`).
 * - Routed strictly through the `'pidgets'` host circuit breaker (`widgets.pinterest.com`).
 * - Updates `candidate_graph_nodes` saves/repins/domain/destination_url/title/image_url
 *   strictly for candidate nodes belonging to the workspace-owned seed pin.
 * - Strictly `0` blank writes to `pins_daily_metrics`.
 */

import { jsonbParam } from '../../db/client.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { fetchPinsBatchFromPidgets } from '../../core/pinterest/index.mjs';
import { normalizeCleanDomain } from '../../domain/pin-intelligence-domain.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { invalidatePinBatchMutation } from '../workspaces/workspace-invalidation.mjs';
import { workspaceOwnsCrawledGraphSeedSql } from '../workspaces/seed-ownership-sql.mjs';

const MAX_HYDRATE_BATCH = 100;

export async function hydrateRelatedPinCandidatesPidgets({
  sql,
  seedPinId,
  workspaceId = 1,
  candidatePinIds = null,
  limit = 60,
  fetchPidgetsFn = fetchPinsBatchFromPidgets
} = {}) {
  const cleanSeedId = String(seedPinId || '').trim();
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  const maxRows = Math.max(1, Math.min(MAX_HYDRATE_BATCH, Number(limit) || 60));

  const explicitIds = Array.isArray(candidatePinIds) && candidatePinIds.length > 0
    ? Array.from(new Set(candidatePinIds.map((id) => String(id || '').trim()).filter((id) => /^\d{10,30}$/.test(id)))).slice(0, MAX_HYDRATE_BATCH)
    : null;

  const targetRows = explicitIds && explicitIds.length > 0
    ? await sql`
        SELECT cgn.candidate_pin_id
        FROM candidate_graph_nodes cgn
        LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
        WHERE cgn.seed_pin_id = ${cleanSeedId}
          AND cgn.candidate_pin_id = ANY(${explicitIds}::text[])
          AND (ump.pin_id IS NULL OR ${liveMasterPinPredicateSql(sql, 'ump')})
          AND ${workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn.seed_pin_id')}
        ORDER BY cgn.extracted_at DESC NULLS LAST, cgn.candidate_pin_id ASC
        LIMIT ${maxRows};
      `
    : await sql`
        SELECT cgn.candidate_pin_id
        FROM candidate_graph_nodes cgn
        LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
        WHERE cgn.seed_pin_id = ${cleanSeedId}
          AND (ump.pin_id IS NULL OR ${liveMasterPinPredicateSql(sql, 'ump')})
          AND ${workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn.seed_pin_id')}
        ORDER BY (cgn.saves IS NULL OR cgn.repins IS NULL) DESC, cgn.extracted_at DESC NULLS LAST, cgn.candidate_pin_id ASC
        LIMIT ${maxRows};
      `;

  const idsToHydrate = (Array.isArray(targetRows) ? targetRows : [])
    .map((r) => String(r?.candidate_pin_id || '').trim())
    .filter((id) => /^\d{10,30}$/.test(id));

  if (idsToHydrate.length === 0) {
    return { ok: true, requested_count: 0, hydrated_count: 0, failed_count: 0, hydrated_pin_ids: [] };
  }

  let pidgetsMap;
  try {
    pidgetsMap = await fetchPidgetsFn(idsToHydrate);
  } catch (err) {
    const isRateLimited = Number(err?.status) === 429 || err?.code === 'CIRCUIT_BREAKER_OPEN';
    return {
      ok: false,
      status: isRateLimited ? 429 : 502,
      rate_limited: isRateLimited,
      ...(isRateLimited ? { retry_after: Math.max(1, Number(err?.retryAfterSeconds ?? err?.remainingSeconds ?? err?.retryAfter ?? err?.retry_after) || 60) } : {}),
      error: err?.message || 'Zero-cookie Pidgets hydration failed.'
    };
  }

  if (pidgetsMap?.rateLimited) {
    let maxPinRetryAfter = null;
    if (pidgetsMap instanceof Map) {
      for (const entry of pidgetsMap.values()) {
        const cand = Number(entry?.retryAfter ?? entry?.retry_after);
        if (Number.isFinite(cand) && cand > 0) {
          maxPinRetryAfter = maxPinRetryAfter === null ? cand : Math.max(maxPinRetryAfter, cand);
        }
      }
    }
    return {
      ok: false,
      status: 429,
      rate_limited: true,
      retry_after: Math.max(1, Number(pidgetsMap?.retryAfter ?? pidgetsMap?.retry_after ?? maxPinRetryAfter) || 60),
      error: 'Pinterest Pidgets API rate limited (HTTP 429).'
    };
  }

  const updateRows = [];
  let failedCount = 0;

  for (const cid of idsToHydrate) {
    const p = pidgetsMap instanceof Map ? pidgetsMap.get(cid) : null;
    if (p?.rate_limited || Number(p?.status) === 429) {
      return {
        ok: false,
        status: 429,
        rate_limited: true,
        retry_after: Math.max(1, Number(p?.retryAfter ?? p?.retry_after ?? pidgetsMap?.retryAfter ?? pidgetsMap?.retry_after) || 60),
        error: 'Pinterest Pidgets API rate limited (HTTP 429).'
      };
    }
    if (!p || p.is_missing || p.is_transient_error) {
      failedCount++;
      continue;
    }

    const saves = p.save_count != null && Number.isFinite(Number(p.save_count)) ? Math.max(0, Math.round(Number(p.save_count))) : null;
    const repins = p.repin_count != null && Number.isFinite(Number(p.repin_count)) ? Math.max(0, Math.round(Number(p.repin_count))) : null;
    const destUrl = sanitizeDestinationUrl(p.destination_url || p.link || '') || null;
    const cleanDomain = normalizeCleanDomain(p.clean_domain || p.domain || '', {
      strictFqdn: true,
      excludeInternal: true,
      fallbackUrl: destUrl || ''
    }) || null;
    const title = typeof p.title === 'string' && p.title.trim() ? p.title.trim() : null;
    const imageUrl = sanitizeHttpUrl(p.image_url || '', { allowRelative: false }) || null;
    const domColor = typeof p.dominant_color === 'string' && /^#[0-9a-f]{3,8}$/i.test(p.dominant_color.trim())
      ? p.dominant_color.trim()
      : null;

    if (saves === null && repins === null && !cleanDomain && !destUrl && !title) {
      failedCount++;
      continue;
    }

    updateRows.push({
      seed_pin_id: cleanSeedId,
      candidate_pin_id: cid,
      saves,
      repins,
      domain: cleanDomain,
      destination_url: destUrl,
      title,
      image_url: imageUrl,
      dominant_color: domColor
    });
  }

  if (updateRows.length > 0) {
    await sql`
      UPDATE candidate_graph_nodes cgn
      SET
        saves = COALESCE(x.saves, cgn.saves),
        repins = COALESCE(x.repins, cgn.repins),
        domain = COALESCE(NULLIF(BTRIM(x.domain), ''), cgn.domain),
        destination_url = COALESCE(NULLIF(BTRIM(x.destination_url), ''), cgn.destination_url),
        title = COALESCE(NULLIF(BTRIM(x.title), ''), cgn.title),
        image_url = COALESCE(NULLIF(BTRIM(x.image_url), ''), cgn.image_url),
        dominant_color = COALESCE(NULLIF(BTRIM(x.dominant_color), ''), cgn.dominant_color)
      FROM jsonb_to_recordset(${jsonbParam(sql, updateRows)}) AS x(
        seed_pin_id text,
        candidate_pin_id text,
        saves bigint,
        repins bigint,
        domain text,
        destination_url text,
        title text,
        image_url text,
        dominant_color text
      )
      WHERE cgn.seed_pin_id = x.seed_pin_id
        AND cgn.candidate_pin_id = x.candidate_pin_id;
    `;
  }

  const hydratedPinIds = updateRows.map((r) => r.candidate_pin_id);
  invalidatePinBatchMutation(wid, { pinIds: [cleanSeedId, ...hydratedPinIds], scopes: ['pins'] });
  return {
    ok: true,
    requested_count: idsToHydrate.length,
    hydrated_count: hydratedPinIds.length,
    failed_count: failedCount,
    hydrated_pin_ids: hydratedPinIds
  };
}
