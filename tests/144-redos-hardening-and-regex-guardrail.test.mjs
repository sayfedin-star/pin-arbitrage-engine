/**
 * tests/144-redos-hardening-and-regex-guardrail.test.mjs
 *
 * Post-PR #30 Hardening Regression & Permanent AST ReDoS Guardrail Suite:
 * 1. Pin 1126040713126791992 (76/76/75-dot runs) & 10,000-dot adversarial payloads
 *    across `isRedundantOrTruncatedSeoDescription`, `buildRichPinMetadataPayload`,
 *    `buildUnifiedDossier`, `extractCreativeAndSeoFields`, and `cleanPinTitleCandidate`.
 * 2. `NUMERIC_LITERAL_RE` adversarial `'1'.repeat(50000) + 'a'` wall-clock regression
 *    across both `resolveCreatorTarget` and `assertCompetitorInWorkspace`.
 * 3. Companion untrusted-input linear-time checks (`pin-intelligence-titles`,
 *    `pin-intelligence-slim`, `ad-network-parser`).
 * 4. Permanent AST ReDoS Guardrail (`R1`–`R4`) unit tests, Acorn synthetic module tests,
 *    end-to-end `verifyAcyclicModuleDag` rejection on synthetic ReDoS repos, and live
 *    repository verification (`0` ReDoS violations).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as acorn from 'acorn';
import {
  isRedundantOrTruncatedSeoDescription,
  cleanPinTitleCandidate,
  extractAuthenticPinTitle
} from '../src/domain/pin-title-engine.mjs';
import { buildRichPinMetadataPayload } from '../src/domain/pin-intelligence-meta.mjs';
import { isSyntheticGarbageTitle, normalizeAnnotationTag } from '../src/domain/pin-intelligence-titles.mjs';
import { slimAnnotationsWithLinks } from '../src/domain/pin-intelligence-slim.mjs';
import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import { extractCreativeAndSeoFields } from '../src/modules/pins/dossier-assembly-helpers.mjs';
import { resolveCreatorTarget } from '../src/routes/creators-route-helpers.mjs';
import { assertCompetitorInWorkspace } from '../src/modules/creators/competitors-seeds-and-admin.mjs';
import { parseAdsTxtContent } from '../src/modules/domains/ad-network-parser.mjs';
import {
  inspectRegexPatternForTest,
  inspectRuntimeRegexHygieneForTest
} from '../scripts/lib/dag-regex-hygiene.mjs';
import { verifyAcyclicModuleDag } from '../scripts/check-module-dag.mjs';
import { createMockSql, withTempSyntheticRepo } from './helpers/mock-harness.mjs';

const DOTS_76 = '.'.repeat(76);
const DOTS_75 = '.'.repeat(75);
const LIVE_INCIDENT_DESC =
  `Name: モノクロブルーム / Monochrome Bloom ${DOTS_76} Where to read: Official Manga Portal ${DOTS_76} Synopsis: A quiet drama unfolds ${DOTS_75} Status: Ongoing`;
const LIVE_INCIDENT_SEO_DISTINCT =
  `Jan 15, 2026 - Name: モノクロブルーム / Monochrome Bloom ${DOTS_76} Where to read: Official Manga Portal ${DOTS_76} Extra editorial review note not in body`;
const LIVE_INCIDENT_SEO_CLIPPED =
  `Jan 15, 2026 - Name: モノクロブルーム / Monochrome Bloom ${DOTS_76} Where to read: Official Manga Portal...`;

describe('PR #31 ReDoS Hardening: Pin 1126040713126791992 & Title/SEO Engine', () => {
  it('handles 76-dot incident payload and 10,000-dot adversarial inputs in O(N) (< 250ms)', () => {
    const hugeDots = `Intro text ${'.'.repeat(10000)} trailing non-dot tail`;
    const mixedUnicodeDots = `Header ${'…'.repeat(4000)}${'.'.repeat(4000)}!`;
    isRedundantOrTruncatedSeoDescription('warmup...', 'warmup');

    const startedAt = performance.now();
    assert.equal(isRedundantOrTruncatedSeoDescription(LIVE_INCIDENT_SEO_CLIPPED, LIVE_INCIDENT_DESC), true);
    assert.equal(isRedundantOrTruncatedSeoDescription(LIVE_INCIDENT_SEO_DISTINCT, LIVE_INCIDENT_DESC), false);
    assert.equal(isRedundantOrTruncatedSeoDescription(hugeDots, 'Completely unrelated main description body'), false);
    assert.equal(isRedundantOrTruncatedSeoDescription(mixedUnicodeDots, 'Completely unrelated main description body'), false);
    assert.equal(isRedundantOrTruncatedSeoDescription(`${hugeDots}...`, hugeDots), true);
    const elapsedMs = performance.now() - startedAt;

    assert.ok(elapsedMs < 250, `Expected < 250ms linear execution, took ${elapsedMs.toFixed(2)}ms`);
  });

  it('preserves exact trailing-ellipsis & SEO dedup semantics across edge cases', () => {
    const main = 'Minimalist Scandinavian living room decor with warm oak accents and linen textiles';
    assert.equal(isRedundantOrTruncatedSeoDescription('', main), true);
    assert.equal(isRedundantOrTruncatedSeoDescription('...', main), true);
    assert.equal(isRedundantOrTruncatedSeoDescription('…', main), true);
    assert.equal(isRedundantOrTruncatedSeoDescription('..…...', main), true);
    assert.equal(isRedundantOrTruncatedSeoDescription('Jan 12, 2026 - Minimalist Scandinavian living room decor...', main), true);
    assert.equal(isRedundantOrTruncatedSeoDescription('Minimalist Scandinavian living room decor…', main), true);
    assert.equal(isRedundantOrTruncatedSeoDescription('Minimalist Scandinavian living room decor..', main), true);
    assert.equal(isRedundantOrTruncatedSeoDescription('Minimalist Scandinavian living room decor.…', main), true);
    assert.equal(isRedundantOrTruncatedSeoDescription('Minimalist Scandinavian living room decor….', main), true);
    // Single trailing period is sentence punctuation, NOT ellipsis clipping
    assert.equal(
      isRedundantOrTruncatedSeoDescription('Minimalist Scandinavian living room decor with extra divergent text.', main),
      false
    );
    // 290..310 char non-punctuated truncation still triggers clipped lead matching
    const longMain = `${main} ${'featuring layered textures '.repeat(14)}`;
    const clipped295 = `${main.slice(0, 52)} ${'different tail segment '.repeat(11)}`.slice(0, 295).trim();
    assert.ok(clipped295.length >= 290 && clipped295.length <= 310);
    assert.equal(isRedundantOrTruncatedSeoDescription(clipped295, longMain), true);
  });

  it('executes Phase 1B flush payload & Fastify dossier builders in < 250ms on Pin 1126040713126791992', () => {
    // Warm up JIT before timing under parallel test-runner CPU contention
    buildRichPinMetadataPayload({ pin_id: '1', description: 'warmup' }, {});
    buildUnifiedDossier({ cleanPinId: '1', pin: { pin_id: '1', title: 'Warmup', description: 'warmup' } });

    const startedAt = performance.now();

    const meta = buildRichPinMetadataPayload({
      pin_id: '1126040713126791992',
      title: 'Monochrome Bloom Manga Guide',
      description: LIVE_INCIDENT_DESC,
      seo_description: LIVE_INCIDENT_SEO_DISTINCT,
      metadata: {
        description: LIVE_INCIDENT_DESC,
        seo_description: LIVE_INCIDENT_SEO_DISTINCT
      }
    }, {});
    assert.ok(meta && typeof meta === 'object');
    assert.ok(typeof meta.seo_description === 'string' && meta.seo_description.includes('Extra editorial review note'));

    const metaClipped = buildRichPinMetadataPayload({
      pin_id: '1126040713126791992',
      description: LIVE_INCIDENT_DESC,
      seo_description: LIVE_INCIDENT_SEO_CLIPPED
    }, {});
    assert.equal(metaClipped.seo_description, undefined);

    const extracted = extractCreativeAndSeoFields({
      cleanPinId: '1126040713126791992',
      masterRecord: {
        pin_id: '1126040713126791992',
        description: LIVE_INCIDENT_DESC,
        metadata: { seo_description: LIVE_INCIDENT_SEO_CLIPPED }
      },
      snapMeta: { seo_description: LIVE_INCIDENT_SEO_CLIPPED },
      hubSerpRows: [],
      creativeTitle: 'Monochrome Bloom Manga Guide',
      creativeDescription: LIVE_INCIDENT_DESC
    });
    assert.equal(extracted.seo.seo_description, null);

    const dossier = buildUnifiedDossier({
      cleanPinId: '1126040713126791992',
      pin: {
        pin_id: '1126040713126791992',
        title: 'Monochrome Bloom Manga Guide',
        description: LIVE_INCIDENT_DESC,
        metadata: {
          seo_description: LIVE_INCIDENT_SEO_DISTINCT,
          description: LIVE_INCIDENT_DESC
        }
      }
    });
    assert.equal(dossier.success, true);
    assert.equal(dossier.pin_id, '1126040713126791992');

    const elapsedMs = performance.now() - startedAt;
    assert.ok(elapsedMs < 250, `Expected < 250ms across flush + dossier builders, took ${elapsedMs.toFixed(2)}ms`);
  });

  it('keeps cleanPinTitleCandidate, extractAuthenticPinTitle & untrusted-input regexes linear (< 250ms)', () => {
    const startedAt = performance.now();
    const hashtagStorm = `Cozy Kitchen Ideas ${'#tag '.repeat(6000)}| Pinterest`;
    const spaceStorm = `${' '.repeat(20000)}Clean Scandinavian Shelf${' '.repeat(20000)}`;
    const syntheticSpaceStorm = `pin${' '.repeat(40000)}!`;
    const objectTagStorm = `[object${' '.repeat(40000)}!`;

    assert.equal(cleanPinTitleCandidate(hashtagStorm), 'Cozy Kitchen Ideas');
    assert.equal(cleanPinTitleCandidate(spaceStorm), 'Clean Scandinavian Shelf');
    assert.equal(cleanPinTitleCandidate(syntheticSpaceStorm), 'pin !');
    assert.equal(cleanPinTitleCandidate(`pin${' '.repeat(40000)}#42`), '');
    assert.equal(isSyntheticGarbageTitle(syntheticSpaceStorm), false);
    assert.equal(isSyntheticGarbageTitle('pin #42'), true);
    assert.equal(isSyntheticGarbageTitle('pin 42'), true);
    assert.equal(normalizeAnnotationTag(objectTagStorm), 'object');
    assert.equal(normalizeAnnotationTag('[object Object]'), '');
    assert.ok(Array.isArray(slimAnnotationsWithLinks([{ name: objectTagStorm }])));
    assert.equal(slimAnnotationsWithLinks([{ name: '[object Object]' }]), null);
    const adsParsed = parseAdsTxtContent(`managerdomain=${' '.repeat(50000)}\n`);
    assert.equal(adsParsed.manager_domain, null);

    const authentic = extractAuthenticPinTitle({
      pin_id: '1126040713126791992',
      description: LIVE_INCIDENT_DESC
    });
    assert.ok(authentic.title.includes('モノクロブルーム'));

    const elapsedMs = performance.now() - startedAt;
    assert.ok(elapsedMs < 250, `Expected < 250ms on adversarial title/tag/ads.txt inputs, took ${elapsedMs.toFixed(2)}ms`);
  });
});

describe('PR #31 ReDoS Hardening: NUMERIC_LITERAL_RE Creator Target Guards', () => {
  it('evaluates 50k/100k digit adversarial payloads in < 250ms on both creator guard paths', async () => {
    const payload50k = `${'1'.repeat(50000)}a`;
    const payload100k = `${'1'.repeat(100000)}a`;
    const mockSql = createMockSql(() => []);

    const startedAt = performance.now();

    const route50k = resolveCreatorTarget({ username: payload50k }, null);
    const route100k = resolveCreatorTarget({ username: payload100k }, null);
    assert.equal(route50k.ok, false);
    assert.equal(route50k.status, 400);
    assert.equal(route100k.ok, false);
    assert.equal(route100k.status, 400);

    for (const invalidNum of ['0', '-5', '1.5', '1.', '.5', '1e5', '+42']) {
      const r = resolveCreatorTarget({ username: invalidNum }, null);
      assert.equal(r.ok, false, `resolveCreatorTarget must reject invalid numeric literal ${invalidNum}`);
      assert.equal(r.status, 400);
      await assert.rejects(
        () => assertCompetitorInWorkspace(mockSql, invalidNum, 1),
        (err) => err?.status === 400
      );
    }

    const validHandle = resolveCreatorTarget({ username: 'valid_creator' }, null);
    assert.equal(validHandle.ok, true);
    assert.equal(validHandle.username, 'valid_creator');

    await assert.rejects(
      () => assertCompetitorInWorkspace(mockSql, payload50k, 1),
      (err) => err?.status === 400
    );
    await assert.rejects(
      () => assertCompetitorInWorkspace(mockSql, payload100k, 1),
      (err) => err?.status === 400
    );

    const elapsedMs = performance.now() - startedAt;
    assert.ok(elapsedMs < 250, `Expected < 250ms on NUMERIC_LITERAL_RE 50k/100k stress, took ${elapsedMs.toFixed(2)}ms`);
  });
});

describe('PR #31 Permanent AST ReDoS Guardrail (R1-R4)', () => {
  it('detects all four catastrophic backtracking classes (R1-R4) and allows safe delimited patterns', () => {
    // R1: Nested quantifiers (including the exact Pin 1126040713126791992 production regex)
    for (const [pat, flg] of [
      ['(?:…|\\.{2,})+$', 'u'],
      ['(a+)+$', ''],
      ['([a-z]+)*$', ''],
      ['(\\w+\\s*)+$', ''],
      ['(?:[a-z]+\\.?)+$', ''],
      ['(?:a{2,3})+$', ''],
      ['(?:\\s+[^"\'/>\\s]+(?:\\s*=\\s*[^\\s>]+)?)*', 'g']
    ]) {
      const rules = inspectRegexPatternForTest(pat, flg);
      assert.ok(rules.includes('R1:nested-quantifier'), `Expected R1 on /${pat}/${flg}, got ${JSON.stringify(rules)}`);
    }

    // R2: Ambiguous alternation inside repetition
    for (const pat of ['(a|ab)+', '(\\w|[a-z])+', '(a|)+']) {
      const rules = inspectRegexPatternForTest(pat, '');
      assert.ok(
        rules.includes('R2:ambiguous-alternation-in-repeat'),
        `Expected R2 on /${pat}/, got ${JSON.stringify(rules)}`
      );
    }

    // R3: Overlapping adjacent / nullable-bridged unbounded quantifiers (including old NUMERIC_LITERAL_RE)
    for (const [pat, flg] of [
      ['^[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?$', 'i'],
      ['.*.*x', ''],
      ['\\s+\\s+x', ''],
      ['[a-z]+[a-z0-9]*!', ''],
      ['^pin(?:\\s*#?\\s*\\w+)?$', 'i']
    ]) {
      const rules = inspectRegexPatternForTest(pat, flg);
      assert.ok(
        rules.includes('R3:overlapping-adjacent-quantifiers'),
        `Expected R3 on /${pat}/${flg}, got ${JSON.stringify(rules)}`
      );
    }

    // R4: Quantified or looped backreferences
    for (const pat of ['(a)\\1+', '(?:(a)\\1)+']) {
      const rules = inspectRegexPatternForTest(pat, '');
      assert.ok(
        rules.includes('R4:quantified-backreference'),
        `Expected R4 on /${pat}/, got ${JSON.stringify(rules)}`
      );
    }

    // Safe negative controls (must emit 0 findings)
    for (const [pat, flg] of [
      ['^[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:e[+-]?\\d+)?$', 'i'],
      ['(?:\\.\\d+)+$', ''],
      ['\'([^\'\\\\]*(?:\\\\.[^\'\\\\]*)*)\'', 'g'],
      ['^(?:(?:focus|focus-visible|aria-[a-z-]+|data-\\[[^\\]]+\\]):)+', ''],
      ['^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$', 'i'],
      ['(["\'])(?:(?!\\1)[^\\r\\n])+\\1', 'g'],
      ['&(?:#0*(\\d+)|#[xX]0*([0-9a-fA-F]+));?', 'gi'],
      ['(?:\\s+[^"\'/>=\\s]+(?:\\s*=\\s*(?:"[^"]*"|\'[^\']*\'|[^\\s>]+))?)*', 'g']
    ]) {
      assert.deepEqual(inspectRegexPatternForTest(pat, flg), [], `Expected 0 findings on safe /${pat}/${flg}`);
    }
  });

  it('inspects literals and statically resolvable new RegExp() calls in Acorn ASTs', () => {
    const parseMod = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });

    const badSource = [
      'const TAIL = "(?:…|\\\\.{2,})+$";',
      'const PARTS = ["a", "ab"];',
      'export const r1Lit = /(a+)+$/;',
      'export const r1Ctor = new RegExp(TAIL, "u");',
      'export const r2Join = new RegExp(`(?:${PARTS.join("|")})+`);',
      'export const r3Concat = RegExp("\\\\d+" + "\\\\.?" + "\\\\d*$");',
      'export const r4Backref = /(x)\\1+/;'
    ].join('\n');
    const badHits = inspectRuntimeRegexHygieneForTest(parseMod(badSource), 'src/synthetic-bad.mjs', badSource);
    assert.equal(badHits.length, 5, `Expected 5 violations, got: ${badHits.join(' | ')}`);
    assert.ok(badHits.some((h) => h.includes(':3 [R1:nested-quantifier] literal')));
    assert.ok(badHits.some((h) => h.includes(':4 [R1:nested-quantifier] RegExp()')));
    assert.ok(badHits.some((h) => h.includes(':5 [R2:ambiguous-alternation-in-repeat] RegExp()')));
    assert.ok(badHits.some((h) => h.includes(':6 [R3:overlapping-adjacent-quantifiers] RegExp()')));
    assert.ok(badHits.some((h) => h.includes(':7 [R4:quantified-backreference] literal')));

    const safeSource = [
      'const NUM = "^[+-]?(?:\\\\d+(?:\\\\.\\\\d*)?|\\\\.\\\\d+)(?:e[+-]?\\\\d+)?$";',
      'export const ok1 = new RegExp(NUM, "i");',
      'export const ok2 = /(?:\\.\\d+)+$/;'
    ].join('\n');
    assert.deepEqual(inspectRuntimeRegexHygieneForTest(parseMod(safeSource), 'src/synthetic-ok.mjs', safeSource), []);
  });

  it('rejects synthetic repos introducing ReDoS regexes via verifyAcyclicModuleDag', async () => {
    await withTempSyntheticRepo('pae-redos-gate-', {
      'src/bad-redos.mjs': 'export const BAD = /(?:…|\\.{2,})+$/u;\n',
      'public/shell/bad-shell.js': 'window.__BAD_RE__ = /^[+-]?(?:\\d+\\.?\\d*|\\.\\d+)$/;\n'
    }, (tmpRoot) => {
      const report = verifyAcyclicModuleDag(tmpRoot, { checkDeadExports: false });
      assert.equal(report.ok, false);
      assert.equal(report.regexReDoSViolations.length, 2);
      assert.ok(report.regexReDoSViolations.some((v) => v.includes('src/bad-redos.mjs:1') && v.includes('R1:nested-quantifier')));
      assert.ok(report.regexReDoSViolations.some((v) => v.includes('public/shell/bad-shell.js:1') && v.includes('R3:overlapping-adjacent-quantifiers')));
    });
  });

  it('passes live repository verifyAcyclicModuleDag with 0 ReDoS regex violations', () => {
    const liveReport = verifyAcyclicModuleDag(process.cwd());
    assert.equal(liveReport.ok, true, `Expected live DAG gate ok=true, violations=${JSON.stringify(liveReport.regexReDoSViolations)}`);
    assert.deepEqual(liveReport.regexReDoSViolations, []);
  });
});
