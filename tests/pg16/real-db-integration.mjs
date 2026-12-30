/**
 * tests/pg16/real-db-integration.mjs
 *
 * Ephemeral PostgreSQL 16 Real-Database Integration Suite entrypoint (< 150 LOC).
 * Orchestrates modular PG16 suites under `tests/pg16/helpers/`:
 * - Clean empty-DB migration replay (`001_clean_schema.sql` .. `014_schema_clean_slate_mirror.sql`), idempotency & `--force`
 * - Dropped legacy objects, canonical tables/WS1 seeds, CHECK constraints & key rotation
 * - Composite FKs, ON DELETE SET NULL, WS-scoped tombstones, ingestPinsBatch & cascade delete
 * - Typed OID 3802 JSONB via `jsonbParam`, PG16 cookie error rethrows, savepoints & advisory locks
 * - Phase 1 (1A-1E) sacred schema lock, <10ms fan-out due-probes, anti-loop & reaper parity
 * - Phase 1 (1A-1E) <5ms 6-surface velocity SLA, Stage-1 persistence, 404/null-save & watchlist isolation
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createSqlClient } from '../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../scripts/migrate.mjs';
import { runPg16SchemaAndCryptoTests } from './helpers/schema-and-crypto-tests.mjs';
import { runPg16LegacyV4PurgeTests } from './helpers/legacy-v4-purge-tests.mjs';
import { runPg16FkIngestAndCascadeTests } from './helpers/fk-ingest-cascade-tests.mjs';
import {
  runPg16JsonbAndCookieErrorTests,
  runPg16TxSavepointAndLockTests
} from './helpers/jsonb-tx-lock-tests.mjs';
import { runPg16Phase4S2bTaxonomyTests } from './helpers/phase4-s2b-taxonomy-pg16-tests.mjs';
import {
  runPg16VelocityPlannerAndWave4ReconcileTests,
  runPg16Gate11InvariantsAndColdBenchTests
} from './helpers/wave4-reconcile-and-velocity-pg16-tests.mjs';
import { runPg16Phase1FanoutAndAntiloopTests } from './helpers/phase1-fanout-and-antiloop-pg16-tests.mjs';
import { runPg16Phase1VelocityStage1WatchlistTests } from './helpers/phase1-velocity-stage1-watchlist-pg16-tests.mjs';
import { runPhase1RemediationClosurePg16Tests } from './helpers/phase1-remediation-closure-pg16-tests.mjs';
import { runPhase1Seam1ConcurrencyPg16Tests } from './helpers/phase1-seam1-concurrency-pg16-tests.mjs';
import { runPhase1Seam25TombstonePg16Tests } from './helpers/phase1-seam25-tombstone-pg16-tests.mjs';
import { runPhase1Seam349FuzzAndProbesPg16Tests } from './helpers/phase1-seam349-fuzz-probes-pg16-tests.mjs';
import { runPhase1Seam8VelocityPg16Tests } from './helpers/phase1-seam8-velocity-pg16-tests.mjs';
import { runWave2aFoundationsPg16Tests } from './helpers/wave2a-foundations-pg16-tests.mjs';
import { runPhase2FeaturesPg16Tests } from './helpers/phase2-features-pg16-tests.mjs';
import { runPhase3aCreatorsDomainsPg16Tests } from './helpers/phase3a-creators-domains-pg16-tests.mjs';
import { runPhase3bDomainIntelligencePg16Tests } from './helpers/phase3b-domain-intelligence-pg16-tests.mjs';
import { runPhase4FreshWorkspacePg16Tests } from './helpers/phase4-fresh-workspace-pg16-tests.mjs';
import { runV6SevenTrackPg16Tests } from './helpers/v6-seven-track-pg16-tests.mjs';
import { runPg16Migration007Checks } from './helpers/v6-migration007-checks.mjs';
import { runWave1HardeningPg16Tests } from './helpers/wave1-hardening-pg16-tests.mjs';
import { runWsDbBridgePg16Tests } from './helpers/ws-db-bridge-pg16-tests.mjs';
import { runWave2TrackAPg16Tests } from './helpers/wave2-track-a-pg16-tests.mjs';
import { runWave2TrackBPg16Tests } from './helpers/wave2-track-b-pg16-tests.mjs';
import { runWave2TrackCPg16Tests } from './helpers/wave2-track-c-pg16-tests.mjs';
import { runWave2TrackDPg16Tests } from './helpers/wave2-track-d-pg16-tests.mjs';
import { runWave3TrackAPg16Tests } from './helpers/wave3-track-a-pg16-tests.mjs';
import { runWave3TrackBPg16Tests } from './helpers/wave3-track-b-pg16-tests.mjs';
import { runWave3TrackCPg16Tests } from './helpers/wave3-track-c-pg16-tests.mjs';
import { runWave3TrackDPg16Tests } from './helpers/wave3-track-d-pg16-tests.mjs';
import { runPostWave4AuditClosuresPg16Tests } from './helpers/post-wave4-audit-closures-pg16-tests.mjs';
import { runV6RedteamClosuresPg16Tests } from './helpers/v6-redteam-closures-pg16-tests.mjs';
import { runV6MasterRemediationPg16Tests } from './helpers/v6-master-remediation-pg16-tests.mjs';
import { runBatch1CookiePoolAndWorkItemsPg16Tests } from './helpers/batch1-cookie-pool-and-work-items-pg16-tests.mjs';
import { runBatch2ScaleAndConcurrencyPg16Tests } from './helpers/batch2-scale-and-concurrency-pg16-tests.mjs';
import { runPr28HardeningPg16Tests } from './helpers/pr28-hardening-pg16-tests.mjs';
import { runPr29ParityAndMetaHygienePg16Tests } from './helpers/pr29-parity-and-meta-hygiene-pg16-tests.mjs';
import { runPr33ToxicPayloadFortressPg16Tests } from './helpers/pr33-toxic-payload-fortress-pg16-tests.mjs';
import { runPr34ScalingAndDeadlockPg16Tests } from './helpers/pr34-scaling-and-deadlock-pg16-tests.mjs';
import { runPr40DomainBackoffAndAgeSsotPg16Tests } from './helpers/pr40-domain-backoff-and-age-ssot-pg16-tests.mjs';
import { runPr41SystemSettingsRollupAndPerfPg16Tests } from './helpers/pr41-system-settings-rollup-and-perf-pg16-tests.mjs';
import { runPr42HardeningAndCrossover3dPg16Tests } from './helpers/pr42-hardening-and-crossover3d-pg16-tests.mjs';
import { runPr43Mig008FolderAndCreatorsPg16Tests } from './helpers/pr43-mig008-folder-and-creators-pg16-tests.mjs';
import { runPr43SsotBackfillAndStage2Pg16Tests } from './helpers/pr43-ssot-backfill-and-stage2-pg16-tests.mjs';
import { runPr43RedteamRemediationsPg16Tests } from './helpers/pr43-redteam-remediations-pg16-tests.mjs';
import { runPr44OverviewSpeedMig009AndSettingsPg16Tests } from './helpers/pr44-overview-speed-mig009-and-settings-pg16-tests.mjs';
import { runPr44P0P1HardeningPg16Tests } from './helpers/pr44-p0-p1-hardening-pg16-tests.mjs';
import { runPr1UnifiedCreatorSsotDismissalsAndStage6Pg16Tests } from './helpers/pr1-unified-creator-ssot-dismissals-and-stage6-pg16-tests.mjs';
import { runPr1RedteamRemediationPg16Tests } from './helpers/pr1-redteam-remediation-pg16-tests.mjs';
import { runWave1SerpOverviewPromotedPg16Tests } from './helpers/wave1-serp-overview-promoted-pg16-tests.mjs';
import { runWave1RedteamRemediationsPg16Tests } from './helpers/wave1-redteam-remediations-pg16-tests.mjs';
import { runWave2CampaignSsotPg16Tests } from './helpers/wave2-campaign-ssot-pg16-tests.mjs';
import { runWave2RedteamPg16Tests } from './helpers/wave2-redteam-pg16-tests.mjs';
import { runPrBAuthCapMig012Pg16Tests } from './helpers/pr-b-auth-cap-mig012-pg16-tests.mjs';
import { runPr04HydrationVelocityScalePg16Tests } from './helpers/pr04-hydration-velocity-scale-pg16-tests.mjs';
import { runMig013PerfStoragePg16Tests } from './helpers/mig013-perf-storage-pg16-tests.mjs';
import { runMig014SchemaCleanSlatePg16Tests } from './helpers/mig014-schema-clean-slate-pg16-tests.mjs';
import { runPr09bRetentionToastReclamationPg16Tests } from './helpers/pr09b-retention-toast-reclamation-pg16-tests.mjs';
import { runMig015Pr09aAdaptiveCookiePoolPg16Tests } from './helpers/mig015-pr09a-adaptive-cookie-pool-pg16-tests.mjs';
import { runMig016Pr10JsonbCompactionPg16Tests } from './helpers/mig016-pr10-jsonb-compaction-pg16-tests.mjs';
import { runMig017Pr13Phase1BWorkBatchesPg16Tests } from './helpers/mig017-pr13-phase1b-work-batches-pg16-tests.mjs';
import { runMig018Pr14StorageStrikesAndAutolinkPg16Tests } from './helpers/mig018-pr14-storage-strikes-and-autolink-pg16-tests.mjs';
import { runConsolidateModesPg16Tests } from './helpers/consolidate-modes-pg16-tests.mjs';
import { runL11StrikesAndAutolinkPg16Tests } from './helpers/l11-strikes-autolink-pg16-tests.mjs';
import { runPr16bStage8DigestAndGuardPg16Tests } from './helpers/pr16b-stage8-digest-and-guard-pg16-tests.mjs';
import { runPr16aParetoSplitLegAndPhase1bPg16Tests } from './helpers/pr16a-pareto-split-leg-and-phase1b-pg16-tests.mjs';
import { runPr16cAutolinkPulseAndDomainSsotPg16Tests } from './helpers/pr16c-autolink-pulse-and-domain-ssot-pg16-tests.mjs';

const DATABASE_URL = String(process.env.DATABASE_URL || '').trim();
const REQUIRE_PG16 = process.env.PAE_REQUIRE_PG16 === '1';

if (!DATABASE_URL && REQUIRE_PG16) {
  throw new Error('PAE_REQUIRE_PG16=1 is set but DATABASE_URL is empty; refusing to skip PG16 integration suite.');
}

describe('PG16 Real-Database Integration (001..014 Canonical Schema & Behavioral Invariants)', { skip: !DATABASE_URL }, () => {
  let sql;

  before(async () => {
    sql = createSqlClient(DATABASE_URL, { max: 4, applicationName: 'pae-pg16-test' });
    const pass1 = await runMigrations({ sqlClient: sql });
    assert.equal(pass1.total, CANONICAL_V6_MIGRATIONS.length, `Expected exactly ${CANONICAL_V6_MIGRATIONS.length} canonical migrations, got ${pass1.total}`);
    // Verify 2nd pass on injected sqlClient is strictly idempotent
    const pass2 = await runMigrations({ sqlClient: sql });
    assert.equal(pass2.applied, 0, '2nd migration pass must apply 0 migrations');
    // Verify --force replay is 100% idempotent on already-migrated schema
    const passForce = await runMigrations({ sqlClient: sql, force: true });
    assert.equal(passForce.applied, CANONICAL_V6_MIGRATIONS.length, '--force replay must re-apply canonical migrations cleanly');
    const pass3 = await runMigrations({ sqlClient: sql });
    assert.equal(pass3.applied, 0, 'Post-force pass must apply 0 migrations');
  });

  after(async () => {
    if (sql) {
      await sql.end({ timeout: 5 });
    }
  });

  it('atomically purges a realistic legacy V4 DB (0 carryover) via encrypt-workspace-cookies -> migrate.mjs -> idempotent replay', async () => {
    await runPg16LegacyV4PurgeTests(sql);
  });

  it('omits dropped legacy & transitional objects, creates all 45 canonical tables + WS1 seeds, enforces constraints, and rotates keys', async () => {
    await runPg16SchemaAndCryptoTests(sql);
  });

  it('enforces composite FKs, ON DELETE SET NULL on workspace_newborn_pins, WS-scoped tombstones, ingestPinsBatch, domain policy, and cascade delete', async () => {
    await runPg16FkIngestAndCascadeTests(sql);
  });

  it('binds typed OID 3802 JSONB via jsonbParam preserving string scalars and stripping NUL bytes, and rethrows PG errors in cookie resolution', async () => {
    await runPg16JsonbAndCookieErrorTests(sql);
  });

  it('supports runInTx/runInSavepoint partial rollback and advisory lock contention across sessions', async () => {
    await runPg16TxSavepointAndLockTests(sql, DATABASE_URL);
  });

  it('executes Phase 4 S2B 6-surface Campaign Taxonomy, Promoted Ads has_dossier isolation, eager SERP Newborn, cadence overrides & real SQL harvester back-sync', async () => {
    await runPg16Phase4S2bTaxonomyTests(sql);
  });

  it('proves <5ms workspace-velocity-sql One-Time Filter planner execution, 0% cross-WS bleed, and idempotent Wave 4 transactional DML reconciliation with cookie MD5 parity', async () => {
    await runPg16VelocityPlannerAndWave4ReconcileTests(sql);
  });

  it('locks Phase 1 sacred schema counts, <10ms EXPLAIN SLAs on all 3 fan-out due-probes, Prong 1/2/3 anti-loop & reaper 1-to-1 parity', async () => {
    await runPg16Phase1FanoutAndAntiloopTests(sql);
  });

  it('locks Phase 1 <5ms 6-surface velocity SLA, 10M+ ceiling & full_sweep isolation, Stage-1 CGN persistence, 404/null-save guards, and watchlist/dismissal isolation', async () => {
    await runPg16Phase1VelocityStage1WatchlistTests(sql);
  });

  it('locks Phase 1 remediation closure invariants on real PG16 (settings merge, Stage-1 resilience, 85-handle parity, rollup/pin-less domains, entity slugs/<10ms 2.5k SLA & Day-1/10M+ crossover)', async () => {
    await runPhase1RemediationClosurePg16Tests(sql);
  });

  it('locks Phase 1 Seam 1 2-session READ COMMITTED FOR UPDATE concurrency, 9-FK reaper preservation & concurrent intake rollback isolation', async () => {
    await runPhase1Seam1ConcurrencyPg16Tests(sql, DATABASE_URL);
  });

  it('locks Phase 1 Seam 2 & 5 tombstone/404 Rules A/B/C, historical vault preservation, unconditional quarantine & fatal PG SQLSTATE rethrows', async () => {
    await runPhase1Seam25TombstonePg16Tests(sql);
  });

  it('locks Phase 1 Seam 3, 4 & 9 1,650-vector 3-way slug fuzzer, <10ms skewed due-probes SLA, 2.5k 4-shard domain drain & domain/taxonomy quarantine', async () => {
    await runPhase1Seam349FuzzAndProbesPg16Tests(sql);
  });

  it('locks Phase 1 Seam 8 6-surface velocity SSOT, 10M+ ceiling & 404 nulling, plus <5ms 11,100-pin Creator EXPLAIN SLA', async () => {
    await runPhase1Seam8VelocityPg16Tests(sql);
  });

  it('proves Wave 2.0-A two-tier loop-safe upsert de-amplification, canonical workspace settings zero-secret wire, <3ms/<1ms GIN annotation filter, <15ms inverted domain/creator plans, 404/410 sync & dismissal parity', async () => {
    await runWave2aFoundationsPg16Tests(sql);
  });

  it('proves Phase 2 (Pillars 2A-2D): default PG16 JIT off, 45/4/7 sacred lock, 5-surface taxonomy + 9-tag Apriori + 404 preservation, <15ms 3-tab Radar + 304 ETag, and v10 paginated Campaign Overview + bulk dismiss + unified Pin Graph Seeds', async () => {
    await runPhase2FeaturesPg16Tests(sql);
  });

  it('proves Phase 3A (Pillars 3A-1..3A-6): verified 1->N domains & @amazon guard, <1ms/<3ms Quick Peek 50 admission, atomic +Track & 7D Tracked Daily (<5ms), 11k-pin/105-board dynamic rollup, and Creator Lifecycle Hygiene on real PG16', async () => {
    await runPhase3aCreatorsDomainsPg16Tests(sql);
  });

  it('proves Phase 3B (Pillars 3B-1..3B-5): external-only KPIs & linkless board dossier, cold ws_domain_owners self-warm & zero-404 DOMAINS_LIST_200_SCHEMA, -1 velocity sentinel across all 5 readers & 10k export, WHOIS/ads.txt resilience & 24h cooldowns, and Index-Only / cold creator EXPLAIN SLAs on real PG16', async () => {
    await runPhase3bDomainIntelligencePg16Tests(sql);
  });

  it('proves Phase 4 (Pillars 4-1.4 & 4-4.1): Zero-Cookie SERP Creator Gate-Before-Insert, transactional fresh-workspace defaults, 5-keyword Guest/Dual-SERP cold-start acceptance, cold-cache self-warming, 0% bleed & <5ms EXPLAIN locks on real PG16', async () => {
    await runPhase4FreshWorkspacePg16Tests(sql);
  });

  it('proves Gate 11 (a/b/c): tombstoned snapshot reconciliation, Day-1 creator domain NULL velocity, and <15ms/<10ms cold PG16 EXPLAIN locks across folders, Radar 24h/3d, and direct-join workspace velocity', async () => {
    await runPg16Gate11InvariantsAndColdBenchTests(sql);
  });

  it('proves V6 7-Track Overhaul on real PG16: 45/7 schema lock, display-parity numeric domain filters, Watchlist domain bridge + 3-tier Activity + bulk reaping, 3-case uncapped >10M+1 retention & 20-shard modulo-20 planners', async () => {
    await runV6SevenTrackPg16Tests(sql);
  });

  it('proves Migration 007 post-commit EXPLAIN index usage, negative SAVEPOINT 23514 CHECK proofs, and 0 retired columns/indexes', async () => {
    await runPg16Migration007Checks(sql);
  });

  it('proves Wave 1 Clean-Slate Overhaul on real PG16: DEFERRABLE 23505 rank swaps, 23514 hostname/mirror-meta/shard checks, pinterest_interest_taxonomy 45d TTL & lossless diet, workspace_linkless_rollup & exact avg_velocity, and S-04/S-06/D-02 bare B-tree index plans', async () => {
    await runWave1HardeningPg16Tests(sql);
  });

  it('proves zero-dependency RFC 6455 WebSocket DB Bridge end-to-end on real PG16: 8-byte SSL handshake, 16 concurrent pooled queries, health double-lock & 2 MiB payload streaming', async () => {
    await runWsDbBridgePg16Tests(sql, DATABASE_URL);
  });

  it('proves Wave 2 Track A on real PG16: 0 cross-day zero-save PDM corruption, read/write hydration-sql parity, and F-18 10M/10M+1 creator NULL delta + uncapped >10M+1 retention', async () => {
    await runWave2TrackAPg16Tests(sql);
  });

  it('proves Wave 2 Track B on real PG16: 0 Dual-SERP rank collisions, DEFERRED 23505 enforcement, F-12 monotonic auth/guest + 1h HOT no-op, ksdh HOT no-op, and cross-keyword flush isolation', async () => {
    await runWave2TrackBPg16Tests(sql);
  });

  it('proves Wave 2 Track C on real PG16: R2-5/R2-S1-P1-04 retention pruner (all 6 tables + WS1/WS2 Day-1 PDM anchor), P0-7 is_paused exclusion, and Option B+ campaign_dismissed_pins isolation', async () => {
    await runWave2TrackCPg16Tests(sql);
  });

  it('proves Wave 2 Track D on real PG16: Unified Creator Directory Status (0 cross-WS/404/personal leaks + bare-handle expiry) and Single Campaign Dismissal SSOT (campaign_dismissed_pins only, 0 dismissed_folder_ids)', async () => {
    await runWave2TrackDPg16Tests(sql);
  });

  it('proves Wave 3 Track A on real PG16: Pulse 24h/3d V7_LATERAL (0 disk spill, 0 repeated live_universe loops, pins_daily_metrics_pkey), GT-SP-01/S-05/NEW-SPEED-01 index plans, K1 MATERIALIZED & S-01/Fleet accelerations', async () => {
    await runWave3TrackAPg16Tests(sql);
  });

  it('proves Wave 3 Track B on real PG16: S-02 single-pass listFolderPromotedPins, strict WS ownership on dispatch routes, <=50 pagination / <65 KiB wire caps & stored-XSS neutralization', async () => {
    await runWave3TrackBPg16Tests(sql);
  });

  it('proves Wave 3 Track C on real PG16: Zero-Footgun Cloudflare proxy/CSRF enforcement, real TCP keep-alive active_http_requests accounting & www_auth circuit breaker isolation', async () => {
    await runWave3TrackCPg16Tests(sql);
  });

  it('proves Wave 3 Track D on real PG16: 251x->1x L3 batched invalidation, Dual-ID narrowing, Two-Tier Cache Epoch churn isolation & non-canonical edge cache eviction', async () => {
    await runWave3TrackDPg16Tests(sql);
  });

  it('proves Post-Wave-4 SSOT Audit Closures on real PG16: fleet chk_cp_* & GREATEST(last_pin_at) HOT no-op, 23514 SAVEPOINT CHECK proofs, write-boundary guards, and cross-track A-E E2E invariants', async () => {
    await runPostWave4AuditClosuresPg16Tests(sql);
  });

  it('proves V6 Pre-Push Red-Team Hardening Closures on real PG16: 9-FK intake 503 rollback (expansions + folder cluster + tracked reap), idempotent chained handoff & reaper fail-forward, active-only cp_do owner, escaped LIKE wildcards, active-SERP creator linking & non-US knowledge inheritance', async () => {
    await runV6RedteamClosuresPg16Tests(sql);
  });

  it('proves V6 Master Remediation on real PG16: chk_nr_status partial/partial_timeout, concurrent advisory-lock 409 FOLDER_NAME_EXISTS + WS1===WSN, clusters/:id/keywords SQL source_counts/escaped LIKE/US pit fallback/negative sentinel, P1-6 cluster membership & KW-7 paginated KPIs', async () => {
    await runV6MasterRemediationPg16Tests(sql);
  });

  it('proves Batch 1 Multi-Cookie Pool & Work-Items on real PG16: 001->003 x2 idempotency, 45 tables, HOT fillfactor=80 & 0 mutable secondary indexes, lazy fingerprint backfill + 409 dedup, 2-session concurrent board claims + FK cascade, atomic resume & live LATERAL cluster counts', async () => {
    await runBatch1CookiePoolAndWorkItemsPg16Tests(sql, DATABASE_URL);
  });

  it('proves Batch 2 50-Campaign Scale, Concurrency & Storage Hygiene on real PG16: 003 schema/BRIN/HOT lock, <250ms 50-campaign global sort & pagination, 2-session dirty_version race + ABA guard, SQL-paginated crossover/Pulse 3d, and 3-class opt-in retention past 5,600 anchors', async () => {
    await runBatch2ScaleAndConcurrencyPg16Tests(sql, DATABASE_URL);
  });

  it('proves PR #28 Hardening on real PG16: executeFourTableGuestPromotionSql modifying-CTE FOR UPDATE [SKIP LOCKED] across all 4 tables, 2-session concurrent SKIP LOCKED isolation, two-phase insertMissingOnly SERP commit + SAVEPOINT Step C & typed JSONB markWorkItemsFailed', async () => {
    await runPr28HardeningPg16Tests(sql, DATABASE_URL);
  });

  it('proves PR #29 Live-Verify Parity & Metadata Hygiene on real PG16: 3-source campaign header/room taxonomy parity (incl. include_related=false & dismissal lockstep), 0 forbidden workspace_newborn_pins metadata keys & idempotent post-migration hygiene', async () => {
    await runPr29ParityAndMetaHygienePg16Tests(sql);
  });

  it('proves PR #33 Toxic Payload Fortress on real PG16: direct TEXT/TEXT[] NUL stripping, 4-byte emoji URL & >240 seed_query B-Tree safety, hostile ads.txt & WHOIS bounds, >300 VARCHAR clamps, colliding kw+surrogate dedup, rollup NUMERIC LEAST() clamping & manifest JSONB hygiene', async () => {
    await runPr33ToxicPayloadFortressPg16Tests(sql);
  });

  it('proves PR #34 PG16 Scaling, Deadlock & B-Tree Hygiene on real PG16: 005 idempotency, >3,000B verified website_url/expanded_term 0-54000, EXPLAIN index scans on pin delete / retention / taxonomy finalize / nrwi FK, SHOW lock_timeout & 2-session 0-40P01 keyword batch registration', async () => {
    await runPr34ScalingAndDeadlockPg16Tests(sql, DATABASE_URL);
  });

  it('proves PR #40 Migration 006 Domain Backoff SSOT & age_status Drop on real PG16: 006 --force idempotency, PK-only domain_facts (fillfactor=80, 0 secondary indexes), 4 backoff cols + 23514 CHECKs, age_status dropped with wire parity, exponential ladder (24h/72h/7d/30d), Sacred Non-Overwrite & forceRefresh non-escalation', async () => {
    await runPr40DomainBackoffAndAgeSsotPg16Tests(sql);
  });

  it('proves PR #41 Migration 007 System Settings, Rollup-First Stage 5, Stage 6 Rollup Fallback, Set-Based listKeywords + KPI Cache, Global PDM Orphan Pruning, Tombstone Preservation & sig Partial Index on real PG16', async () => {
    await runPr41SystemSettingsRollupAndPerfPg16Tests(sql);
  });

  it('proves PR #42 2-Session AB/BA Deadlock SSOT & PK Retention Deletes, Cookie SSOT HTTP 403 Failover & s.expired Recovery, Phase 1B Skinny Manifest & Pass 2 Hydration, 0-DDL Dead mod20 Index Drops & Campaign Crossover 3d Option 4A WS1===WSN Isolation on real PG16', async () => {
    await runPr42HardeningAndCrossover3dPg16Tests(sql, DATABASE_URL);
  });

  it('proves PR #43 Part 1 on real PG16: Migration 008 (delta_reach_3d/delta_views_3d), read-only getFolder() PK EXPLAIN + SWR refresh, 1-request SQL pagination + multi-chunk CSV + OR cc.is_linked fix + folderCreatorsCache + Stage 4 3d delta & 10M+ ceiling persistence', async () => {
    await runPr43Mig008FolderAndCreatorsPg16Tests(sql);
  });

  it('proves PR #43 Part 2 on real PG16: Unified 5x3 Creators SSOT with warmed EXPLAIN 0 UMP Seq Scans across auto-link/discovery/due-probe/orphan-reap, idempotent zero-crawl backfill & ghost cleanup, and Stage 2 clean split + PDM retention full_sweep guard', async () => {
    await runPr43SsotBackfillAndStage2Pg16Tests(sql);
  });

  it('proves PR #43 Red-Team Audit Remediations on real PG16: P1-1 3-distinct-handle UI SQL parity, P1-2 numeric-safe OWASP CSV, P1-3 orphan-reap short-circuit + 0 UMP seq scan, P2-4 >200 discovery=false CSV, P2-5 single-kw 5x3 scoping, P2-6 manual_filter wctp protection + dirty bump, P2-7 3d ceiling heal & P2-8 telemetry parity', async () => {
    await runPr43RedteamRemediationsPg16Tests(sql);
  });

  it('proves PR #44 on real PG16: Migration 009 ghost metadata scrub & gains_5d/10d/15d drop (keeping gains_7d), Overview <100-save linkless + linkless_first + 0 domain_facts/chs EXPLAIN + split summary/page cache WS1===WSN, and lean global /settings SSOT + Card 8 intact', async () => {
    await runPr44OverviewSpeedMig009AndSettingsPg16Tests(sql);
  });

  it('proves PR #44 Red-Team Closures on real PG16: P0-1 true nullable 3d creator deltas (DROP DEFAULT, un-baselined NULL reset, 0 earliest fallback across 4 writers & Overview), P1-1..P1-3 split-cache/degraded-refresh hardening & P2-1 pinId folders_ws bump', async () => {
    await runPr44P0P1HardeningPg16Tests(sql);
  });

  it('proves PR-1 Unified 5x4 Creators SSOT, Relational Dismissals (Migration 010 & WS1===WSN), Stage 6 Periodic Orphan Sweep & Class A 30d Ephemeral Pruning (with real PG16 EXPLAIN) on real PG16', async () => {
    await runPr1UnifiedCreatorSsotDismissalsAndStage6Pg16Tests(sql);
  });

  it('proves all 10 PR-1 Red-Team Remediations (P0-1, P1-1..P1-4, P2-1..P2-5) including 2-connection deadlock/MVCC/serialization proofs & single-scan gate11c EXPLAIN on real PG16', async () => {
    await runPr1RedteamRemediationPg16Tests(sql, DATABASE_URL);
  });

  it('proves Wave 1 on real PG16: Migration 011, 2-UTC-day Dual-SERP hysteresis & Zero-Limbo parity, Stage-0 freshness guard, Taxonomy SSOT, Plan C Overview warmed EXPLAIN & Promoted Ads toggle/clear/Option A', async () => {
    await runWave1SerpOverviewPromotedPg16Tests(sql);
  });

  it('proves Wave 1 Red-Team Audit Remediations on real PG16: Overview grace parity + can_remove_tracked=false, WS2 promoted pin delete isolation, Domain Dossier grace parity, dual-track grace stall prevention & has_dossier workspace membership parity', async () => {
    await runWave1RedteamRemediationsPg16Tests(sql);
  });

  it('proves Wave 2 Campaign Workspace SQL & UI SSOT on real PG16: monopoly_domain_count L0 parity, folder_pins seed_counts 1-scan <=15ms EXPLAIN, Plan C 0 pre-LIMIT PDM / 0 correlated SubPlans & 4-pin===50-pin summary parity', async () => {
    await runWave2CampaignSsotPg16Tests(sql);
  });

  it('proves Wave 2 Red-Team Audit Remediations on real PG16: dismissed displaced_vault & active SERP auto-resurrection seed parity, unfoldered newborn blueprint/run provenance parity, WS1/WS2 fail-closed isolation, empty/linkless & grace pin parity', async () => {
    await runWave2RedteamPg16Tests(sql);
  });

  it('proves PR-B Migration 012 [1..6] auth shard cap safe bounds on real PG16: WS1=20 & WS2=0 normalize to 4 while WS3=3 survives double replay, 23514 CHECK & WS1===WSN HTTP 400 symmetry', async () => {
    await runPrBAuthCapMig012Pg16Tests(sql);
  });

  it('proves PR-04 Hydration, Nullability, Velocity & Multi-WS SSOT on real PG16: V-01/V-15 crossover isolation & 0-PDM base_pins EXPLAIN, V-22 rolling 7d/3d parity & 5d legacy zero-leak, V-20 paged_tracked & V-21/P2 #8 domain EXPLAIN locks, V-03 DORMANT, V-17 minSaves=0, and V-05..V-08/P2 #9 3-state hydration & C8 stamping', async () => {
    await runPr04HydrationVelocityScalePg16Tests(sql);
  });

  it('proves PR-05 Migration 013 Storage, TOAST Autovacuum, Hot Indexes & E2E Outcomes on real PG16: double --force replay, 7 drops / 10 creates, domain_official_username + interest_slug + promoted backfills, pg_stat_statements guard, warmed EXPLAIN index locks, 0 TOAST rewrite, A2/A3, promoted unsticking & wctp distinctness guard', async () => {
    await runMig013PerfStoragePg16Tests(sql);
  });

  it('proves PR-08 Migration 014 Clean-Slate Schema Mirror on real PG16: pre-014 backfill & corrupt fallback, 45 tables & 0 of 15 dropped symbols, 001..014 --force replay with 0 workspace_settings attnum churn, read-only superseded-checksum allowlist skip & fail-closed tamper guard, and tightened chk_nr_run_type & chk_ws_taxonomy_refresh_days', async () => {
    await runMig014SchemaCleanSlatePg16Tests(sql);
  });

  it('proves PR-09B O(N) retention pruner, exact PG16 TOAST telemetry, unified advisory locks & non-blocking promoted-ads reclamation on real PG16', async () => {
    await runPr09bRetentionToastReclamationPg16Tests(sql, DATABASE_URL);
  });

  it('proves PR-09A Migration 015 Adaptive Cookie Pool, Generation-CAS AIMD, HKDF-HMAC rotation, idx_wk_active_lease_claim EXPLAIN & 0-stranded work-stealing on real PG16', async () => {
    await runMig015Pr09aAdaptiveCookiePoolPg16Tests(sql, DATABASE_URL);
  });

  it('proves Migration 016 LZ4 JSONB/TOAST compaction, lossless annotation/taxonomy round-trips & warmed idx_ksdh_ws_pin_date plans', async () => {
    await runMig016Pr10JsonbCompactionPg16Tests(sql);
  });

  it('proves PR-13 Migration 017 phase1b_work_batches catalog/LZ4/CHECK/FK/CASCADE, 2-connection SKIP LOCKED queue, batch_no=-1 seeding, Class A 24h retention & 0-Sort split-index EXPLAINs', async () => {
    await runMig017Pr13Phase1BWorkBatchesPg16Tests(sql, DATABASE_URL);
  });

  it('proves PR-14 Migration 018 zero-lock-stacking schema/100% HOT PDM+strike/autovacuum/replay locks, idx_wk_top_pin_ws/ksdh/nrc/autolink EXPLAINs, 3-strike dead-creator pruning & recovery reset, and 15-table pin delete isolation', async () => {
    await runMig018Pr14StorageStrikesAndAutolinkPg16Tests(sql);
  });

  it('proves PR-A consolidate modes (global/targeted/intake, 0 42703), activeNewbornCampaignFilterSql preload, Phase-1B forensics batch retention & unconditional Wake-Shield miss upsert on real PG16', async () => {
    await runConsolidateModesPg16Tests(sql);
  });

  it('proves PR-A L11 unified 3-strike HOT updates, force_all self-heal, Stage-4 single-pass autolink EXPLAIN & WS1===WSN finalize isolation on real PG16', async () => {
    await runL11StrikesAndAutolinkPg16Tests(sql);
  });

  it('proves PR-16B Phase-1A due-SQL SSOT parity (K=0/K=1, paused/ungrouped), Phase-1B work-batch orphans & cross-train manifest fencing, and Contract C2 manual daily run_guard takeover on real PG16', async () => {
    await runPr16bStage8DigestAndGuardPg16Tests(sql);
  });

  it('proves PR-16A single-cookie Pareto pool separation, Split-Leg guest_fallback -> auth_only recovery preservation, Stage 8 0-degraded parity, atomic Phase-1B prior-run cleanup & SARGable EXPLAIN locks on real PG16', async () => {
    await runPr16aParetoSplitLegAndPhase1bPg16Tests(sql);
  });

  it('proves PR-16C autolink 4-col EXCEPT ALL parity + already-linked 0-UMP short-circuit, 0-SubPlan Pulse winning_creator_attr, 6-day taxonomy ctid preservation, harvest_manifest_sig Contract #5 & Stage 5 domain SSOT parity on real PG16', async () => {
    await runPr16cAutolinkPulseAndDomainSsotPg16Tests(sql);
  });
});
