/**
 * tests/08-domains-studio-enrichment.test.mjs
 *
 * Pure behavioral test entrypoint (< 100 LOC) orchestrating Domain Intelligence Studio:
 * - Explicit Product Visibility Policy: 100% of external websites remain visible;
 *   ONLY Pinterest's own internal hosts (`pinterest.*`, `pinimg.*`, `pin.it`) are excluded.
 * - Rollup leaderboard, CTE lowercase `'uploaded by user'` parity, IDOR isolation,
 *   scoped cross-footprint & `keyword_ignored_pins` workspace scoping
 * - Ads.txt `#` comment stripping & `managerdomain=` validation, mocked `fetchAdsTxt`,
 *   mocked `queryWhoisHttpsRdap`, SSRF-guarded `queryWhoisSocket`, batch pagination parity,
 *   niche-agnostic `detectMarketingAngle`, and Phase 4A.6 P2-4 domain wire URL sanitization
 */

import { describe, it } from 'node:test';

import {
  runDomainVisibilityAndRollupTests,
  runFastLeaderboardAndIdorTests,
  runIgnoredPinsScopingTests
} from './helpers/t08-rollup-idor-tests.mjs';
import {
  runAdsTxtAndWhoisTests,
  runStatsBatchAndAnglesTests,
  runDomainWireSanitizerTests
} from './helpers/t08-enrichment-sanitizer-tests.mjs';
import { runWave2CDomainsBehavioralTests } from './helpers/t08-w2c-domains-tests.mjs';

describe('08. Domain Visibility Policy, Lowercase Organic Parity & Rollup Leaderboard', () => {
  it('excludes ONLY Pinterest internal domains in buildDomainAggregationCtes, syncSingleDomainRollup, and refreshDomainIntelligenceRollup while canonicalizing lowercase "uploaded by user"', async () => {
    await runDomainVisibilityAndRollupTests();
  });

  it('returns 100% of external platforms in listDomainsIntelligenceFast and enforces WS1=200 vs WS2=404 IDOR + scoped cross-footprint', async () => {
    await runFastLeaderboardAndIdorTests();
  });

  it('scopes keyword_ignored_pins by workspaceId on listDomainsIntelligence (folder-scoped & unfiltered) and uses all-tracking-workspaces guard on refreshDomainIntelligenceRollup (P1-1)', async () => {
    await runIgnoredPinsScopingTests();
  });
});

describe('08. Ads.txt Parser, Mocked Fetchers, WHOIS/RDAP Enrichment & Niche-Agnostic Angles', () => {
  it('strips # comments in parseAdsTxtContent, validates managerdomain=, and executes mocked fetchAdsTxt, queryWhoisHttpsRdap & SSRF-guarded queryWhoisSocket', async () => {
    await runAdsTxtAndWhoisTests();
  });

  it('excludes organic vault case-insensitively in stats, preserves is_complete=false on partial-malformed full batch, and keeps detectMarketingAngle niche-agnostic', async () => {
    await runStatsBatchAndAnglesTests();
  });

  it('Phase 4A.6 P2-4: sanitizes image_url and destination_url across Domain Dossier ranked_pins, catalog_pins, and money_urls while preserving valid CDN URLs', () => {
    runDomainWireSanitizerTests();
  });

  it('enforces Wave 2C Domain Intelligence contracts: WHOIS created/expires COALESCE persistence, protected/failed ad-network guard, organic_unlinked linkless vault + external KPI exclusion, sticky is_displaced clearance, niche-agnostic titles & domainIntelligenceCache', async () => {
    await runWave2CDomainsBehavioralTests();
  });
});
