/**
 * Shared Related Pins Graph Writer & Cleanup Core Module (`< 320 LOC`)
 *
 * Single SSOT for:
 *  - Re-exporting creator/link normalization & edge deduplication from `graph-writer-normalize.mjs`
 *  - Non-destructive HOT-preserving batch upserts into unified `candidate_graph_nodes` (`deep` and `quick` modes)
 *    with L0 quality-tier title healing and `WHERE (... IS DISTINCT FROM ...)` no-op write suppression
 *  - Orphan-safe edge pruning across `cluster_seeds`, `competitor_seed_pins`, and `campaign_pin_graph_seeds`
 */

import { chunkArray } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { clusterSeedHasAnyOwnerSql } from '../workspaces/seed-ownership-sql.mjs';
import {
  normalizeCreatorHandle,
  extractCreatorAndLinkMeta,
  normalizeCandidateGraphEdge,
  deduplicateAndSortCandidateEdges
} from './graph-writer-normalize.mjs';

export {
  normalizeCreatorHandle,
  extractCreatorAndLinkMeta,
  normalizeCandidateGraphEdge,
  deduplicateAndSortCandidateEdges
};

const AI_VISION_SQL_RE =
  '^(?:(?:this is )?(?:an? )?(?:close[- ]?up |overhead |top[- ]?down )?(?:image|photo|picture|photograph|collage|screenshot|graphic|illustration|drawing|painting|poster|flyer|infographic|banner|sign|card|quote|meme|diagram|chart) (?:of|with|showing|featuring|depicting|containing|that says)\\y|(?:may be|might be) (?:an? )?image (?:of|with|containing)\\y|image may contain\\y|(?:someone|a person|a woman|a man|a girl|a boy|a child|a hand|hands|people) (?:is |are )?(?:holding|wearing|standing|sitting|making|pouring|cooking|baking|cutting|eating|drinking|showing|pointing|looking)\\y|someone is\\y|there (?:is|are) (?:a|an|some|two|three|four|five|several|many)\\y|(?:an? )?(?:close[- ]?up|view|shot) of\\y|.*(?:text that says|words that say|text reading)\\y|.*\\m(?:is|are)[[:space:]]+shown[[:space:]]+(?:in|on|with|against|at|inside|next[[:space:]]+to|sitting|resting|standing|surrounded)\\M|(?:a|an|the|two|three|four|five|six|several|some|many|assorted|close[- ]?up|overhead|top[[:space:]]+view)\\M[^.!?]{2,110}\\m(?:is|are)[[:space:]]+(?:shown|pictured|displayed|seen|arranged|placed)\\M)';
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

function joinFragments(sql, parts, sepSql) {
  let acc = parts[0];
  for (let i = 1; i < parts.length; i += 1) acc = sql`${acc}${sepSql}${parts[i]}`;
  return acc;
}

function buildConflictUpdateClauses(sql, isDeep) {
  const maxMetric = (col) => sql`CASE
    WHEN candidate_graph_nodes.${col} IS NULL AND EXCLUDED.${col} IS NULL THEN NULL
    ELSE GREATEST(COALESCE(candidate_graph_nodes.${col}, 0), COALESCE(EXCLUDED.${col}, 0))
  END`;
  const saveRateExpr = () => sql`CASE
    WHEN GREATEST(COALESCE(candidate_graph_nodes.repins, 0), COALESCE(EXCLUDED.repins, 0)) > 0
      AND GREATEST(COALESCE(candidate_graph_nodes.saves, 0), COALESCE(EXCLUDED.saves, 0)) > 0
      THEN ROUND((GREATEST(COALESCE(candidate_graph_nodes.repins, 0), COALESCE(EXCLUDED.repins, 0))::numeric / GREATEST(COALESCE(candidate_graph_nodes.saves, 0), COALESCE(EXCLUDED.saves, 0))::numeric) * 100, 2)
    ELSE COALESCE(EXCLUDED.save_rate, candidate_graph_nodes.save_rate)
  END`;
  const ocrExpr = () => sql`CASE
    WHEN NULLIF(BTRIM(COALESCE(EXCLUDED.ocr_text, '')), '') IS NOT NULL THEN EXCLUDED.ocr_text
    WHEN LOWER(BTRIM(COALESCE(candidate_graph_nodes.ocr_text, ''))) ~ ${AI_VISION_SQL_RE} THEN ''
    ELSE candidate_graph_nodes.ocr_text
  END`;
  const nnText = (col) => () => sql`COALESCE(NULLIF(EXCLUDED.${col}, ''), candidate_graph_nodes.${col})`;
  const orBool = (col) => () => sql`COALESCE(candidate_graph_nodes.${col}, FALSE) OR COALESCE(EXCLUDED.${col}, FALSE)`;
  const coal = (col) => () => sql`COALESCE(EXCLUDED.${col}, candidate_graph_nodes.${col})`;

  const entries = [
    [sql`title`, () => buildTitleQualityConflictSql(sql), true],
    [sql`dominant_color`, () => sql`COALESCE(NULLIF(NULLIF(EXCLUDED.dominant_color, ''), '#888888'), candidate_graph_nodes.dominant_color)`, true],
    [sql`saves`, () => maxMetric(sql`saves`), true],
    [sql`repins`, () => maxMetric(sql`repins`), true],
    [sql`save_rate`, saveRateExpr, isDeep],
    [sql`domain`, nnText(sql`domain`), true],
    [sql`destination_url`, nnText(sql`destination_url`), true],
    [sql`is_product`, orBool(sql`is_product`), true],
    [sql`pin_created_at`, coal(sql`pin_created_at`), true],
    [sql`age_days`, coal(sql`age_days`), true],
    [sql`provenance_engine`, nnText(sql`provenance_engine`), true],
    [sql`image_url`, nnText(sql`image_url`), true],
    [sql`creator_username`, nnText(sql`creator_username`), true],
    [sql`creator_name`, nnText(sql`creator_name`), true]
  ];
  if (isDeep) {
    entries.push(
      [sql`aspect_ratio`, coal(sql`aspect_ratio`), true],
      [sql`ocr_text`, ocrExpr, true],
      [sql`daily_velocity`, () => sql`COALESCE(EXCLUDED.daily_velocity, candidate_graph_nodes.daily_velocity, 0)`, true],
      [sql`individual_prod_score`, () => sql`EXCLUDED.individual_prod_score`, true],
      [sql`recgpt_transition_score`, () => sql`EXCLUDED.recgpt_transition_score`, true],
      [sql`sequence_role`, nnText(sql`sequence_role`), true],
      [sql`is_video`, orBool(sql`is_video`), true]
    );
  }
  const setSql = joinFragments(sql, entries.filter(([, , inSet]) => inSet).map(([col, exprFn]) => sql`${col} = ${exprFn()}`), sql`,\n          `);
  const whereSql = joinFragments(sql, entries.map(([col, exprFn]) => sql`(${exprFn()}) IS DISTINCT FROM candidate_graph_nodes.${col}`), sql`\n          OR `);
  return { setSql, whereSql };
}

/**
 * Batch upsert unified directed edges into `candidate_graph_nodes` (`quick` & `deep` modes).
 * Preserves PG16 HOT updates by never mutating indexed `extracted_at` on conflict and suppressing
 * no-op updates via `WHERE (... IS DISTINCT FROM ...)`.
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
  const isDeep = mode === 'deep';

  for (const chunk of chunks) {
    const { setSql, whereSql } = buildConflictUpdateClauses(sql, isDeep);
    const deepColsSql = isDeep
      ? sql`, aspect_ratio, save_rate, ocr_text, daily_velocity, individual_prod_score, recgpt_transition_score, sequence_role, is_video`
      : sql``;
    const deepValsSql = isDeep
      ? sql`,
          COALESCE(x.aspect_ratio, 0.56),
          CASE WHEN COALESCE(x.repins, 0) > 0 AND COALESCE(x.saves, 0) > 0 THEN ROUND((x.repins::numeric / x.saves::numeric) * 100, 2) ELSE COALESCE(x.save_rate, 0) END,
          x.ocr_text,
          COALESCE(x.daily_velocity, 0),
          COALESCE(x.individual_prod_score, 0),
          COALESCE(x.recgpt_transition_score, 0),
          COALESCE(NULLIF(x.sequence_role, ''), 'DIRECT_MATCH'),
          COALESCE(x.is_video, FALSE)`
      : sql``;
    const deepTypesSql = isDeep
      ? sql`, aspect_ratio numeric, save_rate numeric, ocr_text text, daily_velocity numeric, individual_prod_score numeric, recgpt_transition_score numeric, sequence_role varchar, is_video boolean`
      : sql``;

    await execQuery(() => sql`
      INSERT INTO candidate_graph_nodes (
        seed_pin_id, candidate_pin_id, title, image_url, dominant_color,
        saves, repins, domain, destination_url, is_product,
        pin_created_at, age_days, creator_username, creator_name, provenance_engine, extracted_at${deepColsSql}
      )
      SELECT
        x.seed_pin_id, x.candidate_pin_id, x.title, x.image_url,
        COALESCE(NULLIF(x.dominant_color, ''), '#888888'),
        x.saves, x.repins, x.domain, NULLIF(x.destination_url, ''),
        COALESCE(x.is_product, FALSE),
        NULLIF(TRIM(COALESCE(x.pin_created_at, '')), '')::timestamptz,
        x.age_days, NULLIF(x.creator_username, ''), NULLIF(x.creator_name, ''),
        COALESCE(NULLIF(x.provenance_engine, ''), 'P2P_TWO_TOWER'), NOW()${deepValsSql}
      FROM (
        SELECT * FROM jsonb_to_recordset(${jsonbParam(sql, chunk)}) AS raw(
          seed_pin_id varchar, candidate_pin_id varchar, title text, image_url text, dominant_color varchar,
          saves bigint, repins bigint, domain text, destination_url text, is_product boolean,
          pin_created_at text, age_days numeric, creator_username varchar, creator_name varchar, provenance_engine varchar${deepTypesSql}
        ) ORDER BY raw.seed_pin_id ASC, raw.candidate_pin_id ASC
      ) x
      ON CONFLICT (seed_pin_id, candidate_pin_id) DO UPDATE SET
        ${setSql}
      WHERE
        ${whereSql};
    `);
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
      AND NOT ${clusterSeedHasAnyOwnerSql(sql, 'cgn', 'seed_pin_id')};
  `;

  return { prunedSeedIds: cleanIds };
}
