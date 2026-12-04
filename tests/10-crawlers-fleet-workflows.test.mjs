/**
 * tests/10-crawlers-fleet-workflows.test.mjs
 *
 * Pure behavioral test entrypoint (< 130 LOC) orchestrating:
 * - Fleet Runner lifecycle, keyset pagination, CLI dispatch parsers & live undici@8 dispatchers
 * - Keyword/Creator/Cluster crawlers, WS2+ cookie isolation, 429 non-tombstoning, HALF_OPEN recovery
 * - Hydrated vs unhydrated velocity & root_age_verified guards, rolling gains & Phase 1A/1B/2 sweeps
 * - Cloudflare Wake-Shield worker, ShieldRateLimiter DO, Live Read-Only verifier & board matcher
 */

import { describe, it } from 'node:test';

import {
  runFleetRunnerAndCliParsersTests,
  runUndiciKeepAliveDispatcherTests,
  runUndici8LiveCompatTests
} from './helpers/t10-fleet-runner-undici-tests.mjs';
import {
  runKeywordCrawlerIsolationAnd429Tests,
  runStructuralDnaCooldownTests,
  runWatchlistContextAndPinGraphTests,
  runClusterFetchHalfOpenRecoveryTests
} from './helpers/t10-crawler-isolation-and-cluster-tests.mjs';
import { runHydratedVelocityAndSerpGuardTests } from './helpers/t10-velocity-and-serp-guard-tests.mjs';
import {
  runNewbornRollingGainsPropagationTests,
  runAccountRelatedCrawlerScopingTests,
  runCreatorFleetAndPhase1APurgeTests
} from './helpers/t10-rolling-gains-and-phase1a-tests.mjs';
import {
  runPhase1BWatchlistFullSweepTests,
  runPhase2TrackedPinsShardingTests
} from './helpers/t10-phase1b-and-phase2-tests.mjs';
import { runWakeShieldWorkerAndDoTests } from './helpers/t10-wake-shield-worker-tests.mjs';
import {
  runLiveReadOnlyEvaluatorsTests,
  runBoardMatcherAndCreatorFleetMatrixTests
} from './helpers/t10-verifier-and-board-matrix-tests.mjs';

describe('10. Fleet Runner Lifecycle, Keyset Pagination & CLI Dispatch Parsers', () => {
  it('enforces null-prototype parseCliFlags, safe CRLF writeGitHubOutput heredoc, cooperative AbortSignal lifecycle, activity leases, and keyset rolling-gain pagination', async () => {
    await runFleetRunnerAndCliParsersTests();
  });

  it('bootstraps per-origin Undici Pool dispatchers (widgets:8, www:12, trends:4, api:4) with clean close() and preserves startInstaBoxActivityLease', async () => {
    await runUndiciKeepAliveDispatcherTests();
  });

  it('executes live undici@8 Pool/Agent requests across pinterestFetch, NewbornCookieRouter, fetchRelatedModulesWithZoneA, and fetchWithRetry without ABI errors and clears default dispatcher on teardown', async () => {
    await runUndici8LiveCompatTests();
  });
});

describe('10. Crawler Workspace Isolation, 429 Non-Tombstoning & Cluster Pin Graph Rules', () => {
  it('resolves keyword serp_top_n, enforces WS2+ cookie isolation, and never tombstones pins on HTTP 429 (vs confirmed 404)', async () => {
    await runKeywordCrawlerIsolationAnd429Tests();
  });

  it('evaluates hasCompleteStructuralDna without requiring image_signature and enforces 14-day metadata.deep_dna_checked_at cooldown', () => {
    runStructuralDnaCooldownTests();
  });

  it('loads creator watchlist context, enforces cluster-intelligence 403 single-cancel, undated age, linkless_only recall, and Stage 2 fallback caps', async () => {
    await runWatchlistContextAndPinGraphTests();
  });

  it('recovers cluster-intelligence fetchWithRetry HALF_OPEN probes cleanly on HTTP 503, HTTP 404, and mid-flight AbortController.abort() without deadlocking', async () => {
    await runClusterFetchHalfOpenRecoveryTests();
  });

  it('preserves hydrated 0->12/8 organic velocity & repin deltas, suppresses unhydrated 0->12/8, and guards root_age_verified across processCreatorCatalogPin and crawlKeywordSERP', async () => {
    await runHydratedVelocityAndSerpGuardTests();
  });

  it('propagates newborn (<=14d) 3-snapshot rolling gains (0->35->35 => gains_5d=35) across refreshRollingWindowGainsBatch, flushToUnifiedPostgres, and reconcilePinMetricsAfterSnapshotDelete', async () => {
    await runNewbornRollingGainsPropagationTests();
  });

  it('scopes runAccountRelatedCrawler (@all, seed lookup, retention telemetry, and intersections) strictly by workspace_id', async () => {
    await runAccountRelatedCrawlerScopingTests();
  });

  it('enforces immediate 0/0 & 1/1 dead-account purge in creator-fleet dispatch/consolidate and Phase 1A pulse without multi-strike or account_type exemptions', async () => {
    await runCreatorFleetAndPhase1APurgeTests();
  });

  it('runs Phase 1B zero-cookie Full Sweep ONLY for eligible unpaused due watchlisted creators and stamps last_swept_at & next_sweep_at', async () => {
    await runPhase1BWatchlistFullSweepTests();
  });

  it('shards Phase 2 workspace_creator_tracked_pins via idx_wctp_active_mod20, skips paused watchlisted creators, and hydrates in 50-pin Pidgets batches', async () => {
    await runPhase2TrackedPinsShardingTests();
  });
});

describe('10. Cloudflare Wake-Shield Worker, ShieldRateLimiter DO & Live Verifier Evaluators', () => {
  it('enforces SHIELD_PIN isolation, AUTH_MISCONFIGURED guard, proxy x-api-key overwrite, cooldownUntil, cold wake 503 JSON, KV & DO rate limits, HEAD /logout, and renderWakingHtml', async () => {
    await runWakeShieldWorkerAndDoTests();
  });

  it('evaluates live-readonly payloads and fails closed on empty/malformed/non-compliant PG_RO output', () => {
    runLiveReadOnlyEvaluatorsTests();
  });

  it('enforces Phase 4A.3 P2-3 matchesTargetBoard null-safe slug matching, runSingleAccountSwarm board-scoped sync & Phase 2 filtering, and P1-3 creator-fleet workspace_id matrix tasks', async () => {
    await runBoardMatcherAndCreatorFleetMatrixTests();
  });
});
