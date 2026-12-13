/**
 * tests/84-phase3b-pidgets-perf.test.mjs
 *
 * Phase 3B Pillar 3B-5 Entrypoint (< 50 LOC):
 * - Layer 1: Outbound Pinterest HTTP transport, CircuitBreaker & AIMD 403 isolation on `widgets.pinterest.com`
 * - Layer 2: Creator 50-pin preview, board preview API routes & direct board crawl 403 isolation
 * - Layer 3: Stage-1 board-widget & section-widget pin harvester 403 localized skip
 * - Cold full-sweep creator verified-domain SQL & detail pre-deduplication
 */

import { describe, it } from 'node:test';

import {
  runLayer1Pidgets403IsolationTests,
  runLayer2RoutesAndDirectCrawl403Tests,
  runLayer3BoardHarvester403Tests,
  runVerifiedDomainsPreDedupTests
} from './helpers/phase3b-pidgets-perf-tests.mjs';

describe('84.1 Layer 1 — Public-Widget HTTP 403 Isolation (Transport, CircuitBreaker, AIMD & Pidgets Fetchers)', () => {
  it('exempts widgets.pinterest.com HTTP 403 from breaker/AIMD while preserving widgets 429/5xx/timeout and www/api 403/429', async () => {
    await runLayer1Pidgets403IsolationTests();
  });
});

describe('84.2 Layer 2 — Creator Preview, Board Preview Routes & Direct Board Crawl 403 Isolation', () => {
  it('keeps pidgets breaker CLOSED on isolated 403 across preview routes & direct crawl while preserving pidgets 429 and www 403', async () => {
    await runLayer2RoutesAndDirectCrawl403Tests();
  });
});

describe('84.3 Layer 3 — Background Stage-1 Board-Widget & Section-Widget Harvester 403 Isolation', () => {
  it('treats isolated board/section Pidgets 403 as localized non-rate-limited skips while preserving pidgets 429 and www 403/429', async () => {
    await runLayer3BoardHarvester403Tests();
  });
});

describe('84.4 Cold Full-Sweep Creator Verified-Domain Pre-Deduplication & Detail SQL', () => {
  it('pre-deduplicates board pin IDs and candidate domains before official-owner metadata checks and dossier batch probes', async () => {
    await runVerifiedDomainsPreDedupTests();
  });
});
