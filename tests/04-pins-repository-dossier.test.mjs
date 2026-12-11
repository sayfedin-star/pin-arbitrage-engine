/**
 * tests/04-pins-repository-dossier.test.mjs
 *
 * Pure behavioral test entrypoint (< 100 LOC) orchestrating:
 * - Unified Pin Repository (ingestPinsBatch SSOT, canonical UMP columns & candidate normalization)
 * - Universal Pin Dossier, workspace isolation, shared-snapshot 409 guards & annotation slugs
 * - PinResource/get primary sync & Phase 4A.5 P2-2 XSS wire-URL sanitization
 */

import { describe, it } from 'node:test';

import {
  runIngestBatchSnowflakeDedupeTests,
  runIngestCreatorHubFilterTests,
  runIngestCanonicalUmpHydrationTests
} from './helpers/t04-ingest-core-tests.mjs';
import {
  runNormalizeCandidateForMasterTests,
  runIdeaUrlAndAnnotationSlugTests,
  runInternalIngestAuthTests
} from './helpers/t04-ingest-candidate-norm-tests.mjs';
import {
  runUniversalDossierSynthesisTests,
  runDossierWorkspaceDeleteGuardsTests
} from './helpers/t04-dossier-isolation-tests.mjs';
import { runPinSyncPrimaryResourceTests } from './helpers/t04-pin-sync-primary-tests.mjs';
import { runPhase4A5PinXssSanitizationTests } from './helpers/t04-phase4a5-xss-tests.mjs';
import { runWave2BPinDossierAndRelatedTests } from './helpers/t04-wave2b-pin-dossier-tests.mjs';

describe('04. Unified Pin Repository (ingestPinsBatch SSOT)', () => {
  it('filters obfuscated e1_* IDs, dedupes numeric Snowflake pins, enforces symmetric positive save_count/repin_count + GREATEST counters, strips 10 TOAST blob keys, and derives scalar reaction_count', async () => {
    await runIngestBatchSnowflakeDedupeTests();
  });

  it('supports creator_hub pillar and filterQualified gating cleanly', async () => {
    await runIngestCreatorHubFilterTests();
  });

  it('wires all 13 canonical UMP columns + pins_daily_metrics.is_hydrated and enforces 3-state velocity SQL parity', async () => {
    await runIngestCanonicalUmpHydrationTests();
  });

  it('persists canonical UMP fields & deep_dna_checked_at through normalizeCandidateForMasterIngest -> ingestPinsBatch and infers root_age_verified only on original non-repin pins', async () => {
    await runNormalizeCandidateForMasterTests();
  });
});

describe('04. Universal Pin Dossier, Workspace Isolation, Shared-Snapshot 409 Guards & Annotations Intel', () => {
  it('synthesizes canonical master records with L0 HTML decoding + post-decode URL sanitization, enforces workspace ownership via workspace_newborn_pins + workspace_creator_tracked_pins, and deletes snapshots with tombstones', async () => {
    await runUniversalDossierSynthesisTests();
  });

  it('enforces WS2=404 foreign pin delete, WS1 shared unlinked_only with FOR UPDATE tx + scoped keyword_ignored_pins delete, and 409 PIN_SNAPSHOT_SHARED across pin/creator snapshot deletes', async () => {
    await runDossierWorkspaceDeleteGuardsTests();
  });

  it('parses Pinterest idea URLs, annotation slugs, exact UTC feed update dates, and resolves stored annotations intel', async () => {
    await runIdeaUrlAndAnnotationSlugTests();
  });

  it('accepts POST /api/internal/ingest with valid API key and rejects unauthorized calls', async () => {
    await runInternalIngestAuthTests();
  });

  it('calls PinResource/get PRIMARY on POST /api/pins/:pin_id/sync and skips SSR HTML when explicit metrics exist (falling back to HTML only when metrics are missing)', async () => {
    await runPinSyncPrimaryResourceTests();
  });

  it('Phase 4A.5 P2-2: sanitizes javascript:, &#106;avascript:, and control-char schemes across GET /api/pins/:pin_id while preserving valid https://i.pinimg.com and relative /chef/board/ URLs', async () => {
    await runPhase4A5PinXssSanitizationTests();
  });

  it('Wave 2B: enforces zero-cookie Vision Tags re-check (0 daily_metrics writes), <180 KiB sprite SSR, Pidgets CB hydration, and mutually exclusive Campaign vs Watchlist tracking', async () => {
    await runWave2BPinDossierAndRelatedTests();
  });
});
