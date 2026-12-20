/**
 * src/modules/keywords/intake-prepare.mjs
 *
 * Pre-transaction validation, P1-6 cluster provenance membership check, P1-10 strict duplicate
 * campaign check, P1-13 `guest_only_discovery` validation, P2-5 override-only `serp_top_n`,
 * P2-6 `capsule_mode` resolution, and pre-TX Newborn surface preflight (`[New #8]` / `P1-11`).
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  assertFolderInWorkspace,
  getWorkspaceSettingsBundle,
  parsePositiveWorkspaceId,
  buildRelatedPinsStatus
} from '../workspaces/context.mjs';
import { mergeCampaignPinGraphRules } from '../related-pins/rule-evaluator.mjs';
import { clampSerpTopN } from './settings.mjs';
import { normalizeTrendCountry } from './trends-service.mjs';
import { assertGitHubDispatchPreflight } from '../../http/github-workflow-preflight.mjs';
import { isCampaignFolderMetadataPaused, isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import { checkPinterestCircuitBreaker, createHttpError } from '../../http/security-and-response.mjs';
import { assertClusterInWorkspace } from '../newborn/run-queue-state.mjs';
import { validateNewbornPreflightSurfaces } from '../newborn/rehunt-scheduler.mjs';
import { buildFolderNameExistsError } from './folders-crud-helpers.mjs';
import {
  normalizeIntakeKeywordList,
  generateIntakeBatchId,
  buildIntakeSurfaceOverrides,
  parseCampaignSelectionInputs,
  createCampaignRequiredError,
  findCampaignFolderByName
} from './intake-helpers.mjs';

function parseIntakeBooleanFlag(val, defaultVal = true) {
  if (val === undefined || val === null) return defaultVal;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (!lower) return defaultVal;
    if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'off') return false;
    if (lower === 'true' || lower === '1' || lower === 'yes' || lower === 'on') return true;
  }
  return Boolean(val);
}

function parseStrictOptionalBoolean(val, fieldName) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  throw createHttpError(400, `${fieldName} must be a boolean.`, { code: 'BAD_REQUEST' });
}

async function queryClusterMemberKeywords(sql, { workspaceId, clusterId, cleanKeywords }) {
  if (!clusterId || !Array.isArray(cleanKeywords) || cleanKeywords.length === 0) return new Set();
  try {
    const rows = await sql`
      SELECT DISTINCT LOWER(BTRIM(normalized_keyword)) AS kw
      FROM newborn_cluster_keywords
      WHERE workspace_id = ${workspaceId}
        AND cluster_id = ${clusterId}
        AND LOWER(BTRIM(normalized_keyword)) = ANY(${cleanKeywords}::text[]);
    `;
    const memberSet = new Set();
    for (const r of (Array.isArray(rows) ? rows : [])) {
      const kw = String(r?.kw || '').trim().toLowerCase();
      if (kw) memberSet.add(kw);
    }
    return memberSet;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return new Set();
  }
}

function resolvePerKeywordExpansionPlan({ options, cleanKeywords, clusterMemberSet }) {
  const rawRunExp = options.run_expansion;
  const forceClusterExp = options.force_cluster_expansion === true || options.forceClusterExpansion === true;
  const baseRunExpansion = parseIntakeBooleanFlag(rawRunExp, true);
  if (!baseRunExpansion) {
    return { runExpansion: false, expandKeywords: [], skipExpansionKeywords: [...cleanKeywords] };
  }

  const skipSet = new Set();
  if (!forceClusterExp) {
    for (const kw of clusterMemberSet) skipSet.add(kw);
    if (Array.isArray(options.skip_expansion_keywords)) {
      for (const raw of options.skip_expansion_keywords) {
        const clean = String(raw || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (clean) skipSet.add(clean);
      }
    }
  }

  const expandKeywords = cleanKeywords.filter((k) => !skipSet.has(k));
  const skipExpansionKeywords = cleanKeywords.filter((k) => skipSet.has(k));
  return {
    runExpansion: expandKeywords.length > 0,
    expandKeywords,
    skipExpansionKeywords
  };
}

/**
 * Validates and prepares all intake state strictly BEFORE `runInTx` so invalid submissions
 * (`409 FOLDER_NAME_EXISTS`, `400 NO_DISCOVERY_SURFACES_ENABLED`, Newborn-only cookie block,
 * bad inputs, missing GitHub auth, or open circuit breaker) fail fast with zero orphaned DB writes.
 */
export async function prepareModularKeywordIntake(sql, options = {}) {
  if (!sql) throw createHttpError(400, 'Database connection is required for keyword intake.', { code: 'DB_UNAVAILABLE' });
  const wid = parsePositiveWorkspaceId(options.workspaceId ?? options.workspace_id) || DEFAULT_WORKSPACE_ID;

  const cleanKeywords = normalizeIntakeKeywordList(options);
  if (cleanKeywords.length === 0) {
    throw createHttpError(400, 'At least one keyword (min 2 chars) is required in keywords, keyword, or seed_keyword.', { code: 'BAD_REQUEST' });
  }

  const hasExplicitCountry = options.country !== undefined && options.country !== null && String(options.country).trim() !== '';
  const explicitCountry = hasExplicitCountry ? normalizeTrendCountry(options.country, { defaultCountry: null }) : null;
  if (hasExplicitCountry && !explicitCountry) {
    throw createHttpError(400, 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).', { code: 'BAD_REQUEST' });
  }

  const { parsedFolderId, cleanNewFolderName, createFolderSpec, sourceClusterId } = parseCampaignSelectionInputs(options);
  if (!parsedFolderId && !cleanNewFolderName) {
    throw createCampaignRequiredError('Campaign selection is required: provide a valid folder_id, create_folder, or a non-empty new_folder_name.');
  }
  const explicitStrict = options.strict_create !== undefined ? options.strict_create : options.strictCreate;
  const strictCreate = explicitStrict !== undefined
    ? parseIntakeBooleanFlag(explicitStrict, false)
    : Boolean(createFolderSpec);

  const sourceClusterRow = sourceClusterId !== null
    ? await assertClusterInWorkspace(sql, sourceClusterId, wid)
    : null;
  const safeCountry = explicitCountry || normalizeTrendCountry(sourceClusterRow?.country, { defaultCountry: 'US' }) || 'US';

  let folderId = null;
  let folderRow = null;
  if (parsedFolderId !== null) {
    folderRow = await assertFolderInWorkspace(sql, parsedFolderId, wid);
    folderId = Number(folderRow.id);
  } else if (cleanNewFolderName) {
    const existingFolder = await findCampaignFolderByName(sql, wid, cleanNewFolderName);
    if (existingFolder?.id) {
      if (strictCreate) throw buildFolderNameExistsError(existingFolder);
      folderRow = existingFolder;
      folderId = Number(existingFolder.id);
    }
  }

  const clusterMemberSet = sourceClusterId !== null
    ? await queryClusterMemberKeywords(sql, { workspaceId: wid, clusterId: sourceClusterId, cleanKeywords })
    : new Set();
  const { runExpansion, expandKeywords, skipExpansionKeywords } = resolvePerKeywordExpansionPlan({
    options, cleanKeywords, clusterMemberSet
  });

  const rawSerpToggle = options.run_serp !== undefined ? options.run_serp : options.crawl_serp;
  const defaultSerpOn = folderRow
    ? folderRow.serp_crawl_enabled !== false
    : (createFolderSpec ? createFolderSpec.serp_crawl_enabled !== false : true);
  const runSerp = parseIntakeBooleanFlag(rawSerpToggle, defaultSerpOn);

  const rawNewbornToggle = options.extract_newborn_pins !== undefined ? options.extract_newborn_pins : options.run_newborn;
  const defaultNewbornOn = folderRow
    ? folderRow.newborn_crawl_enabled !== false
    : (createFolderSpec ? createFolderSpec.newborn_crawl_enabled !== false : true);
  const runNewborn = parseIntakeBooleanFlag(rawNewbornToggle, defaultNewbornOn);

  const guestOnlyDiscovery = parseStrictOptionalBoolean(
    options.guest_only_discovery ?? options.guestOnlyDiscovery,
    'guest_only_discovery'
  );
  if (options.capsule_mode !== undefined && options.capsule_mode !== null && typeof options.capsule_mode !== 'string') {
    throw createHttpError(400, 'capsule_mode must be a string.', { code: 'BAD_REQUEST' });
  }
  const rawExec = options.execution_mode ?? options.executionMode;
  if (rawExec !== undefined && rawExec !== null && typeof rawExec !== 'string') {
    throw createHttpError(400, 'execution_mode must be a string.', { code: 'BAD_REQUEST' });
  }
  if (options.category !== undefined && options.category !== null && typeof options.category !== 'string') {
    throw createHttpError(400, 'category must be a string.', { code: 'BAD_REQUEST' });
  }

  const settingsBundle = await getWorkspaceSettingsBundle(sql, wid, {
    includeNewborn: Boolean(runNewborn),
    includeCookieEnc: Boolean((runSerp || runNewborn) && !options.cookie),
    env: options.env || null
  });
  const workspaceSettings = settingsBundle.wsSettings;
  const wsDefaultTopN = clampSerpTopN(workspaceSettings?.default_serp_top_n, 25);
  const rawExplicitTopN = options.serp_top_n ?? options.target_pin_count ?? options.max_serp_pins ?? null;
  if (rawExplicitTopN !== null && rawExplicitTopN !== '' && typeof rawExplicitTopN !== 'number' && typeof rawExplicitTopN !== 'string') {
    throw createHttpError(400, 'serp_top_n must be a positive number.', { code: 'BAD_REQUEST' });
  }
  const hasExplicitTopN = rawExplicitTopN !== null && rawExplicitTopN !== undefined && rawExplicitTopN !== '';
  const inheritedTopN = clampSerpTopN(folderRow?.serp_top_n ?? createFolderSpec?.serp_top_n ?? wsDefaultTopN, wsDefaultTopN);
  const clampedExplicitTopN = hasExplicitTopN ? clampSerpTopN(rawExplicitTopN, inheritedTopN) : null;
  const effectiveSerpTopN = hasExplicitTopN ? clampedExplicitTopN : inheritedTopN;
  const kfiOverrideSerpTopN = (hasExplicitTopN && clampedExplicitTopN !== inheritedTopN) ? clampedExplicitTopN : null;

  const mergedPinGraphRules = mergeCampaignPinGraphRules(
    workspaceSettings?.pin_graph_rules || {},
    folderRow?.pin_graph_rules || createFolderSpec?.pin_graph_rules || {},
    options.pin_graph_rules || {}
  );
  const relatedPinsStatus = buildRelatedPinsStatus(mergedPinGraphRules, { enabledOverride: false });

  const wsDefaultCapsuleMode = workspaceSettings?.default_capsule_mode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
  const rawCapsuleMode = typeof options.capsule_mode === 'string' ? options.capsule_mode.trim().toLowerCase() : '';
  const hasExplicitCapsuleMode = rawCapsuleMode === 'raw_capsule' || rawCapsuleMode === 'smart_compound';
  const capsuleMode = hasExplicitCapsuleMode ? rawCapsuleMode : wsDefaultCapsuleMode;

  const effectiveExecMode = String(rawExec ?? workspaceSettings?.execution_mode ?? 'fleet').trim().toLowerCase();
  const useFleetDispatch = effectiveExecMode !== 'direct';

  const folderMetaPaused = folderRow ? isCampaignFolderMetadataPaused(folderRow.metadata) : false;
  const serpBlockedByFolder = Boolean(runSerp && folderRow && (folderRow.serp_crawl_enabled === false || folderMetaPaused) && !options.force);
  const expansionBlockedByFolder = Boolean(runExpansion && folderMetaPaused && !options.force);
  const newbornBlockedByFolder = Boolean(runNewborn && folderRow && isNewbornFolderPaused(folderRow) && !options.force);

  const intakeSurfaces = buildIntakeSurfaceOverrides(options.surfaces || options.paths);
  const discoveryPatch = {};
  if (intakeSurfaces) discoveryPatch.surfaces = intakeSurfaces;
  if (guestOnlyDiscovery !== null) discoveryPatch.guest_only_discovery = guestOnlyDiscovery;
  if (hasExplicitCapsuleMode) discoveryPatch.capsule_mode = capsuleMode;
  const newbornOverrides = {
    pin_graph_rules: mergedPinGraphRules,
    ...(Object.keys(discoveryPatch).length > 0 ? { discovery: discoveryPatch } : {})
  };

  // [New #8] + P1-11: Execute Newborn preflight strictly BEFORE runInTx so invalid submissions
  // (0 enabled surfaces or Newborn-only cookie block) fail fast with zero orphaned DB writes.
  let newbornPreflight = null;
  if (runNewborn && !newbornBlockedByFolder) {
    newbornPreflight = await validateNewbornPreflightSurfaces(sql, {
      workspaceId: wid,
      env: options.env || null,
      settingsOverrides: newbornOverrides,
      rawCookieOverride: options.cookie ?? null,
      wsSettings: workspaceSettings,
      resolvedCookie: settingsBundle.resolvedCookie,
      preloadedRow: settingsBundle.newbornSettings
    });
    if (!newbornPreflight.ok) {
      const willRunSerpOrExp = Boolean((runSerp && !serpBlockedByFolder) || (runExpansion && !expansionBlockedByFolder));
      if (newbornPreflight.error === 'NO_DISCOVERY_SURFACES_ENABLED' || !willRunSerpOrExp) {
        const pfErr = createHttpError(newbornPreflight.status || 400, newbornPreflight.message, {
          code: newbornPreflight.error || 'NO_DISCOVERY_SURFACES_ENABLED'
        });
        if (Array.isArray(newbornPreflight.guest_dead_surfaces) && newbornPreflight.guest_dead_surfaces.length > 0) {
          pfErr.guest_dead_surfaces = newbornPreflight.guest_dead_surfaces;
        }
        throw pfErr;
      }
    }
  }

  const willDispatchKeywordWorkflow = Boolean(useFleetDispatch && ((runExpansion && !expansionBlockedByFolder) || (runSerp && !serpBlockedByFolder)));
  const willDispatchNewbornWorkflow = Boolean(useFleetDispatch && runNewborn && !newbornBlockedByFolder && newbornPreflight?.ok !== false);

  if (willDispatchKeywordWorkflow || willDispatchNewbornWorkflow) {
    assertGitHubDispatchPreflight(options.env || {}, { allowPat: true });
  }

  if (!useFleetDispatch && (runExpansion || runSerp || (runNewborn && newbornPreflight?.ok !== false))) {
    const cb = await checkPinterestCircuitBreaker(options.env || {});
    if (cb?.active) {
      const err = new Error(`Pinterest rate-limit circuit breaker is active. Operations cooling down for ${cb.remaining_seconds}s.`);
      err.status = 429;
      err.code = 'PINTEREST_RATE_LIMITED';
      err.retryAfter = cb.remaining_seconds;
      err.reason = cb.reason;
      throw err;
    }
  }

  const category = String(options.category || 'General').trim() || 'General';
  const shouldPrepareFleetBatch = Boolean(willDispatchKeywordWorkflow);
  const intakeBatchId = shouldPrepareFleetBatch ? generateIntakeBatchId(wid) : null;
  const perKwExpansionMeta = (runExpansion && skipExpansionKeywords.length > 0)
    ? (expandKeywords.length <= skipExpansionKeywords.length
      ? { expand_keywords: expandKeywords }
      : { skip_expansion_keywords: skipExpansionKeywords })
    : {};
  const intakePatch = shouldPrepareFleetBatch
    ? {
        [`intake_ws_${wid}`]: {
          country: safeCountry,
          run_expansion: Boolean(runExpansion),
          ...(hasExplicitCapsuleMode ? { capsule_mode: capsuleMode } : {}),
          ...perKwExpansionMeta
        }
      }
    : null;
  const intakeBatchMeta = shouldPrepareFleetBatch
    ? {
        country: safeCountry,
        run_expansion: Boolean(runExpansion),
        folder_id: folderId,
        ...(kfiOverrideSerpTopN !== null ? { serp_top_n: kfiOverrideSerpTopN } : {}),
        ...(hasExplicitCapsuleMode ? { capsule_mode: capsuleMode } : {}),
        ...perKwExpansionMeta
      }
    : null;

  return {
    wid, cleanKeywords, safeCountry, cleanNewFolderName, createFolderSpec, sourceClusterId, strictCreate,
    folderId, folderRow, runExpansion, expandKeywords, skipExpansionKeywords, runSerp, runNewborn,
    settingsBundle, workspaceSettings, effectiveSerpTopN, kfiOverrideSerpTopN, mergedPinGraphRules,
    relatedPinsStatus, capsuleMode, useFleetDispatch, serpBlockedByFolder, expansionBlockedByFolder,
    newbornBlockedByFolder, newbornOverrides, newbornPreflight, category, shouldPrepareFleetBatch,
    intakeBatchId, intakePatch, intakeBatchMeta
  };
}
