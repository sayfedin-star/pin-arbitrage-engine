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

  for (const chunk of chunks) {
    const titleMergeSql = buildTitleQualityConflictSql(sql);
    const titleCheckSql = buildTitleQualityConflictSql(sql);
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
          CASE
            WHEN COALESCE(x.repins, 0) > 0 AND COALESCE(x.saves, 0) > 0
              THEN ROUND((x.repins::numeric / x.saves::numeric) * 100, 2)
            ELSE COALESCE(x.save_rate, 0)
          END,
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
          creator_name = COALESCE(NULLIF(EXCLUDED.creator_name, ''), candidate_graph_nodes.creator_name)
        WHERE
          (${titleCheckSql}) IS DISTINCT FROM candidate_graph_nodes.title
          OR COALESCE(NULLIF(NULLIF(EXCLUDED.dominant_color, ''), '#888888'), candidate_graph_nodes.dominant_color) IS DISTINCT FROM candidate_graph_nodes.dominant_color
          OR COALESCE(EXCLUDED.aspect_ratio, candidate_graph_nodes.aspect_ratio) IS DISTINCT FROM candidate_graph_nodes.aspect_ratio
          OR (CASE WHEN candidate_graph_nodes.saves IS NULL AND EXCLUDED.saves IS NULL THEN NULL ELSE GREATEST(COALESCE(candidate_graph_nodes.saves, 0), COALESCE(EXCLUDED.saves, 0)) END) IS DISTINCT FROM candidate_graph_nodes.saves
          OR (CASE WHEN candidate_graph_nodes.repins IS NULL AND EXCLUDED.repins IS NULL THEN NULL ELSE GREATEST(COALESCE(candidate_graph_nodes.repins, 0), COALESCE(EXCLUDED.repins, 0)) END) IS DISTINCT FROM candidate_graph_nodes.repins
          OR (CASE
            WHEN GREATEST(COALESCE(candidate_graph_nodes.repins, 0), COALESCE(EXCLUDED.repins, 0)) > 0
              AND GREATEST(COALESCE(candidate_graph_nodes.saves, 0), COALESCE(EXCLUDED.saves, 0)) > 0
              THEN ROUND((GREATEST(COALESCE(candidate_graph_nodes.repins, 0), COALESCE(EXCLUDED.repins, 0))::numeric / GREATEST(COALESCE(candidate_graph_nodes.saves, 0), COALESCE(EXCLUDED.saves, 0))::numeric) * 100, 2)
            ELSE COALESCE(EXCLUDED.save_rate, candidate_graph_nodes.save_rate)
          END) IS DISTINCT FROM candidate_graph_nodes.save_rate
          OR COALESCE(NULLIF(EXCLUDED.domain, ''), candidate_graph_nodes.domain) IS DISTINCT FROM candidate_graph_nodes.domain
          OR COALESCE(NULLIF(EXCLUDED.destination_url, ''), candidate_graph_nodes.destination_url) IS DISTINCT FROM candidate_graph_nodes.destination_url
          OR (COALESCE(candidate_graph_nodes.is_product, FALSE) OR COALESCE(EXCLUDED.is_product, FALSE)) IS DISTINCT FROM candidate_graph_nodes.is_product
          OR (CASE WHEN NULLIF(BTRIM(COALESCE(EXCLUDED.ocr_text, '')), '') IS NOT NULL THEN EXCLUDED.ocr_text WHEN LOWER(BTRIM(COALESCE(candidate_graph_nodes.ocr_text, ''))) ~ ${AI_VISION_SQL_RE} THEN '' ELSE candidate_graph_nodes.ocr_text END) IS DISTINCT FROM candidate_graph_nodes.ocr_text
          OR COALESCE(EXCLUDED.pin_created_at, candidate_graph_nodes.pin_created_at) IS DISTINCT FROM candidate_graph_nodes.pin_created_at
          OR COALESCE(EXCLUDED.age_days, candidate_graph_nodes.age_days) IS DISTINCT FROM candidate_graph_nodes.age_days
          OR COALESCE(EXCLUDED.daily_velocity, candidate_graph_nodes.daily_velocity, 0) IS DISTINCT FROM candidate_graph_nodes.daily_velocity
          OR COALESCE(NULLIF(EXCLUDED.provenance_engine, ''), candidate_graph_nodes.provenance_engine) IS DISTINCT FROM candidate_graph_nodes.provenance_engine
          OR EXCLUDED.individual_prod_score IS DISTINCT FROM candidate_graph_nodes.individual_prod_score
          OR EXCLUDED.recgpt_transition_score IS DISTINCT FROM candidate_graph_nodes.recgpt_transition_score
          OR COALESCE(NULLIF(EXCLUDED.sequence_role, ''), candidate_graph_nodes.sequence_role) IS DISTINCT FROM candidate_graph_nodes.sequence_role
          OR COALESCE(NULLIF(EXCLUDED.image_url, ''), candidate_graph_nodes.image_url) IS DISTINCT FROM candidate_graph_nodes.image_url
          OR (COALESCE(candidate_graph_nodes.is_video, FALSE) OR COALESCE(EXCLUDED.is_video, FALSE)) IS DISTINCT FROM candidate_graph_nodes.is_video
          OR COALESCE(NULLIF(EXCLUDED.creator_username, ''), candidate_graph_nodes.creator_username) IS DISTINCT FROM candidate_graph_nodes.creator_username
          OR COALESCE(NULLIF(EXCLUDED.creator_name, ''), candidate_graph_nodes.creator_name) IS DISTINCT FROM candidate_graph_nodes.creator_name;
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
          NULLIF(TRIM(COALESCE(x.pin_created_at, '')), '')::timestamptz,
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
            age_days numeric,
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
          creator_name = COALESCE(NULLIF(EXCLUDED.creator_name, ''), candidate_graph_nodes.creator_name)
        WHERE
          (${titleCheckSql}) IS DISTINCT FROM candidate_graph_nodes.title
          OR COALESCE(NULLIF(EXCLUDED.image_url, ''), candidate_graph_nodes.image_url) IS DISTINCT FROM candidate_graph_nodes.image_url
          OR COALESCE(NULLIF(NULLIF(EXCLUDED.dominant_color, ''), '#888888'), candidate_graph_nodes.dominant_color) IS DISTINCT FROM candidate_graph_nodes.dominant_color
          OR (CASE WHEN candidate_graph_nodes.saves IS NULL AND EXCLUDED.saves IS NULL THEN NULL ELSE GREATEST(COALESCE(candidate_graph_nodes.saves, 0), COALESCE(EXCLUDED.saves, 0)) END) IS DISTINCT FROM candidate_graph_nodes.saves
          OR (CASE WHEN candidate_graph_nodes.repins IS NULL AND EXCLUDED.repins IS NULL THEN NULL ELSE GREATEST(COALESCE(candidate_graph_nodes.repins, 0), COALESCE(EXCLUDED.repins, 0)) END) IS DISTINCT FROM candidate_graph_nodes.repins
          OR (CASE
            WHEN GREATEST(COALESCE(candidate_graph_nodes.repins, 0), COALESCE(EXCLUDED.repins, 0)) > 0
              AND GREATEST(COALESCE(candidate_graph_nodes.saves, 0), COALESCE(EXCLUDED.saves, 0)) > 0
              THEN ROUND((GREATEST(COALESCE(candidate_graph_nodes.repins, 0), COALESCE(EXCLUDED.repins, 0))::numeric / GREATEST(COALESCE(candidate_graph_nodes.saves, 0), COALESCE(EXCLUDED.saves, 0))::numeric) * 100, 2)
            ELSE COALESCE(EXCLUDED.save_rate, candidate_graph_nodes.save_rate)
          END) IS DISTINCT FROM candidate_graph_nodes.save_rate
          OR COALESCE(NULLIF(EXCLUDED.domain, ''), candidate_graph_nodes.domain) IS DISTINCT FROM candidate_graph_nodes.domain
          OR COALESCE(NULLIF(EXCLUDED.destination_url, ''), candidate_graph_nodes.destination_url) IS DISTINCT FROM candidate_graph_nodes.destination_url
          OR (COALESCE(candidate_graph_nodes.is_product, FALSE) OR COALESCE(EXCLUDED.is_product, FALSE)) IS DISTINCT FROM candidate_graph_nodes.is_product
          OR COALESCE(EXCLUDED.pin_created_at, candidate_graph_nodes.pin_created_at) IS DISTINCT FROM candidate_graph_nodes.pin_created_at
          OR COALESCE(EXCLUDED.age_days, candidate_graph_nodes.age_days) IS DISTINCT FROM candidate_graph_nodes.age_days
          OR COALESCE(NULLIF(EXCLUDED.provenance_engine, ''), candidate_graph_nodes.provenance_engine) IS DISTINCT FROM candidate_graph_nodes.provenance_engine
          OR COALESCE(NULLIF(EXCLUDED.creator_username, ''), candidate_graph_nodes.creator_username) IS DISTINCT FROM candidate_graph_nodes.creator_username
          OR COALESCE(NULLIF(EXCLUDED.creator_name, ''), candidate_graph_nodes.creator_name) IS DISTINCT FROM candidate_graph_nodes.creator_name;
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
      AND NOT ${clusterSeedHasAnyOwnerSql(sql, 'cgn', 'seed_pin_id')};
  `;

  return { prunedSeedIds: cleanIds };
}
