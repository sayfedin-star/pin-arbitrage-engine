/**
 * scripts/lib/reconcile-v6-cleanup.mjs
 *
 * Extracted AI-Vision caption purge & redundant SEO description cleanup helpers
 * for `scripts/lib/reconcile-v6-hydration.mjs` (`< 120 LOC`, 0 SCCs).
 */

import { jsonbParam } from '../../src/db/client.mjs';
import {
  extractAuthenticPinTitle,
  isAiVisionCaptionTitle,
  isRedundantOrTruncatedSeoDescription
} from '../../src/domain/pin-title-engine.mjs';

export const PLACEHOLDER_PIN_TITLE_RE = /^Pin\s+#?\d+$/i;
export const PLACEHOLDER_PIN_TITLE_SQL_RE = '^Pin[[:space:]]+#?[0-9]+$';
export const AI_VISION_SQL_PREFILTER_RE =
  '(\\m(is|are)[[:space:]]+(shown|pictured|displayed|seen|arranged|placed)\\M|^(this[[:space:]]+is[[:space:]]+)?(an?[[:space:]]+)?(close[- ]?up[[:space:]]+|overhead[[:space:]]+|top[- ]?down[[:space:]]+)?(image|photo|picture|photograph|collage|screenshot|graphic|illustration|drawing|painting|poster|flyer|infographic|banner|sign|card|quote|meme|diagram|chart)[[:space:]]+(of|with|showing|featuring|depicting|containing|that[[:space:]]+says)\\M|^(may[[:space:]]+be|might[[:space:]]+be)[[:space:]]+(an?[[:space:]]+)?image\\M|^image[[:space:]]+may[[:space:]]+contain\\M|^(someone|a[[:space:]]+person|a[[:space:]]+woman|a[[:space:]]+man|a[[:space:]]+girl|a[[:space:]]+boy|a[[:space:]]+child|a[[:space:]]+hand|hands|people)[[:space:]]+(is[[:space:]]+|are[[:space:]]+)?(holding|wearing|standing|sitting|making|pouring|cooking|baking|cutting|eating|drinking|showing|pointing|looking)\\M|^someone[[:space:]]+is\\M|^there[[:space:]]+(is|are)[[:space:]]+(a|an|some|two|three|four|five|several|many)\\M|^(an?[[:space:]]+)?(close[- ]?up|view|shot)[[:space:]]+of\\M|text[[:space:]]+that[[:space:]]+says|words[[:space:]]+that[[:space:]]+say|text[[:space:]]+reading|^(an?[[:space:]]+)?(white|black|pink|blue|green|red|yellow|brown|beige|wooden|marble)[[:space:]]+(background|plate|bowl|cup|glass|mug|jar|table|surface|counter|board)[[:space:]]+with\\M)';

export async function purgeAiVisionCaptionsTx(tx, hydratedById = new Map(), { dryRun = false } = {}) {
  const [cgnRows, umpRows] = await Promise.all([
    tx`SELECT id, candidate_pin_id, title, ocr_text, destination_url FROM candidate_graph_nodes WHERE COALESCE(title, '') ~* ${AI_VISION_SQL_PREFILTER_RE} OR COALESCE(ocr_text, '') ~* ${AI_VISION_SQL_PREFILTER_RE} ORDER BY id ASC;`,
    tx`SELECT pin_id, title, description, destination_url FROM universal_master_pins WHERE COALESCE(title, '') ~* ${AI_VISION_SQL_PREFILTER_RE} ORDER BY pin_id ASC;`
  ]);
  const cgnUpdates = [];
  for (const r of (Array.isArray(cgnRows) ? cgnRows : [])) {
    const titleIsAi = isAiVisionCaptionTitle(r.title);
    const ocrIsAi = isAiVisionCaptionTitle(r.ocr_text);
    if (!titleIsAi && !ocrIsAi) continue;
    const hyd = hydratedById.get(String(r.candidate_pin_id)) || null;
    const derived = titleIsAi
      ? extractAuthenticPinTitle({ pin_id: r.candidate_pin_id, title: hyd?.title || '', description: hyd?.description || '', destination_url: hyd?.destination_url || r.destination_url || '' }, { allowSlugFallback: true, allowTagFallback: false, decodeEntities: true }).title || null
      : r.title;
    cgnUpdates.push({ id: Number(r.id), next_title: derived, clear_ocr: ocrIsAi });
  }
  const umpUpdates = [];
  for (const r of (Array.isArray(umpRows) ? umpRows : [])) {
    if (!isAiVisionCaptionTitle(r.title)) continue;
    const hyd = hydratedById.get(String(r.pin_id)) || null;
    const derived = extractAuthenticPinTitle({ pin_id: r.pin_id, title: hyd?.title || '', description: hyd?.description || r.description || '', destination_url: hyd?.destination_url || r.destination_url || '' }, { allowSlugFallback: true, allowTagFallback: false, decodeEntities: true }).title || '';
    umpUpdates.push({ pin_id: String(r.pin_id), next_title: derived });
  }
  if (dryRun) return { cgn_ai_vision_purged: 0, ump_ai_vision_purged: 0, candidates: { cgn_ai_vision: cgnUpdates.length, ump_ai_vision: umpUpdates.length } };

  let cgnCount = 0;
  for (let i = 0; i < cgnUpdates.length; i += 250) {
    const res = await tx`
      WITH updated AS (
        UPDATE candidate_graph_nodes cgn
        SET title = x.next_title, ocr_text = CASE WHEN x.clear_ocr THEN NULL ELSE cgn.ocr_text END
        FROM jsonb_to_recordset(${jsonbParam(tx, cgnUpdates.slice(i, i + 250))}) AS x(id bigint, next_title text, clear_ocr boolean)
        WHERE cgn.id = x.id AND (cgn.title IS DISTINCT FROM x.next_title OR (x.clear_ocr AND cgn.ocr_text IS NOT NULL))
        RETURNING 1
      ) SELECT COUNT(*)::int AS cnt FROM updated;
    `;
    cgnCount += Number(res?.[0]?.cnt || 0);
  }
  let umpCount = 0;
  for (let i = 0; i < umpUpdates.length; i += 250) {
    const res = await tx`
      WITH updated AS (
        UPDATE universal_master_pins ump SET title = x.next_title, updated_at = NOW()
        FROM jsonb_to_recordset(${jsonbParam(tx, umpUpdates.slice(i, i + 250))}) AS x(pin_id text, next_title text)
        WHERE ump.pin_id = x.pin_id AND ump.title IS DISTINCT FROM x.next_title
        RETURNING 1
      ) SELECT COUNT(*)::int AS cnt FROM updated;
    `;
    umpCount += Number(res?.[0]?.cnt || 0);
  }
  return { cgn_ai_vision_purged: cgnCount, ump_ai_vision_purged: umpCount };
}

export async function cleanRedundantSeoDescriptionsTx(tx, { dryRun = false } = {}) {
  const [umpRows, wnpRows] = await Promise.all([
    tx`SELECT pin_id, COALESCE(description, '') AS description, metadata->>'seo_description' AS seo_description FROM universal_master_pins WHERE metadata IS NOT NULL AND jsonb_typeof(metadata) = 'object' AND metadata ? 'seo_description' ORDER BY pin_id ASC;`,
    tx`SELECT wnp.workspace_id, wnp.pin_id, COALESCE(NULLIF(BTRIM(ump.description), ''), COALESCE(wnp.metadata->>'description', '')) AS description, wnp.metadata->>'seo_description' AS seo_description FROM workspace_newborn_pins wnp LEFT JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id WHERE wnp.metadata IS NOT NULL AND jsonb_typeof(wnp.metadata) = 'object' AND wnp.metadata ? 'seo_description' ORDER BY wnp.workspace_id ASC, wnp.pin_id ASC;`
  ]);
  const umpIds = (Array.isArray(umpRows) ? umpRows : []).filter((r) => isRedundantOrTruncatedSeoDescription(r.seo_description, r.description)).map((r) => String(r.pin_id));
  const wnpPairs = (Array.isArray(wnpRows) ? wnpRows : [])
    .filter((r) => isRedundantOrTruncatedSeoDescription(r.seo_description, r.description))
    .map((r) => ({ workspace_id: Number(r.workspace_id), pin_id: String(r.pin_id || '').trim() }))
    .filter((r) => Number.isInteger(r.workspace_id) && r.workspace_id > 0 && r.pin_id.length > 0);
  if (dryRun) return { ump_seo_cleaned: 0, wnp_seo_cleaned: 0, candidates: { ump_seo_redundant: umpIds.length, wnp_seo_redundant: wnpPairs.length } };

  let umpCleaned = 0;
  for (let i = 0; i < umpIds.length; i += 500) {
    const res = await tx`WITH updated AS (UPDATE universal_master_pins SET metadata = metadata - 'seo_description', updated_at = NOW() WHERE pin_id = ANY(${umpIds.slice(i, i + 500)}::text[]) AND metadata ? 'seo_description' RETURNING 1) SELECT COUNT(*)::int AS cnt FROM updated;`;
    umpCleaned += Number(res?.[0]?.cnt || 0);
  }
  let wnpCleaned = 0;
  for (let i = 0; i < wnpPairs.length; i += 500) {
    const res = await tx`WITH updated AS (UPDATE workspace_newborn_pins wnp SET metadata = wnp.metadata - 'seo_description', updated_at = NOW() FROM jsonb_to_recordset(${jsonbParam(tx, wnpPairs.slice(i, i + 500))}) AS x(workspace_id integer, pin_id text) WHERE wnp.workspace_id = x.workspace_id AND wnp.pin_id = x.pin_id AND wnp.metadata ? 'seo_description' RETURNING 1) SELECT COUNT(*)::int AS cnt FROM updated;`;
    wnpCleaned += Number(res?.[0]?.cnt || 0);
  }
  return { ump_seo_cleaned: umpCleaned, wnp_seo_cleaned: wnpCleaned };
}
