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

function getObjectPatternPropKey(prop, stringVars, arrayVars) {
  if (!prop || prop.type !== 'Property') return '';
  if (!prop.computed && prop.key?.type === 'Identifier') return prop.key.name;
  return resolveStaticString(prop.key, stringVars, arrayVars) || '';
}

function isSqlTagNode(node, stringVars = null) {
  const n = unwrapChain(node);
  if (!n || typeof n !== 'object') return false;
  if (n.type === 'Identifier') return SQL_TAG_NAME_RE.test(n.name);
  if (n.type === 'MemberExpression') return SQL_TAG_NAME_RE.test(getMemberPropertyName(n, stringVars));
  if (n.type === 'CallExpression') return isSqlTagNode(n.callee, stringVars);
  return false;
}

function isSqlFragmentCallee(callee, rawSqlFragBindings, sqlGuardsNamespaces, stringVars = null, arrayVars = null) {
  const c = unwrapChain(callee);
  if (!c || typeof c !== 'object') return false;
  if (c.type === 'Identifier') return rawSqlFragBindings.has(c.name);
  if (c.type === 'MemberExpression') {
    const prop = getMemberPropertyName(c, stringVars);
    if (prop === 'unsafe') return true;
    if (prop === 'makeRawSqlFragment') {
      const obj = unwrapChain(c.object);
      return Boolean(obj?.type === 'Identifier' && sqlGuardsNamespaces.has(obj.name));
    }
    if (prop === 'call' || prop === 'apply') {
      return isSqlFragmentCallee(c.object, rawSqlFragBindings, sqlGuardsNamespaces, stringVars, arrayVars);
    }
  }
  if (c.type === 'CallExpression' && c.callee?.type === 'MemberExpression') {
    const prop = getMemberPropertyName(c.callee, stringVars);
    if (prop === 'bind') {
      return isSqlFragmentCallee(c.callee.object, rawSqlFragBindings, sqlGuardsNamespaces, stringVars, arrayVars);
    }
    const obj = unwrapChain(c.callee.object);
    if (obj?.type === 'Identifier' && obj.name === 'Reflect' && prop === 'get') {
      const key = resolveStaticString(c.arguments?.[1], stringVars, arrayVars);
      if (key === 'unsafe') return true;
      if (key === 'makeRawSqlFragment') {
        const targetObj = unwrapChain(c.arguments?.[0]);
        return Boolean(targetObj?.type === 'Identifier' && sqlGuardsNamespaces.has(targetObj.name));
      }
    }
  }
  return false;
}

function isReflectApplySqlCall(callNode, rawSqlFragBindings, sqlGuardsNamespaces, stringVars, arrayVars) {
  const c = unwrapChain(callNode?.callee);
  if (c?.type !== 'MemberExpression') return false;
  const obj = unwrapChain(c.object);
  return Boolean(
    obj?.type === 'Identifier' &&
    obj.name === 'Reflect' &&
    getMemberPropertyName(c, stringVars) === 'apply' &&
    isSqlFragmentCallee(callNode.arguments?.[0], rawSqlFragBindings, sqlGuardsNamespaces, stringVars, arrayVars)
  );
}

function collectSqlContextBindings(ast) {
  const rawSqlFragBindings = new Set(['makeRawSqlFragment']);
  const sqlGuardsNamespaces = new Set();
  const stringVars = new Map();
  const arrayVars = new Map();
  const ambiguousVars = new Set();
  const seenDeclNames = new Set();
  const declPairs = [];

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

  const collectDecls = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'VariableDeclarator' && node.init) {
      if (node.id?.type === 'Identifier') {
        if (seenDeclNames.has(node.id.name)) ambiguousVars.add(node.id.name);
        seenDeclNames.add(node.id.name);
      }
      declPairs.push([node.id, node.init]);
    } else if (node.type === 'AssignmentExpression' && node.left?.type === 'Identifier') {
      ambiguousVars.add(node.left.name);
    }
    for (const key in node) {
      if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          const child = val[i];
          if (child && typeof child === 'object' && child.type) collectDecls(child);
        }
      } else if (val && typeof val === 'object' && val.type) {
        collectDecls(val);
      }
    }
  };
  collectDecls(ast);

  for (let pass = 0; pass < 3; pass++) {
    const before = rawSqlFragBindings.size + sqlGuardsNamespaces.size + stringVars.size + arrayVars.size;
    for (let i = 0; i < declPairs.length; i++) {
      const [id, init] = declPairs[i];
      const rhs = unwrapChain(init);
      if (!rhs) continue;
      if (id?.type === 'Identifier') {
        const name = id.name;
        if (rhs.type === 'Identifier' && sqlGuardsNamespaces.has(rhs.name)) sqlGuardsNamespaces.add(name);
        if (isSqlFragmentCallee(rhs, rawSqlFragBindings, sqlGuardsNamespaces, stringVars, arrayVars)) {
          rawSqlFragBindings.add(name);
        }
        if (!ambiguousVars.has(name)) {
          if (rhs.type === 'ArrayExpression' && !arrayVars.has(name)) {
            const parts = rhs.elements.map((el) => resolveStaticString(el, stringVars, arrayVars));
            if (parts.length > 0 && parts.every((s) => s !== null)) arrayVars.set(name, parts);
          } else if (!stringVars.has(name)) {
            const resolved = resolveStaticString(rhs, stringVars, arrayVars);
            if (resolved !== null) stringVars.set(name, resolved);
          }
        }
      } else if (id?.type === 'ObjectPattern') {
        const isNsObj = rhs.type === 'Identifier' && sqlGuardsNamespaces.has(rhs.name);
        for (const prop of (id.properties || [])) {
          if (prop.type !== 'Property') continue;
          const key = getObjectPatternPropKey(prop, stringVars, arrayVars);
          const target = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value;
          if (target?.type !== 'Identifier') continue;
          if (key === 'unsafe' || (isNsObj && key === 'makeRawSqlFragment')) {
            rawSqlFragBindings.add(target.name);
          }
        }
      }
    }
    const after = rawSqlFragBindings.size + sqlGuardsNamespaces.size + stringVars.size + arrayVars.size;
    if (after === before) break;
  }
  return { rawSqlFragBindings, sqlGuardsNamespaces, stringVars, arrayVars };
}

function inspectFileRetiredSymbols(ast, code, relPath, compiledRules = DEFAULT_COMPILED_RULES) {
  if (!ast || typeof ast !== 'object') return [];
  const rel = String(relPath || '<memory>').replace(/\\/g, '/');
  if (rel.startsWith('scripts/migrations/')) return [];

  const { rawSqlFragBindings, sqlGuardsNamespaces, stringVars, arrayVars } = collectSqlContextBindings(ast);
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

  const walk = (node, parent, inSqlContext, inRawSqlArg) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Literal' && typeof node.value === 'string') {
      checkText(node.value, node, inSqlContext);
    } else if (node.type === 'TemplateElement') {
      checkText(String(node.value?.cooked ?? node.value?.raw ?? ''), node, inSqlContext);
    } else if (node.type === 'TemplateLiteral' && node.expressions?.length > 0) {
      const resolved = resolveStaticString(node, stringVars, arrayVars);
      if (resolved !== null) checkText(resolved, node, inSqlContext);
    } else if (node.type === 'BinaryExpression' && node.operator === '+') {
      const resolved = resolveStaticString(node, stringVars, arrayVars);
      if (resolved !== null) checkText(resolved, node, inSqlContext);
    } else if (inRawSqlArg && node.type === 'Identifier' && stringVars.has(node.name)) {
      const isNonComputedProp = parent?.type === 'MemberExpression' && !parent.computed && parent.property === node;
      const isNonComputedKey = parent?.type === 'Property' && !parent.computed && parent.key === node;
      if (!isNonComputedProp && !isNonComputedKey) checkText(stringVars.get(node.name), node, true);
    }

    if (node.type === 'TaggedTemplateExpression') {
      walk(node.tag, node, inSqlContext, inRawSqlArg);
      walk(node.quasi, node, inSqlContext || isSqlTagNode(node.tag, stringVars), inRawSqlArg);
      return;
    }

    if (node.type === 'CallExpression') {
      if (node.callee?.type === 'MemberExpression' && getMemberPropertyName(node.callee, stringVars) === 'join') {
        const resolved = resolveStaticString(node, stringVars, arrayVars);
        if (resolved !== null) checkText(resolved, node, inSqlContext);
      }
      walk(node.callee, node, inSqlContext, inRawSqlArg);
      const isRawSqlCall =
        isSqlFragmentCallee(node.callee, rawSqlFragBindings, sqlGuardsNamespaces, stringVars, arrayVars) ||
        isReflectApplySqlCall(node, rawSqlFragBindings, sqlGuardsNamespaces, stringVars, arrayVars);
      const argSqlCtx = inSqlContext || isRawSqlCall;
      const argRawCtx = inRawSqlArg || isRawSqlCall;
      for (let i = 0; i < (node.arguments?.length || 0); i++) {
        walk(node.arguments[i], node, argSqlCtx, argRawCtx);
      }
      return;
    }

    for (const key in node) {
      if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          const child = val[i];
          if (child && typeof child === 'object' && child.type) walk(child, node, inSqlContext, inRawSqlArg);
        }
      } else if (val && typeof val === 'object' && val.type) {
        walk(val, node, inSqlContext, inRawSqlArg);
      }
    }
  };

  walk(ast, null, false, false);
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
