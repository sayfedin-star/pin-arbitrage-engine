/**
 * src/routes/creators-sync-routes.mjs
 *
 * Native Fastify Route Plugin for Creator Live Sync, Harvest & Workflow Dispatch:
 * - POST /api/creators/full-sweep (202 Accepted queued via safeWaitUntil)
 * - POST /api/creators/quick-pulse, /deep-harvest (supports async: true -> 202), /sync, /sync-boards, /sync-pins
 * - POST /api/creators/fast-refresh, /audit-sweep (supports async: true -> 202), /dispatch-crawl
 * - POST /api/creators/related-pins/harvest-live, /related-pins/dispatch-workflow
 */

import { syncCompetitorProfile } from '../modules/creators/competitors-crud.mjs';
import { syncCompetitorPins, fastRefreshCompetitorArchivedPins } from '../modules/creators/creator-ingest.mjs';
import { syncCompetitorBoards } from '../modules/creators/boards-service.mjs';
import {
  harvestSinglePinRelatedLive,
  auditSweepCompetitor,
  quickPulseCreator,
  deepHarvestCreator,
  runFullSweepCreator
} from '../modules/creators/creator-analytics.mjs';
import { DEFAULT_WORKSPACE_ID } from '../modules/workspaces/context.mjs';
import { assertPinAdmissibleInWorkspace } from '../modules/workspaces/pin-admission-sql.mjs';
import { assertFullSweepOrUpgrade } from './creators-dispatch-helpers.mjs';
import {
  jsonResponse,
  redactSecrets,
  safeWaitUntil,
  tripPinterestCircuitBreaker
} from '../http/security-and-response.mjs';
import {
  CLIENT_COOKIE_FORBIDDEN_PAYLOAD,
  hasForbiddenClientCookie,
  resolveWorkspaceCookieForCreators,
  invalidateCreatorsCache,
  checkCreatorOwnership,
  dispatchCreatorFleetSweep,
  dispatchCreatorFleetSweepBatch,
  dispatchCreatorRelatedSweep,
  guardDirectModeCircuitBreaker,
  handleDispatchCreatorCrawl,
  handleDispatchRelatedWorkflow,
  resolveCreatorBatchOrSingleTargets,
  resolveCreatorTarget,
  resolveExplicitNonEmptyString,
  resolveRequestedCreatorCrawlMode
} from './creators-route-helpers.mjs';

const safeOptNum = (v, fb) => ((typeof v === 'number' || typeof v === 'string') && v !== '' && Number.isFinite(Number(v)) ? Number(v) : fb);

export async function creatorsSyncRoutesPlugin(app) {
  // 0. POST /api/creators/full-sweep (Zero-VPS-Egress: fleet dispatch by default; `execution_mode: 'direct'` for direct background sweep)
  app.post('/api/creators/full-sweep', async (request, reply) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
    const resolved = resolveCreatorTarget(body, searchParams);
    if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
    const targetId = resolved.target;
    if (targetId === '') return jsonResponse({ error: 'Creator ID or username is required' }, 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const own = await checkCreatorOwnership(sql, resolved, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    const crawlMode = body.execution_mode !== 'direct' ? resolveRequestedCreatorCrawlMode(body, 'sharded_boards') : 'sharded_boards';
    const sweepGate = await assertFullSweepOrUpgrade(sql, { owned: own.owned, body, workspaceId: numericWid, crawlMode });
    if (!sweepGate.ok) return sweepGate.response;
    if (sweepGate.upgraded) await invalidateCreatorsCache(numericWid);
    if (body.execution_mode !== 'direct') {
      return dispatchCreatorFleetSweep(env, { owned: own.owned, fallbackTarget: own.owned?.username || targetId, numericWid, modeLabel: crawlMode === 'pulse_only' ? 'quick-pulse' : 'full-sweep', crawlMode });
    }
    if (await guardDirectModeCircuitBreaker(env, reply)) return;
    const sweepOpts = {
      workspaceId: numericWid, env,
      incrementalDays: Math.max(1, Math.min(safeOptNum(body.incremental_days, 7), 90)),
      maxBoards: Math.max(1, Math.min(safeOptNum(body.max_boards, 25), 100)),
      maxPagesPerBoard: Math.max(1, Math.min(safeOptNum(body.max_pages_per_board, 10), 50)),
      maxPages: Math.max(1, Math.min(safeOptNum(body.max_pages, 40), 200)),
      maxDurationMs: Math.max(10_000, Math.min(safeOptNum(body.max_duration_ms, 90_000), 180_000))
    };
    safeWaitUntil(ctx, async () => {
      try {
        await runFullSweepCreator(sql, own.owned?.id || targetId, sweepOpts);
        await invalidateCreatorsCache(numericWid);
      } catch (err) {
        if (err?.message && (err.message.includes('429') || err.message.includes('403'))) {
          await tripPinterestCircuitBreaker(env, `Rate limit in full-sweep: ${err.message}`, 900).catch(() => {});
        }
      }
    }, 'creatorFullSweep');
    return jsonResponse({ success: true, accepted: true, queued: true, execution_mode: 'direct', mode: 'full-sweep', workspace_id: numericWid, target: own.owned?.username || targetId, message: 'Creator full sweep queued in background.' }, 202, 0);
  });

  // 1. POST /api/creators/quick-pulse (Zero-VPS-Egress: fleet dispatch by default; `execution_mode: 'direct'` for direct tests)
  app.post('/api/creators/quick-pulse', async (request, reply) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
    const resolved = resolveCreatorTarget(body, searchParams);
    if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
    const targetId = resolved.target;
    if (targetId === '') return jsonResponse({ error: 'Creator ID or username is required' }, 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const own = await checkCreatorOwnership(sql, resolved, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    if (body?.execution_mode !== 'direct') {
      return dispatchCreatorFleetSweep(env, { owned: own.owned, fallbackTarget: own.owned?.username || targetId, numericWid, modeLabel: 'quick-pulse', crawlMode: 'pulse_only' });
    }
    if (await guardDirectModeCircuitBreaker(env, reply)) return;
    const cookie = await resolveWorkspaceCookieForCreators(sql, numericWid, env);
    try {
      const pulseOnly = body?.pulse_only === true || body?.sweep_mode === 'metrics_only' || own.owned?.hasFullSweep !== true;
      const result = await quickPulseCreator(sql, own.owned?.id || targetId, cookie, { workspaceId: numericWid, pulseOnly });
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      if (err.message && (err.message.includes('429') || err.message.includes('403'))) {
        safeWaitUntil(ctx, () => tripPinterestCircuitBreaker(env, `Rate limit in quick-pulse: ${err.message}`, 900), 'tripPinterestCircuitBreaker');
      }
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, 500);
    }
  });

  // 2. POST /api/creators/deep-harvest (Zero-VPS-Egress fleet dispatch by default; `execution_mode: 'direct'` supports `async: true`)
  app.post('/api/creators/deep-harvest', async (request, reply) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
    const resolved = resolveCreatorTarget(body, searchParams);
    if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
    const targetId = resolved.target;
    if (targetId === '') return jsonResponse({ error: 'Creator ID or username is required' }, 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const own = await checkCreatorOwnership(sql, resolved, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    const crawlMode = body?.execution_mode !== 'direct' ? resolveRequestedCreatorCrawlMode(body, 'sharded_boards') : 'sharded_boards';
    const sweepGate = await assertFullSweepOrUpgrade(sql, { owned: own.owned, body, workspaceId: numericWid, crawlMode });
    if (!sweepGate.ok) return sweepGate.response;
    if (sweepGate.upgraded) await invalidateCreatorsCache(numericWid);
    if (body?.execution_mode !== 'direct') {
      return dispatchCreatorFleetSweep(env, { owned: own.owned, fallbackTarget: own.owned?.username || targetId, numericWid, modeLabel: crawlMode === 'pulse_only' ? 'quick-pulse' : 'deep-harvest', crawlMode });
    }
    if (await guardDirectModeCircuitBreaker(env, reply)) return;
    const cookie = await resolveWorkspaceCookieForCreators(sql, numericWid, env);

    const isAsync = body.async === true || searchParams.get('async') === 'true';
    const harvestOpts = {
      cookie,
      workspaceId: numericWid,
      env,
      maxBoards: Math.max(1, Math.min(safeOptNum(body.max_boards, 12), 25)),
      maxPagesPerBoard: Math.max(1, Math.min(safeOptNum(body.max_pages_per_board, 10), 25)),
      maxPages: Math.max(1, Math.min(safeOptNum(body.max_pages, 30), 60)),
      maxDurationMs: isAsync
        ? Math.max(10_000, Math.min(safeOptNum(body.max_duration_ms, 60_000), 120_000))
        : Math.max(3_000, Math.min(safeOptNum(body.max_duration_ms, 12_000), 14_500))
    };

    const resolvedTarget = own.owned?.id || targetId;
    if (isAsync) {
      safeWaitUntil(ctx, async () => {
        try {
          await deepHarvestCreator(sql, resolvedTarget, harvestOpts);
          await invalidateCreatorsCache(numericWid);
        } catch (err) {
          if (err?.message && (err.message.includes('429') || err.message.includes('403'))) {
            await tripPinterestCircuitBreaker(env, `Rate limit in deep-harvest: ${err.message}`, 900).catch(() => {});
          }
        }
      }, 'creatorDeepHarvest');
      return jsonResponse({ success: true, accepted: true, queued: true, execution_mode: 'direct', mode: 'deep-harvest', target: own.owned?.username || targetId }, 202, 0);
    }

    try {
      const result = await deepHarvestCreator(sql, resolvedTarget, harvestOpts);
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      if (err.message && (err.message.includes('429') || err.message.includes('403'))) {
        safeWaitUntil(ctx, () => tripPinterestCircuitBreaker(env, `Rate limit in deep-harvest: ${err.message}`, 900), 'tripPinterestCircuitBreaker');
      }
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, 500);
    }
  });

  // 3. POST /api/creators/sync (Zero-VPS-Egress: fleet dispatch by default; `execution_mode: 'direct'` for direct tests)
  app.post('/api/creators/sync', async (request, reply) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
    const resolved = resolveCreatorTarget(body, searchParams);
    if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
    const targetRef = resolved.target;
    if (targetRef === '') return jsonResponse({ error: 'username is required' }, 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const own = await checkCreatorOwnership(sql, resolved, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    if (body?.execution_mode !== 'direct') {
      return dispatchCreatorFleetSweep(env, { owned: own.owned, fallbackTarget: own.owned?.username || targetRef, numericWid, modeLabel: 'sync', crawlMode: 'pulse_only' });
    }
    if (await guardDirectModeCircuitBreaker(env, reply)) return;
    const cookie = await resolveWorkspaceCookieForCreators(sql, numericWid, env);
    try {
      const updated = await syncCompetitorProfile(sql, own.owned?.username || targetRef, cookie, {
        workspaceId: numericWid,
        pulseOnly: body?.pulse_only === true || body?.sweep_mode === 'metrics_only' || own.owned?.hasFullSweep !== true
      });
      await invalidateCreatorsCache(numericWid);
      if (updated?.pruned) {
        return jsonResponse({ success: true, pruned: true, deleted: true, profile: updated, message: `Creator @${updated.username} had ${updated.monthly_reach} audience and ${updated.profile_views} impressions and was permanently removed.` });
      }
      return jsonResponse({ success: true, profile: updated });
    } catch (err) {
      if (err.message && (err.message.includes('429') || err.message.includes('rate limit'))) {
        safeWaitUntil(ctx, () => tripPinterestCircuitBreaker(env, 'HTTP 429 Rate Limit in /api/creators/sync', 900), 'tripPinterestCircuitBreaker');
        return jsonResponse({ error: 'PINTEREST_RATE_LIMITED', message: redactSecrets(err.message) }, 429);
      }
      if (err.message && (err.message.includes('403') || err.message.includes('access denied'))) {
        safeWaitUntil(ctx, () => tripPinterestCircuitBreaker(env, 'HTTP 403 Forbidden in /api/creators/sync', 900), 'tripPinterestCircuitBreaker');
        return jsonResponse({ error: 'PINTEREST_ACCESS_DENIED', message: redactSecrets(err.message) }, 403);
      }
      throw err;
    }
  });

  // 4. POST /api/creators/sync-boards (tenant-guarded + Zero-VPS-Egress fleet dispatch by default)
  app.post('/api/creators/sync-boards', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    try {
      const body = await request.json().catch(() => ({}));
      if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
      const resolved = resolveCreatorTarget(body, searchParams);
      if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
      const targetId = resolved.target;
      if (targetId === '') return jsonResponse({ error: 'competitor_id or username is required' }, 400);
      const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
      const own = await checkCreatorOwnership(sql, resolved, numericWid);
      if (!own.ok) return jsonResponse(own.payload, own.status);
      const sweepGate = await assertFullSweepOrUpgrade(sql, { owned: own.owned, body, workspaceId: numericWid, crawlMode: 'sharded_boards' });
      if (!sweepGate.ok) return sweepGate.response;
      if (sweepGate.upgraded) await invalidateCreatorsCache(numericWid);
      const resolvedUsername = own.owned?.username || resolved.username || '';
      if (body.execution_mode !== 'direct') {
        return dispatchCreatorFleetSweep(env, { owned: own.owned, fallbackTarget: resolvedUsername || targetId, numericWid, modeLabel: 'sync-boards' });
      }
      if (await guardDirectModeCircuitBreaker(env, reply)) return;
      const resolvedId = own.owned?.id || resolved.competitorId || null;
      const result = await syncCompetitorBoards(sql, resolvedId, resolvedUsername, '');
      if (!result.ok) return jsonResponse({ success: false, ...result }, 400);
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, 500);
    }
  });

  // 5. POST /api/creators/sync-pins (tenant-guarded + Zero-VPS-Egress fleet dispatch by default)
  app.post('/api/creators/sync-pins', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    try {
      const body = await request.json().catch(() => ({}));
      if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
      const { mode, max_pages, incremental, incremental_days } = body;
      const resolved = resolveCreatorTarget(body, searchParams);
      if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
      const targetId = resolved.target;
      if (targetId === '') return jsonResponse({ error: 'username or competitor_id is required' }, 400);
      const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
      const own = await checkCreatorOwnership(sql, resolved, numericWid);
      if (!own.ok) return jsonResponse(own.payload, own.status);
      const sweepGate = await assertFullSweepOrUpgrade(sql, { owned: own.owned, body, workspaceId: numericWid, crawlMode: 'sharded_boards' });
      if (!sweepGate.ok) return sweepGate.response;
      if (sweepGate.upgraded) await invalidateCreatorsCache(numericWid);
      const resolvedUsername = own.owned?.username || resolved.username || '';
      if (body.execution_mode !== 'direct') {
        return dispatchCreatorFleetSweep(env, { owned: own.owned, fallbackTarget: resolvedUsername || targetId, numericWid, modeLabel: 'sync-pins' });
      }
      if (await guardDirectModeCircuitBreaker(env, reply)) return;
      const resolvedId = own.owned?.id || resolved.competitorId || null;
      const result = await syncCompetitorPins(sql, resolvedId, resolvedUsername, {
        workspaceId: numericWid,
        mode,
        maxPages: max_pages,
        incremental: Boolean(incremental),
        ...(incremental_days !== undefined ? { incrementalDays: safeOptNum(incremental_days, 7) } : {})
      });
      if (!result.ok) return jsonResponse({ success: false, ...result }, 400);
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, 500);
    }
  });

  // 6. POST /api/creators/fast-refresh (upfront batch ownership validation + Zero-VPS-Egress fleet dispatch by default)
  app.post('/api/creators/fast-refresh', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const fastRefreshOpts = {
      ...(body.limit !== undefined ? { limit: body.limit } : {}),
      ...(body.requireDeepFields !== undefined ? { requireDeepFields: Boolean(body.requireDeepFields) } : {}),
      env
    };
    try {
      const resolvedTargets = await resolveCreatorBatchOrSingleTargets(sql, body, searchParams, numericWid);
      if (!resolvedTargets.ok) return resolvedTargets.response;
      const crawlMode = body?.execution_mode !== 'direct' ? resolveRequestedCreatorCrawlMode(body, 'sharded_boards') : 'sharded_boards';
      const sweepGate = await assertFullSweepOrUpgrade(sql, {
        owned: resolvedTargets.isBatch ? null : resolvedTargets.owned,
        ownedTargets: resolvedTargets.isBatch ? resolvedTargets.ownedTargets : null,
        body, workspaceId: numericWid, crawlMode
      });
      if (!sweepGate.ok) return sweepGate.response;
      if (sweepGate.upgraded) await invalidateCreatorsCache(numericWid);
      if (resolvedTargets.isBatch) {
        const { ownedTargets } = resolvedTargets;
        if (body?.execution_mode !== 'direct') {
          return dispatchCreatorFleetSweepBatch(env, { ownedTargets, numericWid, modeLabel: 'fast-refresh', crawlMode });
        }
        if (await guardDirectModeCircuitBreaker(env, reply)) return;
        const results = [];
        let totalRefreshed = 0;
        for (const item of ownedTargets) {
          try {
            const r = await fastRefreshCompetitorArchivedPins(sql, item.owned?.id || item.rawId, fastRefreshOpts);
            totalRefreshed += (r.refreshed_count || 0);
            results.push({ id: item.rawId, ...r });
          } catch (itemErr) {
            results.push({ id: item.rawId, ok: false, error: redactSecrets(itemErr?.message || String(itemErr)) });
          }
        }
        if (results.some((r) => r.ok)) await invalidateCreatorsCache(numericWid);
        return jsonResponse({ success: true, creators_refreshed: results.filter((r) => r.ok).length, total_refreshed: totalRefreshed, results });
      }
      const singleTarget = resolvedTargets.singleResolved.target;
      const own = { owned: resolvedTargets.owned };
      if (body?.execution_mode !== 'direct') {
        return dispatchCreatorFleetSweep(env, { owned: own.owned, fallbackTarget: own.owned?.username || singleTarget, numericWid, modeLabel: 'fast-refresh', crawlMode });
      }
      if (await guardDirectModeCircuitBreaker(env, reply)) return;
      const result = await fastRefreshCompetitorArchivedPins(sql, own.owned?.id || singleTarget, fastRefreshOpts);
      if (!result.ok) return jsonResponse({ success: false, ...result }, 400);
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, 500);
    }
  });

  // 7. POST /api/creators/audit-sweep (upfront batch ownership validation + Zero-VPS-Egress fleet dispatch by default)
  app.post('/api/creators/audit-sweep', async (request, reply) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const isAsync = body.async === true || searchParams.get('async') === 'true';

    try {
      const resolvedTargets = await resolveCreatorBatchOrSingleTargets(sql, body, searchParams, numericWid);
      if (!resolvedTargets.ok) return resolvedTargets.response;
      const crawlMode = body?.execution_mode !== 'direct' ? resolveRequestedCreatorCrawlMode(body, 'sharded_boards') : 'sharded_boards';
      const sweepGate = await assertFullSweepOrUpgrade(sql, {
        owned: resolvedTargets.isBatch ? null : resolvedTargets.owned,
        ownedTargets: resolvedTargets.isBatch ? resolvedTargets.ownedTargets : null,
        body, workspaceId: numericWid, crawlMode
      });
      if (!sweepGate.ok) return sweepGate.response;
      if (sweepGate.upgraded) await invalidateCreatorsCache(numericWid);
      if (resolvedTargets.isBatch) {
        const { ownedTargets } = resolvedTargets;
        if (body?.execution_mode !== 'direct') {
          return dispatchCreatorFleetSweepBatch(env, { ownedTargets, numericWid, modeLabel: 'audit-sweep', crawlMode });
        }
        if (await guardDirectModeCircuitBreaker(env, reply)) return;
        const cookie = await resolveWorkspaceCookieForCreators(sql, numericWid, env);
        const sweepOpts = { cookie, workspaceId: numericWid };
        if (isAsync) {
          safeWaitUntil(ctx, async () => {
            for (const item of ownedTargets) {
              await auditSweepCompetitor(sql, item.owned?.id || item.rawId, sweepOpts).catch(() => {});
            }
            await invalidateCreatorsCache(numericWid);
          }, 'creatorAuditSweepBatch');
          return jsonResponse({ success: true, accepted: true, queued: true, execution_mode: 'direct', mode: 'audit-sweep', count: ownedTargets.length }, 202, 0);
        }
        const results = [];
        let totalPinsAudited = 0;
        let totalBoardsSynced = 0;
        for (const item of ownedTargets) {
          try {
            const r = await auditSweepCompetitor(sql, item.owned?.id || item.rawId, sweepOpts);
            totalPinsAudited += (r.total_pins_inventory || 0);
            totalBoardsSynced += (r.boards_synced || 0);
            results.push({ id: item.rawId, ...r });
          } catch (itemErr) {
            results.push({ id: item.rawId, ok: false, status: itemErr?.status || 500, error: redactSecrets(itemErr?.message || String(itemErr)) });
          }
        }
        if (results.some((r) => r.ok)) await invalidateCreatorsCache(numericWid);
        return jsonResponse({ success: true, creators_audited: results.filter((r) => r.ok).length, total_pins_audited: totalPinsAudited, total_boards_synced: totalBoardsSynced, results });
      }
      const singleTarget = resolvedTargets.singleResolved.target;
      const own = { owned: resolvedTargets.owned };
      if (body?.execution_mode !== 'direct') {
        return dispatchCreatorFleetSweep(env, { owned: own.owned, fallbackTarget: own.owned?.username || singleTarget, numericWid, modeLabel: 'audit-sweep', crawlMode });
      }
      if (await guardDirectModeCircuitBreaker(env, reply)) return;
      const cookie = await resolveWorkspaceCookieForCreators(sql, numericWid, env);
      const sweepOpts = { cookie, workspaceId: numericWid };
      const resolvedSingle = own.owned?.id || singleTarget;
      if (isAsync) {
        safeWaitUntil(ctx, async () => {
          await auditSweepCompetitor(sql, resolvedSingle, sweepOpts).catch(() => {});
          await invalidateCreatorsCache(numericWid);
        }, 'creatorAuditSweep');
        return jsonResponse({ success: true, accepted: true, queued: true, execution_mode: 'direct', mode: 'audit-sweep', target: own.owned?.username || singleTarget }, 202, 0);
      }
      const result = await auditSweepCompetitor(sql, resolvedSingle, sweepOpts);
      if (!result.ok) return jsonResponse({ success: false, ...result }, 400);
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, 500);
    }
  });

  // 8. POST /api/creators/dispatch-crawl
  app.post('/api/creators/dispatch-crawl', handleDispatchCreatorCrawl);

  // 9. POST /api/creators/related-pins/harvest-live (Zero-VPS-Egress: fleet dispatch by default; `execution_mode: 'direct'` for direct tests)
  app.post('/api/creators/related-pins/harvest-live', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
    const resolved = resolveCreatorTarget(body, searchParams);
    if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
    const id = resolved.target;
    if (id === '') return jsonResponse({ error: 'competitor_id and pin_id are required' }, 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const own = await checkCreatorOwnership(sql, resolved, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    const pinRes = resolveExplicitNonEmptyString(body, searchParams, ['pin_id'], 'pin_id');
    if (!pinRes.ok) return jsonResponse(pinRes.payload, pinRes.status);
    if (!pinRes.present) return jsonResponse({ error: 'competitor_id and pin_id are required' }, 400);
    const pinId = pinRes.value;
    try {
      await assertPinAdmissibleInWorkspace(sql, pinId, numericWid, { competitorId: own.owned?.id || null, requireCreatorLink: true, throwOnMissing: true });
    } catch (err) {
      const st = err?.status === 404 || err?.status === 400 ? err.status : 500;
      return jsonResponse({ success: false, error: err?.code || (st === 404 ? 'NOT_FOUND' : 'BAD_REQUEST'), message: redactSecrets(err?.message || String(err)) }, st);
    }
    if (body?.execution_mode !== 'direct') {
      return dispatchCreatorRelatedSweep(env, { owned: own.owned, fallbackTarget: own.owned?.username || id, pinId, numericWid });
    }
    if (await guardDirectModeCircuitBreaker(env, reply)) return;
    const cookie = await resolveWorkspaceCookieForCreators(sql, numericWid, env);
    try {
      const result = await harvestSinglePinRelatedLive(sql, own.owned?.id || id, pinId, { env, rawCookie: cookie, workspaceId: numericWid });
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, 500);
    }
  });

  // 10. POST /api/creators/related-pins/dispatch-workflow
  app.post('/api/creators/related-pins/dispatch-workflow', handleDispatchRelatedWorkflow);
}
