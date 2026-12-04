/**
 * tests/14-phase-4a10-closure.test.mjs
 *
 * Phase 4A.10 Surgical Class-Wide Closure entrypoint (< 100 LOC).
 * Orchestrates modular helper suites under `tests/helpers/t14-*.mjs`.
 */

import { describe, it } from 'node:test';

import {
  runPhase4A10CreatorTargetMismatchTests,
  runPhase4A10FilterGuardAndNoSwapTests,
  runPhase4A10ScalarImmunityAndProtoTests
} from './helpers/t14-targets-and-immunity-tests.mjs';
import {
  runPhase4A10ClustersStoreRawTests,
  runPhase4A10VisualTrendsStoreRawTests
} from './helpers/t14-store-raw-clusters-visual-tests.mjs';
import {
  runPhase4A10CreatorsAndFoldersStoreRawTests,
  runPhase4A10ExplicitAliasesAndRulesTests,
  runPhase4A10BoardTransportAndAstTests
} from './helpers/t14-store-raw-creators-and-ast-tests.mjs';

describe('14. Phase 4A.10 Suite 1 — Single-Truth Creator Targets, Presence-Aware IDs & SQL Filter Guard (REM-P1-1, REM-P2-2)', () => {
  it('REM-P1-1 & REM-P2-2: blocks owned-ID + foreign-username mismatch (400), foreign-ID first (404), and empty/null explicit IDs (400) across creator & folder routes', async () => {
    await runPhase4A10CreatorTargetMismatchTests();
  });

  it('REM-P1-1: enforces SQL-level workspace ownership guard inside bulkEnrollTrackedPins(mode: filter) and blocks numeric-ID swapping in downstream creator services', async () => {
    await runPhase4A10FilterGuardAndNoSwapTests();
  });
});

describe('14. Phase 4A.10 Suite 2 — Non-Primitive Scalar Immunity, __proto__ Blocking & Route URL Sanitization (REM-P1-2, REM-P2-3, NEW-P2-3)', () => {
  it('REM-P1-2, REM-P2-3 & NEW-P2-3: survives hostile non-primitive scalar IDs, blocks __proto__ gadgets, and strips non-allowlisted URL keys via live app.inject()', async () => {
    await runPhase4A10ScalarImmunityAndProtoTests();
  });
});

describe('14. Phase 4A.10 Suite 3 — Store Raw / Decode Strictly 1x Across All Write-Then-Read Cycles (REM-P1-3, REM-P2-4, REM-P2-5, REM-P3-4)', () => {
  it('REM-P1-3: Newborn clusters (build -> GET -> enrich -> GET) persist RAW and emit exact 1x decoded text on every response', async () => {
    await runPhase4A10ClustersStoreRawTests();
  });

  it('REM-P1-3, REM-P2-5 & REM-P3-4: Visual Search (fresh/L1/DB), Trends (POST->GET + REM-P3-4), Related Interests, Annotations Intel & Idea Intelligence all emit exact 1x', async () => {
    await runPhase4A10VisualTrendsStoreRawTests();
  });

  it('REM-P2-4 & REM-P2-5: Creator seeds & boards persist RAW and emit exact 1x across wire reads; Pin Dossier, SERP Compare & Folder reads emit exact 1x', async () => {
    await runPhase4A10CreatorsAndFoldersStoreRawTests();
  });
});

describe('14. Phase 4A.10 Suite 4 — Explicit Aliases, Board Matcher, Live Wire Headers & AST Hardening (REM-P2-1, REM-P3-1..3, REM-P3-5, NEW-P3-7)', () => {
  it('REM-P2-1 & REM-P3-1: rejects non-object/null-alias DELETE /api/newborn/runs and conflicting/empty rule profile aliases with 400 (0 deletes / 0 dispatches)', async () => {
    await runPhase4A10ExplicitAliasesAndRulesTests();
  });

  it('REM-P3-2, REM-P3-3, NEW-P3-7 & REM-P3-5: hardens matchesTargetBoard, proves live zero-cookie wire headers on pinterestFetch & NewbornCookieRouter, and catches new AST bypasses', async () => {
    await runPhase4A10BoardTransportAndAstTests();
  });
});
