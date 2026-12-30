/**
 * scripts/lib/dag-retired-symbols.mjs
 *
 * Iron Gate G5 (`<= 418 NL`, 0 third-party deps):
 * Declarative Acorn AST retired-symbol guard walking string/template literals AND JS AST
 * identifier names (`Identifier`, `PrivateIdentifier`, `MethodDefinition`/`Property`/
 * `PropertyDefinition` keys, `MemberExpression` properties, `ImportSpecifier`/`ExportSpecifier`)
 * for `kind === 'symbol'` entries (exempting `scripts/migrations/*.sql`, comments/JSDoc,
 * explicit `allowRegclassCheck` entries, and `DROP INDEX [CONCURRENTLY] IF EXISTS` / `has_idx_*`
 * hygiene drops strictly inside `scripts/lib/migrate-data-hygiene.mjs` for `kind === 'index'`).
 *
 * Enforces all 61 retired symbols (10 V6-001 tables + 15 PR-08 V6-014 dropped table/columns
 * + 7 PR-12 retired V6-018 table/column & Stage-7 cutoff symbols
 * + 26 PR-13 V6-017 dropped Phase-1B mod20 indexes & legacy Pidgets/mod20 symbols
 * + 3 PR-14 retired Pulse `payload_budget` & eliminated HOT-hostile Mig-018 indexes),
 * applying lexical per-scope Acorn AST SQL-context tracking (`sql`/`tx`/`db`/`.noRetry`/`sp`/
 * `reservedConn`, `buildSqlOrFrag`, `execComposedSql`, `sqlFrag`, `fragSqlAdapter`, `shardModSql`,
 * `makeRawSqlFragment`, `.unsafe`, and `postgres.js` dynamic identifier calls) to colliding
 * `sqlContextOnly: true` column names so legitimate non-SQL wire/query constants stay clean.
 */

import path from 'node:path';
import {
  buildLexicalSqlContext,
  getMemberPropName,
  isReflectApplySqlCall,
  isSqlFragmentCalleeExpr,
  isSqlTagExpr,
  isStringRawTag,
  resolveStaticCandidates
} from './dag-retired-sql-context.mjs';
import { scanSqlForRetiredKeywordFoldersCols } from './dag-retired-kf-scanner.mjs';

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
  Object.freeze({ symbol: 'cluster_arbitrage_metrics', kind: 'table', retiredIn: 'V6-014', allowRegclassCheck: true, sqlContextOnly: false }),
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
  // PR-08 Migration 014 colliding columns (strict lexical AST SQL-context enforcement)
  Object.freeze({ symbol: 'min_save_count', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: true }),
  Object.freeze({ symbol: 'watchlist_pins_related_limit', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: true }),
  Object.freeze({ symbol: 'newborn_max_daily_campaigns', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: true }),
  Object.freeze({ symbol: 'extraction_targets', kind: 'column', retiredIn: 'V6-014', allowRegclassCheck: false, sqlContextOnly: true }),
  // PR-12 retired V6-018 table/column & Stage-7 morning cutoff symbols
  Object.freeze({ symbol: 'competitor_seed_pins', kind: 'table', retiredIn: 'V6-018', allowRegclassCheck: true, sqlContextOnly: false }),
  Object.freeze({ symbol: 'watchlist_pins_auto_related_enabled', kind: 'column', retiredIn: 'V6-018', allowRegclassCheck: false, sqlContextOnly: true }),
  Object.freeze({ symbol: 'DEFAULT_OVERNIGHT_TAIL_CUTOFF_UTC', kind: 'symbol', retiredIn: 'PR-12', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'parseOvernightTailCutoffUtc', kind: 'symbol', retiredIn: 'PR-12', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'evaluateOvernightTailCutoff', kind: 'symbol', retiredIn: 'PR-12', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'STAGE7_CUTOFF_REACHED', kind: 'symbol', retiredIn: 'PR-12', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'stage7_cutoff_reached', kind: 'symbol', retiredIn: 'PR-12', allowRegclassCheck: false, sqlContextOnly: false }),
  // PR-13 Migration 017 retired Phase-1B mod20 indexes & legacy Pidgets/mod20 symbols
  Object.freeze({ symbol: 'idx_ksp_hashtext_mod20', kind: 'index', retiredIn: 'V6-017', allowRegclassCheck: true, sqlContextOnly: false }),
  Object.freeze({ symbol: 'idx_ctp_active_mod20', kind: 'index', retiredIn: 'V6-017', allowRegclassCheck: true, sqlContextOnly: false }),
  Object.freeze({ symbol: 'idx_wnp_active_mod20', kind: 'index', retiredIn: 'V6-017', allowRegclassCheck: true, sqlContextOnly: false }),
  Object.freeze({ symbol: 'idx_ww_pin_active_mod20', kind: 'index', retiredIn: 'V6-017', allowRegclassCheck: true, sqlContextOnly: false }),
  Object.freeze({ symbol: 'allowCooldownProbe', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'createFleetPidgetsCooldownState', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'executeFleetCooldownChunkLoop', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'queryDueVelocityMod20Buckets', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'FLEET_PIDGETS_CONCURRENCY', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'FLEET_PIDGETS_PACE_MIN_MS', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'FLEET_PIDGETS_PACE_MAX_MS', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'FLEET_PIDGETS_BACKOFF_SCHEDULE_MS', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'FLEET_PIDGETS_MAX_COOLDOWN_BUDGET_MS', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'fetchCampaignTrackedPinsForWorker', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'fetchWatchlistPinsForWorker', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'fetchNewbornInboxPinsForWorker', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'fetchCreatorTrackedPinsForWorker', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'fetchFullSweepWatchlistBoardPinsForWorker', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'resolveSteadyFleetPaceMs', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'resolveFleetCooldownWaitPlan', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'due_mod20_buckets', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'dueMod20Buckets', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'shard_salt', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'shardSalt', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'pidgetsCooldownRecovery', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'pidgetsCooldownState', kind: 'symbol', retiredIn: 'PR-13', allowRegclassCheck: false, sqlContextOnly: false }),
  // PR-14 retired Pulse payload_budget & eliminated HOT-hostile Migration 018 indexes
  Object.freeze({ symbol: 'payload_budget', kind: 'symbol', retiredIn: 'PR-14', allowRegclassCheck: false, sqlContextOnly: false }),
  Object.freeze({ symbol: 'idx_pdm_pin_date_desc_cov', kind: 'index', retiredIn: 'PR-14', allowRegclassCheck: true, sqlContextOnly: false }),
  Object.freeze({ symbol: 'idx_ksp_ws_active_pin', kind: 'index', retiredIn: 'PR-14', allowRegclassCheck: true, sqlContextOnly: false })
]);

const MIGRATE_DATA_HYGIENE_REL = 'scripts/lib/migrate-data-hygiene.mjs';
const SELF_EXEMPT_RELS = new Set([
  'scripts/lib/dag-retired-symbols.mjs',
  'scripts/lib/dag-retired-kf-scanner.mjs'
]);
const QUASI_JOIN_SEP = ' __PAE_DYN__ ';

function countNewlinesBefore(text, offset) {
  let nl = 0;
  const end = Math.min(Math.max(0, offset), text.length);
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) nl++;
  }
  return nl;
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileRetiredRules(registry) {
  const list = Array.isArray(registry) ? registry : RETIRED_SYMBOL_REGISTRY;
  const symbolRulesByName = new Map();
  const rules = list.map((entry) => {
    const escaped = escapeRegex(entry.symbol);
    const rule = {
      ...entry,
      wordRe: new RegExp(`\\b${escaped}\\b`, 'i'),
      regclassRe: entry.allowRegclassCheck
        ? new RegExp(`\\bto_regclass\\s*\\(\\s*(?:\\\\?['"])(?:public\\.)?${escaped}(?:\\\\?['"])\\s*\\)`, 'gi')
        : null,
      dropIndexRe: entry.kind === 'index'
        ? new RegExp(`\\bDROP\\s+INDEX\\s+(?:CONCURRENTLY\\s+)?IF\\s+EXISTS\\s+(?:public\\.)?${escaped}\\b`, 'gi')
        : null,
      hygieneAliasRe: entry.kind === 'index'
        ? new RegExp(`\\bhas_(?:idx_)?${escaped}\\b`, 'gi')
        : null,
      exactIndexLabelRe: entry.kind === 'index'
        ? new RegExp(`^\\s*(?:public\\.)?${escaped}\\s*$`, 'i')
        : null
    };
    if (rule.kind === 'symbol' && rule.sqlContextOnly !== true) {
      symbolRulesByName.set(rule.symbol, rule);
    }
    return rule;
  });
  const anySymbolRe = list.length > 0
    ? new RegExp(`\\b(?:${list.map((e) => escapeRegex(e.symbol)).join('|')})\\b`, 'i')
    : null;
  return { rules, anySymbolRe, symbolRulesByName };
}

const DEFAULT_COMPILED = compileRetiredRules(RETIRED_SYMBOL_REGISTRY);

function lineAtOffset(code, offset) {
  if (typeof code !== 'string' || !Number.isInteger(offset) || offset <= 0) return 1;
  let line = 1;
  const end = Math.min(offset, code.length);
  for (let i = 0; i < end; i++) {
    if (code.charCodeAt(i) === 10) line++;
  }
  return line;
}

function inspectFileRetiredSymbols(ast, code, relPath, compiled = DEFAULT_COMPILED) {
  if (!ast || typeof ast !== 'object') return [];
  const rel = String(relPath || '<memory>').replace(/\\/g, '/');
  if (rel.startsWith('scripts/migrations/')) return [];

  const { rules, anySymbolRe, symbolRulesByName } = compiled;
  const { rootScope, scopeByNode } = buildLexicalSqlContext(ast);
  const violations = [];
  const seen = new Set();

  const recordViolation = (rule, node, explicitLine = null) => {
    const line = Number.isInteger(explicitLine) && explicitLine > 0
      ? explicitLine
      : (node?.loc?.start?.line || lineAtOffset(code, node?.start));
    const msg = `${rel}:${line} (retired ${rule.kind || 'symbol'} "${rule.symbol}")`;
    if (!seen.has(msg)) {
      seen.add(msg);
      violations.push(msg);
    }
  };

  const checkIdentifierName = (name, node) => {
    if (typeof name !== 'string' || name.length === 0 || !symbolRulesByName?.size) return;
    const rule = symbolRulesByName.get(name);
    if (rule) recordViolation(rule, node);
  };

  const checkKeywordFoldersSql = (rawText, node, { quasiSpans = null } = {}) => {
    const hits = scanSqlForRetiredKeywordFoldersCols(rawText);
    for (let i = 0; i < hits.length; i++) {
      const { column, offset } = hits[i];
      let hitLine = null;
      if (Array.isArray(quasiSpans)) {
        for (let q = 0; q < quasiSpans.length; q++) {
          const sp = quasiSpans[q];
          if (offset >= sp.start && offset <= sp.end) {
            const qBase = sp.node?.loc?.start?.line || lineAtOffset(code, sp.node?.start);
            hitLine = qBase + countNewlinesBefore(sp.text, offset - sp.start);
            break;
          }
        }
      }
      if (hitLine === null) {
        const baseLine = node?.loc?.start?.line || lineAtOffset(code, node?.start);
        const computed = baseLine + countNewlinesBefore(rawText, offset);
        const maxLine = node?.loc?.end?.line;
        hitLine = Number.isInteger(maxLine) && maxLine >= baseLine ? Math.min(computed, maxLine) : computed;
      }
      recordViolation({ kind: 'column', symbol: `keyword_folders.${column}` }, node, hitLine);
    }
  };

  const checkJoinedQuasisKf = (quasis, fallbackNode) => {
    if (!Array.isArray(quasis) || quasis.length === 0) return;
    const quasiSpans = [];
    const parts = [];
    let cursor = 0;
    for (let i = 0; i < quasis.length; i++) {
      const text = String(quasis[i]?.value?.cooked ?? quasis[i]?.value?.raw ?? '');
      quasiSpans.push({ node: quasis[i], start: cursor, end: cursor + text.length, text });
      parts.push(text);
      cursor += text.length + QUASI_JOIN_SEP.length;
    }
    checkKeywordFoldersSql(parts.join(QUASI_JOIN_SEP), fallbackNode, { quasiSpans });
  };

  const checkText = (rawText, node, inSqlContext, { skipKf = false } = {}) => {
    if (typeof rawText !== 'string' || rawText.length === 0) return;
    if (inSqlContext && !skipKf) {
      checkKeywordFoldersSql(rawText, node);
    }
    if (anySymbolRe && !anySymbolRe.test(rawText)) return;
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      if (rule.sqlContextOnly === true && !inSqlContext) continue;
      if (!rule.wordRe.test(rawText)) continue;
      let sanitized = rule.regclassRe ? rawText.replace(rule.regclassRe, '') : rawText;
      if (rel === MIGRATE_DATA_HYGIENE_REL && rule.kind === 'index') {
        if (rule.dropIndexRe) sanitized = sanitized.replace(rule.dropIndexRe, '');
        if (rule.hygieneAliasRe) sanitized = sanitized.replace(rule.hygieneAliasRe, '');
        if (!inSqlContext && rule.exactIndexLabelRe && rule.exactIndexLabelRe.test(sanitized)) sanitized = '';
      }
      if (!rule.wordRe.test(sanitized)) continue;
      recordViolation(rule, node);
    }
  };

  const checkCandidates = (cands, node, inSqlContext, opts) => {
    if (!Array.isArray(cands)) return;
    for (let i = 0; i < cands.length; i++) checkText(cands[i], node, inSqlContext, opts);
  };

  const walk = (node, parent, curScope, inSqlContext, inRawSqlArg, skipKfOnElem = false) => {
    if (!node || typeof node !== 'object') return;
    const scope = scopeByNode.get(node) || curScope;

    if (node.type === 'Identifier' || node.type === 'PrivateIdentifier') {
      checkIdentifierName(node.name, node);
    }

    if (node.type === 'Literal' && typeof node.value === 'string') {
      checkText(node.value, node, inSqlContext);
    } else if (node.type === 'TemplateElement') {
      checkText(String(node.value?.cooked ?? node.value?.raw ?? ''), node, inSqlContext, { skipKf: skipKfOnElem });
    } else if (node.type === 'TemplateLiteral' && node.expressions?.length > 0) {
      const cands = resolveStaticCandidates(node, scope, { allowPartial: true });
      if (inSqlContext && Array.isArray(cands) && cands.length > 0) {
        checkCandidates(cands, node, inSqlContext);
        for (let i = 0; i < (node.quasis?.length || 0); i++) {
          walk(node.quasis[i], node, scope, inSqlContext, inRawSqlArg, true);
        }
        for (let i = 0; i < node.expressions.length; i++) {
          walk(node.expressions[i], node, scope, inSqlContext, inRawSqlArg, false);
        }
        return;
      }
      checkCandidates(cands, node, inSqlContext);
      if (inSqlContext) {
        checkJoinedQuasisKf(node.quasis, node);
        for (let i = 0; i < (node.quasis?.length || 0); i++) {
          walk(node.quasis[i], node, scope, inSqlContext, inRawSqlArg, true);
        }
        for (let i = 0; i < node.expressions.length; i++) {
          walk(node.expressions[i], node, scope, inSqlContext, inRawSqlArg, false);
        }
        return;
      }
    } else if (node.type === 'BinaryExpression' && node.operator === '+') {
      checkCandidates(resolveStaticCandidates(node, scope, { allowPartial: true }), node, inSqlContext);
    } else if (inRawSqlArg && node.type === 'Identifier') {
      const isNonComputedProp = parent?.type === 'MemberExpression' && !parent.computed && parent.property === node;
      const isNonComputedKey = parent?.type === 'Property' && !parent.computed && parent.key === node;
      if (!isNonComputedProp && !isNonComputedKey) {
        checkCandidates(scope.lookupStrings(node.name), node, true);
        const arr = scope.lookupArrays(node.name);
        if (Array.isArray(arr)) {
          for (let i = 0; i < arr.length; i++) checkText(arr[i], node, true);
        }
      }
    }

    if (node.type === 'TaggedTemplateExpression') {
      if (isStringRawTag(node.tag, scope)) {
        const cands = resolveStaticCandidates(node.quasi, scope, { allowPartial: true });
        checkCandidates(cands, node, inSqlContext, { skipKf: true });
        walk(node.quasi, node, scope, inSqlContext, inRawSqlArg, false);
        return;
      }
      walk(node.tag, node, scope, inSqlContext, inRawSqlArg, false);
      const tagIsSql = isSqlTagExpr(node.tag, scope);
      const effectiveSqlCtx = inSqlContext || tagIsSql;
      const quasis = node.quasi?.quasis || [];
      for (let i = 0; i < quasis.length; i++) {
        checkText(String(quasis[i]?.value?.cooked ?? quasis[i]?.value?.raw ?? ''), quasis[i], effectiveSqlCtx, { skipKf: true });
      }
      if (effectiveSqlCtx && quasis.length > 0) {
        checkJoinedQuasisKf(quasis, node.quasi);
      }
      if ((node.quasi?.expressions?.length || 0) > 0) {
        // Check partial-template concatenation for global retired symbols without leaking tagIsSql into bound JS params
        checkCandidates(resolveStaticCandidates(node.quasi, scope, { allowPartial: true }), node.quasi, inSqlContext, { skipKf: true });
        for (let i = 0; i < node.quasi.expressions.length; i++) {
          walk(node.quasi.expressions[i], node.quasi, scope, inSqlContext, inRawSqlArg, false);
        }
      }
      return;
    }

    if (node.type === 'CallExpression') {
      if (node.callee?.type === 'MemberExpression') {
        const prop = getMemberPropName(node.callee, scope);
        if (prop === 'join' || prop === 'concat') {
          checkCandidates(resolveStaticCandidates(node, scope, { allowPartial: true }), node, inSqlContext);
        }
      }
      walk(node.callee, node, scope, inSqlContext, inRawSqlArg, false);
      const isRawSqlCall = isSqlFragmentCalleeExpr(node.callee, scope) || isReflectApplySqlCall(node, scope);
      const argSqlCtx = inSqlContext || isRawSqlCall;
      const argRawCtx = inRawSqlArg || isRawSqlCall;
      for (let i = 0; i < (node.arguments?.length || 0); i++) {
        walk(node.arguments[i], node, scope, argSqlCtx, argRawCtx, false);
      }
      return;
    }

    for (const key in node) {
      if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          if (val[i]?.type) walk(val[i], node, scope, inSqlContext, inRawSqlArg, false);
        }
      } else if (val?.type) {
        walk(val, node, scope, inSqlContext, inRawSqlArg, false);
      }
    }
  };

  walk(ast, null, rootScope, false, false, false);
  return violations;
}

export function getRetiredSymbolRegistryForTest() {
  return RETIRED_SYMBOL_REGISTRY;
}

export function inspectFileRetiredSymbolsForTest(ast, code, relPath = '<memory>', { registry = null } = {}) {
  const compiled = registry ? compileRetiredRules(registry) : DEFAULT_COMPILED;
  return inspectFileRetiredSymbols(ast, code, relPath, compiled);
}

/**
 * Inspects all runtime `.mjs` and public shell `.js` ASTs in the repository against the declarative retired-symbol registry.
 */
export function inspectRepoRetiredSymbols(absRoot, targetFiles, parsedByFile, { registry = null } = {}) {
  const compiled = registry ? compileRetiredRules(registry) : DEFAULT_COMPILED;
  const violations = [];

  for (const filePath of targetFiles) {
    const rel = path.relative(absRoot, filePath).replace(/\\/g, '/');
    if (SELF_EXEMPT_RELS.has(rel) || rel.startsWith('scripts/migrations/')) continue;
    const parsed = parsedByFile.get(filePath);
    if (!parsed?.ast) continue;
    violations.push(...inspectFileRetiredSymbols(parsed.ast, parsed.code || '', rel, compiled));
  }
  return violations;
}
