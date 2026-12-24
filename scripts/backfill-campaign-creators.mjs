#!/usr/bin/env node
/**
 * scripts/backfill-campaign-creators.mjs
 *
 * Safe, Idempotent, Zero-Crawl Unified 5-Surface x 4-Column Campaign Creators Backfill & Ghost-Cleanup CLI.
 * - Zero Pinterest HTTP fetches, zero cookies, symmetric `WS1 === WSN`.
 * - Defaults strictly to `--dry-run` (0 DB writes) unless `--apply` is explicitly supplied
 *   (and `--dry-run` wins fail-safe if both flags are passed).
 *
 * Examples:
 *   node scripts/backfill-campaign-creators.mjs --dry-run
 *   node scripts/backfill-campaign-creators.mjs --dry-run --workspace-id=1 --folder-id=5
 *   node scripts/backfill-campaign-creators.mjs --apply
 *   node scripts/backfill-campaign-creators.mjs --apply --workspace-id=1 --folder-id=5
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import {
  clampInt,
  parseBoolFlag,
  parseOptionalPositiveInt,
  parseOptionalWorkspaceId
} from './lib/fleet-matrix.mjs';
import { parseCliFlags, runFleetLifecycle } from './lib/fleet-runner.mjs';
import { runCampaignCreatorsBackfillAndCleanup } from './lib/creator-profile-metrics-backfill.mjs';

function parseBackfillCliArgs(argv = process.argv.slice(2), env = process.env) {
  const { flags } = parseCliFlags(argv, {
    booleanFlags: ['dry-run', 'apply', 'skip-backfill', 'skip-cleanup', 'inspect-folder']
  });
  const explicitDryRun = parseBoolFlag(flags['dry-run'] ?? flags.dry_run, false);
  const explicitApply = parseBoolFlag(flags.apply ?? env.BACKFILL_APPLY, false);
  const dryRun = explicitDryRun || !explicitApply;
  const workspaceId = parseOptionalWorkspaceId(flags['workspace-id'] ?? flags.workspace_id ?? env.WORKSPACE_ID);
  const folderId = parseOptionalPositiveInt(flags['folder-id'] ?? flags.folder_id ?? env.FOLDER_ID, 'FOLDER_ID');
  const skipBackfill = parseBoolFlag(flags['skip-backfill'] ?? flags.skip_backfill, false);
  const skipCleanup = parseBoolFlag(flags['skip-cleanup'] ?? flags.skip_cleanup, false);
  const inspectFolder = parseBoolFlag(flags['inspect-folder'] ?? flags.inspect_folder, false);
  return { dryRun, apply: !dryRun, workspaceId, folderId, skipBackfill, skipCleanup, inspectFolder };
}

async function runBackfillCli(sql, cfg) {
  const modeTag = cfg.dryRun ? 'DRY-RUN' : 'APPLY';
  const res = await runCampaignCreatorsBackfillAndCleanup(sql, cfg);
  const bfCount = cfg.dryRun ? Number(res.backfill?.candidates || 0) : Number(res.backfill?.linked || 0);
  const ghCount = cfg.dryRun ? Number(res.cleanup?.candidates || 0) : Number(res.cleanup?.deleted || 0);
  console.log(
    `[BackfillCampaignCreators:${modeTag}] ws=${cfg.workspaceId ?? 'all'} folder=${cfg.folderId ?? 'all'} ` +
    `backfill_${cfg.dryRun ? 'candidates' : 'linked'}=${bfCount} (folders=${(res.backfill?.folder_ids || []).length}) ` +
    `ghost_${cfg.dryRun ? 'candidates' : 'deleted'}=${ghCount} (folders=${(res.cleanup?.folder_ids || []).length}) ` +
    `orphans_reaped=${Number(res.cleanup?.orphans_reaped || 0)}` +
    (res.inspected_handles_count !== undefined ? ` inspected_handles=${res.inspected_handles_count}` : '')
  );
  if (cfg.dryRun && Array.isArray(res.cleanup?.sample_usernames) && res.cleanup.sample_usernames.length > 0) {
    console.log(`[BackfillCampaignCreators:DRY-RUN] sample_ghost_handles=${res.cleanup.sample_usernames.join(',')}`);
  }
  return res;
}

export {
  parseBackfillCliArgs as parseBackfillCliArgsForTest,
  runBackfillCli as runBackfillCliForTest
};

const isDirectRun = Boolean(
  process.argv[1] && (
    fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) ||
    process.argv[1].endsWith('backfill-campaign-creators.mjs')
  )
);

if (isDirectRun) {
  const cliCfg = parseBackfillCliArgs(process.argv.slice(2), process.env);
  runFleetLifecycle(
    'backfill-campaign-creators',
    async ({ sql }) => await runBackfillCli(sql, cliCfg),
    {
      enableHttpKeepAlive: false,
      sqlOptions: {
        max: clampInt(process.env.PG_POOL_MAX, 2, 1, 4),
        connection: { statement_timeout: 120000 }
      },
      skipStartupJitter: true
    }
  ).catch((err) => {
    console.error('[BackfillCampaignCreators] Fatal:', redactSecrets(err?.message || String(err)));
    process.exit(1);
  });
}
