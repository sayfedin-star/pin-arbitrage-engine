/**
 * scripts/lib/dag-pulse-sql-hygiene.mjs
 *
 * Static AST & SQL inspector for `src/modules/pulse/**` enforcing R2-GT-P1-02:
 * Rejects any SQL query/CTE/builder combining `jsonb_object_agg` with `CROSS JOIN`
 * or unaggregated multi-lateral / Cartesian comma joins across Pulse SQL templates.
 */

import path from 'node:path';
import { stripSqlCommentsAndLiterals } from '../../src/db/sql-readonly.mjs';

const JSONB_OBJECT_AGG_RE = /\b(?:pg_catalog\s*\.\s*)?jsonb_object_agg\s*\(/i;
const CROSS_JOIN_RE = /\bCROSS\s+JOIN\b/i;
const LATERAL_JOIN_RE = /\b(?:(?:LEFT|RIGHT|INNER|FULL|CROSS)\s+(?:OUTER\s+)?)?JOIN\s+LATERAL\b|,\s*LATERAL\b/gi;
const CROSS_JOIN_LATERAL_RE = /\bCROSS\s+JOIN\s+LATERAL\b/i;
const IMPLICIT_COMMA_FROM_RE = /\bFROM\s+(?:__SUBQ__|[a-z_][a-z0-9_."$]*)(?:\s+(?:AS\s+)?[a-z_][a-z0-9_$]*)?\s*,\s*(?:LATERAL\b|__SUBQ__|[a-z_][a-z0-9_."$]*)/i;
const SQL_QUERY_HINT_RE = /\b(?:SELECT|WITH|FROM|JOIN)\b/i;

function getMemberPropName(memberNode, stringVars = new Map()) {
  if (!memberNode || memberNode.type !== 'MemberExpression') return '';
  if (!memberNode.computed && memberNode.property?.type === 'Identifier') return memberNode.property.name;
  if (memberNode.computed) return resolveSqlFragment(memberNode.property, stringVars) || '';
  return '';
}

function resolveSqlFragment(node, stringVars = new Map(), depth = 0) {
  if (!node || typeof node !== 'object' || depth > 14) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'Identifier') return stringVars.has(node.name) ? stringVars.get(node.name) : null;
  if (node.type === 'TaggedTemplateExpression') {
    return resolveSqlFragment(node.quasi, stringVars, depth + 1);
  }
  if (node.type === 'TemplateLiteral' && Array.isArray(node.quasis)) {
    let out = '';
    for (let i = 0; i < node.quasis.length; i++) {
      out += String(node.quasis[i]?.value?.cooked ?? node.quasis[i]?.value?.raw ?? '');
      if (i < (node.expressions?.length || 0)) {
        const sub = resolveSqlFragment(node.expressions[i], stringVars, depth + 1);
        out += sub !== null ? sub : ' __PAE_PARAM__ ';
      }
    }
    return out;
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = resolveSqlFragment(node.left, stringVars, depth + 1);
    const right = resolveSqlFragment(node.right, stringVars, depth + 1);
    if (left !== null || right !== null) return `${left ?? ' __PAE_PARAM__ '}${right ?? ' __PAE_PARAM__ '}`;
    return null;
  }
  if (node.type === 'ConditionalExpression') {
    const a = resolveSqlFragment(node.consequent, stringVars, depth + 1);
    const b = resolveSqlFragment(node.alternate, stringVars, depth + 1);
    if (a !== null && b !== null) return `${a}\n${b}`;
    return a ?? b;
  }
  if (
    node.type === 'CallExpression' &&
    node.callee?.type === 'MemberExpression' &&
    getMemberPropName(node.callee, stringVars) === 'join' &&
    node.callee.object?.type === 'ArrayExpression'
  ) {
    const sep = resolveSqlFragment(node.arguments?.[0], stringVars, depth + 1) ?? ',';
    const parts = node.callee.object.elements
      .map((el) => resolveSqlFragment(el, stringVars, depth + 1))
      .filter((s) => typeof s === 'string');
    if (parts.length > 0) return parts.join(sep);
  }
  if (node.type === 'CallExpression' && Array.isArray(node.arguments) && node.arguments.length > 0) {
    const argFragments = node.arguments
      .map((arg) => resolveSqlFragment(arg, stringVars, depth + 1))
      .filter((s) => typeof s === 'string' && SQL_QUERY_HINT_RE.test(s));
    if (argFragments.length > 0) return argFragments.join(' ');
  }
  return null;
}

function splitTopLevelSqlClauses(cleanSql) {
  const blocks = [cleanSql];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < cleanSql.length; i++) {
    const ch = cleanSql[i];
    if (ch === '(') {
      if (depth === 0) start = i + 1;
      depth++;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && start !== -1) {
        const inner = cleanSql.slice(start, i).trim();
        if (SQL_QUERY_HINT_RE.test(inner)) blocks.push(inner);
        start = -1;
      }
    }
  }
  return blocks;
}

function maskTopLevelParens(sqlBlock) {
  let masked = '';
  let depth = 0;
  for (let i = 0; i < sqlBlock.length; i++) {
    const ch = sqlBlock[i];
    if (ch === '(') {
      if (depth === 0) masked += ' __SUBQ__ ';
      depth++;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0) {
      masked += ch;
    }
  }
  return masked;
}

function countTopLevelLateralJoins(sqlBlock) {
  const matches = maskTopLevelParens(sqlBlock).match(LATERAL_JOIN_RE);
  return matches ? matches.length : 0;
}

function inspectNormalizedSqlForPulseViolation(rawSql, rel, line) {
  if (!rawSql || !JSONB_OBJECT_AGG_RE.test(rawSql)) return [];
  const clean = stripSqlCommentsAndLiterals(rawSql, { stripQuotedLiterals: true, stripDollarQuotes: true });
  if (!JSONB_OBJECT_AGG_RE.test(clean)) return [];

  const violations = [];
  if (CROSS_JOIN_RE.test(clean)) {
    violations.push(
      `${rel}:${line} (forbidden Pulse SQL combining jsonb_object_agg with CROSS JOIN — Cartesian memory amplification risk)`
    );
    return violations;
  }
  if (CROSS_JOIN_LATERAL_RE.test(clean)) {
    violations.push(
      `${rel}:${line} (forbidden Pulse SQL combining jsonb_object_agg with CROSS JOIN LATERAL)`
    );
    return violations;
  }
  const blocks = splitTopLevelSqlClauses(clean);
  for (const block of blocks) {
    if (!JSONB_OBJECT_AGG_RE.test(block)) continue;
    const lateralCount = countTopLevelLateralJoins(block);
    if (lateralCount >= 2) {
      violations.push(
        `${rel}:${line} (forbidden Pulse SQL combining jsonb_object_agg with ${lateralCount} unaggregated LATERAL joins)`
      );
      return violations;
    }
    if (IMPLICIT_COMMA_FROM_RE.test(block) || IMPLICIT_COMMA_FROM_RE.test(maskTopLevelParens(block))) {
      violations.push(
        `${rel}:${line} (forbidden Pulse SQL combining jsonb_object_agg with implicit comma Cartesian FROM join)`
      );
      return violations;
    }
  }
  return violations;
}

function collectStringVars(ast) {
  const stringVars = new Map();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init) {
      const val = resolveSqlFragment(node.init, stringVars);
      if (val !== null && SQL_QUERY_HINT_RE.test(val)) {
        stringVars.set(node.id.name, val);
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const child of val) {
          if (child && typeof child === 'object' && child.type) walk(child);
        }
      } else if (val && typeof val === 'object' && val.type) {
        walk(val);
      }
    }
  };
  for (let pass = 0; pass < 2; pass++) walk(ast);
  return stringVars;
}

export function inspectPulseFileSqlHygiene(ast, code, rel) {
  const violations = [];
  const seen = new Set();
  const pushUnique = (msg) => {
    if (!seen.has(msg)) {
      seen.add(msg);
      violations.push(msg);
    }
  };

  const stringVars = collectStringVars(ast);
  const allModuleSqlChunks = [];

  const walk = (node, parent) => {
    if (!node || typeof node !== 'object') return;
    if (
      node.type === 'TaggedTemplateExpression' ||
      (node.type === 'TemplateLiteral' && parent?.type !== 'TaggedTemplateExpression') ||
      (node.type === 'BinaryExpression' && node.operator === '+') ||
      (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression' && getMemberPropName(node.callee, stringVars) === 'unsafe')
    ) {
      const targetNode = node.type === 'CallExpression' ? node.arguments?.[0] : node;
      const resolved = resolveSqlFragment(targetNode, stringVars);
      if (resolved && SQL_QUERY_HINT_RE.test(resolved)) {
        allModuleSqlChunks.push({ sql: resolved, line: node.loc?.start?.line ?? 1 });
        for (const v of inspectNormalizedSqlForPulseViolation(resolved, rel, node.loc?.start?.line ?? 1)) {
          pushUnique(v);
        }
      }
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

  // Module-level cross-helper check: catch builders that define a jsonb_object_agg CTE in one helper and CROSS JOIN in another
  if (violations.length === 0 && allModuleSqlChunks.length > 1) {
    const combined = allModuleSqlChunks.map((c) => c.sql).join('\n');
    const aggChunk = allModuleSqlChunks.find((c) => JSONB_OBJECT_AGG_RE.test(c.sql));
    if (aggChunk) {
      for (const v of inspectNormalizedSqlForPulseViolation(combined, rel, aggChunk.line)) {
        pushUnique(v);
      }
    }
  }
  return { violations, sqlChunks: allModuleSqlChunks };
}

export function inspectPulseDirectorySqlHygiene(absRoot, runtimeFiles, parsedByFile) {
  const pulsePrefix = path.resolve(absRoot, 'src', 'modules', 'pulse') + path.sep;
  const violations = [];
  let hasAggFile = null;
  let hasCrossJoinFile = null;

  for (const rf of runtimeFiles) {
    if (!rf.startsWith(pulsePrefix)) continue;
    const parsed = parsedByFile.get(rf);
    if (!parsed) continue;
    const rel = path.relative(absRoot, rf).replace(/\\/g, '/');
    const res = inspectPulseFileSqlHygiene(parsed.ast, parsed.code, rel);
    violations.push(...res.violations);
    const joinedSql = stripSqlCommentsAndLiterals(
      res.sqlChunks.map((c) => c.sql).join('\n'),
      { stripQuotedLiterals: true, stripDollarQuotes: true }
    );
    if (JSONB_OBJECT_AGG_RE.test(joinedSql) && !hasAggFile) hasAggFile = rel;
    if (CROSS_JOIN_RE.test(joinedSql) && !hasCrossJoinFile) hasCrossJoinFile = rel;
  }

  // Cross-file Pulse query composition guard (e.g. CTE helper in pulse-radar-window-sql.mjs + outer CROSS JOIN in pulse-single-pass-sql.mjs)
  if (violations.length === 0 && hasAggFile && hasCrossJoinFile) {
    violations.push(
      `${hasAggFile} (forbidden Pulse module composition: jsonb_object_agg combined with CROSS JOIN in ${hasCrossJoinFile})`
    );
  }
  return violations;
}
