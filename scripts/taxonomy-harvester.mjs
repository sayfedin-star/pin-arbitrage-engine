#!/usr/bin/env node
/**
 * scripts/taxonomy-harvester.mjs
 *
 * Zero-Cookie 20-Worker Sharded GitHub Actions & CLI Pinterest Interest Taxonomy Harvester (`< 210 LOC`).
 * - `--plan-only`: counts due terms and emits dynamic `1..20` shard matrix to `$GITHUB_OUTPUT` (0 artifacts).
 * - Worker mode: enables Undici keep-alive pooling (`setDefaultDispatcher`), releases PostgreSQL before
 *   Phase-2 HTTP polling (`reconnectSqlFn`), and reconnects briefly in Phase 3 for batched HOT writes.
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
import { harvestTaxonomyForScope } from './lib/taxonomy-harvester-core.mjs';

const VALID_MODES = new Set(['scheduled_due', 'campaign_sync', 'keyword_sync', 'workspace_sync']);
const TERMS_PER_SHARD = 120;
const MAX_SHARDS = 20;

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

async function runPlanOnly({ mode, workspaceId, folderId, keywordId, forceRefresh, maxTerms }) {
  await runFleetLifecycle('taxonomy-harvester-plan', async ({ sql }) => {
    const plan = await collectShardedGlobalDueTerms(sql, {
      mode,
      workspaceId,
      folderId,
      keywordId,
      forceRefresh,
      maxTerms,
      workerIndex: 0,
      workerTotal: 1
    });

    const dueCount = Number(plan.globalDueCount || 0);
    const hasDue = dueCount > 0;
    const shardCount = hasDue ? Math.max(1, Math.min(MAX_SHARDS, Math.ceil(dueCount / TERMS_PER_SHARD))) : 0;
    const shards = Array.from({ length: shardCount }, (_, idx) => ({
      worker_index: idx,
      worker_total: shardCount,
      shard_slot: idx + 1
    }));

    await writeGitHubOutput('has_due', hasDue ? 'true' : 'false');
    await writeGitHubOutput('due_count', String(dueCount));
    await writeGitHubOutput('shard_count', String(shardCount));
    await writeGitHubOutput('shards', JSON.stringify(shards));

    console.log(
      `[taxonomy-harvester:plan] mode=${mode} scopes=${plan.scopes.length} ` +
      `skippedManual=${plan.skippedManual} due=${dueCount} shards=${shardCount}`
    );
    appendStepSummary(
      `### Zero-Cookie Taxonomy Fleet Plan\n\n` +
      `| Metric | Value |\n| --- | --- |\n` +
      `| Mode | \`${mode}\` |\n` +
      `| Active Scopes | ${plan.scopes.length} (skipped manual: ${plan.skippedManual}) |\n` +
      `| Due Terms | ${dueCount} (fresh skipped: ${plan.freshSkipped}) |\n` +
      `| Dynamic Shards | ${shardCount} / ${MAX_SHARDS} |\n\n`
    );
  }, { worker: { defaultTotal: 1 }, skipStartupJitter: true });
}

async function main() {
  const { flags } = parseCliFlags(process.argv.slice(2), {
    booleanFlags: ['force-refresh', 'force', 'plan-only']
  });
  const rawMode = String(flags.mode || process.env.HARVEST_MODE || process.env.MODE || 'scheduled_due').trim().toLowerCase();
  const mode = VALID_MODES.has(rawMode) ? rawMode : 'scheduled_due';
  const workspaceId = parseOptionalWorkspaceId(flags['workspace-id'] ?? flags.workspace_id ?? process.env.WORKSPACE_ID);
  const folderId = parseOptionalPosInt(flags['folder-id'] ?? flags.folder_id ?? process.env.FOLDER_ID);
  const keywordId = parseOptionalPosInt(flags['keyword-id'] ?? flags.keyword_id ?? process.env.KEYWORD_ID);
  const forceRefresh = parseBoolFlag(flags['force-refresh'] ?? flags.force ?? process.env.FORCE_REFRESH, false);
  const maxTerms = parseOptionalPosInt(flags['max-terms'] ?? flags.max_terms ?? process.env.MAX_TERMS);
  const concurrency = parseOptionalPosInt(flags.concurrency ?? process.env.CONCURRENCY) || 4;
  const planOnly = parseBoolFlag(flags['plan-only'] ?? process.env.PLAN_ONLY, false);

  if (planOnly) {
    await runPlanOnly({ mode, workspaceId, folderId, keywordId, forceRefresh, maxTerms });
    return;
  }

  const cliWorkerIndex = parseOptionalNonNegInt(flags['worker-index'] ?? flags.worker_index);
  const cliWorkerTotal = parseOptionalPosInt(flags['worker-total'] ?? flags.worker_total);
  const partition = resolveWorkerPartition({
    workerIndex: cliWorkerIndex,
    workerTotal: cliWorkerTotal,
    defaultTotal: 1
  });

  await runFleetLifecycle('taxonomy-harvester', async ({ sql, signal, workerIndex, workerTotal, workerSlot }) => {
    const dbUrl = process.env.DATABASE_URL;
    const reconnectSqlFn = dbUrl
      ? () => createSqlClient(dbUrl, {
          applicationName: `pae-taxonomy-s${workerSlot}of${workerTotal}`.slice(0, 63),
          max: 2
        })
      : null;

    console.log(
      `[taxonomy-harvester] Starting Zero-Cookie shard ${workerSlot}/${workerTotal}: ` +
      `mode=${mode} workspace=${workspaceId ?? 'all'} folder=${folderId ?? 'none'} ` +
      `keyword=${keywordId ?? 'none'} force=${forceRefresh} maxTerms=${maxTerms ?? 'auto'} conc=${concurrency}`
    );

    const summary = await harvestTaxonomyForScope(sql, {
      mode,
      workspaceId,
      folderId,
      keywordId,
      forceRefresh,
      maxTerms,
      workerIndex,
      workerTotal,
      concurrency,
      reconnectSqlFn,
      signal
    });

    console.log(`[taxonomy-harvester] Shard ${workerSlot}/${workerTotal} completed:`, JSON.stringify(summary));
    appendStepSummary(
      `### Zero-Cookie Taxonomy Harvester · Shard ${workerSlot}/${workerTotal}\n\n` +
      `| Metric | Value |\n| --- | --- |\n` +
      `| Mode | \`${summary.mode}\` |\n` +
      `| Scopes | ${summary.scopes_processed} / ${summary.scopes_total} (skipped manual: ${summary.skipped_manual_scopes}) |\n` +
      `| Shard Due / Global Due | ${summary.shard_due_count} / ${summary.global_due_count} (fresh skipped: ${summary.fresh_skipped}) |\n` +
      `| Harvested | ${summary.processed} (mapped: ${summary.mapped}, unmapped: ${summary.unmapped}, transient: ${summary.transient_errors}) |\n` +
      `| Domain Syncs | keywords: ${summary.keywords_synced}, expansions: ${summary.expansions_synced} |\n` +
      `| Rate Limited | ${summary.rate_limited ? 'Yes (stopped early safely)' : 'No'} |\n` +
      `| Duration | ${(summary.duration_ms / 1000).toFixed(1)}s |\n\n`
    );
  }, {
    setDefaultDispatcher,
    worker: {
      workerIndex: partition.workerIndex,
      workerTotal: partition.workerTotal,
      defaultTotal: 1
    }
  });
}

main().catch((err) => {
  console.error('[taxonomy-harvester] Fatal error:', err?.message || String(err));
  process.exitCode = 1;
});
