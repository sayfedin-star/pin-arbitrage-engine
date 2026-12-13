/**
 * tests/83-phase3b-enrichment-resilience.test.mjs
 *
 * Thin behavioral test entrypoint (< 50 LOC) for Phase 3B Pillar 3B-4 & Pillar 3B-5:
 * - Multi-tier WHOIS age resolution, linkless bypass, NULL-wipe immunity & 24h failed cooldown
 * - Ads.txt parser rules, 200-HTML/SPA/WAF-header immunity & Sacred Non-Overwrite Law
 * - Unified 24h failed/shielded cooldown across all 4 layers, manual re-scan anti-abuse & CLI workspace scoping
 * - Pillar 3B-5 Index-Only (workspace_id, domain) distinct external-domain lookups
 */

import { describe, it } from 'node:test';

import {
  runWhoisMultiTierAndNullWipeTests,
  runAdsTxtHtmlImmunityAndNonOverwriteTests,
  runFourLayerCooldownCliAndIndexOnlyTests
} from './helpers/phase3b-enrichment-resilience-tests.mjs';

describe('83. Phase 3B Pillar 3B-4 & 3B-5 — Enrichment Resilience, 200-HTML Immunity & Index-Only Rollup Lookups', () => {
  it('enforces 4-tier WHOIS resolution order, 2 MiB crt.sh cap, linkless bypass, NULL-wipe immunity, and 24h failed cooldown', async () => {
    await runWhoisMultiTierAndNullWipeTests();
  });

  it('enforces ads.txt comment/managerdomain/DIRECT precedence, 200-HTML/WAF immunity, clean 404/410 rules, and Sacred Non-Overwrite Law', async () => {
    await runAdsTxtHtmlImmunityAndNonOverwriteTests();
  });

  it('unifies 24h cooldowns across all 4 layers, manual re-scan anti-abuse, fail-closed workspace CLI scoping, and Index-Only rollup SQL', async () => {
    await runFourLayerCooldownCliAndIndexOnlyTests();
  });
});
