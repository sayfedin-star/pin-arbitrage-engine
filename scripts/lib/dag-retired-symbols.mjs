/**
 * scripts/lib/dag-retired-symbols.mjs
 *
 * Iron Gate G5 (`<= 418 NL`, 0 third-party deps):
 * Declarative Acorn AST retired-symbol guard walking ONLY string/template literals
 * (exempting `scripts/migrations/*.sql`, comments/JSDoc, and explicit `allowRegclassCheck` entries).
 *
 * Seeded with all 10 already-retired tables (8 V6 + `pin_visual_search_cache` + `app_settings`)
 * and structured for clean 1-block PR-08 Migration 014 additions.
 */

import path from 'node:path';
import { resolveStaticString } from './dag-test-hygiene.mjs';

const RETIRED_SYMBOL_REGISTRY = Object.freeze([
  // Pre-V6 / V6 retired tables (append PR-08 Migration 014 retired tables/columns as a single block below)
  Object.freeze({ symbol: 'newborn_daily_anchors', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: true }),
  Object.freeze({ symbol: 'newborn_rule_profiles', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: true }),
  Object.freeze({ symbol: 'newborn_candidates', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: false }),
  Object.freeze({ symbol: 'newborn_rookie_accounts', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: false }),
  Object.freeze({ symbol: 'newborn_candidate_snapshots', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: false }),
  Object.freeze({ symbol: 'keyword_guided_capsules', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: false }),
  Object.freeze({ symbol: 'seed_guided_search_capsules', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: false }),
  Object.freeze({ symbol: 'pa_topic_clusters_page', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: false }),
  Object.freeze({ symbol: 'pin_visual_search_cache', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: false }),
  Object.freeze({ symbol: 'app_settings', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: false })
]);

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileRetiredRules(registry) {
  return (Array.isArray(registry) ? registry : RETIRED_SYMBOL_REGISTRY).map((entry) => {
    const escaped = escapeRegex(entry.symbol);
    return {
      ...entry,
      wordRe: new RegExp(`\\b${escaped}\\b`, 'i'),
      regclassRe: entry.allowRegclassCheck
        ? new RegExp(`\\bto_regclass\\s*\\(\\s*(?:\\\\?['"])(?:public\\.)?${escaped}(?:\\\\?['"])\\s*\\)`, 'gi')
        : null
    };
  });
}

const DEFAULT_COMPILED_RULES = compileRetiredRules(RETIRED_SYMBOL_REGISTRY);

function lineAtOffset(code, offset) {
  if (typeof code !== 'string' || !Number.isInteger(offset) || offset <= 0) return 1;
  let line = 1;
  const end = Math.min(offset, code.length);
  for (let i = 0; i < end; i++) {
    if (code.charCodeAt(i) === 10) line++;
  }
  return line;
}

function inspectFileRetiredSymbols(ast, code, relPath, compiledRules = DEFAULT_COMPILED_RULES) {
  if (!ast || typeof ast !== 'object') return [];
  const rel = String(relPath || '<memory>').replace(/\\/g, '/');
  if (rel.startsWith('scripts/migrations/')) return [];

  const violations = [];
  const seen = new Set();

  const checkText = (rawText, node) => {
    if (typeof rawText !== 'string' || rawText.length === 0) return;
    for (let i = 0; i < compiledRules.length; i++) {
      const rule = compiledRules[i];
      if (!rule.wordRe.test(rawText)) continue;
      const sanitized = rule.regclassRe ? rawText.replace(rule.regclassRe, '') : rawText;
      if (!rule.wordRe.test(sanitized)) continue;
      const line = node.loc?.start?.line || lineAtOffset(code, node.start);
      const msg = `${rel}:${line} (retired ${rule.kind || 'symbol'} "${rule.symbol}")`;
      if (!seen.has(msg)) {
        seen.add(msg);
        violations.push(msg);
      }
    }
  };

  const walk = (node, parent) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Literal' && typeof node.value === 'string') {
      checkText(node.value, node);
    } else if (node.type === 'TemplateElement') {
      checkText(String(node.value?.cooked ?? node.value?.raw ?? ''), node);
    } else if (node.type === 'TemplateLiteral' && node.expressions?.length > 0) {
      const resolved = resolveStaticString(node);
      if (resolved !== null) checkText(resolved, node);
    } else if (
      node.type === 'BinaryExpression' &&
      node.operator === '+' &&
      !(parent?.type === 'BinaryExpression' && parent.operator === '+')
    ) {
      const resolved = resolveStaticString(node);
      if (resolved !== null) checkText(resolved, node);
    }

    for (const key in node) {
      if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          const child = val[i];
          if (child && typeof child === 'object' && child.type) walk(child, node);
        }
      } else if (val && typeof val === 'object' && val.type) {
        walk(val, node);
      }
    }
  };

  walk(ast, null);
  return violations;
}

export function getRetiredSymbolRegistryForTest() {
  return RETIRED_SYMBOL_REGISTRY;
}

export function inspectFileRetiredSymbolsForTest(ast, code, relPath = '<memory>', { registry = null } = {}) {
  const rules = registry ? compileRetiredRules(registry) : DEFAULT_COMPILED_RULES;
  return inspectFileRetiredSymbols(ast, code, relPath, rules);
}

/**
 * Inspects all runtime `.mjs` ASTs in the repository against the declarative retired-symbol registry.
 */
export function inspectRepoRetiredSymbols(absRoot, runtimeFiles, parsedByFile, { registry = null } = {}) {
  const rules = registry ? compileRetiredRules(registry) : DEFAULT_COMPILED_RULES;
  const selfExemptRel = 'scripts/lib/dag-retired-symbols.mjs';
  const violations = [];

  for (const filePath of runtimeFiles) {
    const rel = path.relative(absRoot, filePath).replace(/\\/g, '/');
    if (rel === selfExemptRel || rel.startsWith('scripts/migrations/')) continue;
    const parsed = parsedByFile.get(filePath);
    if (!parsed?.ast) continue;
    violations.push(...inspectFileRetiredSymbols(parsed.ast, parsed.code || '', rel, rules));
  }
  return violations;
}
