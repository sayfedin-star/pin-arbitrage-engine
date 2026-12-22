/**
 * scripts/lib/dag-regex-hygiene.mjs
 *
 * Static AST ReDoS Hygiene Gate (`<= 418 NL`, 0 third-party deps):
 * Inspects RegExp literals and statically resolvable `new RegExp(...)` / `RegExp(...)`
 * calls across runtime `.mjs` and public shell `.js` ASTs for five catastrophic / quadratic
 * backtracking classes (R1..R5).
 */

import path from 'node:path';
import {
  makeCs,
  unionCs,
  csIntersects,
  parseRegexPattern,
  canMatchEmpty,
  collectChars
} from './dag-regex-parser.mjs';

function flattenPrefixAtoms(node, out = []) {
  if (!node || node.type === 'Anchor' || node.type === 'Lookaround') return { out, exact: true };
  if (node.type === 'Atom') { out.push(node.cs); return { out, exact: true }; }
  if (node.type === 'Group') return flattenPrefixAtoms(node.body, out);
  if (node.type === 'Quant' && node.min === node.max && node.min <= 6) {
    for (let i = 0; i < node.min; i++) {
      const r = flattenPrefixAtoms(node.node, out);
      if (!r.exact) return r;
    }
    return { out, exact: true };
  }
  if (node.type === 'Seq') {
    for (const it of node.items) {
      const r = flattenPrefixAtoms(it, out);
      if (!r.exact) return r;
    }
    return { out, exact: true };
  }
  return { out, exact: false, tail: node };
}

function branchesOverlap(a, b, suffixItems = []) {
  const wrap = (n) => (suffixItems.length > 0 ? { type: 'Seq', items: [n, ...suffixItems] } : n);
  const pa = flattenPrefixAtoms(wrap(a));
  const pb = flattenPrefixAtoms(wrap(b));
  const minLen = Math.min(pa.out.length, pb.out.length);
  for (let i = 0; i < minLen; i++) {
    if (!csIntersects(pa.out[i], pb.out[i])) return false;
  }
  if (pa.out.length === pb.out.length) {
    if (pa.exact && pb.exact) return true;
    const ca = pa.exact ? makeCs() : collectChars(pa.tail, 'first');
    const cb = pb.exact ? makeCs() : collectChars(pb.tail, 'first');
    return pa.exact || pb.exact || csIntersects(ca, cb);
  }
  const shorter = pa.out.length < pb.out.length ? pa : pb;
  const longer = pa.out.length < pb.out.length ? pb : pa;
  if (shorter.exact) return suffixItems.length === 0;
  return csIntersects(collectChars(shorter.tail, 'first'), longer.out[minLen]);
}

function isVariableRepeat(node) {
  return node?.type === 'Quant' && node.max > 1 && node.max !== node.min;
}

function isFixedLengthNode(node) {
  if (!node || node.type === 'Anchor' || node.type === 'Lookaround' || node.type === 'Atom') return true;
  if (node.type === 'Group') return isFixedLengthNode(node.body);
  if (node.type === 'Quant') return node.min === node.max && isFixedLengthNode(node.node);
  if (node.type === 'Seq') return node.items.every(isFixedLengthNode);
  return false;
}

function hasMandatoryDisjointBarrier(node, forbiddenCs) {
  if (!node || node.type === 'Anchor' || node.type === 'Lookaround' || node.type === 'Backref') return false;
  if (node.type === 'Atom') return !csIntersects(node.cs, forbiddenCs);
  if (node.type === 'Group') return hasMandatoryDisjointBarrier(node.body, forbiddenCs);
  if (node.type === 'Quant') return node.min >= 1 && hasMandatoryDisjointBarrier(node.node, forbiddenCs);
  if (node.type === 'Seq') return node.items.some((it) => hasMandatoryDisjointBarrier(it, forbiddenCs));
  if (node.type === 'Alt') return node.branches.every((b) => hasMandatoryDisjointBarrier(b, forbiddenCs));
  return false;
}

function hasFailureTrigger(node) {
  if (!node) return false;
  if (node.type === 'Anchor' || node.type === 'Lookaround' || node.type === 'Atom') return true;
  if (node.type === 'Group') return hasFailureTrigger(node.body);
  if (node.type === 'Quant') return node.min >= 1 && hasFailureTrigger(node.node);
  if (node.type === 'Seq') return node.items.some(hasFailureTrigger);
  if (node.type === 'Alt') return node.branches.every(hasFailureTrigger);
  return false;
}

function isUniversalWildcardCs(cs) {
  return Boolean(
    cs &&
    cs.w0 === -1 && cs.w1 === -1 && cs.w2 === -1 && cs.w3 === -1 &&
    cs.nonAsciiSpace === true && cs.nonAsciiOther === true
  );
}

function isUniversalWildcardUnit(node) {
  if (!node) return false;
  if (node.type === 'Atom') return isUniversalWildcardCs(node.cs);
  if (node.type === 'Group') return isUniversalWildcardUnit(node.body);
  if (node.type === 'Alt') return node.branches.some(isUniversalWildcardUnit);
  return false;
}

function hasConsumingClosingDelimiter(node) {
  if (!node || node.type === 'Anchor' || node.type === 'Lookaround') return false;
  if (node.type === 'Atom' || node.type === 'Backref') return true;
  if (node.type === 'Group') return hasConsumingClosingDelimiter(node.body);
  if (node.type === 'Quant') return node.min >= 1 && hasConsumingClosingDelimiter(node.node);
  if (node.type === 'Seq') return node.items.some(hasConsumingClosingDelimiter);
  if (node.type === 'Alt') return node.branches.every(hasConsumingClosingDelimiter);
  return false;
}

function isRootStartAnchored(root, pattern, flags) {
  if (!pattern || flags.includes('m') || !pattern.startsWith('^')) return false;
  return root?.type === 'Seq' && root.items[0]?.type === 'Anchor';
}

function analyzeRegexAst(root, { pattern = '', flags = '', checkR5 = true } = {}) {
  const findings = new Set();

  const checkLoopBody = (node, afterItems, loopStartCs) => {
    if (!node || node.type === 'Anchor' || node.type === 'Lookaround' || node.type === 'Atom') return;
    if (node.type === 'Backref') { findings.add('R4:quantified-backreference'); return; }
    if (node.type === 'Group') { checkLoopBody(node.body, afterItems, loopStartCs); return; }
    if (node.type === 'Alt') {
      for (const b of node.branches) checkLoopBody(b, afterItems, loopStartCs);
      return;
    }
    if (node.type === 'Seq') {
      for (let i = 0; i < node.items.length; i++) {
        checkLoopBody(node.items[i], [...node.items.slice(i + 1), ...afterItems], loopStartCs);
      }
      return;
    }
    if (node.type === 'Quant') {
      if (isVariableRepeat(node)) {
        const innerCs = collectChars(node.node, 'all');
        let blocked = false;
        let intraAmbiguous = false;
        for (const nextIt of afterItems) {
          if (hasMandatoryDisjointBarrier(nextIt, innerCs)) { blocked = true; break; }
          if (!isFixedLengthNode(nextIt) && csIntersects(innerCs, collectChars(nextIt, 'first'))) {
            intraAmbiguous = true;
            break;
          }
          if (!canMatchEmpty(nextIt) && !csIntersects(innerCs, collectChars(nextIt, 'first'))) {
            blocked = true;
            break;
          }
        }
        if (intraAmbiguous || (!blocked && csIntersects(innerCs, loopStartCs))) {
          findings.add('R1:nested-quantifier');
        }
      }
      const innerLoopStart = node.max > 1 ? unionCs(collectChars(node.node, 'first'), loopStartCs) : loopStartCs;
      checkLoopBody(node.node, afterItems, innerLoopStart);
    }
  };

  const checkRepeatAlternations = (node, suffixItems = []) => {
    if (!node || node.type === 'Lookaround' || node.type === 'Anchor' || node.type === 'Atom' || node.type === 'Backref') return;
    if (node.type === 'Group') { checkRepeatAlternations(node.body, suffixItems); return; }
    if (node.type === 'Seq') {
      for (let i = 0; i < node.items.length; i++) {
        checkRepeatAlternations(node.items[i], [...node.items.slice(i + 1), ...suffixItems]);
      }
      return;
    }
    if (node.type === 'Alt') {
      if (suffixItems.length === 0 && node.branches.some(canMatchEmpty)) {
        findings.add('R2:ambiguous-alternation-in-repeat');
      }
      for (let i = 0; i < node.branches.length; i++) {
        for (let j = i + 1; j < node.branches.length; j++) {
          if (branchesOverlap(node.branches[i], node.branches[j], suffixItems)) {
            findings.add('R2:ambiguous-alternation-in-repeat');
          }
        }
      }
    }
  };

  const leadingUnbounded = (node) => {
    if (!node || node.type === 'Anchor' || node.type === 'Lookaround') return [];
    if (node.type === 'Group') return leadingUnbounded(node.body);
    if (node.type === 'Quant') {
      if (node.max === Infinity) return [node];
      return node.max >= 1 ? leadingUnbounded(node.node) : [];
    }
    if (node.type === 'Seq') {
      const res = [];
      for (const it of node.items) {
        res.push(...leadingUnbounded(it));
        if (!canMatchEmpty(it)) break;
      }
      return res;
    }
    if (node.type === 'Alt') return node.branches.flatMap(leadingUnbounded);
    return [];
  };

  const walk = (node, hasOuterFail) => {
    if (!node) return;
    if (node.type === 'Quant') {
      if (node.node?.type === 'Backref' && node.max > 1) findings.add('R4:quantified-backreference');
      if (node.max === Infinity || (node.max >= 10 && node.max !== node.min)) {
        if (node.node?.type !== 'Backref' && canMatchEmpty(node.node)) findings.add('R2:ambiguous-alternation-in-repeat');
        checkLoopBody(node.node, [], collectChars(node.node, 'first'));
        checkRepeatAlternations(node.node, []);
      }
      walk(node.node, hasOuterFail || node.max > 1);
      return;
    }
    if (node.type === 'Seq') {
      for (let i = 0; i < node.items.length; i++) {
        const tailHasFail = hasOuterFail || node.items.slice(i + 1).some(hasFailureTrigger);
        if (node.items[i].type === 'Quant' && node.items[i].max === Infinity) {
          const leftLast = collectChars(node.items[i].node, 'last');
          for (let j = i + 1; j < node.items.length; j++) {
            const afterJHasFail = hasOuterFail || node.items.slice(j + 1).some(hasFailureTrigger);
            if (afterJHasFail) {
              for (const cand of leadingUnbounded(node.items[j])) {
                if (csIntersects(leftLast, collectChars(cand.node, 'first'))) {
                  findings.add('R3:overlapping-adjacent-quantifiers');
                }
              }
            }
            if (!canMatchEmpty(node.items[j])) break;
          }
        }
        walk(node.items[i], tailHasFail);
      }
      return;
    }
    if (node.type === 'Group' || node.type === 'Lookaround') { walk(node.body, hasOuterFail); return; }
    if (node.type === 'Alt') for (const b of node.branches) walk(b, hasOuterFail);
  };

  const checkUnanchoredDotAll = (node, hasTrailingDelimiter) => {
    if (!node || node.type === 'Anchor' || node.type === 'Lookaround' || node.type === 'Atom' || node.type === 'Backref') return;
    if (node.type === 'Quant') {
      if (
        node.max === Infinity &&
        hasTrailingDelimiter &&
        isUniversalWildcardUnit(node.node)
      ) {
        findings.add('R5:unanchored-dotall-wildcard');
      }
      checkUnanchoredDotAll(node.node, hasTrailingDelimiter);
      return;
    }
    if (node.type === 'Seq') {
      for (let i = 0; i < node.items.length; i++) {
        const tailDelim = hasTrailingDelimiter || node.items.slice(i + 1).some(hasConsumingClosingDelimiter);
        checkUnanchoredDotAll(node.items[i], tailDelim);
      }
      return;
    }
    if (node.type === 'Group') { checkUnanchoredDotAll(node.body, hasTrailingDelimiter); return; }
    if (node.type === 'Alt') for (const b of node.branches) checkUnanchoredDotAll(b, hasTrailingDelimiter);
  };

  walk(root, false);
  if (checkR5 && !isRootStartAnchored(root, pattern, flags)) {
    checkUnanchoredDotAll(root, false);
  }
  return [...findings].sort();
}

export function inspectRegexPatternForTest(pattern, flags = '') {
  if (typeof pattern !== 'string' || !pattern) return [];
  return analyzeRegexAst(parseRegexPattern(pattern, flags), { pattern, flags, checkR5: true });
}

function resolveStaticString(node, consts, arrays = null, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 10) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'Identifier' && consts.has(node.name)) return consts.get(node.name);
  if (node.type === 'TemplateLiteral' && Array.isArray(node.quasis)) {
    let out = '';
    for (let i = 0; i < node.quasis.length; i++) {
      out += String(node.quasis[i]?.value?.cooked ?? '');
      if (i < (node.expressions?.length || 0)) {
        const sub = resolveStaticString(node.expressions[i], consts, arrays, depth + 1);
        if (sub === null) return null;
        out += sub;
      }
    }
    return out;
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const l = resolveStaticString(node.left, consts, arrays, depth + 1);
    const r = resolveStaticString(node.right, consts, arrays, depth + 1);
    return (l !== null && r !== null) ? `${l}${r}` : null;
  }
  if (
    node.type === 'CallExpression' &&
    node.callee?.type === 'MemberExpression' &&
    !node.callee.computed &&
    node.callee.property?.name === 'join'
  ) {
    const obj = node.callee.object;
    const arrParts = obj?.type === 'ArrayExpression'
      ? obj.elements.map((el) => resolveStaticString(el, consts, arrays, depth + 1))
      : (obj?.type === 'Identifier' && arrays?.has(obj.name) ? arrays.get(obj.name) : null);
    if (!arrParts || arrParts.some((s) => s === null)) return null;
    const sep = node.arguments.length > 0 ? resolveStaticString(node.arguments[0], consts, arrays, depth + 1) : ',';
    return sep !== null ? arrParts.join(sep) : null;
  }
  return null;
}

function lineFromOffset(code, offset) {
  if (typeof code !== 'string' || !Number.isFinite(offset) || offset <= 0) return 1;
  let line = 1;
  const end = Math.min(offset, code.length);
  for (let i = 0; i < end; i++) if (code.charCodeAt(i) === 10) line++;
  return line;
}

export function inspectRuntimeRegexHygieneForTest(ast, relPath = '<memory>', code = '', { checkR5 = true } = {}) {
  if (!ast || typeof ast !== 'object') return [];
  const consts = new Map();
  const arrays = new Map();
  const violations = [];
  const visitChildren = (node, fn) => {
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'start' || k === 'end') continue;
      const v = node[k];
      if (Array.isArray(v)) { for (const el of v) if (el && typeof el.type === 'string') fn(el); }
      else if (v && typeof v.type === 'string') fn(v);
    }
  };
  const collectConsts = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'VariableDeclaration' && node.kind === 'const') {
      for (const d of (node.declarations || [])) {
        if (d.id?.type === 'Identifier' && d.init) {
          if (d.init.type === 'ArrayExpression') {
            const parts = d.init.elements.map((el) => resolveStaticString(el, consts, arrays));
            if (parts.every((s) => s !== null)) arrays.set(d.id.name, parts);
          } else {
            const val = resolveStaticString(d.init, consts, arrays);
            if (val !== null) consts.set(d.id.name, val);
          }
        }
      }
    }
    visitChildren(node, collectConsts);
  };
  collectConsts(ast);

  const checkOne = (pattern, flags, node, sourceKind) => {
    const rules = analyzeRegexAst(parseRegexPattern(pattern, flags), { pattern, flags, checkR5 });
    if (rules.length > 0) {
      const line = node.loc?.start?.line || lineFromOffset(code, node.start);
      const preview = pattern.length > 72 ? `${pattern.slice(0, 69)}...` : pattern;
      violations.push(`${relPath}:${line} [${rules.join(', ')}] ${sourceKind} /${preview}/${flags}`);
    }
  };

  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Literal' && node.regex) {
      checkOne(node.regex.pattern, node.regex.flags || '', node, 'literal');
    } else if (
      (node.type === 'NewExpression' || node.type === 'CallExpression') &&
      node.callee?.type === 'Identifier' &&
      node.callee.name === 'RegExp' &&
      node.arguments?.length >= 1
    ) {
      const pat = resolveStaticString(node.arguments[0], consts, arrays);
      const flg = node.arguments.length >= 2 ? (resolveStaticString(node.arguments[1], consts, arrays) || '') : '';
      if (pat !== null) checkOne(pat, flg, node, 'RegExp()');
    }
    visitChildren(node, walk);
  };
  walk(ast);
  return violations;
}

export function inspectRepoRegexHygiene(absRoot, files, parsedByFile) {
  const violations = [];
  for (const filePath of files) {
    const parsed = parsedByFile.get(filePath);
    if (!parsed?.ast) continue;
    const rel = path.relative(absRoot, filePath).replace(/\\/g, '/');
    const isStaticRepoScript = rel.startsWith('scripts/');
    violations.push(...inspectRuntimeRegexHygieneForTest(parsed.ast, rel, parsed.code || '', {
      checkR5: !isStaticRepoScript
    }));
  }
  return violations;
}
