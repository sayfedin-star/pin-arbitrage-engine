/**
 * tests/85-phase3b-domains-ui.test.mjs
 *
 * PAE V6 Phase 3B — Domain Intelligence Frontend Studio Verification Suite
 * (4 KPI cards, 5-column table, interactive linkless bucket, Dossier Zero-404
 * creator lifecycle + Campaign Picker + reactive promotion, free-form Saves &
 * Daily Velocity thresholds, and dual-path 10,000-row formula-safe CSV export).
 */

import { describe, it } from 'node:test';

import {
  runPillar3B1StructureAndLinklessTests,
  runPillar3B2Zero404AndCampaignPickerTests,
  runPillar3B3VelocityFilterAndDualPathCsvTests
} from './helpers/phase3b-domains-ui-tests.mjs';

describe('85.1 — Pillar 3B-1: 4-Card KPI Strip, 5-Column Leaderboard, Linkless Bucket & Alpine Audit', () => {
  it('enforces 4 KPI cards, 5 table columns with colspan=5, < 240 KiB SSR, Alpine bindings, honest Day-1 velocity, authentic Ex-<Network>, and linkless safety', () => {
    runPillar3B1StructureAndLinklessTests();
  });
});

describe('85.2 — Pillar 3B-2: Zero-404 Creator Lifecycle Across All 6 Surfaces & Campaign Picker', () => {
  it('enforces 3-state Zero-404 routing across all 6 surfaces, unscoped campaign picker, 0-campaign guard, instant reactive promotion, and canonical links', async () => {
    await runPillar3B2Zero404AndCampaignPickerTests();
  });
});

describe('85.3 — Pillar 3B-3: Independent Daily Velocity Filter & Dual-Path 10,000-Row CSV Export', () => {
  it('separates cumulative Saves from Daily Velocity, runs synchronous same-tick fast-path and async 10,000-row full-dataset export with formula-injection sanitization', async () => {
    await runPillar3B3VelocityFilterAndDualPathCsvTests();
  });
});
