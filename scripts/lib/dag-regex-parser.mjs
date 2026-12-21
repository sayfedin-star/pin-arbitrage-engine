/**
 * scripts/lib/dag-regex-parser.mjs
 *
 * Pure zero-dependency JavaScript RegExp character-set algebra & recursive-descent AST parser
 * powering `scripts/lib/dag-regex-hygiene.mjs` (`<= 418 NL`).
 */

const ASCII_SPACE_CODES = [9, 10, 11, 12, 13, 32];

export function makeCs() {
  return { w0: 0, w1: 0, w2: 0, w3: 0, nonAsciiSpace: false, nonAsciiOther: false, nonAsciiSet: null, excludedNonAscii: null };
}

function cloneCs(c) {
  return {
    w0: c.w0, w1: c.w1, w2: c.w2, w3: c.w3,
    nonAsciiSpace: c.nonAsciiSpace,
    nonAsciiOther: c.nonAsciiOther,
    nonAsciiSet: c.nonAsciiSet ? new Set(c.nonAsciiSet) : null,
    excludedNonAscii: c.excludedNonAscii ? new Set(c.excludedNonAscii) : null
  };
}

function addAsciiBit(c, code) {
  if (code < 0 || code > 127) return;
  if (code < 32) c.w0 |= (1 << code);
  else if (code < 64) c.w1 |= (1 << (code - 32));
  else if (code < 96) c.w2 |= (1 << (code - 64));
  else c.w3 |= (1 << (code - 96));
}

function addCode(c, code, ignoreCase = false) {
  if (code < 128) {
    addAsciiBit(c, code);
    if (ignoreCase) {
      if (code >= 65 && code <= 90) addAsciiBit(c, code + 32);
      else if (code >= 97 && code <= 122) addAsciiBit(c, code - 32);
    }
    return;
  }
  if (code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff) {
    c.nonAsciiSpace = true;
    return;
  }
  if (!c.nonAsciiOther) {
    if (!c.nonAsciiSet) c.nonAsciiSet = new Set();
    c.nonAsciiSet.add(code);
  } else if (c.excludedNonAscii) {
    c.excludedNonAscii.delete(code);
  }
}

function addRange(c, lo, hi, ignoreCase = false) {
  for (let code = Math.max(0, lo); code <= Math.min(127, hi); code++) addCode(c, code, ignoreCase);
  if (hi >= 128) {
    const start = Math.max(128, lo);
    if (hi - start <= 64) {
      for (let code = start; code <= hi; code++) addCode(c, code, ignoreCase);
    } else {
      c.nonAsciiOther = true;
      c.nonAsciiSpace = true;
      c.nonAsciiSet = null;
      c.excludedNonAscii = null;
    }
  }
}

export function unionCs(a, b) {
  const out = cloneCs(a);
  out.w0 |= b.w0; out.w1 |= b.w1; out.w2 |= b.w2; out.w3 |= b.w3;
  out.nonAsciiSpace = out.nonAsciiSpace || b.nonAsciiSpace;
  if (out.nonAsciiOther && b.nonAsciiOther) {
    if (out.excludedNonAscii && b.excludedNonAscii) {
      const next = new Set();
      for (const cp of out.excludedNonAscii) if (b.excludedNonAscii.has(cp)) next.add(cp);
      out.excludedNonAscii = next.size > 0 ? next : null;
    } else {
      out.excludedNonAscii = null;
    }
  } else if (b.nonAsciiOther) {
    out.nonAsciiOther = true;
    out.excludedNonAscii = b.excludedNonAscii ? new Set(b.excludedNonAscii) : null;
    if (out.excludedNonAscii && a.nonAsciiSet) {
      for (const cp of a.nonAsciiSet) out.excludedNonAscii.delete(cp);
      if (out.excludedNonAscii.size === 0) out.excludedNonAscii = null;
    }
    out.nonAsciiSet = null;
  } else if (out.nonAsciiOther) {
    if (out.excludedNonAscii && b.nonAsciiSet) {
      for (const cp of b.nonAsciiSet) out.excludedNonAscii.delete(cp);
      if (out.excludedNonAscii.size === 0) out.excludedNonAscii = null;
    }
  } else if (b.nonAsciiSet) {
    if (!out.nonAsciiSet) out.nonAsciiSet = new Set();
    for (const cp of b.nonAsciiSet) out.nonAsciiSet.add(cp);
  }
  return out;
}

function negateCs(c) {
  const out = makeCs();
  out.w0 = (~c.w0) | 0; out.w1 = (~c.w1) | 0; out.w2 = (~c.w2) | 0; out.w3 = (~c.w3) | 0;
  out.nonAsciiSpace = !c.nonAsciiSpace;
  if (!c.nonAsciiOther) {
    out.nonAsciiOther = true;
    out.excludedNonAscii = c.nonAsciiSet ? new Set(c.nonAsciiSet) : null;
  } else {
    out.nonAsciiOther = false;
    out.nonAsciiSet = c.excludedNonAscii ? new Set(c.excludedNonAscii) : null;
  }
  return out;
}

export function csIntersects(a, b) {
  if (((a.w0 & b.w0) | (a.w1 & b.w1) | (a.w2 & b.w2) | (a.w3 & b.w3)) !== 0) return true;
  if (a.nonAsciiSpace && b.nonAsciiSpace) return true;
  if (a.nonAsciiOther && b.nonAsciiOther) return true;
  if (a.nonAsciiOther && b.nonAsciiSet) {
    for (const cp of b.nonAsciiSet) if (!a.excludedNonAscii || !a.excludedNonAscii.has(cp)) return true;
  }
  if (b.nonAsciiOther && a.nonAsciiSet) {
    for (const cp of a.nonAsciiSet) if (!b.excludedNonAscii || !b.excludedNonAscii.has(cp)) return true;
  }
  if (a.nonAsciiSet && b.nonAsciiSet) {
    for (const cp of a.nonAsciiSet) if (b.nonAsciiSet.has(cp)) return true;
  }
  return false;
}

function escapeToCs(ch, prop, ignoreCase) {
  const c = makeCs();
  if (ch === 'd' || ch === 'D') { addRange(c, 48, 57); return ch === 'D' ? negateCs(c) : c; }
  if (ch === 'w' || ch === 'W') {
    addRange(c, 48, 57); addRange(c, 65, 90); addRange(c, 97, 122); addAsciiBit(c, 95);
    return ch === 'W' ? negateCs(c) : c;
  }
  if (ch === 's' || ch === 'S') {
    for (const code of ASCII_SPACE_CODES) addAsciiBit(c, code);
    c.nonAsciiSpace = true;
    return ch === 'S' ? negateCs(c) : c;
  }
  if (ch === 'p' || ch === 'P') {
    if (/^(?:L|Letter|Lu|Ll|Lt|Lm|Lo|Alphabetic)$/i.test(prop)) {
      addRange(c, 65, 90); addRange(c, 97, 122); c.nonAsciiOther = true;
    } else if (/^(?:N|Number|Nd|Nl|No)$/i.test(prop)) {
      addRange(c, 48, 57); c.nonAsciiOther = true;
    } else if (/^(?:White_Space|Space_Separator|Zs)$/i.test(prop)) {
      for (const code of ASCII_SPACE_CODES) addAsciiBit(c, code);
      c.nonAsciiSpace = true;
    } else {
      c.w0 = -1; c.w1 = -1; c.w2 = -1; c.w3 = -1; c.nonAsciiOther = true;
    }
    return ch === 'P' ? negateCs(c) : c;
  }
  const map = { n: 10, r: 13, t: 9, f: 12, v: 11, '0': 0 };
  addCode(c, map[ch] !== undefined ? map[ch] : ch.codePointAt(0), ignoreCase);
  return c;
}

function dotCs(dotAll) {
  const c = makeCs();
  c.w0 = -1; c.w1 = -1; c.w2 = -1; c.w3 = -1;
  c.nonAsciiSpace = true; c.nonAsciiOther = true;
  if (!dotAll) { c.w0 &= ~(1 << 10); c.w0 &= ~(1 << 13); }
  return c;
}

export function parseRegexPattern(pattern, flags = '') {
  const ignoreCase = flags.includes('i');
  const dotAll = flags.includes('s');
  const len = pattern.length;
  let pos = 0;
  let groupCount = 0;

  const readHex = (digits) => {
    const slice = pattern.slice(pos, pos + digits);
    if (slice.length === digits && /^[0-9a-fA-F]+$/.test(slice)) { pos += digits; return parseInt(slice, 16); }
    return null;
  };

  const readEscapeAtom = (inClass) => {
    if (pos >= len) return { type: 'Atom', cs: makeCs(), code: null };
    const ch = pattern[pos++];
    if (!inClass && (ch === 'b' || ch === 'B')) return { type: 'Anchor' };
    if (!inClass && ch >= '1' && ch <= '9') {
      let numStr = ch;
      while (pos < len && pattern[pos] >= '0' && pattern[pos] <= '9') numStr += pattern[pos++];
      return { type: 'Backref', ref: Number(numStr) };
    }
    if (!inClass && ch === 'k' && pattern[pos] === '<') {
      const end = pattern.indexOf('>', pos + 1);
      if (end > pos + 1) { const name = pattern.slice(pos + 1, end); pos = end + 1; return { type: 'Backref', ref: name }; }
    }
    if ((ch === 'p' || ch === 'P') && pattern[pos] === '{') {
      const end = pattern.indexOf('}', pos + 1);
      if (end > pos + 1) { const prop = pattern.slice(pos + 1, end); pos = end + 1; return { type: 'Atom', cs: escapeToCs(ch, prop, ignoreCase), code: null }; }
    }
    if (ch === 'x') {
      const v = readHex(2);
      if (v !== null) { const cs = makeCs(); addCode(cs, v, ignoreCase); return { type: 'Atom', cs, code: v }; }
    }
    if (ch === 'u') {
      if (pattern[pos] === '{') {
        const end = pattern.indexOf('}', pos + 1);
        if (end > pos + 1 && /^[0-9a-fA-F]+$/.test(pattern.slice(pos + 1, end))) {
          const v = parseInt(pattern.slice(pos + 1, end), 16);
          pos = end + 1;
          const cs = makeCs(); addCode(cs, v, ignoreCase); return { type: 'Atom', cs, code: v };
        }
      }
      const v = readHex(4);
      if (v !== null) { const cs = makeCs(); addCode(cs, v, ignoreCase); return { type: 'Atom', cs, code: v }; }
    }
    if (ch === 'c' && pos < len && /[A-Za-z]/.test(pattern[pos])) {
      const v = pattern.charCodeAt(pos++) % 32;
      const cs = makeCs(); addCode(cs, v, ignoreCase); return { type: 'Atom', cs, code: v };
    }
    const isClassEscape = ch === 'd' || ch === 'D' || ch === 'w' || ch === 'W' || ch === 's' || ch === 'S';
    const cs = escapeToCs(ch, '', ignoreCase);
    const simpleMap = { n: 10, r: 13, t: 9, f: 12, v: 11, '0': 0 };
    const code = isClassEscape ? null : (simpleMap[ch] !== undefined ? simpleMap[ch] : ch.codePointAt(0));
    return { type: 'Atom', cs, code };
  };

  const readCharClass = () => {
    let negated = false;
    if (pos < len && pattern[pos] === '^') { negated = true; pos++; }
    let cs = makeCs();
    let prevCode = null;
    let first = true;
    while (pos < len) {
      if (!first && pattern[pos] === ']') { pos++; break; }
      first = false;
      if (pattern[pos] === '-' && prevCode !== null && pos + 1 < len && pattern[pos + 1] !== ']') {
        pos++;
        const rhs = pattern[pos] === '\\' ? (pos++, readEscapeAtom(true)) : { type: 'Atom', cs: makeCs(), code: pattern.codePointAt(pos++) };
        if (rhs.code !== null && rhs.code >= prevCode) addRange(cs, prevCode, rhs.code, ignoreCase);
        else { addCode(cs, 45, ignoreCase); if (rhs.cs) cs = unionCs(cs, rhs.cs); }
        prevCode = null;
        continue;
      }
      if (pattern[pos] === '\\') {
        pos++;
        const atom = readEscapeAtom(true);
        cs = unionCs(cs, atom.cs);
        prevCode = atom.code;
      } else {
        const cp = pattern.codePointAt(pos);
        pos += cp > 0xffff ? 2 : 1;
        addCode(cs, cp, ignoreCase);
        prevCode = cp;
      }
    }
    return { type: 'Atom', cs: negated ? negateCs(cs) : cs };
  };

  const readQuantifier = () => {
    if (pos >= len) return null;
    const ch = pattern[pos];
    let min = 0; let max = 0;
    if (ch === '*') { pos++; min = 0; max = Infinity; }
    else if (ch === '+') { pos++; min = 1; max = Infinity; }
    else if (ch === '?') { pos++; min = 0; max = 1; }
    else if (ch === '{') {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(pos));
      if (!m) return null;
      pos += m[0].length;
      min = Number(m[1]);
      max = m[2] ? (m[3] ? Number(m[3]) : Infinity) : min;
    } else return null;
    let lazy = false;
    if (pos < len && pattern[pos] === '?') { lazy = true; pos++; }
    return { min, max, lazy };
  };

  function parseAlt() {
    const branches = [parseSeq()];
    while (pos < len && pattern[pos] === '|') { pos++; branches.push(parseSeq()); }
    return branches.length === 1 ? branches[0] : { type: 'Alt', branches };
  }

  function parseSeq() {
    const items = [];
    while (pos < len && pattern[pos] !== ')' && pattern[pos] !== '|') {
      let node;
      const ch = pattern[pos];
      if (ch === '(') {
        pos++;
        let lookKind = null;
        let capturing = true;
        if (pattern[pos] === '?') {
          if (pattern.startsWith('?:', pos)) { pos += 2; capturing = false; }
          else if (pattern.startsWith('?=', pos) || pattern.startsWith('?!', pos)) { lookKind = pattern.slice(pos, pos + 2); pos += 2; capturing = false; }
          else if (pattern.startsWith('?<=', pos) || pattern.startsWith('?<!', pos)) { lookKind = pattern.slice(pos, pos + 3); pos += 3; capturing = false; }
          else if (pattern.startsWith('?<', pos)) { const end = pattern.indexOf('>', pos + 2); if (end > pos + 2) pos = end + 1; }
          else {
            const colon = pattern.indexOf(':', pos + 1);
            if (colon > pos && colon - pos <= 10 && /^[a-zA-Z-]+$/.test(pattern.slice(pos + 1, colon))) { pos = colon + 1; capturing = false; }
          }
        }
        const idx = capturing ? ++groupCount : 0;
        const body = parseAlt();
        if (pos < len && pattern[pos] === ')') pos++;
        node = lookKind ? { type: 'Lookaround', kind: lookKind, body } : { type: 'Group', capturing, index: idx, body };
      } else if (ch === '[') { pos++; node = readCharClass(); }
      else if (ch === '\\') { pos++; node = readEscapeAtom(false); }
      else if (ch === '.') { pos++; node = { type: 'Atom', cs: dotCs(dotAll) }; }
      else if (ch === '^' || ch === '$') { pos++; node = { type: 'Anchor' }; }
      else {
        const cp = pattern.codePointAt(pos);
        pos += cp > 0xffff ? 2 : 1;
        const cs = makeCs(); addCode(cs, cp, ignoreCase);
        node = { type: 'Atom', cs };
      }
      const q = readQuantifier();
      if (q && node.type !== 'Anchor') node = { type: 'Quant', node, min: q.min, max: q.max, lazy: q.lazy };
      items.push(node);
    }
    return items.length === 1 ? items[0] : { type: 'Seq', items };
  }

  return parseAlt();
}

export function canMatchEmpty(node) {
  if (!node) return true;
  if (node.type === 'Anchor' || node.type === 'Lookaround' || node.type === 'Backref') return true;
  if (node.type === 'Atom') return false;
  if (node.type === 'Quant') return node.min === 0 || canMatchEmpty(node.node);
  if (node.type === 'Group') return canMatchEmpty(node.body);
  if (node.type === 'Seq') return node.items.every(canMatchEmpty);
  if (node.type === 'Alt') return node.branches.some(canMatchEmpty);
  return false;
}

export function collectChars(node, mode) {
  if (!node || node.type === 'Anchor' || node.type === 'Lookaround') return makeCs();
  if (node.type === 'Atom') return node.cs;
  if (node.type === 'Backref') return dotCs(true);
  if (node.type === 'Group') return collectChars(node.body, mode);
  if (node.type === 'Quant') return collectChars(node.node, mode);
  if (node.type === 'Alt') return node.branches.reduce((acc, b) => unionCs(acc, collectChars(b, mode)), makeCs());
  if (node.type === 'Seq') {
    if (mode === 'all') return node.items.reduce((acc, it) => unionCs(acc, collectChars(it, 'all')), makeCs());
    let acc = makeCs();
    const list = mode === 'last' ? [...node.items].reverse() : node.items;
    for (const it of list) {
      acc = unionCs(acc, collectChars(it, mode));
      if (!canMatchEmpty(it)) break;
    }
    return acc;
  }
  return makeCs();
}
