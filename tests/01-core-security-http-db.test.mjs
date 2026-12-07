/**
 * tests/01-core-security-http-db.test.mjs
 *
 * Pure behavioral test entrypoint (< 150 LOC) orchestrating:
 * - Strict AES-256-GCM Secret Crypto & SSRF Net-Guard
 * - Fail-Closed Auth, Redaction, Outbound Proxy CB Gate, Host/Parser & Queue Registry
 * - DB Client Helpers, OID 3802 JSONB, patchPostgresFiles & Acyclic Module DAG
 * - Migration Runner (Advisory Lock, Reserved Session, CONCURRENTLY & Clean 001 Baseline)
 * - Phase 4A.3 Workflow Choice Guard, Watchlist/Folder Fleet Parity & Pulse Boundary Sanitizer
 */

import { describe, it } from 'node:test';

import {
  runSecretCryptoRotationTests,
  runSecretCryptoFailClosedTests,
  runSsrfBlockedLiteralsTests,
  runSsrfPinnedFetchTests
} from './helpers/t01-crypto-ssrf-tests.mjs';
import {
  runFailClosedAuthAndRedactionTests,
  runOutboundProxyCbGateTests
} from './helpers/t01-http-auth-proxy-tests.mjs';
import {
  runHostHeaderAndLoopbackTests,
  runParserDifferentialTcpTests,
  runCompressionAndTaskQueueTests
} from './helpers/t01-http-host-parser-queue-tests.mjs';
import {
  runDbHelpersGuardsCacheTests,
  runTypedJsonbParamTests
} from './helpers/t01-db-helpers-jsonb-tests.mjs';
import {
  runPatchPostgresIdempotencyTests,
  runVerifyAcyclicDagGuardTests
} from './helpers/t01-db-patch-dag-tests.mjs';
import {
  runMigrationAdvisoryLockTests,
  runMigrationReservedSessionTests,
  runMigrationCliAndBaselineTests
} from './helpers/t01-migration-runner-tests.mjs';
import {
  runWorkflowChoiceEnumGuardTests,
  runWatchlistFolderFleetParityTests,
  runPulseCreatorBoundarySanitizerTests
} from './helpers/t01-phase4a3-workflow-pulse-tests.mjs';

describe('01. Strict AES-256-GCM Secret Crypto (Zero Plaintext Fallbacks)', () => {
  it('encrypts and decrypts with AAD binding and supports zero-downtime key rotation', () => {
    runSecretCryptoRotationTests();
  });

  it('fails closed on missing key (503), rejects legacy plaintext reads (500), and blocks CRLF injection', () => {
    runSecretCryptoFailClosedTests();
  });
});

describe('01. SSRF Net-Guard (Pinned-IP, Private CIDRs & DNS Rebinding)', () => {
  it('blocks private IPv4/IPv6/cloud metadata/loopback literals and internal hostnames', () => {
    runSsrfBlockedLiteralsTests();
  });

  it('validates DNS answers and pins safe fetches without external network calls', async () => {
    await runSsrfPinnedFetchTests();
  });
});

describe('01. Fail-Closed Auth, Redaction, Outbound Proxy CB Gate, Compression & Queue Registry', () => {
  it('enforces fail-closed auth for unset/mixed NODE_ENV, key===PIN misconfig, key rotation, query-string rejection, !SQL_CLIENT 503, ibk_* redaction, Vary merging, OPTIONS PUT/PATCH, and retired self-update 404', async (t) => {
    await runFailClosedAuthAndRedactionTests(t);
  });

  it('enforces auth + Pinterest circuit-breaker gating across all 7 live outbound proxy GET routes, retires dead proxy routes, and rejects country injection', async (t) => {
    await runOutboundProxyCbGateTests(t);
  });

  it('rejects Host header path-confusion (P0-1), allows InstaBox underscore hosts, enforces loopback IP checks, blocks backslash differentials (P0-2), and honors explicit DATABASE_URL="" override (P2-1)', async (t) => {
    await runHostHeaderAndLoopbackTests(t);
  });

  it('closes #%2F and %2F parser differentials via unit, app.inject, and raw TCP HTTP/1.1 regression checks', async (t) => {
    await runParserDifferentialTcpTests(t);
  });

  it('handles compression negotiation, static precompression, circuit breaker, and AsyncTaskQueue concurrency/drain', async () => {
    await runCompressionAndTaskQueueTests();
  });
});

describe('01. DB Client Helpers, SQL Guards, sanitizeForJsonb & TtlSingleflightCache', () => {
  it('narrows isReadOnlyQuery safely, runs savepoints/retries, validates SQL guards, and handles DAG sanitizeForJsonb + forceRefresh epoch', async () => {
    await runDbHelpersGuardsCacheTests();
  });

  it('binds typed OID 3802 JSONB parameters via jsonbParam without string-to-primitive collapse and exposes .json across proxies', async () => {
    await runTypedJsonbParamTests();
  });

  it('patchPostgresFiles applies all 4 patches idempotently and prevents Bind from mutating parameters[i] on retry', async () => {
    await runPatchPostgresIdempotencyTests();
  });

  it('verifyAcyclicModuleDag rejects raw ::jsonb casts, (#>> \'{}\')::jsonb unwraps, and dead exports across src/ and scripts/ while permitting static \'{}\'::jsonb', async () => {
    await runVerifyAcyclicDagGuardTests();
  });
});

describe('01. Migration Runner (Advisory Lock, Reserved Session, Non-Replayable CONCURRENTLY & Clean 001 Baseline)', () => {
  it('acquires pg_advisory_lock, unlocks in finally on success & error, and never closes injected sqlClient', async () => {
    await runMigrationAdvisoryLockTests();
  });

  it('pins a single sql.reserve() session for lock/tx/unlock/release and never replays failed CONCURRENTLY migrations', async () => {
    await runMigrationReservedSessionTests();
  });

  it('parses CLI flags cleanly, rejects unsafe migration DDL, validates clean LF-only 001_clean_schema.sql, and executes CONCURRENTLY non-transactionally', async () => {
    await runMigrationCliAndBaselineTests();
  });
});

describe('01. Phase 4A.3 Workflow Choice Guard, Watchlist/Folder Fleet Parity & Pulse Boundary Sanitizer', () => {
  it('validates workflow_dispatch choice enums across all 4 workflows and rejects invalid choices with 400 BAD_REQUEST before token check or HTTP fetch', async () => {
    await runWorkflowChoiceEnumGuardTests();
  });

  it('supports GITHUB_PAT parity on /api/watchlist and verifies retired /api/folders/:id/creators/bulk-pulse-track returns 405', async () => {
    await runWatchlistFolderFleetParityTests();
  });

  it('sanitizes URLs and decodes HTML entities at pulse-queries-creators.mjs return boundaries', async () => {
    await runPulseCreatorBoundarySanitizerTests();
  });
});
