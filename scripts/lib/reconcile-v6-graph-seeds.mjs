/**
 * scripts/lib/reconcile-v6-graph-seeds.mjs
 *
 * Wave 4 Authorized Zero-DDL DML Cleanup #3 (`< 260 LOC`):
 *  - Strips legacy `'seed:'` prefixes cleanly (zero PK/UNIQUE/FK conflict errors) across
 *    `campaign_pin_graph_seeds`, `cluster_seeds` (+ `cluster_arbitrage_metrics`),
 *    `candidate_graph_nodes`, and `campaign_tracked_pins.source_ref`.
 *  - Backfills missing active `campaign_pin_graph_seeds` registrations from active
 *    campaign tracked pins, active campaign SERP pins, and non-discarded campaign newborn pins.
 *  - Runs strictly inside an active `runInTx` transaction with pre/post counts logged.
 */

function extractCount(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const n = Number(rows[0]?.cnt ?? rows.length);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function buildMissingCampaignGraphSeedsCteSql(tx) {
  return tx`
    WITH cgn_agg AS (
      SELECT REGEXP_REPLACE(seed_pin_id, '^seed:', '') AS clean_seed_id, MAX(extracted_at) AS max_ext
      FROM candidate_graph_nodes
      GROUP BY 1
    ),
    raw_candidates AS (
      SELECT DISTINCT
        ctp.folder_id,
        ctp.workspace_id,
        ctp.pin_id AS seed_pin_id,
        CASE WHEN ctp.source_type = 'newborn' THEN 'newborn' WHEN ctp.source_type = 'search' THEN 'search' ELSE 'trigger' END AS source_type,
        COALESCE(cs.last_crawled_at, ca.max_ext) AS last_crawled_at
      FROM campaign_tracked_pins ctp
      LEFT JOIN cluster_seeds cs ON cs.pin_id = ctp.pin_id
      LEFT JOIN cgn_agg ca ON ca.clean_seed_id = ctp.pin_id
      WHERE ctp.is_active = TRUE
        AND (cs.pin_id IS NOT NULL OR ca.clean_seed_id IS NOT NULL)
      UNION
      SELECT DISTINCT
        ctp.folder_id,
        ctp.workspace_id,
        REGEXP_REPLACE(BTRIM(ctp.source_ref), '^seed:', '') AS seed_pin_id,
        'trigger' AS source_type,
        COALESCE(cs.last_crawled_at, ca.max_ext) AS last_crawled_at
      FROM campaign_tracked_pins ctp
      LEFT JOIN cluster_seeds cs ON cs.pin_id = REGEXP_REPLACE(BTRIM(ctp.source_ref), '^seed:', '')
      LEFT JOIN cgn_agg ca ON ca.clean_seed_id = REGEXP_REPLACE(BTRIM(ctp.source_ref), '^seed:', '')
      WHERE ctp.is_active = TRUE
        AND ctp.source_type = 'related'
        AND REGEXP_REPLACE(BTRIM(COALESCE(ctp.source_ref, '')), '^seed:', '') ~ '^[0-9]{10,30}$'
      UNION
      SELECT DISTINCT
        kfi.folder_id,
        kfi.workspace_id,
        ksp.pin_id AS seed_pin_id,
        'search' AS source_type,
        COALESCE(cs.last_crawled_at, ca.max_ext) AS last_crawled_at
      FROM keyword_folder_items kfi
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = kfi.workspace_id
       AND ksp.keyword_id = kfi.keyword_id
      LEFT JOIN cluster_seeds cs ON cs.pin_id = ksp.pin_id
      JOIN cgn_agg ca ON ca.clean_seed_id = ksp.pin_id
      WHERE kfi.is_active = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = kfi.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION
      SELECT DISTINCT
        wnp.folder_id,
        wnp.workspace_id,
        wnp.pin_id AS seed_pin_id,
        'newborn' AS source_type,
        COALESCE(cs.last_crawled_at, ca.max_ext) AS last_crawled_at
      FROM workspace_newborn_pins wnp
      LEFT JOIN cluster_seeds cs ON cs.pin_id = wnp.pin_id
      JOIN cgn_agg ca ON ca.clean_seed_id = wnp.pin_id
      WHERE wnp.folder_id IS NOT NULL
        AND wnp.stage <> 'discarded'
    ),
    deduped AS (
      SELECT DISTINCT ON (rc.folder_id, rc.seed_pin_id)
        rc.folder_id,
        rc.workspace_id,
        rc.seed_pin_id,
        rc.source_type,
        CASE WHEN rc.last_crawled_at IS NOT NULL THEN 'crawled' ELSE 'queued' END AS status,
        rc.last_crawled_at
      FROM raw_candidates rc
      JOIN keyword_folders kf ON kf.id = rc.folder_id AND kf.workspace_id = rc.workspace_id
      JOIN universal_master_pins ump ON ump.pin_id = rc.seed_pin_id
      LEFT JOIN campaign_pin_graph_seeds existing
        ON existing.folder_id = rc.folder_id
       AND existing.seed_pin_id IN (rc.seed_pin_id, 'seed:' || rc.seed_pin_id)
      WHERE existing.seed_pin_id IS NULL
         OR (existing.status <> 'crawled' AND rc.last_crawled_at IS NOT NULL)
      ORDER BY rc.folder_id ASC, rc.seed_pin_id ASC, (rc.last_crawled_at IS NOT NULL) DESC
    )
  `;
}

async function countLegacySeedPrefixesTx(tx) {
  const [cpgsPfx, csPfx, cgnPfx, ctpRefPfx] = await Promise.all([
    tx`SELECT COUNT(*)::int AS cnt FROM campaign_pin_graph_seeds WHERE seed_pin_id LIKE 'seed:%';`,
    tx`SELECT COUNT(*)::int AS cnt FROM cluster_seeds WHERE pin_id LIKE 'seed:%';`,
    tx`SELECT COUNT(*)::int AS cnt FROM candidate_graph_nodes WHERE seed_pin_id LIKE 'seed:%';`,
    tx`SELECT COUNT(*)::int AS cnt FROM campaign_tracked_pins WHERE source_type = 'related' AND source_ref LIKE 'seed:%';`
  ]);
  return {
    campaign_pin_graph_seeds: extractCount(cpgsPfx),
    cluster_seeds: extractCount(csPfx),
    candidate_graph_nodes: extractCount(cgnPfx),
    campaign_tracked_pins_ref: extractCount(ctpRefPfx)
  };
}

/**
 * Cleanup 3: Strips legacy `'seed:'` prefixes cleanly without duplicate conflict or FK errors,
 * then backfills missing active `campaign_pin_graph_seeds` registrations.
 */
export async function reconcileCampaignGraphSeedsAndPrefixesTx(tx, { dryRun = false } = {}) {
  const prePrefixes = await countLegacySeedPrefixesTx(tx);
  const prePrefixTotal = Object.values(prePrefixes).reduce((a, b) => a + b, 0);
  const preMissingRows = await tx`
    ${buildMissingCampaignGraphSeedsCteSql(tx)}
    SELECT COUNT(*)::int AS cnt FROM deduped;
  `;
  const preMissingCount = extractCount(preMissingRows);

  if (dryRun) {
    return {
      pre_legacy_prefix_count: prePrefixTotal,
      post_legacy_prefix_count: prePrefixTotal,
      pre_missing_seeds_count: preMissingCount,
      post_missing_seeds_count: preMissingCount,
      prefixes_stripped: 0,
      seeds_backfilled: 0,
      breakdown: prePrefixes
    };
  }

  let prefixesStripped = 0;

  if (prePrefixes.campaign_pin_graph_seeds > 0) {
    await tx`
      INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, updated_at)
      SELECT DISTINCT REGEXP_REPLACE(seed_pin_id, '^seed:', ''), 'related', NOW(), NOW()
      FROM campaign_pin_graph_seeds
      WHERE seed_pin_id LIKE 'seed:%'
        AND REGEXP_REPLACE(seed_pin_id, '^seed:', '') ~ '^[0-9]{10,30}$'
      ORDER BY 1 ASC
      ON CONFLICT (pin_id) DO NOTHING;
    `;
    await tx`
      INSERT INTO campaign_pin_graph_seeds (folder_id, workspace_id, seed_pin_id, source_type, status, last_crawled_at, created_at)
      SELECT cpgs.folder_id, cpgs.workspace_id, REGEXP_REPLACE(cpgs.seed_pin_id, '^seed:', ''), cpgs.source_type, cpgs.status, cpgs.last_crawled_at, cpgs.created_at
      FROM campaign_pin_graph_seeds cpgs
      JOIN universal_master_pins ump ON ump.pin_id = REGEXP_REPLACE(cpgs.seed_pin_id, '^seed:', '')
      WHERE cpgs.seed_pin_id LIKE 'seed:%'
      ORDER BY cpgs.folder_id ASC, cpgs.seed_pin_id ASC
      ON CONFLICT (folder_id, seed_pin_id) DO UPDATE SET
        status = CASE WHEN campaign_pin_graph_seeds.status = 'crawled' OR EXCLUDED.status = 'crawled' THEN 'crawled' ELSE campaign_pin_graph_seeds.status END,
        last_crawled_at = COALESCE(GREATEST(campaign_pin_graph_seeds.last_crawled_at, EXCLUDED.last_crawled_at), campaign_pin_graph_seeds.last_crawled_at, EXCLUDED.last_crawled_at),
        created_at = LEAST(campaign_pin_graph_seeds.created_at, EXCLUDED.created_at);
    `;
    const delCpgs = await tx`
      WITH deleted AS (DELETE FROM campaign_pin_graph_seeds WHERE seed_pin_id LIKE 'seed:%' RETURNING 1)
      SELECT COUNT(*)::int AS cnt FROM deleted;
    `;
    prefixesStripped += extractCount(delCpgs);
  }

  if (prePrefixes.cluster_seeds > 0) {
    await tx`
      INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity, last_crawled_at, created_at)
      SELECT REGEXP_REPLACE(pin_id, '^seed:', ''), label, is_competitor, velocity, last_crawled_at, created_at
      FROM cluster_seeds
      WHERE pin_id LIKE 'seed:%'
      ORDER BY pin_id ASC
      ON CONFLICT (pin_id) DO UPDATE SET
        last_crawled_at = COALESCE(GREATEST(cluster_seeds.last_crawled_at, EXCLUDED.last_crawled_at), cluster_seeds.last_crawled_at, EXCLUDED.last_crawled_at),
        created_at = LEAST(cluster_seeds.created_at, EXCLUDED.created_at);
    `;
    await tx`
      UPDATE cluster_arbitrage_metrics
      SET seed_pin_id = REGEXP_REPLACE(seed_pin_id, '^seed:', '')
      WHERE seed_pin_id LIKE 'seed:%';
    `;
    const delCs = await tx`
      WITH deleted AS (DELETE FROM cluster_seeds WHERE pin_id LIKE 'seed:%' RETURNING 1)
      SELECT COUNT(*)::int AS cnt FROM deleted;
    `;
    prefixesStripped += extractCount(delCs);
  }

  if (prePrefixes.candidate_graph_nodes > 0) {
    const dedupCgn = await tx`
      WITH deleted AS (
        DELETE FROM candidate_graph_nodes cgn
        WHERE cgn.seed_pin_id LIKE 'seed:%'
          AND EXISTS (
            SELECT 1 FROM candidate_graph_nodes clean
            WHERE clean.seed_pin_id = REGEXP_REPLACE(cgn.seed_pin_id, '^seed:', '')
              AND clean.candidate_pin_id = cgn.candidate_pin_id
          )
        RETURNING 1
      )
      SELECT COUNT(*)::int AS cnt FROM deleted;
    `;
    const updCgn = await tx`
      WITH updated AS (
        UPDATE candidate_graph_nodes
        SET seed_pin_id = REGEXP_REPLACE(seed_pin_id, '^seed:', '')
        WHERE seed_pin_id LIKE 'seed:%'
        RETURNING 1
      )
      SELECT COUNT(*)::int AS cnt FROM updated;
    `;
    prefixesStripped += extractCount(dedupCgn) + extractCount(updCgn);
  }

  if (prePrefixes.campaign_tracked_pins_ref > 0) {
    const updRef = await tx`
      WITH updated AS (
        UPDATE campaign_tracked_pins
        SET source_ref = REGEXP_REPLACE(source_ref, '^seed:', '')
        WHERE source_type = 'related' AND source_ref LIKE 'seed:%'
        RETURNING 1
      )
      SELECT COUNT(*)::int AS cnt FROM updated;
    `;
    prefixesStripped += extractCount(updRef);
  }

  const backfillRes = await tx`
    ${buildMissingCampaignGraphSeedsCteSql(tx)},
    upserted AS (
      INSERT INTO campaign_pin_graph_seeds (folder_id, workspace_id, seed_pin_id, source_type, status, last_crawled_at, created_at)
      SELECT folder_id, workspace_id, seed_pin_id, source_type, status, last_crawled_at, NOW()
      FROM deduped
      ORDER BY folder_id ASC, seed_pin_id ASC
      ON CONFLICT (folder_id, seed_pin_id) DO UPDATE SET
        status = CASE WHEN EXCLUDED.status = 'crawled' THEN 'crawled' ELSE campaign_pin_graph_seeds.status END,
        last_crawled_at = COALESCE(campaign_pin_graph_seeds.last_crawled_at, EXCLUDED.last_crawled_at)
      WHERE campaign_pin_graph_seeds.status <> 'crawled' AND EXCLUDED.status = 'crawled'
      RETURNING 1
    )
    SELECT COUNT(*)::int AS cnt FROM upserted;
  `;
  const seedsBackfilled = extractCount(backfillRes);

  const postPrefixes = await countLegacySeedPrefixesTx(tx);
  const postPrefixTotal = Object.values(postPrefixes).reduce((a, b) => a + b, 0);
  const postMissingRows = await tx`
    ${buildMissingCampaignGraphSeedsCteSql(tx)}
    SELECT COUNT(*)::int AS cnt FROM deduped;
  `;
  return {
    pre_legacy_prefix_count: prePrefixTotal,
    post_legacy_prefix_count: postPrefixTotal,
    pre_missing_seeds_count: preMissingCount,
    post_missing_seeds_count: extractCount(postMissingRows),
    prefixes_stripped: prefixesStripped,
    seeds_backfilled: seedsBackfilled,
    breakdown: postPrefixes
  };
}
