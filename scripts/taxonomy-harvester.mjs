#!/usr/bin/env node
/**
 * scripts/taxonomy-harvester.mjs
 *
 * Volume-Driven Dynamic 1..20 Runner Zero-Cookie Taxonomy Fleet CLI:
 * - `--stage0`: Plans due terms (ALL modes, `0` Pinterest HTTP scraping in Stage 0) and emits
 *   a bounded `< 220 KB` gzip+base64 manifest (or DB fallback) + `1..20` dynamic shards across all triggers.
 * - `--from-manifest`: Stage-1 shard worker (`0` discovery SQL when manifest present, `0` DB during HTTP, cache-only write).
 * - `--finalize`: Stage-2 consolidated domain back-sync, true folder summary & VPS cache invalidation.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSqlClient } from '../src/db/client.mjs';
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
import { collectShardedGlobalDueTerms } from './lib/taxonomy-harvester-queries.mjs';
import {
  harvestTaxonomyForScope,
  harvestTermsFromManifest,
  finalizeTaxonomyHarvest,
  notifyVpsCacheInvalidate
} from './lib/taxonomy-harvester-core.mjs';
import {
  MAX_TAXONOMY_SHARDS,
  encodeHarvestManifestBounded,
  decodeHarvestManifest,
  computeDynamicShardPlan
} from './lib/taxonomy-manifest-planner.mjs';
import { probePgWireHandshake } from './lib/db-ws-tunnel-client.mjs';
import { resolveTunnelTransportTier, runTunnelCliLauncher } from './lib/db-ws-tunnel-launcher.mjs';
import { ensureCloudflaredBinary } from './lib/db-cloudflared-binary.mjs';

const VALID_MODES = new Set(['scheduled_due', 'campaign_sync', 'keyword_sync', 'workspace_sync']);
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

  if (await probePgWireHandshake(targetHost, targetPort, 2_500)) {
    return { pid: null, pidFile: null };
  }
  if (plan.tier === 'unconfigured_loopback' && isTestEnv) {
    return { pid: null, pidFile: null };
  }

  const launched = await runTunnelCliLauncher({
    entryScriptPath: TUNNEL_LAUNCHER_PATH,
    argv: [],
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      PAE_TUNNEL_LISTEN_HOST: targetHost,
      PAE_TUNNEL_LISTEN_PORT: String(targetPort)
    },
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
    if (bridge.pid) {
      try { process.kill(bridge.pid, 'SIGTERM'); } catch (_) {}
    }
    if (bridge.pidFile) {
      try { fs.rmSync(bridge.pidFile, { force: true }); } catch (_) {}
    }
  }
}

async function emitStage0Outputs({ dueCount, hasDue, ranInline, shardCount, shards, manifestGzB64 }) {
  const { matrixJson: shardsJson } = serializeFleetMatrixJson(shards, { label: 'shards' });
  await writeGitHubOutput('due_count', String(dueCount));
  await writeGitHubOutput('has_due', hasDue ? 'true' : 'false');
  await writeGitHubOutput('ran_inline', ranInline ? 'true' : 'false');
  await writeGitHubOutput('shard_count', String(shardCount));
  await writeGitHubOutput('shards', shardsJson);
  await writeGitHubOutput('manifest_gz_b64', manifestGzB64 || '');
}

function appendMetricSummary(heading, rows) {
  appendStepSummary(`### ${heading}\n\n${renderMarkdownTable(['Metric', 'Value'], rows)}\n`);
}

async function runStage0({ mode, workspaceId, folderId, keywordId, forceRefresh, maxTerms, triggerSource = '' }) {
  await runFleetLifecycle('taxonomy-harvester-stage0', async () => {
    const collected = await withShortManagedSql('pae-taxonomy-stage0', async (sql) => {
      const plan = await collectShardedGlobalDueTerms(sql, {
        mode, workspaceId, folderId, keywordId, forceRefresh, maxTerms, triggerSource, workerIndex: 0, workerTotal: 1
      });
      if (plan.globalDueCount === 0 && (folderId || mode === 'campaign_sync')) {
        await finalizeTaxonomyHarvest(sql, { slugs: [], mode, workspaceId, folderId, keywordId, processed: 0 });
      }
      return plan;
    });

    const dueCount = Number(collected.globalDueCount || 0);
    const shardPlan = computeDynamicShardPlan(dueCount, { triggerSource, env: process.env });

    if (shardPlan.strategy === 'noop') {
      await notifyVpsCacheInvalidate({ workspaceId, folderId });
      await emitStage0Outputs({ dueCount: 0, hasDue: false, ranInline: false, shardCount: 0, shards: [], manifestGzB64: '' });
      console.log(`[taxonomy-harvester:stage0] mode=${mode} due=0 strategy=noop scopes=${collected.scopes.length} skippedManual=${collected.skippedManual}`);
      appendMetricSummary('Zero-Cookie Taxonomy Stage 0 (No-Op)', [
        ['Mode', `\`${mode}\``],
        ['Due Terms', `0 (fresh skipped: ${collected.freshSkipped})`],
        ['Strategy', '`noop` (0 shards)']
      ]);
      return;
    }

    const { manifestGzB64, bytes: manifestBytes, dbFallback } = encodeHarvestManifestBounded(collected.shardDue);
    const capMax = MAX_TAXONOMY_SHARDS;
    await emitStage0Outputs({
      dueCount, hasDue: true, ranInline: false,
      shardCount: shardPlan.shardCount, shards: shardPlan.shards, manifestGzB64
    });
    console.log(
      `[taxonomy-harvester:stage0] mode=${mode} due=${dueCount} strategy=sharded shards=${shardPlan.shardCount}/${capMax} ` +
      `trigger=${triggerSource || 'standalone'} manifestMode=${dbFallback ? 'db_fallback' : 'gzip_b64'} ` +
      `manifestBytes=${manifestBytes} scopes=${collected.scopes.length} skippedManual=${collected.skippedManual}`
    );
    appendMetricSummary('Zero-Cookie Taxonomy Stage 0 (Sharded Fleet Plan)', [
      ['Mode', `\`${mode}\``],
      ['Active Scopes', `${collected.scopes.length} (skipped manual: ${collected.skippedManual})`],
      ['Due Terms', `${dueCount} (fresh skipped: ${collected.freshSkipped})`],
      ['Dynamic Shards', `${shardPlan.shardCount} / ${capMax}`],
      ['Compressed Manifest', dbFallback ? 'DB fallback (>= 220 KiB)' : `${(manifestGzB64.length / 1024).toFixed(1)} KiB`]
    ]);
  }, { requireDb: false, dbUrl: null, setDefaultDispatcher, worker: { defaultTotal: 1 }, skipStartupJitter: true });
}

async function runFromManifest({ manifestGzB64, concurrency, partition, mode, workspaceId, folderId, keywordId, forceRefresh, maxTerms, triggerSource = '' }) {
  await runFleetLifecycle('taxonomy-harvester-shard', async ({ signal, workerIndex, workerTotal, workerSlot }) => {
    let manifestSource = manifestGzB64;
    let sliceIndex = workerIndex;
    let sliceTotal = workerTotal;
    if (!manifestSource) {
      const collected = await withShortManagedSql(`pae-taxonomy-plan-s${workerSlot}of${workerTotal}`, (sql) => (
        collectShardedGlobalDueTerms(sql, {
          mode, workspaceId, folderId, keywordId, forceRefresh, maxTerms, triggerSource, workerIndex, workerTotal
        })
      ));
      manifestSource = collected.shardDue;
      sliceIndex = 0;
      sliceTotal = 1;
    }
    const summary = await harvestTermsFromManifest(manifestSource, {
      workerIndex: sliceIndex, workerTotal: sliceTotal, concurrency, signal,
      withWriteSqlFn: async (writeCb) => withShortManagedSql(`pae-taxonomy-s${workerSlot}of${workerTotal}`, writeCb)
    });
    console.log(`[taxonomy-harvester:shard ${workerSlot}/${workerTotal}] Completed:`, JSON.stringify(summary));
    appendMetricSummary(`Zero-Cookie Taxonomy Shard ${workerSlot}/${workerTotal}`, [
      ['Shard Share', `${summary.shard_due_count} / ${summary.manifest_total} (${manifestGzB64 ? '0 discovery SQL' : 'DB fallback slice'})`],
      ['Harvested', `${summary.processed} (mapped: ${summary.mapped}, unmapped: ${summary.unmapped}, transient: ${summary.transient_errors})`],
      ['Cache Upserted', `${summary.cache_written} (0 domain UPDATEs)`],
      ['Rate Limited', summary.rate_limited ? 'Yes (stopped early safely)' : 'No'],
      ['Duration', `${(summary.duration_ms / 1000).toFixed(1)}s`]
    ]);
  }, {
    requireDb: false, dbUrl: null, setDefaultDispatcher,
    worker: { workerIndex: partition.workerIndex, workerTotal: partition.workerTotal, defaultTotal: 1 }
  });
}

async function runFinalize({ manifestGzB64, mode, workspaceId, folderId, keywordId }) {
  await runFleetLifecycle('taxonomy-harvester-finalize', async () => {
    const items = decodeHarvestManifest(manifestGzB64);
    const result = await withShortManagedSql('pae-taxonomy-finalize', async (sql) => {
      let slugs = items.map((x) => x.slug);
      if (slugs.length === 0) {
        const recentRows = await sql`
          SELECT filter_key AS slug
          FROM trends_cache
          WHERE cache_kind = 'interest_taxonomy' AND updated_at >= NOW() - INTERVAL '2 hours'
          ORDER BY updated_at DESC LIMIT 10000;
        `;
        slugs = (recentRows || []).map((r) => String(r.slug || '').trim()).filter(Boolean);
      }
      return finalizeTaxonomyHarvest(sql, { slugs, mode, workspaceId, folderId, keywordId, processed: folderId ? slugs.length : null });
    });
    await notifyVpsCacheInvalidate({ workspaceId, folderId });
    console.log('[taxonomy-harvester:finalize] Completed:', JSON.stringify(result));
    appendMetricSummary('Zero-Cookie Taxonomy Stage 2 (Consolidated Finalize)', [
      ['Mode', `\`${mode}\``],
      ['Harvested Slugs Checked', result.slugs_checked],
      ['Domain Back-Sync', `keywords: ${result.keywords_synced}, expansions: ${result.expansions_synced}`],
      ['Folders Stamped', result.folders_stamped]
    ]);
  }, { requireDb: false, dbUrl: null, worker: { defaultTotal: 1 }, skipStartupJitter: true });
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
  const forceRefresh = parseBoolFlag(flags['force-refresh'] ?? flags.force ?? process.env.FORCE_REFRESH, false);
  const maxTerms = parseOptionalPosInt(flags['max-terms'] ?? flags.max_terms ?? process.env.MAX_TERMS);
  const concurrency = parseOptionalPosInt(flags.concurrency ?? process.env.CONCURRENCY) || 4;
  const triggerSource = String(flags['trigger-source'] ?? flags.trigger_source ?? process.env.TRIGGER_SOURCE ?? '').trim().toLowerCase();
  const manifestGzB64 = String(flags['manifest-gz-b64'] ?? flags.manifest_gz_b64 ?? process.env.MANIFEST_GZ_B64 ?? '').trim();

  if (parseBoolFlag(flags.stage0 ?? process.env.STAGE0, false) || parseBoolFlag(flags['plan-only'] ?? process.env.PLAN_ONLY, false)) {
    await runStage0({ mode, workspaceId, folderId, keywordId, forceRefresh, maxTerms, triggerSource });
    return;
  }

  const partition = resolveWorkerPartition({
    workerIndex: parseOptionalNonNegInt(flags['worker-index'] ?? flags.worker_index),
    workerTotal: parseOptionalPosInt(flags['worker-total'] ?? flags.worker_total),
    defaultTotal: 1
  });

  if (parseBoolFlag(flags['from-manifest'] ?? process.env.FROM_MANIFEST, false)) {
    await runFromManifest({ manifestGzB64, concurrency, partition, mode, workspaceId, folderId, keywordId, forceRefresh, maxTerms, triggerSource });
    return;
  }
  if (parseBoolFlag(flags.finalize ?? process.env.FINALIZE, false)) {
    await runFinalize({ manifestGzB64, mode, workspaceId, folderId, keywordId });
    return;
  }

  await runFleetLifecycle('taxonomy-harvester', async ({ sql, signal, workerIndex, workerTotal, workerSlot }) => {
    const dbUrl = process.env.DATABASE_URL;
    const reconnectSqlFn = dbUrl
      ? () => createSqlClient(dbUrl, { applicationName: `pae-taxonomy-s${workerSlot}of${workerTotal}`.slice(0, 63), max: resolvePgPoolMax() })
      : null;
    const summary = await harvestTaxonomyForScope(sql, {
      mode, workspaceId, folderId, keywordId, forceRefresh, maxTerms,
      workerIndex, workerTotal, concurrency, reconnectSqlFn, signal
    });
    console.log(`[taxonomy-harvester] Shard ${workerSlot}/${workerTotal} completed:`, JSON.stringify(summary));
  }, { setDefaultDispatcher, worker: { workerIndex: partition.workerIndex, workerTotal: partition.workerTotal, defaultTotal: 1 } });
}

main().catch((err) => {
  console.error('[taxonomy-harvester] Fatal error:', err?.message || String(err));
  process.exitCode = 1;
});
