/**
 * scripts/lib/dag-retired-kf-scanner.mjs
 *
 * Scope-aware, comment/string-masked PostgreSQL SQL scanner for Iron Gate G5 (`<= 418 NL`,
 * 0 third-party deps, 0 ReDoS): detects retired `keyword_folders.is_paused` and
 * `keyword_folders.is_active` references across qualified, aliased, comma-joined,
 * `ONLY`/`schema.`/`__PAE_DYN__.`, quoted, `UPDATE ... SET`, `INSERT INTO (...)`,
 * `ON CONFLICT DO UPDATE SET`, `RETURNING`, and single-table/CTE unqualified queries
 * while isolating CTE/subquery scopes so cross-CTE alias rebinding produces 0 false positives.
 */

const RETIRED_KF_COLS = new Set(['is_paused', 'is_active']);
const DIRECT_KF_ALIAS_RE = /^(?:keyword_folders|n?kf(?:2|_[a-z0-9]+)?)$/;
const FUNC_FROM_PARENS = new Set(['extract', 'trim', 'substring', 'overlay', 'position']);
const SUBQUERY_HEAD_KW = new Set(['select', 'with', 'values', 'table', 'insert', 'update', 'delete']);
const FROM_CLAUSE_END_KW = new Set([
  'where', 'group', 'having', 'order', 'limit', 'offset', 'fetch', 'for', 'window',
  'returning', 'set', 'into', 'values', 'select', 'on', 'using', 'do', 'conflict'
]);
const SET_CLAUSE_END_KW = new Set(['from', 'where', 'returning']);
const SQL_CLAUSE_KEYWORDS = new Set([
  'on', 'where', 'join', 'left', 'right', 'inner', 'outer', 'full', 'cross', 'natural',
  'using', 'set', 'group', 'order', 'limit', 'offset', 'having', 'union', 'except',
  'intersect', 'returning', 'values', 'select', 'from', 'and', 'or', 'as', 'for',
  'window', 'fetch', 'lateral', 'only', 'into', 'default', 'conflict', 'do', 'when',
  'then', 'else', 'end', 'case', 'not', 'is', 'in', 'null', 'true', 'false'
]);
const EXPR_INTRO_KW = new Set([
  'select', 'distinct', 'all', 'where', 'and', 'or', 'not', 'is', 'when', 'then',
  'else', 'case', 'by', 'having', 'returning', 'set', 'on', 'between', 'in', 'like',
  'ilike', 'any', 'some', 'exists', 'filter', 'order', 'group', 'using', 'values'
]);

const isIdentStart = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isIdentCont = (c) => isIdentStart(c) || (c >= 48 && c <= 57) || c === 36;
const isDigit = (c) => c >= 48 && c <= 57;
const isKw = (it, w) => Boolean(it && it.type === 'ident' && !it.quoted && it.lower === w);
const isPunct = (it, ch) => Boolean(it && it.type === 'punct' && it.lower === ch);

/**
 * Masks SQL `--` line comments, nested `/* ... *\/` block comments, and closed single-quoted
 * string literal bodies with spaces while preserving string length and every `\n` byte.
 */
function maskSqlCommentsAndStrings(sqlText) {
  if (typeof sqlText !== 'string' || sqlText.length === 0) return '';
  const n = sqlText.length;
  const out = new Array(n);
  let i = 0;
  while (i < n) {
    const ch = sqlText.charCodeAt(i);
    const next = i + 1 < n ? sqlText.charCodeAt(i + 1) : 0;
    if (ch === 45 && next === 45) {
      out[i++] = ' '; out[i++] = ' ';
      while (i < n && sqlText.charCodeAt(i) !== 10) out[i++] = ' ';
      continue;
    }
    if (ch === 47 && next === 42) {
      out[i++] = ' '; out[i++] = ' ';
      let depth = 1;
      while (i < n && depth > 0) {
        const c = sqlText.charCodeAt(i);
        const c2 = i + 1 < n ? sqlText.charCodeAt(i + 1) : 0;
        if (c === 47 && c2 === 42) { out[i++] = ' '; out[i++] = ' '; depth++; }
        else if (c === 42 && c2 === 47) { out[i++] = ' '; out[i++] = ' '; depth--; }
        else { out[i++] = c === 10 ? '\n' : ' '; }
      }
      continue;
    }
    if (ch === 34) {
      out[i++] = '"';
      while (i < n) {
        const c = sqlText.charCodeAt(i);
        out[i] = sqlText[i++];
        if (c === 34) {
          if (i < n && sqlText.charCodeAt(i) === 34) out[i++] = '"';
          else break;
        }
      }
      continue;
    }
    if (ch === 39) {
      let j = i + 1, closed = false;
      while (j < n) {
        if (sqlText.charCodeAt(j) === 39) {
          if (j + 1 < n && sqlText.charCodeAt(j + 1) === 39) { j += 2; continue; }
          closed = true; break;
        }
        j++;
      }
      if (closed) {
        out[i] = "'";
        for (let k = i + 1; k < j; k++) out[k] = sqlText.charCodeAt(k) === 10 ? '\n' : ' ';
        out[j] = "'";
        i = j + 1;
        continue;
      }
    }
    out[i] = sqlText[i++];
  }
  return out.join('');
}

function tokenizeSql(masked) {
  const tokens = [];
  const n = masked.length;
  let i = 0;
  while (i < n) {
    const c = masked.charCodeAt(i);
    if (c <= 32) { i++; continue; }
    if (c === 34) {
      const start = i++;
      let val = '';
      while (i < n) {
        if (masked.charCodeAt(i) === 34) {
          if (i + 1 < n && masked.charCodeAt(i + 1) === 34) { val += '"'; i += 2; continue; }
          i++; break;
        }
        val += masked[i++];
      }
      tokens.push({ type: 'ident', quoted: true, lower: val.toLowerCase(), start, end: i });
      continue;
    }
    if (c === 39) {
      const start = i++;
      while (i < n) {
        if (masked.charCodeAt(i) === 39) {
          if (i + 1 < n && masked.charCodeAt(i + 1) === 39) { i += 2; continue; }
          i++; break;
        }
        i++;
      }
      tokens.push({ type: 'str', quoted: false, lower: '', start, end: i });
      continue;
    }
    if (isIdentStart(c)) {
      const start = i++;
      while (i < n && isIdentCont(masked.charCodeAt(i))) i++;
      tokens.push({ type: 'ident', quoted: false, lower: masked.slice(start, i).toLowerCase(), start, end: i });
      continue;
    }
    if (isDigit(c)) {
      const start = i++;
      while (i < n && (isDigit(masked.charCodeAt(i)) || masked.charCodeAt(i) === 46)) i++;
      tokens.push({ type: 'num', quoted: false, lower: '', start, end: i });
      continue;
    }
    const ch = masked[i];
    const type = (ch === '(' || ch === ')' || ch === ',' || ch === '.' || ch === ';' || ch === '=') ? 'punct' : 'op';
    tokens.push({ type, quoted: false, lower: ch, start: i, end: i + 1 });
    i++;
  }
  return tokens;
}

function buildParenTree(tokens) {
  const root = { items: [], prevKw: '', prevPrevKw: '' };
  const stack = [root];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const top = stack[stack.length - 1];
    if (isPunct(tok, '(')) {
      const prev = top.items[top.items.length - 1];
      const prev2 = top.items[top.items.length - 2];
      const child = {
        items: [],
        prevKw: prev?.type === 'ident' && !prev.quoted ? prev.lower : (prev?.type === 'punct' ? prev.lower : ''),
        prevPrevKw: prev2?.type === 'ident' && !prev2.quoted ? prev2.lower : ''
      };
      top.items.push({ type: 'paren', block: child, start: tok.start, end: tok.end });
      stack.push(child);
    } else if (isPunct(tok, ')')) {
      if (stack.length > 1) stack.pop();
    } else {
      top.items.push(tok);
    }
  }
  return root;
}

function splitBranches(items) {
  const branches = [];
  let cur = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (isPunct(it, ';') || isKw(it, 'union') || isKw(it, 'intersect') || isKw(it, 'except')) {
      if (cur.length > 0) { branches.push(cur); cur = []; }
      if (isKw(it, 'union') && (isKw(items[i + 1], 'all') || isKw(items[i + 1], 'distinct'))) i++;
    } else {
      cur.push(it);
    }
  }
  if (cur.length > 0) branches.push(cur);
  return branches;
}

function readTableRef(items, startIdx, { allowSubquery = true } = {}) {
  let j = startIdx;
  while (isKw(items[j], 'lateral') || isKw(items[j], 'only')) j++;
  const first = items[j];
  if (!first) return null;
  let tableLower = '', isSubquery = false;
  if (first.type === 'paren') {
    if (!allowSubquery) return null;
    tableLower = '__subquery__'; isSubquery = true; j++;
  } else if (first.type === 'ident') {
    if (isPunct(items[j + 1], '.') && items[j + 2]?.type === 'ident') { tableLower = items[j + 2].lower; j += 3; }
    else { tableLower = first.lower; j++; }
  } else {
    return null;
  }
  if (allowSubquery && !isSubquery && items[j]?.type === 'paren') { tableLower = '__func__'; j++; }
  let alias = null;
  if (isKw(items[j], 'as') && items[j + 1]?.type === 'ident') { alias = items[j + 1].lower; j += 2; }
  else if (items[j]?.type === 'ident' && (items[j].quoted || !SQL_CLAUSE_KEYWORDS.has(items[j].lower))) { alias = items[j].lower; j++; }
  return { tableLower, isKf: tableLower === 'keyword_folders', alias, nextIdx: j };
}

function recordColsInParenList(block, hits) {
  for (let i = 0; i < block.items.length; i++) {
    const it = block.items[i];
    if (it.type === 'ident' && RETIRED_KF_COLS.has(it.lower)) hits.push({ column: it.lower, offset: it.start });
  }
}

function scanSetClause(items, setIdx, hits) {
  let atLhs = true;
  for (let i = setIdx + 1; i < items.length; i++) {
    const it = items[i];
    if (it.type === 'ident' && !it.quoted && SET_CLAUSE_END_KW.has(it.lower)) break;
    if (isPunct(it, ',')) { atLhs = true; continue; }
    if (atLhs) {
      if (it.type === 'ident' && RETIRED_KF_COLS.has(it.lower) && isPunct(items[i + 1], '=')) {
        hits.push({ column: it.lower, offset: it.start });
      } else if (it.type === 'paren' && isPunct(items[i + 1], '=')) {
        recordColsInParenList(it.block, hits);
      }
      atLhs = false;
    }
  }
}

function isLikelyColumnAlias(items, idx) {
  const prev = items[idx - 1];
  if (!prev) return false;
  if (isKw(prev, 'as') || prev.type === 'paren' || prev.type === 'str' || prev.type === 'num') return true;
  return prev.type === 'ident' && (prev.quoted || !EXPR_INTRO_KW.has(prev.lower));
}

function isBlockSubquery(block) {
  const first = block.items[0];
  if (first?.type === 'ident' && !first.quoted && SUBQUERY_HEAD_KW.has(first.lower)) return true;
  return !FUNC_FROM_PARENS.has(block.prevKw) && block.items.some((it) => isKw(it, 'from'));
}

function scanBlock(block, inheritedAliases, inheritedSingleTableKf, inheritedReturningKf, hits) {
  const isFuncFrom = FUNC_FROM_PARENS.has(block.prevKw);
  const branches = splitBranches(block.items);
  for (let b = 0; b < branches.length; b++) {
    scanBranch(branches[b], inheritedAliases, inheritedSingleTableKf, inheritedReturningKf, isFuncFrom, hits);
  }
}

function scanBranch(items, inheritedAliases, inheritedSingleTableKf, inheritedReturningKf, isFuncFrom, hits) {
  const localAliases = new Map();
  let hasKf = false, hasOtherTable = false, isUpdateKf = false, isInsertKf = false, isDeleteStmt = false, isDeleteKf = false, inFromClause = false;
  const setIndices = [], skippedParens = new Set();

  const registerRef = (ref) => {
    if (!ref) return;
    if (ref.isKf) {
      hasKf = true;
      localAliases.set('keyword_folders', 'keyword_folders');
      if (ref.alias) localAliases.set(ref.alias, 'keyword_folders');
    } else if (ref.tableLower) {
      hasOtherTable = true;
      if (ref.alias) localAliases.set(ref.alias, ref.tableLower);
      if (ref.tableLower !== '__subquery__' && ref.tableLower !== '__func__') localAliases.set(ref.tableLower, ref.tableLower);
    }
  };

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (isKw(it, 'delete')) { isDeleteStmt = true; continue; }
    if (isKw(it, 'from') && !isFuncFrom) {
      inFromClause = true;
      const ref = readTableRef(items, i + 1);
      if (ref) { registerRef(ref); if (isKw(items[i - 1], 'delete') && ref.isKf) isDeleteKf = true; i = ref.nextIdx - 1; }
      continue;
    }
    if (isKw(it, 'join') || (isKw(it, 'using') && isDeleteStmt && items[i + 1]?.type !== 'paren')) {
      inFromClause = true;
      const ref = readTableRef(items, i + 1);
      if (ref) { registerRef(ref); i = ref.nextIdx - 1; }
      continue;
    }
    if (inFromClause && isPunct(it, ',')) {
      const ref = readTableRef(items, i + 1);
      if (ref) { registerRef(ref); i = ref.nextIdx - 1; }
      continue;
    }
    if (inFromClause && it.type === 'ident' && !it.quoted && FROM_CLAUSE_END_KW.has(it.lower)) inFromClause = false;
    if (isKw(it, 'update') && !isKw(items[i - 1], 'for') && !isKw(items[i - 1], 'do')) {
      const ref = readTableRef(items, i + 1, { allowSubquery: false });
      if (ref) { registerRef(ref); if (ref.isKf) isUpdateKf = true; i = ref.nextIdx - 1; }
      continue;
    }
    if (isKw(it, 'insert') && isKw(items[i + 1], 'into')) {
      const ref = readTableRef(items, i + 2, { allowSubquery: false });
      if (ref) {
        registerRef(ref);
        if (ref.isKf) {
          isInsertKf = true;
          if (items[ref.nextIdx]?.type === 'paren') {
            recordColsInParenList(items[ref.nextIdx].block, hits);
            skippedParens.add(items[ref.nextIdx].block);
          }
        }
        i = ref.nextIdx - 1;
      }
      continue;
    }
    if (isKw(it, 'set') && (isUpdateKf || (isInsertKf && isKw(items[i - 1], 'update') && isKw(items[i - 2], 'do')))) {
      setIndices.push(i);
    }
  }

  const effectiveAliases = new Map(inheritedAliases);
  for (const [k, v] of localAliases.entries()) effectiveAliases.set(k, v);
  for (const sIdx of setIndices) scanSetClause(items, sIdx, hits);

  const singleTableKf = hasKf ? !hasOtherTable : inheritedSingleTableKf;
  const targetMutKf = isUpdateKf || isInsertKf || isDeleteKf;
  let inReturning = inheritedReturningKf;

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (isKw(it, 'returning') && targetMutKf) inReturning = true;
    if (it.type === 'ident' && isPunct(items[i + 1], '.') && items[i + 2]?.type === 'ident' && RETIRED_KF_COLS.has(items[i + 2].lower)) {
      const lhs = it.lower;
      const isBoundKf = effectiveAliases.has(lhs) ? effectiveAliases.get(lhs) === 'keyword_folders' : DIRECT_KF_ALIAS_RE.test(lhs);
      if (isBoundKf) hits.push({ column: items[i + 2].lower, offset: items[i + 2].start });
      i += 2;
      continue;
    }
    if ((singleTableKf || inReturning) && it.type === 'ident' && RETIRED_KF_COLS.has(it.lower)) {
      if (!isPunct(items[i - 1], '.') && !isPunct(items[i + 1], '.') && !isLikelyColumnAlias(items, i)) {
        hits.push({ column: it.lower, offset: it.start });
      }
      continue;
    }
    if (it.type === 'paren' && !skippedParens.has(it.block)) {
      const child = it.block;
      const isSub = isBlockSubquery(child);
      const isCte = child.prevKw === 'as' || (child.prevKw === 'materialized' && (child.prevPrevKw === 'as' || child.prevPrevKw === 'not'));
      const isNonLateralDerived = isSub && (child.prevKw === 'from' || child.prevKw === 'join') && child.prevPrevKw !== 'lateral';
      scanBlock(child, (isCte || isNonLateralDerived) ? new Map() : effectiveAliases, isSub ? false : singleTableKf, isSub ? false : inReturning, hits);
    }
  }
}

export function scanSqlForRetiredKeywordFoldersCols(rawSqlText) {
  if (typeof rawSqlText !== 'string' || rawSqlText.length === 0) return [];
  const lower = rawSqlText.toLowerCase();
  if (!lower.includes('is_paused') && !lower.includes('is_active')) return [];
  const tokens = tokenizeSql(maskSqlCommentsAndStrings(rawSqlText));
  if (tokens.length === 0) return [];
  const hits = [];
  scanBlock(buildParenTree(tokens), new Map(), false, false, hits);
  hits.sort((a, b) => a.offset - b.offset);
  return hits;
}

export { maskSqlCommentsAndStrings as maskSqlCommentsAndStringsForTest };
