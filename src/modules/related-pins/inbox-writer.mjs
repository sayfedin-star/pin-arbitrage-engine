/**
 * src/modules/related-pins/inbox-writer.mjs
 *
 * Unified Related Pins -> Campaign Newborn Inbox Stager (`< 170 LOC`).
 * Writes qualifying `seed_deep` Related Pins candidates into BOTH:
 *   1. `universal_master_pins` + `pins_daily_metrics` (`ingestPinsBatch`, UMP-first invariant)
 *   2. `workspace_newborn_pins` (`stage = 'discovered'`, `first_surface = 'related_pin_snowball'`,
 *      `snowball_parent_pin_id = seedPinId`, permanently skipping any pin with `stage = 'discarded'`).
 *
 * Invoked during BOTH fresh `seed_deep` crawls AND 14-day cached graph reuse.
 */

import { jsonbParam, runInTx } from '../../db/client.mjs';
import { isValidPinId } from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';
import {
  mergeCampaignPinGraphRules,
  evaluatePinGraphCandidateRules,
  resolvePinVerifiedAgeDays
} from './rule-evaluator.mjs';

function buildMasterRecordFromRelatedCandidate(c) {
  const pid = String(c.candidate_pin_id || c.pin_id || '').trim();
  const rawSaves = c.saves ?? c.save_count;
  const hasSaves = rawSaves !== null && rawSaves !== undefined && Number.isFinite(Number(rawSaves));
  const rawRepins = c.repins ?? c.repin_count;
  const parsedRepins = rawRepins !== null && rawRepins !== undefined && Number.isFinite(Number(rawRepins))
    ? Math.max(0, Math.round(Number(rawRepins)))
    : null;
  const isUnhydratedZeroRepin = parsedRepins === 0 && c.has_explicit_repins === false && c.is_hydrated !== true;
  const effectiveRepins = isUnhydratedZeroRepin ? null : parsedRepins;
  const hasRepins = effectiveRepins !== null;
  return {
    pin_id: pid,
    title: c.title || '',
    image_url: c.image_url || '',
    dominant_color: c.dominant_color || '#888888',
    domain: c.clean_domain || c.domain || null,
    clean_domain: c.clean_domain || null,
    destination_url: c.destination_url || null,
    creator_username: c.creator_username || null,
    created_at_pinterest: c.pin_created_at || c.created_at_pinterest || null,
    save_count: hasSaves ? Math.max(0, Math.round(Number(rawSaves))) : null,
    has_explicit_saves: hasSaves,
    repin_count: effectiveRepins,
    has_explicit_repins: hasRepins,
    is_hydrated: Boolean(c.is_hydrated || hasRepins),
    is_product: Boolean(c.is_product),
    is_video: Boolean(c.is_video),
    was_live_scraped: false,
    metadata: {
      related_seed_pin_id: c.seed_pin_id || null,
      provenance_engine: c.provenance_engine || 'P2P_TWO_TOWER'
    }
  };
}

/**
 * Qualifies `seed_deep` candidates and stages them into the target workspace / campaign's
 * `workspace_newborn_pins` Newborn Inbox (UMP-first, permanent Dismiss Memory honored).
 */
export async function stageRelatedCandidatesToNewbornInbox(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId = null,
  seedPinId,
  seedQuery = null,
  candidates = [],
  rules = {},
  workspaceRules = {},
  nowMs = Date.now()
} = {}) {
  if (!sql || typeof sql !== 'function' || !Array.isArray(candidates) || candidates.length === 0) {
    return { staged_count: 0, qualified_count: 0 };
  }
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const fid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const cleanSeedId = String(seedPinId || '').trim();
  if (!isValidPinId(cleanSeedId)) return { staged_count: 0, qualified_count: 0 };

  const mergedRules = mergeCampaignPinGraphRules(workspaceRules || {}, rules || {});
  const qualByPin = new Map();

  for (const cand of candidates) {
    const pid = String(cand?.candidate_pin_id || cand?.pin_id || '').trim();
    if (!isValidPinId(pid) || pid === cleanSeedId || qualByPin.has(pid)) continue;
    if (!evaluatePinGraphCandidateRules({ ...cand, candidate_pin_id: pid }, mergedRules, { nowMs })) {
      continue;
    }
    const ageDays = resolvePinVerifiedAgeDays(cand, nowMs);
    const saves = Number(cand.saves ?? cand.save_count ?? 0) || 0;
    const repins = Number(cand.repins ?? cand.repin_count ?? 0) || 0;
    const goldenScore = ageDays !== null
      ? Math.min(100, Math.max(0, Number(((saves + repins * 1.5) / Math.max(1, ageDays)).toFixed(2))))
      : Math.min(100, Math.max(0, Number(Math.log10(Math.max(10, saves + repins)) * 18).toFixed(2)));
    qualByPin.set(pid, {
      cand,
      wnp: {
        workspace_id: wid,
        pin_id: pid,
        folder_id: fid,
        seed_query: seedQuery ? String(seedQuery).slice(0, 240) : `seed:${cleanSeedId}`,
        snowball_parent_pin_id: cleanSeedId,
        golden_score: goldenScore,
        is_golden_pin: goldenScore >= 10 || repins >= 20,
        metadata: {
          captured_from: 'related_seed_deep',
          seed_pin_id: cleanSeedId,
          provenance_engine: cand.provenance_engine || 'P2P_TWO_TOWER'
        }
      }
    });
  }

  const sortedEntries = Array.from(qualByPin.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  if (sortedEntries.length === 0) return { staged_count: 0, qualified_count: 0 };

  const masterBatch = sortedEntries.map(([, entry]) => buildMasterRecordFromRelatedCandidate(entry.cand));
  const wnpRows = sortedEntries.map(([, entry]) => entry.wnp);

  const stagedCount = await runInTx(sql, async (tx) => {
    // 1. UMP-first invariant
    await ingestPinsBatch(tx, masterBatch, { pillar: 'related', inTransaction: true });

    // 2. Stage into Campaign Newborn Inbox while permanently respecting `stage = 'discarded'`
    const inserted = await tx`
      INSERT INTO workspace_newborn_pins (
        workspace_id, pin_id, stage, qualified, folder_id,
        first_surface, discovered_surfaces, seed_query,
        snowball_parent_pin_id, snowball_hop,
        golden_score, is_golden_pin,
        first_seen_at, last_seen_at, updated_at, metadata
      )
      SELECT
        r.workspace_id,
        r.pin_id,
        'discovered',
        TRUE,
        r.folder_id,
        'related_pin_snowball',
        '["related_pin_snowball"]'::jsonb,
        r.seed_query,
        r.snowball_parent_pin_id,
        1,
        r.golden_score,
        r.is_golden_pin,
        NOW(),
        NOW(),
        NOW(),
        COALESCE(r.metadata, '{}'::jsonb)
      FROM jsonb_to_recordset(${jsonbParam(tx, wnpRows)}) AS r(
        workspace_id int,
        pin_id varchar,
        folder_id int,
        seed_query text,
        snowball_parent_pin_id varchar,
        golden_score double precision,
        is_golden_pin boolean,
        metadata jsonb
      )
      WHERE EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = r.pin_id)
        AND NOT EXISTS (
          SELECT 1 FROM workspace_newborn_pins d
          WHERE d.workspace_id = r.workspace_id
            AND d.pin_id = r.pin_id
            AND d.stage = 'discarded'
        )
      ORDER BY r.pin_id ASC
      ON CONFLICT (workspace_id, pin_id) DO UPDATE SET
        folder_id = COALESCE(workspace_newborn_pins.folder_id, EXCLUDED.folder_id),
        snowball_parent_pin_id = COALESCE(workspace_newborn_pins.snowball_parent_pin_id, EXCLUDED.snowball_parent_pin_id),
        discovered_surfaces = CASE
          WHEN jsonb_typeof(workspace_newborn_pins.discovered_surfaces) = 'array'
           AND workspace_newborn_pins.discovered_surfaces ? 'related_pin_snowball'
          THEN workspace_newborn_pins.discovered_surfaces
          WHEN jsonb_typeof(workspace_newborn_pins.discovered_surfaces) = 'array'
          THEN workspace_newborn_pins.discovered_surfaces || '["related_pin_snowball"]'::jsonb
          ELSE '["related_pin_snowball"]'::jsonb
        END,
        golden_score = GREATEST(workspace_newborn_pins.golden_score, EXCLUDED.golden_score),
        is_golden_pin = (workspace_newborn_pins.is_golden_pin OR EXCLUDED.is_golden_pin),
        last_seen_at = NOW(),
        updated_at = NOW()
      WHERE workspace_newborn_pins.stage <> 'discarded'
      RETURNING pin_id;
    `;
    return Array.isArray(inserted) ? inserted.length : 0;
  });

  return { staged_count: stagedCount, qualified_count: sortedEntries.length };
}
