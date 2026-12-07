/**
 * src/modules/creators/competitors-seeds.mjs
 *
 * Layer 1 helper for workspace-scoped `competitor_seed_pins` CRUD.
 */

import { jsonbParam } from '../../db/client.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { workspaceHasFullSweepCreatorSql } from '../workspaces/ownership-sql.mjs';
import { assertPinAdmissibleInWorkspace } from '../workspaces/pin-admission-sql.mjs';
import { pruneOrphanCandidateGraphNodes } from '../related-pins/graph-writer.mjs';
import { resolveLocalCompetitorId } from './competitors-seeds-and-admin.mjs';

const sanitizeSeedUrl = (raw) => (raw ? (sanitizeHttpUrl(String(raw), { allowRelative: false }) || null) : null);

function resolveCreatorWorkspaceId(optionsOrWid) {
  const raw = (optionsOrWid && typeof optionsOrWid === 'object')
    ? (optionsOrWid.workspaceId ?? optionsOrWid.workspace_id)
    : optionsOrWid;
  return parsePositiveWorkspaceId(raw) || DEFAULT_WORKSPACE_ID;
}

/**
 * Get registered seed pins for an account along with discovered related candidate counts,
 * strictly scoped by `workspace_id`.
 */
export async function getCompetitorSeeds(sql, competitorId, options = {}) {
  const wid = resolveCreatorWorkspaceId(options);
  const numericId = await resolveLocalCompetitorId(sql, competitorId, { throwOnError: true });
  if (!numericId || isNaN(numericId)) throw new Error('Valid competitorId is required.');

  const rows = await sql`
    SELECT
      csp.id,
      csp.workspace_id,
      csp.competitor_id,
      csp.pin_id,
      csp.title,
      csp.image_url,
      csp.board_name,
      csp.save_count,
      csp.created_at,
      csp.last_crawled_at,
      COUNT(cgn.id)::int AS related_count
    FROM competitor_seed_pins csp
    LEFT JOIN candidate_graph_nodes cgn
      ON cgn.seed_pin_id = csp.pin_id
     AND (csp.last_crawled_at IS NOT NULL OR cgn.extracted_at >= csp.created_at)
    WHERE csp.workspace_id = ${wid}
      AND csp.competitor_id = ${numericId}
    GROUP BY
      csp.workspace_id,
      csp.competitor_id,
      csp.pin_id,
      csp.id,
      csp.title,
      csp.image_url,
      csp.board_name,
      csp.save_count,
      csp.created_at,
      csp.last_crawled_at
    ORDER BY csp.created_at DESC;
  `;

  return {
    seeds: (rows || []).map((r) => ({
      ...r,
      title: r.title ? decodeHtmlEntities(r.title) : null,
      image_url: sanitizeSeedUrl(r.image_url),
      board_name: r.board_name ? decodeHtmlEntities(r.board_name) : null
    }))
  };
}

/**
 * Add pin IDs as seeds for a competitor, populating titles and thumbnails from 4-table SSOT if available.
 */
export async function addCompetitorSeeds(sql, competitorId, pinIds = [], options = {}) {
  const wid = resolveCreatorWorkspaceId(options);
  const numericId = await resolveLocalCompetitorId(sql, competitorId, { throwOnError: true });
  if (!numericId || isNaN(numericId)) throw new Error('Valid competitorId is required.');
  if (!Array.isArray(pinIds) || pinIds.length === 0) return { ok: true, added_count: 0 };

  const extractSnowflakePinId = (input) => {
    const s = String(input ?? '').trim();
    if (!s) return '';
    if (/^[0-9]{10,30}$/.test(s)) return s;
    const urlMatch = s.match(/\/pin\/([0-9]{10,30})(?:\/|\?|#|$)/i);
    return urlMatch ? urlMatch[1] : '';
  };

  const cleanIds = [...new Set(pinIds.map(extractSnowflakePinId).filter(Boolean))];
  if (cleanIds.length === 0) return { ok: true, added_count: 0 };
  cleanIds.sort();

  const { admissiblePinIds } = await assertPinAdmissibleInWorkspace(sql, cleanIds, wid, {
    competitorId: numericId,
    requireCreatorLink: true,
    throwOnMissing: true
  });

  const metaRows = await sql`
    SELECT
      ump.pin_id,
      ump.title,
      ump.image_url,
      COALESCE(
        CASE WHEN ${workspaceHasFullSweepCreatorSql(sql, wid, 'cp')} THEN cb.name ELSE NULL END,
        ump.board_name
      ) AS board_name,
      ump.save_count
    FROM universal_master_pins ump
    JOIN competitor_profiles cp ON cp.id = ${numericId}
    LEFT JOIN competitor_board_pins cbp
      ON ${workspaceHasFullSweepCreatorSql(sql, wid, 'cp')}
     AND cbp.competitor_id = cp.id
     AND cbp.pin_id = ump.pin_id
    LEFT JOIN competitor_boards cb
      ON ${workspaceHasFullSweepCreatorSql(sql, wid, 'cp')}
     AND cb.competitor_id = cbp.competitor_id
     AND cb.board_id = cbp.board_id
    WHERE ump.pin_id = ANY(${admissiblePinIds});
  `;

  const metaMap = new Map();
  for (const m of metaRows) metaMap.set(m.pin_id, m);

  const sortedAdmissiblePinIds = [...admissiblePinIds].sort((a, b) => String(a).localeCompare(String(b)));
  const seedRecords = sortedAdmissiblePinIds.map((pid) => {
    const meta = metaMap.get(pid);
    return {
      workspace_id: wid,
      competitor_id: numericId,
      pin_id: pid,
      title: String(meta?.title || `Pin #${pid}`).slice(0, 500),
      image_url: meta?.image_url || null,
      board_name: meta?.board_name ? String(meta.board_name).slice(0, 255) : null,
      save_count: Number(meta?.save_count || 0)
    };
  });

  await sql`
    INSERT INTO universal_master_pins (pin_id, first_discovered_pillar)
    SELECT x.pin_id, 'creator'
    FROM jsonb_to_recordset(${jsonbParam(sql, seedRecords)}) AS x(pin_id varchar)
    ORDER BY x.pin_id ASC
    ON CONFLICT (pin_id) DO NOTHING;
  `;

  const inserted = await sql`
    INSERT INTO competitor_seed_pins (workspace_id, competitor_id, pin_id, title, image_url, board_name, save_count)
    SELECT
      x.workspace_id, x.competitor_id, x.pin_id, x.title, x.image_url, x.board_name, x.save_count
    FROM jsonb_to_recordset(${jsonbParam(sql, seedRecords)}) AS x(
      workspace_id int, competitor_id int, pin_id varchar, title text, image_url text, board_name varchar, save_count bigint
    )
    ORDER BY x.workspace_id ASC, x.competitor_id ASC, x.pin_id ASC
    ON CONFLICT (workspace_id, competitor_id, pin_id) DO UPDATE SET
      title = CASE WHEN EXCLUDED.title <> '' AND EXCLUDED.title NOT LIKE 'Pin #%' THEN EXCLUDED.title ELSE competitor_seed_pins.title END,
      image_url = COALESCE(EXCLUDED.image_url, competitor_seed_pins.image_url),
      board_name = COALESCE(EXCLUDED.board_name, competitor_seed_pins.board_name),
      save_count = GREATEST(competitor_seed_pins.save_count, EXCLUDED.save_count)
    RETURNING pin_id;
  `;

  return { ok: true, added_count: inserted.length };
}

/**
 * Delete a seed pin (or multiple seed pins) in `workspace_id` and orphan-safely prune associated graph edges.
 */
export async function deleteCompetitorSeed(sql, competitorId, pinId, options = {}) {
  const wid = resolveCreatorWorkspaceId(options);
  const numericId = await resolveLocalCompetitorId(sql, competitorId, { throwOnError: true });
  if (!numericId || isNaN(numericId)) throw new Error('Valid competitorId is required.');
  const pins = Array.isArray(pinId)
    ? pinId.map((p) => String(p).trim()).filter(Boolean)
    : String(pinId || '').split(/[\s,]+/).map((p) => p.trim().replace(/\D+/g, '')).filter(Boolean);
  if (pins.length === 0) throw new Error('Valid pinId is required.');

  await sql`
    DELETE FROM competitor_seed_pins
    WHERE workspace_id = ${wid}
      AND competitor_id = ${numericId}
      AND pin_id = ANY(${pins});
  `;
  await pruneOrphanCandidateGraphNodes(sql, pins);

  return { ok: true, deleted_pin_ids: pins, deleted_pin_id: pins[0] };
}
