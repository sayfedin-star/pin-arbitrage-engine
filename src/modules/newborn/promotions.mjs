/**
 * src/modules/newborn/promotions.mjs
 *
 * Multi-Destination Promotion Service for Newborn Candidates (`< 500 LOC`).
 * - Migrated 100% onto `workspace_newborn_pins JOIN universal_master_pins`.
 * - Uses `workspace_watchlist.sweep_mode = 'metrics_only'`.
 * - Auto-enrolls tracked creator pins via `autoEnrollCreatorTrackedPinsBatch(..., { enrollmentSource: 'auto_newborn' })`.
 * - Pins-only promotion flow (rookie subsystem retired).
 */

import { isValidPinId } from '../../http/security-and-response.mjs';
import { jsonbParam, runInRetryableTx } from '../../db/client.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';
import {
  parseCampaignSelectionInputs,
  createCampaignRequiredError,
  findCampaignFolderByName,
  findOrCreateCampaignFolderTx
} from '../keywords/intake-helpers.mjs';
import { buildFolderNameExistsError } from '../keywords/folders-crud-helpers.mjs';
import {
  normalizeCandidateForMasterIngest,
  enrollCampaignTrackedPinsTx,
  ensureFolderKeywordsLinkedTx,
  findUntrackedCandidateKeywords,
  normalizeFolderLinkKeyword
} from '../keywords/campaign-enrollment.mjs';
import { autoEnrollCreatorTrackedPinsBatch } from '../creators/tracked-pins-repo.mjs';
import { invalidateWorkspaceMutation } from '../workspaces/workspace-invalidation.mjs';
import { bulkCreateClusterSeedsService } from '../related-pins/seed-writer.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  resolveVerifiedFolder,
  parsePositiveWorkspaceId,
  invalidateWorkspaceCache
} from '../workspaces/context.mjs';

const MAX_PROMOTE_PIN_IDS = 500;
const compareAscii = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));

/**
 * Promotes staged Newborn candidate pins into selected SSOT destinations inside a single
 * atomic PostgreSQL transaction (`runInRetryableTx`):
 * - `universal_master_pins` + `pins_daily_metrics`
 * - Campaign Folder tracking (`campaign_tracked_pins` with `source_type = 'newborn'`, zero fake SERP rows)
 * - Strictly zero automatic `workspace_watchlist` insertions (Personal Bookmark Vault is 100% manual)
 * - Tracked creator auto-enrollment (`workspace_creator_tracked_pins` with `enrollment_source = 'auto_newborn'`)
 * - Optional Tracked Keyword (`tracked_keywords` + `keyword_folder_items`)
 * - Optional Discovery Cluster Seeds (`cluster_seeds`)
 */
export async function promoteNewbornCandidates(sql, options = {}) {
  const {
    pinIds = [],
    destinations = {},
    source = 'manual',
    workspaceId = null,
    verifiedFolder = null,
    env = null,
    ctx = null,
    runKeywordIntakeFn = null,
    executionMode = null,
    execution_mode = null
  } = options;
  const rawExecMode = executionMode ?? execution_mode;
  if (rawExecMode !== undefined && rawExecMode !== null && typeof rawExecMode !== 'string') {
    const err = new Error('execution_mode must be a string.');
    err.status = 400;
    err.code = 'BAD_REQUEST';
    throw err;
  }
  const cleanExecutionMode = typeof rawExecMode === 'string' && rawExecMode.trim() ? rawExecMode.trim() : null;

  const rawPinList = Array.isArray(pinIds) ? pinIds : [pinIds];
  if (rawPinList.length > MAX_PROMOTE_PIN_IDS) {
    const err = new Error(`Maximum ${MAX_PROMOTE_PIN_IDS} pin_ids allowed per promotion batch (received ${rawPinList.length}).`);
    err.status = 400;
    err.statusCode = 400;
    err.code = 'BAD_REQUEST';
    throw err;
  }
  const cleanPinIds = Array.from(new Set(
    rawPinList
      .filter((id) => typeof id === 'string' || typeof id === 'number')
      .map((id) => String(id).trim())
      .filter(isValidPinId)
  )).sort(compareAscii);

  if (cleanPinIds.length === 0) {
    return {
      ok: true,
      promoted_count: 0,
      pin_ids: [],
      anchors_created: 0,
      campaign_tracked_count: 0,
      watchlist_tracked_count: 0,
      creator_tracked_count: 0,
      keywords_created: [],
      cluster_seeds_created: 0
    };
  }

  const promoteToDailySsot = destinations.promote_to_daily_ssot !== false;
  const strictCreate = Boolean(
    options.strict_create === true || options.strictCreate === true
    || destinations.strict_create === true || destinations.strictCreate === true
  );
  const { parsedFolderId, cleanNewFolderName } = parseCampaignSelectionInputs({
    ...destinations,
    ...(options.new_folder_name !== undefined ? { new_folder_name: options.new_folder_name } : {}),
    ...(options.newFolderName !== undefined ? { newFolderName: options.newFolderName } : {})
  });
  const promoteKeyword = Boolean(destinations.promote_top_annotation_as_keyword || destinations.keyword);
  const explicitKeyword = typeof destinations.keyword === 'string' ? destinations.keyword.trim().toLowerCase() : '';
  const promoteClusterSeeds = Boolean(destinations.promote_to_cluster_seeds);

  if (promoteKeyword && parsedFolderId === null && !cleanNewFolderName) {
    throw createCampaignRequiredError(
      'Campaign selection is required when promoting a keyword: provide a valid folder_id or a non-empty new_folder_name.'
    );
  }

  let resolvedWorkspaceId = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  let numericFolderId = parsedFolderId;
  let resolvedFolderRow = null;
  if (numericFolderId !== null) {
    resolvedFolderRow = await resolveVerifiedFolder(sql, numericFolderId, resolvedWorkspaceId, verifiedFolder);
    if (resolvedFolderRow?.workspace_id) resolvedWorkspaceId = Number(resolvedFolderRow.workspace_id);
  } else if (cleanNewFolderName) {
    const existingFolder = await findCampaignFolderByName(sql, resolvedWorkspaceId, cleanNewFolderName);
    if (existingFolder?.id) {
      if (strictCreate) throw buildFolderNameExistsError(existingFolder);
      resolvedFolderRow = existingFolder;
      numericFolderId = Number(existingFolder.id);
    }
  }

  const candidateRows = await sql`
    SELECT
      wnp.*,
      ump.title, ump.description, ump.alt_text, ump.image_url, ump.dominant_color,
      ump.destination_url, ump.domain, ump.clean_domain, ump.is_linkless,
      ump.is_product, ump.is_video, ump.is_carousel, ump.has_ai_disclosure, ump.is_repin,
      ump.upload_provenance, ump.creation_method AS raw_creation_method,
      ump.image_signature, ump.seo_noindex_reason, ump.canonical_pin_id, ump.root_pin_id,
      ump.root_age_verified, ump.is_hydrated, ump.created_at_pinterest,
      ump.save_count, ump.repin_count, ump.comment_count, ump.share_count, ump.reaction_count,
      ump.daily_save_velocity AS save_per_day, ump.daily_repin_velocity AS repin_per_day,
      ump.visual_annotations, ump.creator_username, ump.pinner_username, ump.origin_creator_username,
      COALESCE(NULLIF(wnp.metadata->>'effective_creator_username', ''), ump.origin_creator_username, ump.pinner_username, ump.creator_username) AS effective_creator_username,
      ump.board_id, COALESCE(ump.board_name, wnp.discovery_board_name) AS board_name,
      COALESCE(ump.board_url, wnp.discovery_board_url) AS board_url,
      ump.board_order_modified_at
    FROM workspace_newborn_pins wnp
    JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
    WHERE wnp.workspace_id = ${resolvedWorkspaceId}
      AND wnp.pin_id = ANY(${cleanPinIds}::text[])
      AND wnp.stage <> 'discarded'
    ORDER BY wnp.pin_id ASC;
  `;

  if (!Array.isArray(candidateRows) || candidateRows.length === 0) {
    return {
      ok: false,
      status: 404,
      promoted_count: 0,
      pin_ids: [],
      message: 'No matching Newborn candidates found in staging.'
    };
  }

  const watchlistTrackedCreated = 0;
  const preTxCreatedKeywords = [];
  let intakeResult = null;
  const promotedIds = candidateRows.map((c) => String(c.pin_id)).sort(compareAscii);

  // Identify candidate keywords before DB commit so untracked terms route through unified Intake SSOT
  // (pre-flight GitHub auth check + rollback + truthful 502/503; 0 GITHUB_TOKEN needed when 0 untracked terms)
  const preTxLinkedKeywordIds = new Set();
  const unifiedKeywordsToLink = new Set();

  if (promoteKeyword) {
    for (const c of candidateRows) {
      const derivedKw = explicitKeyword ||
        c.crossover_blueprint?.primary_keyword ||
        (Array.isArray(c.visual_annotations) && c.visual_annotations[0]
          ? String(typeof c.visual_annotations[0] === 'string' ? c.visual_annotations[0] : (c.visual_annotations[0]?.name || '')).trim().toLowerCase()
          : '') ||
        String(c.seed_query || '').trim().toLowerCase();
      const normalized = normalizeFolderLinkKeyword(derivedKw);
      if (normalized) unifiedKeywordsToLink.add(normalized);
    }
  } else if (numericFolderId !== null || cleanNewFolderName) {
    const normalizedExplicit = normalizeFolderLinkKeyword(explicitKeyword);
    if (normalizedExplicit) unifiedKeywordsToLink.add(normalizedExplicit);
    for (const c of candidateRows) {
      const sq = normalizeFolderLinkKeyword(String(c.metadata?.root_seed_query || c.seed_query || c.crossover_blueprint?.primary_keyword || '').trim());
      if (sq) unifiedKeywordsToLink.add(sq);
    }
  }

  let preTxCreatedNewFolder = false;
  let untrackedTerms = [];
  if (unifiedKeywordsToLink.size > 0) {
    const kwPartition = await findUntrackedCandidateKeywords(sql, {
      workspaceId: resolvedWorkspaceId,
      folderId: numericFolderId,
      keywords: Array.from(unifiedKeywordsToLink)
    });
    for (const kw of kwPartition.alreadyTracked) {
      if (!preTxLinkedKeywordIds.has(kw.id)) {
        preTxLinkedKeywordIds.add(kw.id);
        preTxCreatedKeywords.push(kw);
      }
    }
    untrackedTerms = kwPartition.untrackedTerms;

    if (untrackedTerms.length > 0 && typeof runKeywordIntakeFn === 'function') {
      intakeResult = await runKeywordIntakeFn(sql, {
        keywords: untrackedTerms,
        workspaceId: resolvedWorkspaceId,
        folderId: numericFolderId,
        folder_id: numericFolderId,
        ...(cleanNewFolderName && numericFolderId === null ? { new_folder_name: cleanNewFolderName } : {}),
        ...(strictCreate ? { strict_create: true } : {}),
        category: 'Newborn Breakout',
        ...(cleanExecutionMode ? { execution_mode: cleanExecutionMode } : {}),
        env,
        ctx
      });
      if (numericFolderId === null && Number.isInteger(Number(intakeResult?.folder_id)) && Number(intakeResult.folder_id) > 0) {
        numericFolderId = Number(intakeResult.folder_id);
        preTxCreatedNewFolder = true;
      }
      const intakeKeywordsList = Array.isArray(intakeResult?.registeredKeywords)
        ? intakeResult.registeredKeywords
        : (Array.isArray(intakeResult?.keywords) ? intakeResult.keywords : []);
      for (const kw of intakeKeywordsList) {
        const kid = Number(kw?.id);
        if (Number.isInteger(kid) && kid > 0 && !preTxLinkedKeywordIds.has(kid)) {
          preTxLinkedKeywordIds.add(kid);
          preTxCreatedKeywords.push({ id: kid, keyword: kw.keyword });
        }
      }
      untrackedTerms = [];
    }
  }

  const preTxFolderId = numericFolderId;
  const {
    folderId: committedFolderId,
    createdNewFolder,
    appliedDestinations,
    anchorsCreated,
    campaignTrackedCreated,
    creatorTrackedCount,
    createdKeywords,
    clusterSeedsCreated
  } = await runInRetryableTx(sql, async (tx) => {
    let txFolderId = preTxFolderId;
    let txCreatedNewFolder = preTxCreatedNewFolder;
    const txAppliedDestinations = [];
    let txAnchorsCreated = 0;
    let txCampaignTrackedCreated = 0;
    let txCreatorTrackedCount = 0;
    let txClusterSeedsCreated = 0;
    const txLinkedKeywordIds = new Set(preTxLinkedKeywordIds);
    const txCreatedKeywords = [...preTxCreatedKeywords];

    if (txFolderId === null && cleanNewFolderName) {
      const folderRes = await findOrCreateCampaignFolderTx(tx, {
        workspaceId: resolvedWorkspaceId,
        name: cleanNewFolderName,
        strictCreate
      });
      txFolderId = Number(folderRes.folder.id);
      txCreatedNewFolder = txCreatedNewFolder || folderRes.created;
    }

    // 1. Ingest into universal_master_pins + pins_daily_metrics
    if (promoteToDailySsot || txFolderId !== null || promoteKeyword) {
      const masterBatch = candidateRows.map(normalizeCandidateForMasterIngest);
      await ingestPinsBatch(tx, masterBatch, { pillar: 'newborn', inTransaction: true });
      txAppliedDestinations.push('daily_ssot');
    }

    // 2A. Atomically link remaining or existing workspace keywords into keyword_folder_items
    if (txFolderId !== null && (untrackedTerms.length > 0 || txLinkedKeywordIds.size > 0)) {
      const linkedRows = await ensureFolderKeywordsLinkedTx(tx, {
        folderId: txFolderId,
        workspaceId: resolvedWorkspaceId,
        keywords: untrackedTerms,
        keywordIds: Array.from(txLinkedKeywordIds),
        category: 'Newborn Breakout',
        notes: 'Promoted from Newborn Studio'
      });
      for (const kw of linkedRows) {
        if (!txLinkedKeywordIds.has(kw.id)) {
          txLinkedKeywordIds.add(kw.id);
          txCreatedKeywords.push(kw);
        }
      }
    }
    if (txCreatedKeywords.length > 0) txAppliedDestinations.push('tracked_keywords');

    // 2B. Campaign Folder tracking (`campaign_tracked_pins`); NEVER auto-insert into Personal Watchlist Vault
    if (txFolderId !== null) {
      await tx`
        DELETE FROM public.campaign_dismissed_pins
        WHERE workspace_id = ${resolvedWorkspaceId}
          AND folder_id = ${txFolderId}
          AND pin_id = ANY(${promotedIds}::text[]);
      `;
      const seedQueryByPin = new Map();
      for (const c of candidateRows) {
        const sq = c.metadata?.root_seed_query || c.seed_query || c.crossover_blueprint?.primary_keyword || null;
        if (sq) seedQueryByPin.set(String(c.pin_id), sq);
      }
      txCampaignTrackedCreated = await enrollCampaignTrackedPinsTx(tx, {
        folderId: txFolderId,
        workspaceId: resolvedWorkspaceId,
        pinIds: promotedIds,
        sourceType: 'newborn',
        sourceRef: (typeof source === 'string' && source.trim() ? source.trim() : 'discover_promote').slice(0, 255),
        seedQueryByPin
      });
      txAnchorsCreated = txCampaignTrackedCreated;
      txAppliedDestinations.push(`campaign_folder:${txFolderId}`);
    }

    // 2C. Auto-enroll matching tracked creators into `workspace_creator_tracked_pins`
    const creatorEnrollRes = await autoEnrollCreatorTrackedPinsBatch(tx, {
      workspaceId: resolvedWorkspaceId,
      items: candidateRows.map((c) => ({
        pin_id: String(c.pin_id),
        creator_username: c.effective_creator_username || c.creator_username || null,
        origin_creator_username: c.origin_creator_username || null,
        pinner_username: c.pinner_username || null
      })),
      enrollmentSource: 'auto_newborn',
      sourceFolderId: txFolderId
    });
    txCreatorTrackedCount = Number(creatorEnrollRes?.enrolled_count || 0);

    // 3. Optional /discovery Cluster Seeds promotion
    if (promoteClusterSeeds) {
      const seedsPayload = candidateRows.map((c) => ({
        pin_id: String(c.pin_id),
        label: String(c.title || c.crossover_blueprint?.primary_keyword || `Newborn ${c.pin_id}`).slice(0, 250),
        is_competitor: true
      }));
      const createdSeeds = await bulkCreateClusterSeedsService(tx, seedsPayload);
      txClusterSeedsCreated = Array.isArray(createdSeeds) ? createdSeeds.length : seedsPayload.length;
      txAppliedDestinations.push('cluster_seeds');
    }

    // 4. Mark staging rows as promoted in `workspace_newborn_pins` (sorted pin_ids for deterministic lock order)
    await tx`
      UPDATE workspace_newborn_pins
      SET
        stage = 'promoted',
        folder_id = COALESCE(folder_id, ${txFolderId}),
        promoted_at = COALESCE(promoted_at, NOW()),
        promoted_destinations = ${jsonbParam(tx, txAppliedDestinations)},
        updated_at = NOW()
      WHERE workspace_id = ${resolvedWorkspaceId}
        AND pin_id = ANY(${promotedIds}::text[]);
    `;

    return {
      folderId: txFolderId,
      createdNewFolder: txCreatedNewFolder,
      appliedDestinations: txAppliedDestinations,
      anchorsCreated: txAnchorsCreated,
      campaignTrackedCreated: txCampaignTrackedCreated,
      creatorTrackedCount: txCreatorTrackedCount,
      createdKeywords: txCreatedKeywords,
      clusterSeedsCreated: txClusterSeedsCreated
    };
  });
  numericFolderId = committedFolderId;

  // 5. Real Cache Invalidations (single batched L3 pass)
  const scopes = ['newborn', 'pins', 'pulse', 'taxonomy'];
  if (createdKeywords.length > 0) scopes.push('keywords');
  if (numericFolderId !== null) scopes.push('folders');
  if (creatorTrackedCount > 0) scopes.push('creators');
  const extraEdgePrefixes = ['api:overview'];
  if (promoteClusterSeeds) extraEdgePrefixes.push('api:seeds');
  if (createdNewFolder) invalidateWorkspaceCache(sql);
  invalidateWorkspaceMutation(resolvedWorkspaceId, {
    ...(numericFolderId !== null ? { folderId: numericFolderId } : {}),
    pinIds: promotedIds,
    ...(createdKeywords.length > 0 ? { keywordIds: createdKeywords.map((k) => k.id) } : {}),
    scopes,
    edgePrefixes: extraEdgePrefixes
  });

  return {
    ok: true,
    promoted_count: promotedIds.length,
    pin_ids: promotedIds,
    ...(numericFolderId !== null ? { folder_id: numericFolderId } : {}),
    destinations_applied: appliedDestinations,
    anchors_created: anchorsCreated,
    campaign_tracked_count: campaignTrackedCreated,
    watchlist_tracked_count: watchlistTrackedCreated,
    creator_tracked_count: creatorTrackedCount,
    keywords_created: createdKeywords,
    cluster_seeds_created: clusterSeedsCreated,
    ...(intakeResult ? { intake: intakeResult } : {})
  };
}
