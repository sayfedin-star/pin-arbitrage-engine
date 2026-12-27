/**
 * scripts/lib/dag-retired-symbols.mjs
 *
 * Iron Gate G5 (`<= 418 NL`, 0 third-party deps):
 * Declarative Acorn AST retired-symbol guard walking string/template literals
 * (exempting `scripts/migrations/*.sql`, comments/JSDoc, and explicit `allowRegclassCheck` entries).
 *
 * Enforces all 25 retired symbols (10 V6-001 tables + 15 PR-08 V6-014 dropped table/columns),
 * applying strict Acorn AST SQL-context scoping (`sql`/`tx`/`db` tagged templates, `.unsafe(...)`,
 * and `sql-guards.mjs` `makeRawSqlFragment` direct/aliased/namespace imports) to colliding
 * `sqlContextOnly: true` column names so legitimate non-SQL wire/query constants stay clean.
 */

import path from 'node:path';
import { getMemberPropertyName, resolveStaticString } from './dag-test-hygiene.mjs';

const SQL_GUARDS_IMPORT_RE = /(?:^|\/)sql-guards\.mjs$/;
const SQL_TAG_NAME_RE = /sql|tx|db/i;

const RETIRED_SYMBOL_REGISTRY = Object.freeze([
  // Pre-V6 / V6-001 retired tables
  Object.freeze({ symbol: 'newborn_daily_anchors', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: true }),
  Object.freeze({ symbol: 'newborn_rule_profiles', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: true }),
  Object.freeze({ symbol: 'newborn_candidates', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: false }),
  Object.freeze({ symbol: 'newborn_rookie_accounts', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: false }),
  Object.freeze({ symbol: 'newborn_candidate_snapshots', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: false }),
  Object.freeze({ symbol: 'keyword_guided_capsules', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: false }),
  Object.freeze({ symbol: 'seed_guided_search_capsules', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: false }),
  Object.freeze({ symbol: 'pa_topic_clusters_page', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: false }),
  Object.freeze({ symbol: 'pin_visual_search_cache', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: false }),
  Object.freeze({ symbol: 'app_settings', kind: 'table', retiredIn: 'V6-001', allowRegclassCheck: false }),
  // PR-08 Migration 014 retired table & zero-collision columns (global)
  Object.freeze({ symbol: 'cluster_arbitrage_metrics', kind: 'table', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'rookie_creators_count', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'auto_watchlisted_count', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'auto_promoted_count', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'snowball_hops_executed', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'snowball_parent_pin_id', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'snowball_hop', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'individual_prod_score', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'recgpt_transition_score', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'sequence_role', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'owner_user_id', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: false }),
  // PR-08 Migration 014 colliding columns (strict AST SQL-context enforcement)
  Object.freeze({ symbol: 'min_save_count', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: true }),
  Object.freeze({ symbol: 'watchlist_pins_related_limit', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: true }),
  Object.freeze({ symbol: 'newborn_max_daily_campaigns', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: true }),
  Object.freeze({ symbol: 'extraction_targets', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: true })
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

function unwrapChain(node) {
  let cur = node;
  while (cur && typeof cur === 'object') {
    if (cur.type === 'ChainExpression') { cur = cur.expression; continue; }
    if (cur.type === 'SequenceExpression' && cur.expressions?.length > 0) {
      cur = cur.expressions[cur.expressions.length - 1];
      continue;
    }
    break;
  }
  return cur;
}

function getImportedName(spec) {
  if (spec?.imported?.type === 'Identifier') return spec.imported.name;
  if (spec?.imported?.type === 'Literal') return String(spec.imported.value ?? '');
  return '';
}

function collectSqlContextBindings(ast) {
  const rawSqlFragBindings = new Set(['makeRawSqlFragment']);
  const sqlGuardsNamespaces = new Set();
  const stringVars = new Map();
  const ambiguousStringVars = new Set();

  for (const stmt of (ast.body || [])) {
    if (stmt?.type !== 'ImportDeclaration') continue;
    const src = String(stmt.source?.value || '').replace(/\\/g, '/');
    if (!SQL_GUARDS_IMPORT_RE.test(src)) continue;
    for (const spec of (stmt.specifiers || [])) {
      if (spec.type === 'ImportSpecifier' && getImportedName(spec) === 'makeRawSqlFragment' && spec.local?.name) {
        rawSqlFragBindings.add(spec.local.name);
      } else if (spec.type === 'ImportNamespaceSpecifier' && spec.local?.name) {
        sqlGuardsNamespaces.add(spec.local.name);
      }
    }
  }

  const scanBindings = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'VariableDeclarator' && node.init) {
      const rhs = unwrapChain(node.init);
      if (node.id?.type === 'Identifier') {
        const name = node.id.name;
        if (rhs?.type === 'Identifier' && rawSqlFragBindings.has(rhs.name)) rawSqlFragBindings.add(name);
        else if (rhs?.type === 'Identifier' && sqlGuardsNamespaces.has(rhs.name)) sqlGuardsNamespaces.add(name);
        else if (
          rhs?.type === 'MemberExpression' &&
          getMemberPropertyName(rhs) === 'makeRawSqlFragment' &&
          unwrapChain(rhs.object)?.type === 'Identifier' &&
          sqlGuardsNamespaces.has(unwrapChain(rhs.object).name)
        ) {
          rawSqlFragBindings.add(name);
        }
        const resolved = resolveStaticString(rhs);
        if (resolved !== null) {
          if (stringVars.has(name)) {
            stringVars.delete(name);
            ambiguousStringVars.add(name);
          } else if (!ambiguousStringVars.has(name)) {
            stringVars.set(name, resolved);
          }
        }
      } else if (
        node.id?.type === 'ObjectPattern' &&
        rhs?.type === 'Identifier' &&
        sqlGuardsNamespaces.has(rhs.name)
      ) {
        for (const prop of (node.id.properties || [])) {
          if (prop.type !== 'Property') continue;
          const key = !prop.computed && prop.key?.type === 'Identifier'
            ? prop.key.name
            : (resolveStaticString(prop.key) || '');
          const target = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value;
          if (key === 'makeRawSqlFragment' && target?.type === 'Identifier') {
            rawSqlFragBindings.add(target.name);
          }
        }
      }
    } else if (node.type === 'AssignmentExpression' && node.left?.type === 'Identifier') {
      stringVars.delete(node.left.name);
      ambiguousStringVars.add(node.left.name);
    }

    for (const key in node) {
      if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          const child = val[i];
          if (child && typeof child === 'object' && child.type) scanBindings(child);
        }
      } else if (val && typeof val === 'object' && val.type) {
        scanBindings(val);
      }
    }
  };
  scanBindings(ast);
  return { rawSqlFragBindings, sqlGuardsNamespaces, stringVars };
}

function isSqlTagNode(node) {
  const n = unwrapChain(node);
  if (!n || typeof n !== 'object') return false;
  if (n.type === 'Identifier') return SQL_TAG_NAME_RE.test(n.name);
  if (n.type === 'MemberExpression') return SQL_TAG_NAME_RE.test(getMemberPropertyName(n));
  if (n.type === 'CallExpression') return isSqlTagNode(n.callee);
  return false;
}

function isSqlFragmentCallee(callee, rawSqlFragBindings, sqlGuardsNamespaces) {
  const c = unwrapChain(callee);
  if (!c || typeof c !== 'object') return false;
  if (c.type === 'Identifier') return rawSqlFragBindings.has(c.name);
  if (c.type === 'MemberExpression') {
    const prop = getMemberPropertyName(c);
    if (prop === 'unsafe') return true;
    if (prop === 'makeRawSqlFragment') {
      const obj = unwrapChain(c.object);
      return Boolean(obj?.type === 'Identifier' && sqlGuardsNamespaces.has(obj.name));
    }
    if (prop === 'call' || prop === 'apply') {
      return isSqlFragmentCallee(c.object, rawSqlFragBindings, sqlGuardsNamespaces);
    }
  }
  return false;
}

function inspectFileRetiredSymbols(ast, code, relPath, compiledRules = DEFAULT_COMPILED_RULES) {
  if (!ast || typeof ast !== 'object') return [];
  const rel = String(relPath || '<memory>').replace(/\\/g, '/');
  if (rel.startsWith('scripts/migrations/')) return [];

  const { rawSqlFragBindings, sqlGuardsNamespaces, stringVars } = collectSqlContextBindings(ast);
  const violations = [];
  const seen = new Set();

  const checkText = (rawText, node, inSqlContext) => {
    if (typeof rawText !== 'string' || rawText.length === 0) return;
    for (let i = 0; i < compiledRules.length; i++) {
      const rule = compiledRules[i];
      if (rule.sqlContextOnly === true && !inSqlContext) continue;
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

  const walk = (node, parent, inSqlContext) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Literal' && typeof node.value === 'string') {
      checkText(node.value, node, inSqlContext);
    } else if (node.type === 'TemplateElement') {
      checkText(String(node.value?.cooked ?? node.value?.raw ?? ''), node, inSqlContext);
    } else if (node.type === 'TemplateLiteral' && node.expressions?.length > 0) {
      const resolved = resolveStaticString(node, stringVars);
      if (resolved !== null) checkText(resolved, node, inSqlContext);
    } else if (node.type === 'BinaryExpression' && node.operator === '+') {
      const resolved = resolveStaticString(node, stringVars);
      if (resolved !== null) checkText(resolved, node, inSqlContext);
    }

    if (node.type === 'TaggedTemplateExpression') {
      walk(node.tag, node, inSqlContext);
      walk(node.quasi, node, inSqlContext || isSqlTagNode(node.tag));
      return;
    }

    if (node.type === 'CallExpression') {
      if (node.callee?.type === 'MemberExpression' && getMemberPropertyName(node.callee) === 'join') {
        const resolved = resolveStaticString(node, stringVars);
        if (resolved !== null) checkText(resolved, node, inSqlContext);
      }
      walk(node.callee, node, inSqlContext);
      const isRawSqlCall = isSqlFragmentCallee(node.callee, rawSqlFragBindings, sqlGuardsNamespaces);
      const argSqlCtx = inSqlContext || isRawSqlCall;
      for (let i = 0; i < (node.arguments?.length || 0); i++) {
        const arg = node.arguments[i];
        if (isRawSqlCall && arg?.type === 'Identifier' && stringVars.has(arg.name)) {
          checkText(stringVars.get(arg.name), arg, true);
        }
        walk(arg, node, argSqlCtx);
      }
      return;
    }

    for (const key in node) {
      if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          const child = val[i];
          if (child && typeof child === 'object' && child.type) walk(child, node, inSqlContext);
        }
      } else if (val && typeof val === 'object' && val.type) {
        walk(val, node, inSqlContext);
      }
    }
  };

  walk(ast, null, false);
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
