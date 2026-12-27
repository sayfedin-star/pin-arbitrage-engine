#!/usr/bin/env node
/**
 * scripts/taxonomy-harvester.mjs
 *
 * Uncapped Volume-Driven Dynamic 1..20 Runner Zero-Cookie Taxonomy & Cluster Sync CLI:
 * - `--stage0`: Plans due terms (ALL modes incl. `cluster_sync`, `0` Pinterest HTTP scraping in Stage 0)
 *   and persists a deterministic `trends_cache` (`harvest_manifest`) snapshot keyed by `manifest_key`
 *   + `1..20` dynamic shards across all triggers (zero `MANIFEST_GZ_B64` env vars / zero Linux `E2BIG`).
 * - `--from-manifest`: Stage-1 shard worker (strict `MANIFEST_KEY` fail-closed, 0 DB during HTTP, cache + predicted_peaks write).
 * - `--finalize`: Stage-2 consolidated domain & cluster back-sync, true folder/cluster summary, Pass-2 signal & VPS cache invalidation.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSqlClient } from '../src/db/client.mjs';
import { isFatalPgSqlError } from '../src/db/retry.mjs';
import { normalizeCountryCode as normalizeHarvestCountry } from '../src/domain/normalizers.mjs';
import { redactCredentialSecrets } from '../src/lib/ci-redaction.mjs';
import { setDefaultDispatcher } from '../src/core/pinterest/client.mjs';
import { clampInt, parseBoolFlag } from './lib/fleet-matrix.mjs';
import {
  runFleetLifecycle,
  parseCliFlags,
  parseOptionalWorkspaceId,
  resolveWorkerPartition,
  serializeFleetMatrixJson,
  writeGitHubOutput,
  appendStepSummary,
  renderMarkdownTable
} from './lib/fleet-runner.mjs';
import { collectShardedGlobalDueTerms } from '../src/modules/keywords/taxonomy-harvester-queries.mjs';
import {
  TAXONOMY_SOFT_WALL_CLOCK_MS,
  harvestTaxonomyForScope,
  harvestTermsFromManifest,
  finalizeTaxonomyHarvest,
  notifyVpsCacheInvalidate
} from '../src/modules/keywords/taxonomy-harvester-core.mjs';
import {
  MAX_TAXONOMY_SHARDS,
  buildHarvestManifestSnapshotKey,
  saveHarvestManifestSnapshot,
  recordHarvestManifestShardSignal,
  loadHarvestManifestSnapshot,
  deleteHarvestManifestSnapshot,
  computeDynamicShardPlan
} from './lib/taxonomy-manifest-planner.mjs';
import { probePgWireHandshake } from './lib/db-ws-tunnel-client.mjs';
import { resolveTunnelTransportTier, runTunnelCliLauncher } from './lib/db-ws-tunnel-launcher.mjs';
import { ensureCloudflaredBinary } from './lib/db-cloudflared-binary.mjs';
import { syncStage0OvernightHeartbeatOrCap } from '../src/modules/overnight/overnight-collision-guard.mjs';

const VALID_MODES = new Set(['scheduled_due', 'campaign_sync', 'keyword_sync', 'workspace_sync', 'cluster_sync']);
const TUNNEL_LAUNCHER_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'lib/db-ws-tunnel-launcher.mjs');

function parseOptionalBoundedInt(raw, minValue, label) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) throw new RangeError(`Expected ${label}, received "${raw}".`);
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < minValue) throw new RangeError(`Expected ${label}, received "${raw}".`);
  return n;
}

const parseOptionalPosInt = (raw) => parseOptionalBoundedInt(raw, 1, 'positive integer');
const parseOptionalNonNegInt = (raw) => parseOptionalBoundedInt(raw, 0, 'non-negative integer');
const resolvePgPoolMax = (env = process.env) => clampInt(env?.PG_POOL_MAX, 1, 1, 4);

async function ensureDbBridgeForRun(dbUrl) {
  const plan = resolveTunnelTransportTier({ env: process.env, databaseUrl: dbUrl });
  if (plan.tier === 'direct') return { pid: null, pidFile: null };

  const isTestEnv = (
    String(process.env.NODE_ENV || '').trim().toLowerCase() === 'test' ||
    String(process.env.ENVIRONMENT || '').trim().toLowerCase() === 'test' ||
    Boolean(process.env.NODE_TEST_CONTEXT)
  );

  let targetHost = '127.0.0.1';
  let targetPort = 5432;
  try {
    const parsed = new URL(dbUrl);
    if (parsed.hostname) targetHost = parsed.hostname;
    if (parsed.port) targetPort = Number(parsed.port) || 5432;
  } catch (_) {}

  if (await probePgWireHandshake(targetHost, targetPort, 2_500)) return { pid: null, pidFile: null };
  if (plan.tier === 'unconfigured_loopback' && isTestEnv) return { pid: null, pidFile: null };

  const launched = await runTunnelCliLauncher({
    entryScriptPath: TUNNEL_LAUNCHER_PATH,
    argv: [],
    env: { ...process.env, DATABASE_URL: dbUrl, PAE_TUNNEL_LISTEN_HOST: targetHost, PAE_TUNNEL_LISTEN_PORT: String(targetPort) },
    ensureBinaryFn: ensureCloudflaredBinary,
    probeFn: (host, port, timeoutMs) => probePgWireHandshake(host, port, Math.max(timeoutMs || 0, 2_500))
  });
  if (!launched || launched.exitCode !== 0) {
    throw new Error(`DB bridge startup failed for ${targetHost}:${targetPort} (mode=${launched?.mode || 'unknown'}).`);
  }
  return { pid: launched.pid ?? null, pidFile: launched.pidFile ?? null };
}

async function withShortManagedSql(applicationName, taskFn) {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error(`DATABASE_URL environment variable is required for ${applicationName}.`);
  const bridge = await ensureDbBridgeForRun(dbUrl);
  const sql = createSqlClient(dbUrl, { applicationName: String(applicationName).slice(0, 63), max: resolvePgPoolMax() });
  try {
    return await taskFn(sql);
  } finally {
    await sql.end({ timeout: 2 }).catch(() => {});
    if (bridge.pid) { try { process.kill(bridge.pid, 'SIGTERM'); } catch (_) {} }
    if (bridge.pidFile) { try { fs.rmSync(bridge.pidFile, { force: true }); } catch (_) {} }
  }
}

async function emitStage0Outputs({ dueCount, hasDue, ranInline, shardCount, shards, manifestKey = '', resolvedCountry = 'US' }) {
  const { matrixJson: shardsJson } = serializeFleetMatrixJson(shards, { label: 'shards' });
  await writeGitHubOutput('due_count', String(dueCount));
  await writeGitHubOutput('has_due', hasDue ? 'true' : 'false');
  await writeGitHubOutput('ran_inline', ranInline ? 'true' : 'false');
  await writeGitHubOutput('shard_count', String(shardCount));
  await writeGitHubOutput('shards', shardsJson);
  await writeGitHubOutput('manifest_key', manifestKey || '');
  await writeGitHubOutput('resolved_country', resolvedCountry || 'US');
}

function appendMetricSummary(heading, rows) {
  appendStepSummary(`### ${heading}\n\n${renderMarkdownTable(['Metric', 'Value'], rows)}\n`);
}

async function runStage0({ mode, workspaceId, folderId, keywordId, clusterId, country, forceRefresh, triggerSource = '' }) {
  await runFleetLifecycle('taxonomy-harvester-stage0', async () => {
    const collected = await withShortManagedSql('pae-taxonomy-stage0', async (sql) => {
      const plan = await collectShardedGlobalDueTerms(sql, {
        mode, workspaceId, folderId, keywordId, clusterId, country, forceRefresh, triggerSource, workerIndex: 0, workerTotal: 1
      });
      const effCountry = normalizeHarvestCountry(country || plan.country);
      if (plan.globalDueCount === 0 && (folderId || mode === 'campaign_sync' || (mode === 'cluster_sync' && clusterId))) {
        await finalizeTaxonomyHarvest(sql, { slugs: [], mode, workspaceId, folderId, keywordId, clusterId, country: effCountry, processed: 0 });
      }
      let manifestKey = '';
      let persistedCount = 0;
      if (plan.globalDueCount > 0) {
        manifestKey = buildHarvestManifestSnapshotKey({ mode, workspaceId, folderId, keywordId, clusterId, country: effCountry });
        const saved = await saveHarvestManifestSnapshot(sql, { key: manifestKey, items: plan.shardDue, country: effCountry, mode, clusterId });
        if (!saved?.saved || Number(saved.count || 0) <= 0) {
          throw new Error(`Failed to persist taxonomy harvest manifest snapshot "${manifestKey}" (${effCountry}) for ${plan.globalDueCount} due term(s).`);
        }
        persistedCount = Number(saved.count);
      }
      const effectiveDue = Number(persistedCount || plan.globalDueCount || 0);
      const baseShardPlan = computeDynamicShardPlan(Math.max(1, effectiveDue), {
        triggerSource, keywordCount: Math.max(1, effectiveDue),
        isMegaCluster: mode === 'cluster_sync' || Boolean(clusterId), env: process.env
      });
      const overnightSync = (triggerSource === 'overnight' || effectiveDue > 0)
        ? await syncStage0OvernightHeartbeatOrCap(sql, {
            stage: 'taxonomy_harvester', workflowFile: 'taxonomy-harvester.yml', triggerSource,
            workspaceScope: workspaceId ?? 'all', githubRunId: process.env.GITHUB_RUN_ID || null,
            baseMaxShards: baseShardPlan.maxShards || MAX_TAXONOMY_SHARDS
          })
        : { maxShards: baseShardPlan.maxShards || MAX_TAXONOMY_SHARDS, capped: false };
      return { ...plan, effCountry, manifestKey, persistedCount, overnightSync };
    });

    const dueCount = Number(collected.persistedCount || collected.globalDueCount || 0);
    const shardPlan = computeDynamicShardPlan(dueCount, {
      triggerSource,
      keywordCount: dueCount,
      isMegaCluster: mode === 'cluster_sync' || Boolean(clusterId),
      maxShards: collected.overnightSync?.capped ? collected.overnightSync.maxShards : null,
      env: process.env
    });

    if (shardPlan.strategy === 'noop') {
      await notifyVpsCacheInvalidate({ workspaceId, folderId });
      await emitStage0Outputs({ dueCount: 0, hasDue: false, ranInline: false, shardCount: 0, shards: [], manifestKey: '', resolvedCountry: collected.effCountry });
      console.log(`[taxonomy-harvester:stage0] mode=${mode} country=${collected.effCountry} due=0 strategy=noop scopes=${collected.scopes.length} skippedManual=${collected.skippedManual}`);
      appendMetricSummary('Zero-Cookie Taxonomy Stage 0 (No-Op)', [
        ['Mode', `\`${mode}\``],
        ['Country', `\`${collected.effCountry}\``],
        ['Due Terms', `0 (fresh skipped: ${collected.freshSkipped})`],
        ['Strategy', '`noop` (0 shards)']
      ]);
      return;
    }

    const capMax = shardPlan.maxShards || MAX_TAXONOMY_SHARDS;
    await emitStage0Outputs({
      dueCount, hasDue: true, ranInline: false, shardCount: shardPlan.shardCount, shards: shardPlan.shards,
      manifestKey: collected.manifestKey, resolvedCountry: collected.effCountry
    });
    console.log(
      `[taxonomy-harvester:stage0] mode=${mode} country=${collected.effCountry} due=${dueCount} strategy=sharded lane=${shardPlan.lane} shards=${shardPlan.shardCount}/${capMax} ` +
      `trigger=${triggerSource || 'standalone'} manifestMode=trends_cache_snapshot manifestKey=${collected.manifestKey} ` +
      `scopes=${collected.scopes.length} skippedManual=${collected.skippedManual}`
    );
    appendMetricSummary('Zero-Cookie Taxonomy Stage 0 (Sharded Fleet Plan)', [
      ['Mode', `\`${mode}\``],
      ['Country', `\`${collected.effCountry}\``],
      ['Active Scopes', `${collected.scopes.length} (skipped manual: ${collected.skippedManual})`],
      ['Due Terms', `${dueCount} (fresh skipped: ${collected.freshSkipped})`],
      ['Dynamic Shards', `${shardPlan.shardCount} / ${capMax} (lane: \`${shardPlan.lane}\`)`],
      ['Manifest Store', `Deterministic snapshot (\`${collected.manifestKey}\`)`]
    ]);
  }, { requireDb: false, dbUrl: null, setDefaultDispatcher, worker: { defaultTotal: 1 }, skipStartupJitter: true });
}

async function runFromManifest({
  manifestKey, concurrency, partition, mode, workspaceId, folderId, clusterId, country,
  triggerSource = '',
  withShortManagedSqlFn = withShortManagedSql,
  loadManifestFn = loadHarvestManifestSnapshot,
  harvestFn = harvestTermsFromManifest,
  recordSignalFn = recordHarvestManifestShardSignal,
  appendSummaryFn = appendMetricSummary,
  overnightHeartbeatOptions = undefined
}) {
  if (!manifestKey) {
    throw new Error('MANIFEST_KEY (or --manifest-key) is required in --from-manifest mode.');
  }
  const effCountry = normalizeHarvestCountry(country);
  return await runFleetLifecycle('taxonomy-harvester-shard', async ({ signal, workerIndex, workerTotal, workerSlot }) => {
    const manifestItems = await withShortManagedSqlFn(`pae-taxonomy-snap-s${workerSlot}of${workerTotal}`, (sql) => (
      loadManifestFn(sql, { key: manifestKey, country: effCountry, required: true })
    ));
    const softWallClockMs = clampInt(
      process.env.TAXONOMY_SOFT_WALL_CLOCK_MS ?? process.env.SOFT_WALL_CLOCK_MS,
      TAXONOMY_SOFT_WALL_CLOCK_MS, 1000, 120 * 60 * 1000
    );
    const summary = await harvestFn(manifestItems, {
      workerIndex, workerTotal, concurrency, mode, workspaceId, folderId, clusterId, country: effCountry,
      softWallClockMs, signal,
      withWriteSqlFn: async (writeCb) => withShortManagedSqlFn(`pae-taxonomy-s${workerSlot}of${workerTotal}`, writeCb)
    });
    if (summary.soft_wall_clock_hit || summary.rate_limited || summary.aborted || summary.remaining_unprocessed > 0 || summary.transient_errors > 0) {
      try {
        await withShortManagedSqlFn(`pae-taxonomy-sig-s${workerSlot}of${workerTotal}`, (sql) => (
          recordSignalFn(sql, {
            key: manifestKey, country: effCountry, softWallClockHit: summary.soft_wall_clock_hit,
            rateLimited: summary.rate_limited, aborted: summary.aborted,
            transientErrors: summary.transient_errors, remainingUnprocessed: summary.remaining_unprocessed
          })
        ));
      } catch (sigErr) {
        if (isFatalPgSqlError(sigErr)) throw sigErr;
        console.warn(`[taxonomy-harvester:shard ${workerSlot}/${workerTotal}] Manifest signal update warning:`, redactCredentialSecrets(sigErr?.message || String(sigErr)));
      }
    }
    console.log(`[taxonomy-harvester:shard ${workerSlot}/${workerTotal}] Completed:`, JSON.stringify(summary));
    appendSummaryFn(`Zero-Cookie Taxonomy Shard ${workerSlot}/${workerTotal}`, [
      ['Shard Share', `${summary.shard_due_count} / ${summary.manifest_total} (deterministic snapshot)`],
      ['Harvested', `${summary.processed} (mapped: ${summary.mapped}, unmapped: ${summary.unmapped}, transient: ${summary.transient_errors})`],
      ['Cache Upserted', `${summary.cache_written} (flushed_batches: ${summary.flushed_batches || 0}, predicted_peaks: ${summary.predicted_peaks_written})`],
      ['Wall-Clock / Limit', summary.soft_wall_clock_hit ? `Soft exit (${summary.remaining_unprocessed} remaining for Pass 2/resume)` : (summary.rate_limited ? 'Rate-limited (stopped early safely)' : 'Completed')],
      ['Duration', `${(summary.duration_ms / 1000).toFixed(1)}s`]
    ]);
    if (
      summary.shard_due_count > 0 &&
      summary.mapped === 0 &&
      summary.unmapped === 0 &&
      summary.transient_errors > 0 &&
      !summary.aborted
    ) {
      throw new Error(
        `Taxonomy harvester shard ${workerSlot}/${workerTotal} failed 100% of due terms ` +
        `(0/${summary.shard_due_count} resolved, transient_errors=${summary.transient_errors})`
      );
    }
    return summary;
  }, {
    requireDb: false, dbUrl: null, setDefaultDispatcher,
    worker: { workerIndex: partition.workerIndex, workerTotal: partition.workerTotal, defaultTotal: 1 },
    overnightHeartbeat: {
      stage: 'taxonomy_harvester', triggerSource: triggerSource || process.env.TRIGGER_SOURCE || '', workspaceScope: workspaceId ?? 'all',
      withSqlFn: (cb) => withShortManagedSqlFn(`pae-taxonomy-hb-s${partition.workerIndex + 1}of${partition.workerTotal}`, cb),
      ...(overnightHeartbeatOptions && typeof overnightHeartbeatOptions === 'object' ? overnightHeartbeatOptions : {})
    }
  });
}

async function runFinalize({
  manifestKey, mode, workspaceId, folderId, keywordId, clusterId, country, triggerSource = '',
  stage1Result: explicitStage1Result = undefined,
  withShortManagedSqlFn = withShortManagedSql, loadManifestFn = loadHarvestManifestSnapshot,
  finalizeFn = finalizeTaxonomyHarvest, deleteManifestFn = deleteHarvestManifestSnapshot,
  notifyCacheFn = notifyVpsCacheInvalidate, writeOutputFn = writeGitHubOutput,
  appendSummaryFn = appendMetricSummary, overnightHeartbeatOptions = undefined
}) {
  const effCountry = normalizeHarvestCountry(country);
  const stage1Result = String(explicitStage1Result ?? process.env.STAGE1_RESULT ?? '').trim().toLowerCase();
  return await runFleetLifecycle('taxonomy-harvester-finalize', async () => {
    const result = await withShortManagedSqlFn('pae-taxonomy-finalize', async (sql) => {
      let items = [];
      let signals = { softWallClockHit: false, rateLimited: false, aborted: false, transientErrors: 0, remainingUnprocessed: 0 };
      if (manifestKey) {
        const snap = await loadManifestFn(sql, { key: manifestKey, country: effCountry, required: true, includeMeta: true });
        items = snap.items;
        signals = snap.signals;
      }
      const slugs = items.map((x) => x.slug).filter(Boolean);
      return await finalizeFn(sql, {
        slugs, mode, workspaceId, folderId, keywordId, clusterId, country: effCountry,
        processed: (folderId || clusterId) ? slugs.length : null,
        transientErrors: signals.transientErrors, rateLimited: signals.rateLimited,
        softWallClockHit: signals.softWallClockHit, aborted: signals.aborted,
        triggerSource, stage1Result, autoResume: true,
        skipEmptyReconcile: slugs.length === 0
      });
    });
    const resume = result.auto_resume || { needs_resume: false, resume_count: 0, max_resumes: 3, remaining_due: 0, capped: false, in_dag_resume: false };
    await writeOutputFn('needs_resume', resume.needs_resume ? 'true' : 'false');
    await writeOutputFn('resume_count', String(resume.resume_count || 0));
    await writeOutputFn('max_resumes', String(resume.max_resumes || 3));
    await writeOutputFn('remaining_due', String(resume.remaining_due || 0));
    await writeOutputFn('resume_capped', resume.capped ? 'true' : 'false');
    await notifyCacheFn({ workspaceId, folderId });
    console.log('[taxonomy-harvester:finalize] Completed:', JSON.stringify(result));
    const resumeLabel = resume.needs_resume
      ? (resume.in_dag_resume
          ? `In-DAG Pass 2 requested (remaining: ${resume.remaining_due}, external quota untouched: ${resume.resume_count}/${resume.max_resumes})`
          : `Queued (${resume.resume_count}/${resume.max_resumes}, remaining: ${resume.remaining_due})`)
      : (resume.reason === 'no_progress'
          ? `Halted (no progress, remaining: ${resume.remaining_due})`
          : (resume.capped ? `Capped (${resume.resume_count}/${resume.max_resumes}, remaining: ${resume.remaining_due})` : 'Complete'));
    appendSummaryFn('Zero-Cookie Taxonomy Stage 2 (Consolidated Finalize)', [
      ['Mode', `\`${mode}\``], ['Country', `\`${effCountry}\``],
      ['Harvested Slugs Checked', result.slugs_checked],
      ['Domain Back-Sync', `keywords: ${result.keywords_synced}, expansions: ${result.expansions_synced}, cluster_keywords: ${result.cluster_keywords_synced || 0}`],
      ['Folders Stamped', result.folders_stamped], ['Auto-Resume', resumeLabel]
    ]);
    if (manifestKey && (!stage1Result || stage1Result === 'success')) {
      try {
        await withShortManagedSqlFn('pae-taxonomy-finalize-cleanup', (sql) => deleteManifestFn(sql, { key: manifestKey, country: effCountry }));
      } catch (delErr) {
        if (isFatalPgSqlError(delErr)) throw delErr;
        console.warn('[taxonomy-harvester:finalize] Manifest delete warning:', redactCredentialSecrets(delErr?.message || String(delErr)));
      }
    }
    return result;
  }, {
    requireDb: false, dbUrl: null, worker: { defaultTotal: 1 }, skipStartupJitter: true,
    overnightHeartbeat: {
      stage: 'taxonomy_harvester', triggerSource: triggerSource || process.env.TRIGGER_SOURCE || '', workspaceScope: workspaceId ?? 'all',
      withSqlFn: (cb) => withShortManagedSqlFn('pae-taxonomy-finalize-hb', cb),
      ...(overnightHeartbeatOptions && typeof overnightHeartbeatOptions === 'object' ? overnightHeartbeatOptions : {})
    }
  });
}

async function main() {
  const { flags } = parseCliFlags(process.argv.slice(2), {
    booleanFlags: ['force-refresh', 'force', 'plan-only', 'stage0', 'from-manifest', 'finalize']
  });
  const rawMode = String(flags.mode || process.env.HARVEST_MODE || process.env.MODE || 'scheduled_due').trim().toLowerCase();
  const mode = VALID_MODES.has(rawMode) ? rawMode : 'scheduled_due';
  const workspaceId = parseOptionalWorkspaceId(flags['workspace-id'] ?? flags.workspace_id ?? process.env.WORKSPACE_ID);
  const folderId = parseOptionalPosInt(flags['folder-id'] ?? flags.folder_id ?? process.env.FOLDER_ID);
  const keywordId = parseOptionalPosInt(flags['keyword-id'] ?? flags.keyword_id ?? process.env.KEYWORD_ID);
  const clusterId = parseOptionalPosInt(flags['cluster-id'] ?? flags.cluster_id ?? process.env.CLUSTER_ID);
  const country = String(flags.country ?? process.env.COUNTRY ?? '').trim().toUpperCase();
  const forceRefresh = parseBoolFlag(flags['force-refresh'] ?? flags.force ?? process.env.FORCE_REFRESH, false);
  const concurrency = parseOptionalPosInt(flags.concurrency ?? process.env.CONCURRENCY) || 4;
  const triggerSource = String(flags['trigger-source'] ?? flags.trigger_source ?? process.env.TRIGGER_SOURCE ?? '').trim().toLowerCase();
  const manifestKey = String(flags['manifest-key'] ?? flags.manifest_key ?? process.env.MANIFEST_KEY ?? '').trim();

  if (parseBoolFlag(flags.stage0 ?? process.env.STAGE0, false) || parseBoolFlag(flags['plan-only'] ?? process.env.PLAN_ONLY, false)) {
    await runStage0({ mode, workspaceId, folderId, keywordId, clusterId, country, forceRefresh, triggerSource });
    return;
  }

  const partition = resolveWorkerPartition({
    workerIndex: parseOptionalNonNegInt(flags['worker-index'] ?? flags.worker_index),
    workerTotal: parseOptionalPosInt(flags['worker-total'] ?? flags.worker_total),
    defaultTotal: 1
  });

  if (parseBoolFlag(flags['from-manifest'] ?? process.env.FROM_MANIFEST, false)) {
    await runFromManifest({ manifestKey, concurrency, partition, mode, workspaceId, folderId, clusterId, country, triggerSource });
    return;
  }
  if (parseBoolFlag(flags.finalize ?? process.env.FINALIZE, false)) {
    await runFinalize({ manifestKey, mode, workspaceId, folderId, keywordId, clusterId, country, triggerSource });
    return;
  }

  await runFleetLifecycle('taxonomy-harvester', async ({ sql, signal, workerIndex, workerTotal, workerSlot }) => {
    const dbUrl = process.env.DATABASE_URL;
    const reconnectSqlFn = dbUrl
      ? () => createSqlClient(dbUrl, { applicationName: `pae-taxonomy-s${workerSlot}of${workerTotal}`.slice(0, 63), max: resolvePgPoolMax() })
      : null;
    const summary = await harvestTaxonomyForScope(sql, {
      mode, workspaceId, folderId, keywordId, clusterId, country, forceRefresh,
      workerIndex, workerTotal, concurrency, reconnectSqlFn, signal
    });
    console.log(`[taxonomy-harvester] Shard ${workerSlot}/${workerTotal} completed:`, JSON.stringify(summary));
  }, { setDefaultDispatcher, worker: { workerIndex: partition.workerIndex, workerTotal: partition.workerTotal, defaultTotal: 1 }, overnightHeartbeat: { triggerSource: triggerSource || process.env.TRIGGER_SOURCE || '', workspaceScope: workspaceId ?? 'all', withSqlFn: (cb) => withShortManagedSql('pae-taxonomy-hb', cb) } });
}

export { runFromManifest as runFromManifestForTest, runFinalize as runFinalizeForTest };

const isDirectRun = Boolean(
  process.argv[1] && (
    fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) ||
    process.argv[1].endsWith('taxonomy-harvester.mjs')
  )
);

if (isDirectRun) {
  main().catch((err) => {
    console.error('[taxonomy-harvester] Fatal error:', redactCredentialSecrets(err?.message || String(err)));
    process.exitCode = 1;
  });
}
