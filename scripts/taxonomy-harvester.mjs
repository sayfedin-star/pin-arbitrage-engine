#!/usr/bin/env node
/**
 * scripts/taxonomy-harvester.mjs
 *
 * Zero-Cookie GitHub Actions & CLI Pinterest Interest Taxonomy Harvester (`< 120 LOC`).
 * Runs via `runFleetLifecycle` with InstaBox activity lease and bounded `PG_POOL_MAX=2`.
 */

import {
  runFleetLifecycle,
  parseCliFlags,
  parseOptionalWorkspaceId,
  appendStepSummary
} from './lib/fleet-runner.mjs';
import { harvestTaxonomyForScope } from './lib/taxonomy-harvester-core.mjs';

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

function parseBoolFlag(raw, fallback = false) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
}

async function main() {
  const { flags } = parseCliFlags(process.argv.slice(2), { booleanFlags: ['force-refresh', 'force'] });
  const rawMode = String(flags.mode || process.env.HARVEST_MODE || process.env.MODE || 'scheduled_due').trim().toLowerCase();
  const mode = VALID_MODES.has(rawMode) ? rawMode : 'scheduled_due';
  const workspaceId = parseOptionalWorkspaceId(flags['workspace-id'] ?? flags.workspace_id ?? process.env.WORKSPACE_ID);
  const folderId = parseOptionalPosInt(flags['folder-id'] ?? flags.folder_id ?? process.env.FOLDER_ID);
  const keywordId = parseOptionalPosInt(flags['keyword-id'] ?? flags.keyword_id ?? process.env.KEYWORD_ID);
  const forceRefresh = parseBoolFlag(flags['force-refresh'] ?? flags.force ?? process.env.FORCE_REFRESH, false);
  const maxTerms = parseOptionalPosInt(flags['max-terms'] ?? flags.max_terms ?? process.env.MAX_TERMS) || 500;

  await runFleetLifecycle('taxonomy-harvester', async ({ sql, signal }) => {
    console.log(
      `[taxonomy-harvester] Starting Zero-Cookie run: mode=${mode} workspace=${workspaceId ?? 'all'} ` +
      `folder=${folderId ?? 'none'} keyword=${keywordId ?? 'none'} force=${forceRefresh} maxTerms=${maxTerms}`
    );

    const summary = await harvestTaxonomyForScope(sql, {
      mode,
      workspaceId,
      folderId,
      keywordId,
      forceRefresh,
      maxTerms,
      signal
    });

    console.log('[taxonomy-harvester] Completed:', JSON.stringify(summary));
    appendStepSummary(
      `### Zero-Cookie Pinterest Taxonomy Harvester\n\n` +
      `| Metric | Value |\n| --- | --- |\n` +
      `| Mode | \`${summary.mode}\` |\n` +
      `| Scopes Processed | ${summary.scopes_processed} / ${summary.scopes_total} (skipped manual: ${summary.skipped_manual_scopes}) |\n` +
      `| Candidates Seen | ${summary.candidates_seen} (fresh skipped: ${summary.fresh_skipped}) |\n` +
      `| Harvested | ${summary.processed} (mapped: ${summary.mapped}, unmapped: ${summary.unmapped}, transient: ${summary.transient_errors}) |\n` +
      `| Domain Syncs | keywords: ${summary.keywords_synced}, expansions: ${summary.expansions_synced} |\n` +
      `| Rate Limited | ${summary.rate_limited ? 'Yes (stopped early safely)' : 'No'} |\n` +
      `| Duration | ${(summary.duration_ms / 1000).toFixed(1)}s |\n\n`
    );
  });
}

main().catch((err) => {
  console.error('[taxonomy-harvester] Fatal error:', err?.message || String(err));
  process.exitCode = 1;
});
