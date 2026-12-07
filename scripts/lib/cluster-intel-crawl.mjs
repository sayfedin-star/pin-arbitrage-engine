/**
 * scripts/lib/cluster-intel-crawl.mjs
 *
 * Paginated `RelatedModulesResource/get` seed crawler, macro arbitrage metrics writer,
 * and canonical `keyword_expansions` (`source_type = 'pin_graph_capsule'`) persistence.
 */

import { parseStrictPositiveInt as parsePositiveWorkspaceId } from '../../src/lib/validators.mjs';
import { jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import {
  sleep,
  randomJitterMs
} from '../../src/core/pinterest/index.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { buildZoneARelatedModulesHeaders } from '../../src/modules/newborn/cookie-router.mjs';
import { resolveNewbornRawCookie } from '../../src/modules/newborn/settings.mjs';
import { upsertCandidateGraphEdges } from '../../src/modules/related-pins/graph-writer.mjs';
import { upsertKeywordExpansionsBatch } from '../../src/modules/keywords/expansion-engine.mjs';
import { fetchWithRetry, createZoneASeedAuthState } from './cluster-intel-http.mjs';
import {
  computeColorCentroids,
  computeHighSaveTokens
} from './cluster-intel-scoring.mjs';
import {
  parsePinCandidate,
  extractPinsFromEntity,
  captureGuidedSearchCapsules
} from './cluster-intel-parser.mjs';
import { enrichCandidatesWithPinMetrics } from './cluster-intel-enrichment.mjs';
import {
  resolveSeedCrawlMaxPages,
  pruneClusterArbitrageMetrics
} from './cluster-intel-campaign.mjs';
import { redactFolder } from '../../src/lib/ci-redaction.mjs';

async function persistPinGraphCapsulesToExpansions(sql, sqlWithRetry, { seed, pinId, seedWorkspaceId, capsules }) {
  if (!Array.isArray(capsules) || capsules.length === 0) return 0;

  const validSeedWid = parsePositiveWorkspaceId(seedWorkspaceId);
  const cleanSeedTerm = String(seed?.label || seed?.title || '')
    .replace(/^Campaign:\s*/i, '')
    .trim() || `pin:${pinId}`;

  // Ensure seed pin exists in universal_master_pins for FK safety on keyword_expansions.seed_pin_id
  if (/^\d{10,30}$/.test(pinId)) {
    await sqlWithRetry(() => sql`
      INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, last_scraped_at)
      VALUES (${pinId}, 'related', NOW(), NOW())
      ON CONFLICT (pin_id) DO NOTHING;
    `);
  }

  const targetScopes = [];
  const seenScope = new Set();
  const links = Array.isArray(seed?.campaign_links) ? seed.campaign_links : [];
  for (const link of links) {
    const wid = parsePositiveWorkspaceId(link?.workspace_id) ?? validSeedWid;
    if (wid === null) continue;
    const fid = Number.isInteger(Number(link?.folder_id)) && Number(link.folder_id) > 0 ? Number(link.folder_id) : null;
    const key = `${wid}:${fid ?? 'null'}`;
    if (!seenScope.has(key)) {
      seenScope.add(key);
      targetScopes.push({ workspaceId: wid, folderId: fid });
    }
  }
  if (targetScopes.length === 0 && validSeedWid !== null) {
    const fallbackFid = Number.isInteger(Number(seed?.folder_id)) && Number(seed.folder_id) > 0 ? Number(seed.folder_id) : null;
    targetScopes.push({ workspaceId: validSeedWid, folderId: fallbackFid });
  }
  if (targetScopes.length === 0) return 0;

  const expansionItems = capsules
    .sort((a, b) => String(a.normalized_query).localeCompare(String(b.normalized_query)))
    .map((cap, idx) => ({
      seed_term: cleanSeedTerm,
      expanded_term: String(cap.normalized_query || cap.query_term || '').trim().toLowerCase(),
      display_label: String(cap.query_term || cap.normalized_query || '').trim(),
      source_type: 'pin_graph_capsule',
      seed_pin_id: pinId,
      idea_url: cap.search_url || null,
      image_url: cap.image_url || null,
      expansion_score: Math.max(1, capsules.length - idx),
      metadata: {
        node_id: cap.node_id || null,
        search_url: cap.search_url || null
      }
    }));

  let totalUpserted = 0;
  for (const scope of targetScopes) {
    const res = await sqlWithRetry(() => upsertKeywordExpansionsBatch(sql, expansionItems, {
      workspaceId: scope.workspaceId,
      folderId: scope.folderId,
      seedPinId: pinId,
      seedTerm: cleanSeedTerm,
      sourceType: 'pin_graph_capsule',
      hopDepth: 1,
      country: 'US'
    }));
    totalUpserted += Number(res?.upserted_count || 0);
  }
  return totalUpserted;
}

/**
 * Crawl seed pin candidates graph across up to configured paginated bookmarks.
 */
export async function crawlSeed(sql, seed, {
  signal = null,
  dispatcher = null,
  sqlWithRetry,
  noRetrySql,
  authState = null,
  authStateByWorkspace = null,
  fetchImpl = undefined,
  skipDelay = false,
  env = process.env
} = {}) {
  const runWithRetry = typeof sqlWithRetry === 'function' ? sqlWithRetry : (fn) => fn();
  const pinId = String(seed.pin_id);
  console.log('\n======================================================');
  console.log(`[*] Harvesting cluster for Seed Pin: ${pinId} (${redactFolder(seed.label || 'No label', { id: seed.folder_id, env })})`);
  console.log('======================================================');

  const candidatesMap = new Map();
  let authoritativeCandidateCounts = null;
  let utilitySnapshot = null;
  const guidedSearchBubbles = new Set();
  const guidedSearchCapsulesMap = new Map();

  let bookmark = null;
  const maxPages = resolveSeedCrawlMaxPages(seed, process.env.MAX_PAGES);

  const firstLinkWid = Array.isArray(seed?.campaign_links)
    ? seed.campaign_links.map((l) => parsePositiveWorkspaceId(l?.workspace_id)).find((id) => id !== null) ?? null
    : null;
  const seedWorkspaceId = parsePositiveWorkspaceId(seed?.workspace_id) ?? firstLinkWid;
  if (seedWorkspaceId === null) {
    throw new RangeError(`crawlSeed requires a valid positive integer workspace_id for seed ${pinId}; refusing to default to workspace 1.`);
  }
  const resolvedCookieInfo = await resolveNewbornRawCookie(sql, env, { workspaceId: seedWorkspaceId });
  let seedAuthState = authState;
  if (!seedAuthState && authStateByWorkspace instanceof Map) {
    seedAuthState = authStateByWorkspace.get(seedWorkspaceId) || null;
    if (!seedAuthState) {
      seedAuthState = createZoneASeedAuthState({
        sql,
        workspaceId: seedWorkspaceId,
        cookieSource: resolvedCookieInfo?.source || ''
      });
      authStateByWorkspace.set(seedWorkspaceId, seedAuthState);
    }
  } else if (!seedAuthState) {
    seedAuthState = createZoneASeedAuthState({
      sql,
      workspaceId: seedWorkspaceId,
      cookieSource: resolvedCookieInfo?.source || ''
    });
  }
  const { headers: baseHeaders, guestHeaders, usedAuthCookie } = buildZoneARelatedModulesHeaders({
    pinId,
    rawCookie: seedAuthState.degraded ? '' : (resolvedCookieInfo?.rawCookie || '')
  });
  console.log(`[*] RelatedModulesResource Routing (ws=${seedWorkspaceId}): ${usedAuthCookie ? 'Zone-A Authenticated (_auth=1)' : 'Guest Fallback (Zero-Cookie)'}`);

  for (let page = 1; page <= maxPages; page++) {
    if (signal?.aborted) {
      console.log(`[*] Signal aborted before page ${page} for seed ${pinId}. Stopping pagination cleanly.`);
      break;
    }
    if (page > 1 && !skipDelay) {
      await sleep(randomJitterMs(350, 750));
      if (signal?.aborted) break;
    }
    console.log(`[*] [Page ${page}/${maxPages}] Requesting RelatedModulesResource...`);

    const optionsObj = {
      pin_id: pinId,
      additional_fields: ['pin.gen_ai_topics'],
      context_pin_ids: [],
      context_near_dup_image_sigs: [],
      homefeed_source_sig: null,
      page_size: 24,
      search_query: '',
      source: 'deep_linking',
      top_level_source: 'deep_linking',
      top_level_source_depth: 1,
      is_pdp: false,
      client_tracking_params: 'CwABAAAAEDE0ODExNTU0MzQxNjE4ODgLAAcAAAAPdW5rbm93bi91bmtub3duAA'
    };
    if (bookmark) optionsObj.bookmarks = [bookmark];

    const dataParam = JSON.stringify({ options: optionsObj, context: {} });
    const targetUrl = `https://www.pinterest.com/resource/RelatedModulesResource/get/?source_url=${encodeURIComponent(`/pin/${pinId}/`)}&data=${encodeURIComponent(dataParam)}`;

    let responseData;
    try {
      const pageHeaders = seedAuthState.degraded ? guestHeaders : baseHeaders;
      responseData = await fetchWithRetry(targetUrl, pageHeaders, 3, {
        signal,
        authState: seedAuthState,
        ...(typeof fetchImpl === 'function' ? { fetchImpl } : {}),
        ...(dispatcher ? { dispatcher } : {})
      });
    } catch (err) {
      console.error(`[-] Failed to fetch page ${page} for seed ${pinId}: ${redactSecrets(err?.message || String(err))}`);
      break;
    }

    const resourceResponse = responseData?.resource_response || responseData;
    const items = resourceResponse?.data || [];
    const nextBookmark = resourceResponse?.bookmark;
    const bookmarkDisplay = nextBookmark
      ? `${nextBookmark.slice(0, 10)}...${nextBookmark.slice(-10)} (len: ${nextBookmark.length})`
      : 'none';

    console.log(`[+] [Page ${page}] Received ${items.length} raw entities. Next bookmark: ${bookmarkDisplay}`);
    if (items.length === 0) break;

    for (const item of items) {
      if (!authoritativeCandidateCounts && item?.aux_fields?.candidate_counts) {
        try {
          const rawCounts = typeof item.aux_fields.candidate_counts === 'string'
            ? JSON.parse(item.aux_fields.candidate_counts)
            : item.aux_fields.candidate_counts;
          const twoTowerBase = Number(rawCounts.P2P_TWO_TOWER_EMBEDDING_CAND || 0);
          const plpCand = Number(rawCounts.P2P_TWO_TOWER_PLP_CORPUS_CAND || 0);
          const midFunnelFresh = Number(rawCounts.P2P_TWO_TOWER_MID_FUNNEL_FRESH_EMBEDDING_CAND || 0);
          const p2bFresh = Number(rawCounts.P2P_P2B2P_FRESH || 0);
          authoritativeCandidateCounts = {
            navboost_count: Number(rawCounts.P2P_NAVBOOST_CAND || 0),
            recgpt_count: Number(rawCounts.P2P_RECGPT || 0),
            randomwalk_count: Number(rawCounts.P2P_RANDOMWALK_CAND || 0),
            two_tower_count: twoTowerBase + plpCand,
            fresh_candidate_count: p2bFresh > 0 ? p2bFresh : midFunnelFresh
          };
        } catch (err) {
          console.warn('[Telemetry] Error parsing candidate counts:', err.message);
        }
      }
      if (item?.aux_fields?.utility_config?.weights && !utilitySnapshot) {
        utilitySnapshot = item.aux_fields.utility_config.weights;
      }

      captureGuidedSearchCapsules(item, { pinId, guidedSearchBubbles, guidedSearchCapsulesMap });

      const pinsToProcess = extractPinsFromEntity(item);
      for (const pinObj of pinsToProcess) {
        const parsed = parsePinCandidate(pinObj, pinId, item, utilitySnapshot);
        if (parsed && !candidatesMap.has(parsed.candidate_pin_id)) {
          candidatesMap.set(parsed.candidate_pin_id, parsed);
        }
      }
    }

    if (!nextBookmark || nextBookmark === '-end-' || nextBookmark === bookmark) break;
    bookmark = nextBookmark;
  }

  const allCandidates = Array.from(candidatesMap.values());
  const totalCandidates = allCandidates.length;

  if (totalCandidates === 0) {
    console.warn(`[!] Warning: Zero candidates harvested for seed ${pinId}. Preserving existing database metrics and crawl state.`);
    return { totalCandidates: 0, candidates: [] };
  }

  const hasAuthoritativeCounts = Boolean(
    authoritativeCandidateCounts &&
    (authoritativeCandidateCounts.navboost_count > 0 ||
     authoritativeCandidateCounts.recgpt_count > 0 ||
     authoritativeCandidateCounts.two_tower_count > 0)
  );

  if (hasAuthoritativeCounts) {
    if (authoritativeCandidateCounts.recgpt_count === 0) {
      try {
        const prevRecgpt = await sql`
          SELECT recgpt_count
          FROM cluster_arbitrage_metrics
          WHERE seed_pin_id = ${pinId} AND recgpt_count > 0
          ORDER BY analyzed_at DESC
          LIMIT 1;
        `;
        if (prevRecgpt.length > 0 && prevRecgpt[0].recgpt_count > 0) {
          authoritativeCandidateCounts.recgpt_count = Number(prevRecgpt[0].recgpt_count);
        }
      } catch (err) {
        if (isFatalPgSqlError(err)) throw err;
        console.warn(`[cluster-intel-crawl] Previous recgpt_count lookup warning for seed ${pinId}: ${redactSecrets(err?.message || String(err))}`);
      }
    }
  } else {
    const computeCandidateFallbackCounts = () => ({
      navboost_count: allCandidates.filter((c) => c.provenance_engine === 'P2P_NAVBOOST').length,
      recgpt_count: allCandidates.filter((c) => c.provenance_engine === 'P2P_RECGPT').length,
      randomwalk_count: allCandidates.filter((c) => c.provenance_engine === 'P2P_RANDOMWALK').length,
      two_tower_count: allCandidates.filter((c) => c.provenance_engine === 'P2P_TWO_TOWER').length,
      fresh_candidate_count: allCandidates.filter((c) => c.provenance_engine === 'FRESH_COLD_START').length
    });
    try {
      const prevMetrics = await sql`
        SELECT recgpt_count, navboost_count, randomwalk_count, two_tower_count, fresh_candidate_count
        FROM cluster_arbitrage_metrics
        WHERE seed_pin_id = ${pinId} AND (recgpt_count > 0 OR navboost_count > 0)
        ORDER BY analyzed_at DESC
        LIMIT 1;
      `;
      if (prevMetrics.length > 0) {
        authoritativeCandidateCounts = {
          navboost_count: Number(prevMetrics[0].navboost_count || 0),
          recgpt_count: Number(prevMetrics[0].recgpt_count || 0),
          randomwalk_count: Number(prevMetrics[0].randomwalk_count || 0),
          two_tower_count: Number(prevMetrics[0].two_tower_count || 0),
          fresh_candidate_count: Number(prevMetrics[0].fresh_candidate_count || 0)
        };
      } else {
        authoritativeCandidateCounts = computeCandidateFallbackCounts();
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`[cluster-intel-crawl] Previous cluster_arbitrage_metrics lookup warning for seed ${pinId}: ${redactSecrets(err?.message || String(err))}`);
      authoritativeCandidateCounts = computeCandidateFallbackCounts();
    }
  }

  const productCount = allCandidates.filter((c) => c.is_product).length;
  const commercialGapRatio = totalCandidates > 0
    ? Number((((totalCandidates - productCount) / totalCandidates) * 100).toFixed(2))
    : 100.00;
  const centroids = computeColorCentroids(allCandidates);
  const highSaveTokens = computeHighSaveTokens(allCandidates);

  if (allCandidates.length > 0) {
    await upsertCandidateGraphEdges(sql, allCandidates, {
      mode: 'deep',
      chunkSize: 50,
      defaultSeedPinId: pinId,
      queryWrapper: runWithRetry
    });

    const enrichRes = await enrichCandidatesWithPinMetrics(pinId, guestHeaders, null, {
      sql,
      signal,
      dispatcher
    });
    if (Array.isArray(enrichRes?.enrichedRows) && enrichRes.enrichedRows.length > 0) {
      const enrichedById = new Map(enrichRes.enrichedRows.map((row) => [String(row.candidate_pin_id), row]));
      for (const candidate of allCandidates) {
        const hit = enrichedById.get(String(candidate.candidate_pin_id));
        if (hit) {
          candidate.repins = hit.repins;
          candidate.repin_count = hit.repins;
          if (hit.saves !== null && hit.saves !== undefined) {
            candidate.saves = hit.saves;
            candidate.save_count = hit.saves;
          }
          candidate.save_rate = hit.save_rate;
          candidate.daily_velocity = hit.daily_velocity;
        }
      }
    }
  }

  let activeHighSaveTokens = highSaveTokens;
  try {
    const freshCandidates = await sql`
      SELECT
        candidate_pin_id, title, ocr_text, saves, repins, save_rate, daily_velocity,
        domain, destination_url, pin_created_at,
        CASE WHEN pin_created_at IS NOT NULL THEN age_days ELSE NULL END AS age_days
      FROM candidate_graph_nodes
      WHERE seed_pin_id = ${pinId}
    `;
    if (freshCandidates && freshCandidates.length > 0) {
      activeHighSaveTokens = computeHighSaveTokens(freshCandidates);
      const freshById = new Map(freshCandidates.map((row) => [String(row.candidate_pin_id), row]));
      for (const candidate of allCandidates) {
        const fresh = freshById.get(String(candidate.candidate_pin_id));
        if (!fresh) continue;
        if (fresh.repins !== null && fresh.repins !== undefined) {
          candidate.repins = Number(fresh.repins);
          candidate.repin_count = Number(fresh.repins);
        }
        if (fresh.saves !== null && fresh.saves !== undefined) {
          candidate.saves = Number(fresh.saves);
          candidate.save_count = Number(fresh.saves);
        }
        if (fresh.save_rate !== null && fresh.save_rate !== undefined) candidate.save_rate = Number(fresh.save_rate);
        if (fresh.daily_velocity !== null && fresh.daily_velocity !== undefined) candidate.daily_velocity = Number(fresh.daily_velocity);
        if (fresh.pin_created_at && !candidate.pin_created_at) candidate.pin_created_at = fresh.pin_created_at;
        if (fresh.pin_created_at && fresh.age_days !== null && fresh.age_days !== undefined && candidate.age_days == null) {
          candidate.age_days = Number(fresh.age_days);
        }
      }
    }
  } catch (reloadErr) {
    if (isFatalPgSqlError(reloadErr)) throw reloadErr;
    console.warn(`[!] Post-enrichment candidate reload warning for seed ${pinId}: ${redactSecrets(reloadErr?.message || String(reloadErr))}`);
  }

  const candidatePoolTotal = (authoritativeCandidateCounts && (
    authoritativeCandidateCounts.recgpt_count +
    authoritativeCandidateCounts.navboost_count +
    authoritativeCandidateCounts.randomwalk_count +
    authoritativeCandidateCounts.two_tower_count +
    authoritativeCandidateCounts.fresh_candidate_count
  )) || totalCandidates;

  const insertMetricsSql = noRetrySql || sql;
  await insertMetricsSql`
    INSERT INTO cluster_arbitrage_metrics (
      seed_pin_id, total_candidates, recgpt_count, navboost_count,
      randomwalk_count, two_tower_count, fresh_candidate_count, product_count,
      commercial_gap_ratio, winning_color_centroids, high_save_tokens,
      analyzed_at
    ) VALUES (
      ${pinId},
      ${candidatePoolTotal},
      ${authoritativeCandidateCounts.recgpt_count},
      ${authoritativeCandidateCounts.navboost_count},
      ${authoritativeCandidateCounts.randomwalk_count},
      ${authoritativeCandidateCounts.two_tower_count},
      ${authoritativeCandidateCounts.fresh_candidate_count},
      ${productCount},
      ${commercialGapRatio},
      ${jsonbParam(sql, centroids)},
      ${jsonbParam(sql, activeHighSaveTokens)},
      NOW()
    );
  `;

  await runWithRetry(() => pruneClusterArbitrageMetrics(sql, pinId, 90));

  // Persist captured Guided Search Capsules into canonical `keyword_expansions` (`source_type = 'pin_graph_capsule'`)
  const allCapsules = Array.from(guidedSearchCapsulesMap.values());
  if (allCapsules.length > 0) {
    const upsertedCaps = await persistPinGraphCapsulesToExpansions(sql, runWithRetry, {
      seed,
      pinId,
      seedWorkspaceId,
      capsules: allCapsules
    });
    console.log(`[+] Persisted ${upsertedCaps} pin_graph_capsule expansion(s) into keyword_expansions for seed ${pinId}.`);
  }

  await runWithRetry(() => sql`
    UPDATE cluster_seeds
    SET last_crawled_at = NOW()
    WHERE pin_id = ${pinId};
  `);

  console.log(`[+] Seed ${pinId} cluster intelligence pipeline completed successfully.`);
  return { totalCandidates, candidates: allCandidates };
}
