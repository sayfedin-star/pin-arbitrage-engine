#!/usr/bin/env node
/**
 * scripts/taxonomy-harvester.mjs
 *
 * Volume-Driven Dynamic 1..20 Runner Zero-Cookie Taxonomy Fleet CLI (`< 280 LOC`):
 * - `--stage0`: Plans due terms (ALL modes), runs inline when `1..200`, or emits gzip+base64
 *   manifest + `2..20` shard matrix when `> 200`, with deterministic `cloudflared` teardown.
 * - `--from-manifest`: Stage-1 shard worker (`0` discovery SQL, `0` DB during HTTP, cache-only write).
 * - `--finalize`: Stage-2 consolidated domain back-sync, true folder summary & VPS cache invalidation.
 */

import { createSqlClient } from '../src/db/client.mjs';
import { setDefaultDispatcher } from '../src/core/pinterest/client.mjs';
import {
  runFleetLifecycle,
  parseCliFlags,
  parseOptionalWorkspaceId,
  resolveWorkerPartition,
  writeGitHubOutput,
  appendStepSummary
} from './lib/fleet-runner.mjs';
import { collectShardedGlobalDueTerms } from './lib/taxonomy-harvester-queries.mjs';
import {
  harvestTaxonomyForScope,
  harvestTermsFromManifest,
  finalizeTaxonomyHarvest,
  notifyVpsCacheInvalidate
} from './lib/taxonomy-harvester-core.mjs';
import {
  encodeHarvestManifest,
  decodeHarvestManifest,
  computeDynamicShardPlan,
  withManagedCloudflaredTunnel
} from './lib/taxonomy-harvester-tunnel.mjs';

const VALID_MODES = new Set(['scheduled_due', 'campaign_sync', 'keyword_sync', 'workspace_sync']);

function parseOptionalPosInt(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) throw new RangeError(`Expected positive integer, received "${raw}".`);
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) throw new RangeError(`Expected positive integer, received "${raw}".`);
  return n;
}

function parseOptionalNonNegInt(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) throw new RangeError(`Expected non-negative integer, received "${raw}".`);
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`Expected non-negative integer, received "${raw}".`);
  return n;
}

function parseBoolFlag(raw, fallback = false) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
}

async function withShortManagedSql(applicationName, taskFn) {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error(`DATABASE_URL environment variable is required for ${applicationName}.`);
  return await withManagedCloudflaredTunnel(async () => {
    const sql = createSqlClient(dbUrl, { applicationName: String(applicationName).slice(0, 63), max: 2 });
    try {
      return await taskFn(sql);
    } finally {
      await sql.end({ timeout: 2 }).catch(() => {});
    }
  });
}

async function emitStage0Outputs({ dueCount, hasDue, ranInline, shardCount, shards, manifestGzB64 }) {
  await writeGitHubOutput('due_count', String(dueCount));
  await writeGitHubOutput('has_due', hasDue ? 'true' : 'false');
  await writeGitHubOutput('ran_inline', ranInline ? 'true' : 'false');
  await writeGitHubOutput('shard_count', String(shardCount));
  await writeGitHubOutput('shards', JSON.stringify(shards));
  await writeGitHubOutput('manifest_gz_b64', manifestGzB64 || '');
}

async function runStage0({ mode, workspaceId, folderId, keywordId, forceRefresh, maxTerms, concurrency, planOnly = false }) {
  await runFleetLifecycle('taxonomy-harvester-stage0', async ({ signal }) => {
    const collected = await withShortManagedSql('pae-taxonomy-stage0', async (sql) => {
      const plan = await collectShardedGlobalDueTerms(sql, {
        mode, workspaceId, folderId, keywordId, forceRefresh, maxTerms, workerIndex: 0, workerTotal: 1
      });
      if (plan.globalDueCount === 0 && (folderId || mode === 'campaign_sync')) {
        await finalizeTaxonomyHarvest(sql, { slugs: [], mode, workspaceId, folderId, keywordId, processed: 0 });
      }
      return plan;
    });

    const dueCount = Number(collected.globalDueCount || 0);
    const shardPlan = computeDynamicShardPlan(dueCount, { inlineMax: planOnly ? 0 : 200, targetPerShard: 100, maxShards: 20 });

    if (shardPlan.strategy === 'noop') {
      await notifyVpsCacheInvalidate({ workspaceId, folderId });
      await emitStage0Outputs({ dueCount: 0, hasDue: false, ranInline: false, shardCount: 0, shards: [], manifestGzB64: '' });
      console.log(`[taxonomy-harvester:stage0] mode=${mode} due=0 strategy=noop scopes=${collected.scopes.length} skippedManual=${collected.skippedManual}`);
      appendStepSummary(`### Zero-Cookie Taxonomy Stage 0 (No-Op)\n\n| Metric | Value |\n| --- | --- |\n| Mode | \`${mode}\` |\n| Due Terms | 0 (fresh skipped: ${collected.freshSkipped}) |\n| Strategy | \`noop\` (0 shards) |\n\n`);
      return;
    }

    if (shardPlan.strategy === 'inline') {
      console.log(`[taxonomy-harvester:stage0] mode=${mode} due=${dueCount} strategy=inline (0 DB connections during HTTP harvest)`);
      const harvestSummary = await harvestTermsFromManifest(collected.shardDue, {
        workerIndex: 0,
        workerTotal: 1,
        concurrency,
        signal,
        withWriteSqlFn: async (writeCb, stats) => withShortManagedSql('pae-taxonomy-inline-write', async (sql) => {
          const written = await writeCb(sql);
          await finalizeTaxonomyHarvest(sql, {
            slugs: collected.shardDue.map((x) => x.slug),
            mode, workspaceId, folderId, keywordId,
            processed: stats?.processed ?? collected.shardDue.length,
            transientErrors: stats?.transient_errors ?? 0,
            rateLimited: Boolean(stats?.rate_limited)
          });
          return written;
        })
      });
      if (harvestSummary.cache_written === 0) {
        await withShortManagedSql('pae-taxonomy-inline-finalize', async (sql) => {
          await finalizeTaxonomyHarvest(sql, {
            slugs: [], mode, workspaceId, folderId, keywordId,
            processed: harvestSummary.processed,
            transientErrors: harvestSummary.transient_errors,
            rateLimited: harvestSummary.rate_limited
          });
        });
      }
      await notifyVpsCacheInvalidate({ workspaceId, folderId });
      await emitStage0Outputs({ dueCount, hasDue: true, ranInline: true, shardCount: 0, shards: [], manifestGzB64: '' });
      console.log(`[taxonomy-harvester:stage0] Inline completed:`, JSON.stringify(harvestSummary));
      appendStepSummary(
        `### Zero-Cookie Taxonomy Stage 0 (Inline)\n\n| Metric | Value |\n| --- | --- |\n` +
        `| Mode | \`${mode}\` |\n| Due Terms | ${dueCount} (fresh skipped: ${collected.freshSkipped}) |\n` +
        `| Harvested | ${harvestSummary.processed} (mapped: ${harvestSummary.mapped}, unmapped: ${harvestSummary.unmapped}, transient: ${harvestSummary.transient_errors}) |\n` +
        `| Shards Spawned | 0 (inline) |\n| Duration | ${(harvestSummary.duration_ms / 1000).toFixed(1)}s |\n\n`
      );
      return;
    }

    const manifestGzB64 = encodeHarvestManifest(collected.shardDue);
    await emitStage0Outputs({
      dueCount,
      hasDue: true,
      ranInline: false,
      shardCount: shardPlan.shardCount,
      shards: shardPlan.shards,
      manifestGzB64
    });
    console.log(
      `[taxonomy-harvester:stage0] mode=${mode} due=${dueCount} strategy=sharded shards=${shardPlan.shardCount} ` +
      `manifestBytes=${manifestGzB64.length} scopes=${collected.scopes.length} skippedManual=${collected.skippedManual}`
    );
    appendStepSummary(
      `### Zero-Cookie Taxonomy Stage 0 (Sharded Fleet Plan)\n\n| Metric | Value |\n| --- | --- |\n` +
      `| Mode | \`${mode}\` |\n| Active Scopes | ${collected.scopes.length} (skipped manual: ${collected.skippedManual}) |\n` +
      `| Due Terms | ${dueCount} (fresh skipped: ${collected.freshSkipped}) |\n` +
      `| Dynamic Shards | ${shardPlan.shardCount} / 20 |\n| Compressed Manifest | ${(manifestGzB64.length / 1024).toFixed(1)} KiB |\n\n`
    );
  }, { requireDb: false, dbUrl: null, setDefaultDispatcher, worker: { defaultTotal: 1 }, skipStartupJitter: true });
}

async function runFromManifest({ manifestGzB64, concurrency, partition }) {
  await runFleetLifecycle('taxonomy-harvester-shard', async ({ signal, workerIndex, workerTotal, workerSlot }) => {
    const summary = await harvestTermsFromManifest(manifestGzB64, {
      workerIndex,
      workerTotal,
      concurrency,
      signal,
      withWriteSqlFn: async (writeCb) => withShortManagedSql(`pae-taxonomy-s${workerSlot}of${workerTotal}`, writeCb)
    });
    console.log(`[taxonomy-harvester:shard ${workerSlot}/${workerTotal}] Completed:`, JSON.stringify(summary));
    appendStepSummary(
      `### Zero-Cookie Taxonomy Shard ${workerSlot}/${workerTotal}\n\n| Metric | Value |\n| --- | --- |\n` +
      `| Shard Share | ${summary.shard_due_count} / ${summary.manifest_total} (0 discovery SQL) |\n` +
      `| Harvested | ${summary.processed} (mapped: ${summary.mapped}, unmapped: ${summary.unmapped}, transient: ${summary.transient_errors}) |\n` +
      `| Cache Upserted | ${summary.cache_written} (0 domain UPDATEs) |\n` +
      `| Rate Limited | ${summary.rate_limited ? 'Yes (stopped early safely)' : 'No'} |\n` +
      `| Duration | ${(summary.duration_ms / 1000).toFixed(1)}s |\n\n`
    );
  }, {
    requireDb: false,
    dbUrl: null,
    setDefaultDispatcher,
    worker: { workerIndex: partition.workerIndex, workerTotal: partition.workerTotal, defaultTotal: 1 }
  });
}

async function runFinalize({ manifestGzB64, mode, workspaceId, folderId, keywordId }) {
  await runFleetLifecycle('taxonomy-harvester-finalize', async () => {
    const items = decodeHarvestManifest(manifestGzB64);
    const slugs = items.map((x) => x.slug);
    const result = await withShortManagedSql('pae-taxonomy-finalize', async (sql) => (
      finalizeTaxonomyHarvest(sql, { slugs, mode, workspaceId, folderId, keywordId, processed: folderId ? slugs.length : null })
    ));
    await notifyVpsCacheInvalidate({ workspaceId, folderId });
    console.log('[taxonomy-harvester:finalize] Completed:', JSON.stringify(result));
    appendStepSummary(
      `### Zero-Cookie Taxonomy Stage 2 (Consolidated Finalize)\n\n| Metric | Value |\n| --- | --- |\n` +
      `| Mode | \`${mode}\` |\n| Harvested Slugs Checked | ${result.slugs_checked} |\n` +
      `| Domain Back-Sync | keywords: ${result.keywords_synced}, expansions: ${result.expansions_synced} |\n` +
      `| Folders Stamped | ${result.folders_stamped} |\n\n`
    );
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
  const manifestGzB64 = String(flags['manifest-gz-b64'] ?? flags.manifest_gz_b64 ?? process.env.MANIFEST_GZ_B64 ?? '').trim();

  if (parseBoolFlag(flags.stage0 ?? process.env.STAGE0, false)) {
    await runStage0({ mode, workspaceId, folderId, keywordId, forceRefresh, maxTerms, concurrency });
    return;
  }
  if (parseBoolFlag(flags['plan-only'] ?? process.env.PLAN_ONLY, false)) {
    await runStage0({ mode, workspaceId, folderId, keywordId, forceRefresh, maxTerms, concurrency, planOnly: true });
    return;
  }

  const partition = resolveWorkerPartition({
    workerIndex: parseOptionalNonNegInt(flags['worker-index'] ?? flags.worker_index),
    workerTotal: parseOptionalPosInt(flags['worker-total'] ?? flags.worker_total),
    defaultTotal: 1
  });

  if (parseBoolFlag(flags['from-manifest'] ?? process.env.FROM_MANIFEST, false)) {
    await runFromManifest({ manifestGzB64, concurrency, partition });
    return;
  }
  if (parseBoolFlag(flags.finalize ?? process.env.FINALIZE, false)) {
    await runFinalize({ manifestGzB64, mode, workspaceId, folderId, keywordId });
    return;
  }

  await runFleetLifecycle('taxonomy-harvester', async ({ sql, signal, workerIndex, workerTotal, workerSlot }) => {
    const dbUrl = process.env.DATABASE_URL;
    const reconnectSqlFn = dbUrl
      ? () => createSqlClient(dbUrl, { applicationName: `pae-taxonomy-s${workerSlot}of${workerTotal}`.slice(0, 63), max: 2 })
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
