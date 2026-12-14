/**
 * src/modules/keywords/scoped-taxonomy-apriori-kernels.mjs
 *
 * Pure Closure-Free V8 Hot Kernels for 100-Tag Apriori Co-Occurrence Mining (`< 270 LOC`, 0 SCCs):
 *   - Transpose-sorted CSR construction in O(totalEntries) with zero per-pin Array.prototype.sort
 *   - Exact branch-and-bound downward-closure L2 pair mining with advancing per-pin cursor
 *   - Packed `(cnt << 1) | hasVel` typed-array accumulators & monomorphic `{ a, b, c, ... }` heap shapes
 *   - Compact numeric L2 pair keys (`a * M + b`) and bitset-intersected L3 triplet mining
 */

import { round1 } from './taxonomy-sql-shared.mjs';

export const MIN_APRIORI_SUPPORT = 2;
const MAX_L3_BACKBONE = 280;
const MAX_HEAP_PAIRS = MAX_L3_BACKBONE;
const MAX_L3_NBRS_PER_NODE = 18;
const MAX_STORED_PAIRS = 240;
const MAX_STORED_TRIPLETS = 240;
const MAX_L3_CANDIDATES = 320;
const VEL_BOUND_EPS = 1e-9;

function buildTokenMeta(slug) {
  const parts = slug.split('-').filter(Boolean);
  return { slug, padded: `-${slug}-`, parts, tokenSet: parts.length > 1 ? new Set(parts) : null };
}

function isRedundantPairMeta(a, b) {
  if (a.slug === b.slug || b.padded.includes(a.padded) || a.padded.includes(b.padded)) return true;
  if (a.parts.length >= 2 && a.parts.length <= b.parts.length && b.tokenSet) {
    let ok = true;
    for (let i = 0; i < a.parts.length; i++) if (!b.tokenSet.has(a.parts[i])) { ok = false; break; }
    if (ok) return true;
  }
  if (b.parts.length >= 2 && b.parts.length <= a.parts.length && a.tokenSet) {
    let ok = true;
    for (let i = 0; i < b.parts.length; i++) if (!a.tokenSet.has(b.parts[i])) { ok = false; break; }
    if (ok) return true;
  }
  return false;
}

function candLess(x, y) {
  if (x.velRank !== y.velRank) return x.velRank < y.velRank;
  if (x.cnt !== y.cnt) return x.cnt < y.cnt;
  return x.lift < y.lift;
}

function candDesc(x, y) {
  return (y.velRank - x.velRank) || (y.cnt - x.cnt) || (y.lift - x.lift);
}

function pushBoundedMinHeap(heap, cap, item) {
  if (heap.length < cap) {
    heap.push(item);
    let idx = heap.length - 1;
    while (idx > 0) {
      const p = (idx - 1) >> 1;
      if (!candLess(heap[idx], heap[p])) break;
      const tmp = heap[p]; heap[p] = heap[idx]; heap[idx] = tmp; idx = p;
    }
    return;
  }
  if (!candLess(heap[0], item)) return;
  heap[0] = item;
  let idx = 0;
  const len = heap.length;
  while (true) {
    let best = idx;
    const l = (idx << 1) + 1;
    const r = l + 1;
    if (l < len && candLess(heap[l], heap[best])) best = l;
    if (r < len && candLess(heap[r], heap[best])) best = r;
    if (best === idx) break;
    const tmp = heap[idx]; heap[idx] = heap[best]; heap[best] = tmp; idx = best;
  }
}

function popcount32(x) {
  let v = x >>> 0;
  v -= ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function canPruneL1(velRank, support, rootVel, rootCnt) {
  if (velRank < 0) return rootVel >= 0 || support < rootCnt;
  return (velRank + VEL_BOUND_EPS) < rootVel;
}

function getOrBuildBitset(l1Bitsets, id, W, tagPins, l1Orig) {
  let bs = l1Bitsets[id];
  if (bs === null) {
    bs = new Uint32Array(W);
    const pins = tagPins[l1Orig[id]];
    for (let k = 0; k < pins.length; k++) {
      const p = pins[k];
      bs[p >>> 5] |= (1 << (p & 31));
    }
    l1Bitsets[id] = bs;
  }
  return bs;
}

function accumulateTagPairs(aPins, pinPos, pinOff, flatIds, pinHasVel, pinVel, maxB, scCnt, scVel, touched) {
  let tLen = 0;
  const fa = aPins.length;
  for (let pIdx = 0; pIdx < fa; pIdx++) {
    const pi = aPins[pIdx];
    const pos = pinPos[pi] + 1;
    pinPos[pi] = pos;
    const end = pinOff[pi + 1];
    if (pos >= end) continue;
    if (pinHasVel[pi]) {
      const v = pinVel[pi];
      for (let j = pos; j < end; j++) {
        const b = flatIds[j];
        if (b > maxB) break;
        const prev = scCnt[b];
        if (prev === 0) touched[tLen++] = b;
        scCnt[b] = (prev + 2) | 1;
        scVel[b] += v;
      }
    } else {
      for (let j = pos; j < end; j++) {
        const b = flatIds[j];
        if (b > maxB) break;
        const prev = scCnt[b];
        if (prev === 0) touched[tLen++] = b;
        scCnt[b] = prev + 2;
      }
    }
  }
  return tLen;
}

function drainTouchedPairs(a, fa, tLen, touched, scCnt, scVel, l1Support, l1Orig, tagSlugs, l1Meta, pairHeap, effN) {
  let heapFull = pairHeap.length >= MAX_HEAP_PAIRS;
  let minVel = heapFull ? pairHeap[0].velRank : -2;
  let minCnt = heapFull ? pairHeap[0].cnt : 0;
  let minLift = heapFull ? pairHeap[0].lift : -1;
  let metaA = l1Meta[a];
  for (let t = 0; t < tLen; t++) {
    const b = touched[t];
    const raw = scCnt[b];
    const cnt = raw >>> 1;
    const vSum = scVel[b];
    scCnt[b] = 0;
    scVel[b] = 0;
    if (cnt < MIN_APRIORI_SUPPORT) continue;
    const velRank = (raw & 1) ? vSum : -1;
    if (heapFull && (velRank < minVel || (velRank === minVel && cnt < minCnt))) continue;
    const fb = l1Support[b];
    const lift = Math.round(((cnt * effN) / Math.max(1, fa * fb)) * 100) / 100;
    if (heapFull && velRank === minVel && cnt === minCnt && lift <= minLift) continue;
    if (metaA === null) { metaA = buildTokenMeta(tagSlugs[l1Orig[a]]); l1Meta[a] = metaA; }
    let metaB = l1Meta[b];
    if (metaB === null) { metaB = buildTokenMeta(tagSlugs[l1Orig[b]]); l1Meta[b] = metaB; }
    if (isRedundantPairMeta(metaA, metaB)) continue;
    pushBoundedMinHeap(pairHeap, MAX_HEAP_PAIRS, { a, b, c: -1, cnt, velRank, lift });
    if (pairHeap.length >= MAX_HEAP_PAIRS) {
      heapFull = true;
      const root = pairHeap[0];
      minVel = root.velRank;
      minCnt = root.cnt;
      minLift = root.lift;
    }
  }
}

function intersectTwoBitsets(bsA, bsB, W, outIdx, outMask) {
  let len = 0;
  for (let w = 0; w < W; w++) {
    const m = (bsA[w] & bsB[w]) >>> 0;
    if (m !== 0) { outIdx[len] = w; outMask[len] = m; len += 1; }
  }
  return len;
}

function evaluateTripletCandidate(
  a, b, c, fa, fb, fc, abLen, abWordIdx, abWordMask, bsC,
  pinHasVel, pinVel, maxPinVel, effN, tripletHeap, abcWordIdx, abcWordMask
) {
  let support = 0;
  let abcLen = 0;
  for (let k = 0; k < abLen; k++) {
    const w = abWordIdx[k];
    const m = (abWordMask[k] & bsC[w]) >>> 0;
    if (m !== 0) { support += popcount32(m); abcWordIdx[abcLen] = w; abcWordMask[abcLen] = m; abcLen += 1; }
  }
  if (support < MIN_APRIORI_SUPPORT) return;
  const tFull = tripletHeap.length >= MAX_L3_CANDIDATES;
  if (tFull && maxPinVel > 0 && (support * maxPinVel + VEL_BOUND_EPS) < tripletHeap[0].velRank) return;
  let velSum = 0;
  let velN = 0;
  for (let k = 0; k < abcLen; k++) {
    let m = abcWordMask[k];
    const base = abcWordIdx[k] << 5;
    while (m !== 0) {
      const lsb = (m & -m) >>> 0;
      const pi = base + (31 - Math.clz32(lsb));
      m ^= lsb;
      if (pinHasVel[pi]) { velSum += pinVel[pi]; velN += 1; }
    }
  }
  const velRank = velN > 0 ? velSum : -1;
  if (tFull && (velRank < tripletHeap[0].velRank || (velRank === tripletHeap[0].velRank && support < tripletHeap[0].cnt))) return;
  const lift = Math.round(((support * effN * effN) / Math.max(1, fa * fb * fc)) * 100) / 100;
  if (tFull && velRank === tripletHeap[0].velRank && support === tripletHeap[0].cnt && lift <= tripletHeap[0].lift) return;
  pushBoundedMinHeap(tripletHeap, MAX_L3_CANDIDATES, { a, b, c, cnt: support, velRank, lift });
}

function aggregateBitsetTriple(bsA, bsB, bsC, W, slugs, tags, lift, st) {
  const { pinTomb, pinHasSaves, pinSaves, pinHasVel, pinVel, pinDomId, pinKwLists, domScratch, kwScratch, includeKwCount } = st;
  let pinCount = 0; let tombCount = 0; let totalSaves = 0; let savesN = 0;
  let velSum = 0; let velN = 0; let domCount = 0; let kwCount = 0;
  st.stamp = (st.stamp + 1) | 0;
  if (st.stamp >= 0x3fffffff) { domScratch.fill(0); kwScratch.fill(0); st.stamp = 1; }
  const sp = st.stamp;
  for (let w = 0; w < W; w++) {
    let m = (bsA[w] & bsB[w] & bsC[w]) >>> 0;
    if (m === 0) continue;
    const base = w << 5;
    while (m !== 0) {
      const lsb = (m & -m) >>> 0;
      const idx = base + (31 - Math.clz32(lsb));
      m ^= lsb;
      pinCount += 1;
      if (pinTomb[idx]) tombCount += 1;
      if (pinHasSaves[idx]) { totalSaves += pinSaves[idx]; savesN += 1; }
      if (pinHasVel[idx]) { velSum += pinVel[idx]; velN += 1; }
      const dId = pinDomId[idx];
      if (dId > 0 && domScratch[dId] !== sp) { domScratch[dId] = sp; domCount += 1; }
      if (includeKwCount) {
        const kws = pinKwLists[idx];
        for (let k = 0; k < kws.length; k++) {
          const ki = kws[k];
          if (kwScratch[ki] !== sp) { kwScratch[ki] = sp; kwCount += 1; }
        }
      }
    }
  }
  return {
    slugs, tags, lift, pin_count: pinCount, tombstoned_count: tombCount,
    total_saves: Math.round(totalSaves), avg_saves: savesN > 0 ? Math.round(totalSaves / savesN) : null,
    velocity_sum: velN > 0 ? round1(velSum) : null, velocity_avg: velN > 0 ? round1(velSum / velN) : null,
    domain_count: domCount, kw_count: kwCount
  };
}

export function buildSortedL1Csr(N, tagPins, tagSlugs, l1Orig, tagVelRank) {
  l1Orig.sort((a, b) => (tagVelRank[b] - tagVelRank[a]) || (tagPins[b].length - tagPins[a].length) || (tagSlugs[a] < tagSlugs[b] ? -1 : 1));
  const M = l1Orig.length;
  const pinDeg = new Int32Array(N);
  const l1VelRank = new Float64Array(M);
  const l1Support = new Int32Array(M);
  for (let id = 0; id < M; id++) {
    const orig = l1Orig[id];
    l1VelRank[id] = tagVelRank[orig];
    const pins = tagPins[orig];
    const pLen = pins.length;
    l1Support[id] = pLen;
    for (let k = 0; k < pLen; k++) pinDeg[pins[k]] += 1;
  }
  const pinOff = new Int32Array(N + 1);
  let totalEntries = 0;
  for (let i = 0; i < N; i++) { pinOff[i] = totalEntries; totalEntries += pinDeg[i]; }
  pinOff[N] = totalEntries;
  const pinPos = new Int32Array(N);
  pinPos.set(pinOff.subarray(0, N));
  const flatIds = new Int32Array(totalEntries);
  for (let id = 0; id < M; id++) {
    const pins = tagPins[l1Orig[id]];
    for (let k = 0; k < pins.length; k++) {
      const pi = pins[k];
      flatIds[pinPos[pi]++] = id;
    }
  }
  pinPos.set(pinOff.subarray(0, N));
  return { M, l1VelRank, l1Support, pinOff, pinPos, flatIds };
}

export function mineTopL2Pairs(csr, tagPins, tagSlugs, l1Orig, pinVel, pinHasVel, effN) {
  const { M, l1VelRank, l1Support, pinOff, pinPos, flatIds } = csr;
  const l1Meta = new Array(M).fill(null);
  const scCnt = new Int32Array(M);
  const scVel = new Float64Array(M);
  const touched = new Int32Array(M);
  const pairHeap = [];
  let maxB = M - 1;
  for (let a = 0; a < M; a++) {
    if (pairHeap.length >= MAX_HEAP_PAIRS) {
      const root = pairHeap[0];
      if (canPruneL1(l1VelRank[a], l1Support[a], root.velRank, root.cnt)) break;
      while (maxB > a && canPruneL1(l1VelRank[maxB], l1Support[maxB], root.velRank, root.cnt)) maxB -= 1;
      if (maxB <= a) break;
    }
    const aPins = tagPins[l1Orig[a]];
    const tLen = accumulateTagPairs(aPins, pinPos, pinOff, flatIds, pinHasVel, pinVel, maxB, scCnt, scVel, touched);
    if (tLen > 0) {
      drainTouchedPairs(a, aPins.length, tLen, touched, scCnt, scVel, l1Support, l1Orig, tagSlugs, l1Meta, pairHeap, effN);
    }
  }
  pairHeap.sort(candDesc);
  return pairHeap;
}

export function materializePairsAndMineTriplets(ex, s2, csr, pairHeap, effN) {
  const { N, tagSlugs, tagPins, pinTomb, pinHasSaves, pinSaves, pinHasVel, pinVel, pinDomId, pinKwLists, maxPinVel, includeKwCount } = ex;
  const { tagLabels, domScratch, kwScratch, aggStamp, l1Orig } = s2;
  const { M, l1Support } = csr;
  const aggState = { pinTomb, pinHasSaves, pinSaves, pinHasVel, pinVel, pinDomId, pinKwLists, domScratch, kwScratch, includeKwCount, stamp: aggStamp };
  const W = Math.max(1, Math.ceil(N / 32));
  const l1Bitsets = new Array(M).fill(null);
  const abWordIdx = new Int32Array(W);
  const abWordMask = new Uint32Array(W);
  const abcWordIdx = new Int32Array(W);
  const abcWordMask = new Uint32Array(W);

  const adj2 = new Map();
  const l2EdgeKeys = new Set();
  const l3BackboneLen = Math.min(pairHeap.length, MAX_L3_BACKBONE);
  for (let i = 0; i < l3BackboneLen; i++) {
    const { a, b } = pairHeap[i];
    l2EdgeKeys.add(a * M + b);
    let list = adj2.get(a);
    if (!list) { list = []; adj2.set(a, list); }
    if (list.length < MAX_L3_NBRS_PER_NODE) list.push(b);
  }
  for (const list of adj2.values()) if (list.length > 1) list.sort((x, y) => x - y);

  const topPairLen = Math.min(pairHeap.length, MAX_STORED_PAIRS);
  const rawPairs = new Array(topPairLen);
  for (let i = 0; i < topPairLen; i++) {
    const p = pairHeap[i];
    const bsA = getOrBuildBitset(l1Bitsets, p.a, W, tagPins, l1Orig);
    const bsB = getOrBuildBitset(l1Bitsets, p.b, W, tagPins, l1Orig);
    const oa = l1Orig[p.a];
    const ob = l1Orig[p.b];
    rawPairs[i] = aggregateBitsetTriple(bsA, bsB, bsB, W, [tagSlugs[oa], tagSlugs[ob]], [tagLabels[oa], tagLabels[ob]], p.lift, aggState);
  }

  const tripletHeap = [];
  for (const [a, nbrsA] of adj2.entries()) {
    const nLen = nbrsA.length;
    if (nLen < 2) continue;
    const bsA = getOrBuildBitset(l1Bitsets, a, W, tagPins, l1Orig);
    const fa = l1Support[a];
    for (let i = 0; i < nLen; i++) {
      const b = nbrsA[i];
      if (!adj2.has(b)) continue;
      const bsB = getOrBuildBitset(l1Bitsets, b, W, tagPins, l1Orig);
      const abLen = intersectTwoBitsets(bsA, bsB, W, abWordIdx, abWordMask);
      if (abLen === 0) continue;
      const fb = l1Support[b];
      const bOff = b * M;
      for (let j = i + 1; j < nLen; j++) {
        const c = nbrsA[j];
        if (!l2EdgeKeys.has(bOff + c)) continue;
        const bsC = getOrBuildBitset(l1Bitsets, c, W, tagPins, l1Orig);
        evaluateTripletCandidate(
          a, b, c, fa, fb, l1Support[c], abLen, abWordIdx, abWordMask, bsC,
          pinHasVel, pinVel, maxPinVel, effN, tripletHeap, abcWordIdx, abcWordMask
        );
      }
    }
  }

  tripletHeap.sort(candDesc);
  const topTripLen = Math.min(tripletHeap.length, MAX_STORED_TRIPLETS);
  const rawTriplets = new Array(topTripLen);
  for (let i = 0; i < topTripLen; i++) {
    const t = tripletHeap[i];
    const bsA = getOrBuildBitset(l1Bitsets, t.a, W, tagPins, l1Orig);
    const bsB = getOrBuildBitset(l1Bitsets, t.b, W, tagPins, l1Orig);
    const bsC = getOrBuildBitset(l1Bitsets, t.c, W, tagPins, l1Orig);
    const oa = l1Orig[t.a];
    const ob = l1Orig[t.b];
    const oc = l1Orig[t.c];
    rawTriplets[i] = aggregateBitsetTriple(bsA, bsB, bsC, W, [tagSlugs[oa], tagSlugs[ob], tagSlugs[oc]], [tagLabels[oa], tagLabels[ob], tagLabels[oc]], t.lift, aggState);
  }
  return { rawPairs, rawTriplets };
}
