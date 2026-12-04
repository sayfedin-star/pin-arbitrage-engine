/**
 * src/modules/keywords/intake-orchestrator.mjs
 *
 * Modular Keyword Intake Orchestrator (`POST /api/keywords/intake`, `< 500 LOC`).
 * Coordinates keyword registration, campaign linking, 4-source zero-cookie expansion
 * (`typeahead`, `interest`, `trends` -> `keyword_expansions` & `trends_cache`),
 * optional SERP crawl (with post-SERP Newborn Dual Capture + Creator auto-enrollment +
 * Smart Related Pins auto-trigger), and optional Newborn discovery run.
 */

import { Semaphore } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { isCampaignFolderMetadataPaused, isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  assertFolderInWorkspace,
  getWorkspaceSettings,
  parsePositiveWorkspaceId,
  resolveActivePinterestCookie,
  buildRelatedPinsStatus
} from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import { mergeCampaignPinGraphRules } from '../related-pins/rule-evaluator.mjs';
import { addKeyword, clampSerpTopN } from './settings.mjs';
import { batchAddKeywordsToFolder } from './folders-crud.mjs';
import { fetchKeywordTypeahead } from './typeahead.mjs';
import {
  normalizeTrendCountry,
  fetchPinterestInterestVolume,
  fetchPinterestTrends
} from './trends-service.mjs';
import {
  persistTypeaheadExpansions,
  persistInterestExpansions
} from './expansion-engine.mjs';
import { crawlKeywordSERP } from './serp-crawler.mjs';
import { runNewbornDiscovery } from '../newborn/orchestrator.mjs';
import { createFleetBackedNewbornRun } from '../newborn/run-queue-fleet.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth, validateWorkflowChoiceInputs } from '../../http/github-workflow.mjs';
import { checkPinterestCircuitBreaker } from '../../http/security-and-response.mjs';

const MAX_INTAKE_KEYWORDS = 50;

function makeBadRequestError(message, code = 'BAD_REQUEST') {
  const err = new Error(message);
  err.status = 400;
  err.statusCode = 400;
  err.code = code;
  return err;
}

function normalizeIntakeKeywordList(options = {}) {
  const rawList = [];
  const pushVal = (v) => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) {
      for (const item of v) pushVal(item);
      return;
    }
    if (typeof v === 'object') {
      const inner = v.keyword ?? v.term ?? v.seed_keyword;
      if (inner !== undefined && inner !== null && typeof inner !== 'string' && typeof inner !== 'number') {
        throw makeBadRequestError('Keyword entries must be strings.');
      }
      if (inner !== undefined && inner !== null) pushVal(inner);
      return;
    }
    if (typeof v !== 'string' && typeof v !== 'number') {
      throw makeBadRequestError('Keyword entries must be strings.');
    }
    const str = String(v).trim();
    if (!str) return;
    for (const part of str.split(/[\n,;]+/)) {
      const clean = part.replace(/\s+/g, ' ').trim().toLowerCase();
      if (clean.length >= 2) rawList.push(clean);
    }
  };

  for (const scalarKey of ['seed_keyword', 'keyword', 'term', 'query']) {
    const val = options[scalarKey];
    if (val !== undefined && val !== null && typeof val !== 'string' && typeof val !== 'number') {
      throw makeBadRequestError(`${scalarKey} must be a string.`);
    }
  }
  pushVal(options.keywords);
  pushVal(options.seed_keywords);
  pushVal(options.seed_keyword);
  pushVal(options.keyword);
  pushVal(options.term);
  pushVal(options.query);

  return Array.from(new Set(rawList)).slice(0, MAX_INTAKE_KEYWORDS);
}

function resolveEnabledOverride(raw) {
  if (raw === true || raw === 'true' || raw === 1) return true;
  if (raw === false || raw === 'false' || raw === 0) return false;
  return null;
}

function buildIntakeSurfaceOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const isOn = (v, def = true) => (v === undefined ? def : (typeof v === 'object' && v !== null ? v.enabled !== false : v !== false));
  const boardsOn = isOn(raw.boards, true);
  const relRaw = raw.related_pins !== undefined ? raw.related_pins : raw.related;
  const homeRaw = raw.home_feed;
  const homeOn = typeof homeRaw === 'object' && homeRaw !== null ? homeRaw.enabled === true : homeRaw === true;
  return {
    pin_serp_capsules: { enabled: isOn(raw.search, true) },
    ideas_feeds: { enabled: isOn(raw.idea_page, true) },
    fresh_boards: { enabled: boardsOn },
    board_more_ideas: { enabled: boardsOn },
    related_pin_snowball: { enabled: isOn(relRaw, true) },
    home_feed: { enabled: homeOn }
  };
}

/**
 * Executes modular keyword intake for a workspace / campaign folder.
 */
export async function runModularKeywordIntake(sql, options = {}) {
  if (!sql) throw makeBadRequestError('Database connection is required for keyword intake.', 'DB_UNAVAILABLE');
  const wid = parsePositiveWorkspaceId(options.workspaceId ?? options.workspace_id) || DEFAULT_WORKSPACE_ID;

  const cleanKeywords = normalizeIntakeKeywordList(options);
  if (cleanKeywords.length === 0) {
    throw makeBadRequestError('At least one keyword (min 2 chars) is required in keywords, keyword, or seed_keyword.');
  }

  const rawCountry = options.country ?? 'US';
  const safeCountry = normalizeTrendCountry(rawCountry, { defaultCountry: 'US' });
  if (!safeCountry) {
    throw makeBadRequestError('Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).');
  }
  if (options.crawl_scope !== undefined && options.crawl_scope !== null && typeof options.crawl_scope !== 'string') {
    throw makeBadRequestError('crawl_scope must be a string.', 'BAD_REQUEST');
  }
  const crawlScope = String(options.crawl_scope || 'all_pins').trim() || 'all_pins';
  const scopeCheck = validateWorkflowChoiceInputs('keyword-intelligence-velocity.yml', { crawl_scope: crawlScope });
  if (!scopeCheck.ok) {
    throw makeBadRequestError(scopeCheck.message, 'BAD_REQUEST');
  }

  const rawFolderId = options.folderId ?? options.folder_id ?? null;
  let folderId = null;
  let folderRow = null;
  if (rawFolderId !== null && rawFolderId !== undefined && (typeof rawFolderId !== 'string' || rawFolderId.trim() !== '')) {
    const parsedFid = parseStrictPositiveInt(rawFolderId);
    if (!parsedFid) {
      throw makeBadRequestError('Valid positive integer folder_id is required.');
    }
    folderRow = await assertFolderInWorkspace(sql, parsedFid, wid);
    folderId = Number(folderRow.id);
  } else if (wid > DEFAULT_WORKSPACE_ID) {
    const [defaultFolder] = await sql`
      SELECT id FROM keyword_folders WHERE workspace_id = ${wid} ORDER BY id ASC LIMIT 1;
    `;
    if (!defaultFolder?.id) {
      throw makeBadRequestError('Create a campaign folder in this workspace (or pass folder_id) before running keyword intake.');
    }
    folderRow = await assertFolderInWorkspace(sql, Number(defaultFolder.id), wid);
    folderId = Number(folderRow.id);
  }

  const workspaceSettings = await getWorkspaceSettings(sql, wid).catch(() => null);
  const wsDefaultTopN = clampSerpTopN(workspaceSettings?.default_serp_top_n, 20);
  const explicitTopN = options.serp_top_n ?? options.target_pin_count ?? options.max_serp_pins ?? null;
  if (explicitTopN !== null && explicitTopN !== '' && typeof explicitTopN !== 'number' && typeof explicitTopN !== 'string') {
    throw makeBadRequestError('serp_top_n must be a positive number.', 'BAD_REQUEST');
  }
  const effectiveSerpTopN = clampSerpTopN(
    explicitTopN ?? folderRow?.serp_top_n ?? wsDefaultTopN,
    wsDefaultTopN
  );

  const mergedPinGraphRules = mergeCampaignPinGraphRules(
    workspaceSettings?.pin_graph_rules || {},
    folderRow?.pin_graph_rules || {},
    options.pin_graph_rules || {}
  );
  const enabledOverride = resolveEnabledOverride(options.enable_related_pins);
  const relatedPinsStatus = buildRelatedPinsStatus(mergedPinGraphRules, { enabledOverride });

  const runExpansion = options.run_expansion !== false;
  const runSerp = Boolean(options.run_serp === true || options.crawl_serp === true);
  const runNewborn = Boolean(options.run_newborn === true);
  if (options.capsule_mode !== undefined && options.capsule_mode !== null && typeof options.capsule_mode !== 'string') {
    throw makeBadRequestError('capsule_mode must be a string.', 'BAD_REQUEST');
  }
  const capsuleMode = options.capsule_mode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';

  const rawExec = options.execution_mode ?? options.executionMode;
  if (rawExec !== undefined && rawExec !== null && typeof rawExec !== 'string') {
    throw makeBadRequestError('execution_mode must be a string.', 'BAD_REQUEST');
  }
  const effectiveExecMode = String(rawExec ?? workspaceSettings?.execution_mode ?? 'fleet').trim().toLowerCase();
  const hasGitHubToken = Boolean(resolveGitHubAuth(options.env || {}, { allowPat: true })?.token);
  const useFleetDispatch = effectiveExecMode !== 'direct';

  if (useFleetDispatch && !hasGitHubToken && (runExpansion || runSerp || runNewborn)) {
    const err = new Error('Fleet execution mode requires GITHUB_TOKEN or GITHUB_PAT to be configured on the server.');
    err.status = 503;
    err.code = 'GITHUB_TOKEN_MISSING';
    throw err;
  }

  if (!useFleetDispatch && (runExpansion || runSerp || runNewborn)) {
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

  if (options.category !== undefined && options.category !== null && typeof options.category !== 'string') {
    throw makeBadRequestError('category must be a string.', 'BAD_REQUEST');
  }
  const category = String(options.category || 'General').trim() || 'General';
  const registeredKeywords = [];
  for (const term of cleanKeywords) {
    const row = await addKeyword(sql, {
      keyword: term,
      category,
      target_pin_count: effectiveSerpTopN,
      workspaceId: wid
    }, { workspaceId: wid, folderId });
    if (row?.id) {
      registeredKeywords.push({
        id: Number(row.id),
        keyword: row.keyword || term,
        category: row.category || category,
        target_pin_count: Number(row.target_pin_count || effectiveSerpTopN)
      });
    }
  }

  let linkedToFolderCount = 0;
  if (folderId && registeredKeywords.length > 0) {
    const linkRes = await batchAddKeywordsToFolder(
      sql,
      folderId,
      registeredKeywords.map((k) => k.id),
      { workspaceId: wid }
    );
    linkedToFolderCount = Math.max(Number(linkRes?.added || 0), registeredKeywords.length);
  }

  const expansionSummary = {
    enabled: runExpansion,
    execution_mode: useFleetDispatch ? 'fleet' : 'direct',
    typeahead_upserted: 0,
    interest_upserted: 0,
    trends_fetched: 0,
    trends_upserted: 0,
    total_upserted: 0,
    errors: []
  };

  if (!useFleetDispatch && runExpansion && registeredKeywords.length > 0) {
    const expSem = new Semaphore(3);
    const expansionOpts = typeof options.run_expansion === 'object' && options.run_expansion !== null
      ? options.run_expansion
      : {};
    const doTypeahead = expansionOpts.typeahead !== false;
    const doInterest = expansionOpts.interest !== false;
    const doTrends = expansionOpts.trends !== false;

    await Promise.allSettled(registeredKeywords.map((kw) => expSem.run(async () => {
      if (doTypeahead) {
        try {
          const taRes = await fetchKeywordTypeahead(kw.keyword);
          if (taRes?.success && Array.isArray(taRes.suggestions) && taRes.suggestions.length > 0) {
            const up = await persistTypeaheadExpansions(sql, {
              workspaceId: wid,
              folderId,
              seedKeywordId: kw.id,
              seedTerm: kw.keyword,
              suggestions: taRes.suggestions,
              country: safeCountry
            });
            expansionSummary.typeahead_upserted += Number(up?.upserted_count || 0);
          }
        } catch (err) {
          expansionSummary.errors.push(`typeahead:${kw.keyword}:${err?.message || err}`);
        }
      }

      if (doInterest) {
        try {
          const intRes = await fetchPinterestInterestVolume(kw.keyword);
          if (intRes && (Array.isArray(intRes.seo_related_objects) || Array.isArray(intRes.seo_related_interests) || Array.isArray(intRes.ideas_pivots))) {
            const up = await persistInterestExpansions(sql, {
              workspaceId: wid,
              folderId,
              seedKeywordId: kw.id,
              seedTerm: kw.keyword,
              relatedInterests: intRes.seo_related_objects || intRes.seo_related_interests || [],
              ideasPivots: (intRes.ideas_pivots || []).map((p) => ({ name: p.full_name || p.label, id: p.id, url: p.url })),
              country: safeCountry
            });
            expansionSummary.interest_upserted += Number(up?.upserted_count || 0);
          }
        } catch (err) {
          expansionSummary.errors.push(`interest:${kw.keyword}:${err?.message || err}`);
        }
      }

      if (doTrends) {
        try {
          const trRes = await fetchPinterestTrends(kw.keyword, safeCountry, Boolean(options.force), {
            sql,
            workspaceId: wid,
            folderId,
            seedKeywordId: kw.id
          });
          if (trRes?.success) {
            expansionSummary.trends_fetched += 1;
            expansionSummary.trends_upserted += Number(trRes.expansions_upserted || 0);
          }
        } catch (err) {
          expansionSummary.errors.push(`trends:${kw.keyword}:${err?.message || err}`);
        }
      }
    })));
    expansionSummary.total_upserted =
      expansionSummary.typeahead_upserted +
      expansionSummary.interest_upserted +
      expansionSummary.trends_upserted;
  }

  const folderMetaPaused = folderRow ? isCampaignFolderMetadataPaused(folderRow.metadata) : false;
  const serpDisabledReason = (folderMetaPaused && folderRow?.serp_crawl_enabled !== false)
    ? 'FOLDER_CRAWLING_PAUSED'
    : 'CAMPAIGN_SERP_CRAWL_DISABLED';

  const serpResults = [];
  if (useFleetDispatch) {
    if ((runExpansion || runSerp) && registeredKeywords.length > 0) {
      const serpDisabled = Boolean(runSerp && folderRow && (folderRow.serp_crawl_enabled === false || folderMetaPaused) && !options.force);
      const expansionPaused = Boolean(runExpansion && folderMetaPaused && !options.force);
      if (serpDisabled) {
        serpResults.push({ skipped: true, reason: serpDisabledReason, folder_id: folderId });
      }
      if (expansionPaused) {
        expansionSummary.dispatched = false;
        expansionSummary.skipped = true;
        expansionSummary.reason = 'FOLDER_CRAWLING_PAUSED';
      }
      const shouldDispatchWorkflow = (runExpansion && !expansionPaused) || (runSerp && !serpDisabled);
      if (shouldDispatchWorkflow) {
        const intakePatch = { [`intake_ws_${wid}`]: { country: safeCountry, run_expansion: Boolean(runExpansion) } };
        await sql`
          UPDATE tracked_keywords
          SET metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) || ${jsonbParam(sql, intakePatch)},
              updated_at = NOW()
          WHERE id = ANY(${registeredKeywords.map((k) => k.id)});
        `.catch(() => {});
        const dispatchRes = await dispatchGitHubWorkflow(options.env, {
          workflowFile: 'keyword-intelligence-velocity.yml',
          allowPat: true,
          timeoutMs: 8000,
          inputs: {
            target_keyword: registeredKeywords.map((k) => k.keyword).join(','),
            folder_id: folderId ? String(folderId) : '',
            workspace_id: String(wid),
            crawl_scope: crawlScope,
            max_pins: String(effectiveSerpTopN),
            max_serp_pins: String(effectiveSerpTopN),
            enable_serp_harvest: (runSerp && !serpDisabled) ? 'true' : 'false'
          }
        });
        if (runExpansion && !expansionPaused) {
          expansionSummary.dispatched = Boolean(dispatchRes?.ok);
          expansionSummary.workflow = 'keyword-intelligence-velocity.yml';
          if (!dispatchRes?.ok) expansionSummary.errors.push(dispatchRes?.error || 'WORKFLOW_DISPATCH_FAILED');
        }
        if (runSerp && !serpDisabled) {
          serpResults.push({
            dispatched: Boolean(dispatchRes?.ok),
            execution_mode: 'fleet',
            workflow: 'keyword-intelligence-velocity.yml',
            keywords: registeredKeywords.map((k) => k.keyword),
            ...(dispatchRes?.ok ? {} : { error: dispatchRes?.error || 'WORKFLOW_DISPATCH_FAILED' })
          });
        }
      }
    }
  } else if (runSerp && registeredKeywords.length > 0) {
    if (folderRow && (folderRow.serp_crawl_enabled === false || folderMetaPaused) && !options.force) {
      serpResults.push({ skipped: true, reason: serpDisabledReason, folder_id: folderId });
    } else {
      const resolvedCookieObj = options.cookie
        ? { rawCookie: String(options.cookie).trim() }
        : await resolveActivePinterestCookie(sql, { workspaceId: wid, env: options.env || null }).catch(() => ({ rawCookie: '' }));

      for (const kw of registeredKeywords) {
        try {
          const crawlRes = await crawlKeywordSERP(sql, kw.id, {
            cookie: resolvedCookieObj?.rawCookie || null,
            workspaceId: wid,
            folderId,
            disableGlobalCookieFallback: wid !== DEFAULT_WORKSPACE_ID,
            folder_serp_top_n: effectiveSerpTopN,
            folder_pin_graph_rules: folderRow?.pin_graph_rules || {},
            pin_graph_rules: options.pin_graph_rules || {},
            enable_related_pins: Boolean(relatedPinsStatus.enabled),
            capsule_mode: capsuleMode,
            skip_top_enrich: options.skip_top_enrich !== undefined ? Boolean(options.skip_top_enrich) : true,
            force: Boolean(options.force),
            env: options.env || null,
            ctx: options.ctx || null
          });
          serpResults.push({ keyword_id: kw.id, keyword: kw.keyword, ...crawlRes });
        } catch (err) {
          serpResults.push({ keyword_id: kw.id, keyword: kw.keyword, success: false, error: err?.message || String(err) });
        }
      }
    }
  }

  let newbornRun = null;
  const intakeSurfaces = buildIntakeSurfaceOverrides(options.surfaces || options.paths);
  const newbornOverrides = {
    pin_graph_rules: mergedPinGraphRules,
    enable_related_pins: Boolean(relatedPinsStatus.enabled),
    ...(intakeSurfaces ? { discovery: { surfaces: intakeSurfaces } } : {})
  };
  if (runNewborn && registeredKeywords.length > 0) {
    if (folderRow && isNewbornFolderPaused(folderRow) && !options.force) {
      const nbReason = folderRow.newborn_crawl_enabled === false ? 'CAMPAIGN_NEWBORN_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED';
      newbornRun = { skipped: true, reason: nbReason, folder_id: folderId };
    } else if (useFleetDispatch) {
      try {
        newbornRun = await createFleetBackedNewbornRun(sql, {
          runType: 'discovery',
          seedQueries: cleanKeywords,
          folderId,
          workspaceId: wid,
          settingsOverrides: newbornOverrides,
          env: options.env || null
        });
      } catch (err) {
        newbornRun = { success: false, execution_mode: 'fleet', error: err?.message || String(err) };
      }
    } else {
      try {
        newbornRun = await runNewbornDiscovery(sql, {
          workspaceId: wid,
          folderId,
          seedQueries: cleanKeywords,
          enableRelatedPins: Boolean(relatedPinsStatus.enabled),
          pinGraphRules: mergedPinGraphRules,
          settingsOverrides: newbornOverrides,
          env: options.env || null,
          ctx: options.ctx || null
        });
      } catch (err) {
        newbornRun = { success: false, error: err?.message || String(err) };
      }
    }
  }

  return {
    success: true,
    workspace_id: wid,
    folder_id: folderId,
    execution_mode: useFleetDispatch ? 'fleet' : 'direct',
    effective_serp_top_n: effectiveSerpTopN,
    country: safeCountry,
    capsule_mode: capsuleMode,
    keywords: registeredKeywords,
    linked_to_folder_count: linkedToFolderCount,
    expansions_summary: expansionSummary,
    serp_results: serpResults,
    newborn_run: newbornRun,
    related_pins_status: relatedPinsStatus
  };
}
