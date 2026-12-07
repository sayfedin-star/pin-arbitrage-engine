/**
 * src/modules/keywords/folders-crossover-ngrams.mjs
 *
 * Server-side SSOT 2-Tag Pair & 3-Tag Triplet Co-Occurrence Miner (Layer L4, < 280 LOC).
 * Consumes the exact `uniqueCreativePins` and `tagMap` (`_canonical_tags`) built by `buildTagBridges`.
 * Enforces Apriori monotonicity (`minSupport = 2` for both pairs and triplets),
 * frequency-priority ranking before K-capping (`K_PAIR = 12`, `K_TRIPLET = 8`),
 * word-boundary padded containment, smoothed 3-way synergy `lift`,
 * O(1)-space 2x32-bit cohort diversity capping, and unconditional constituent-pair backfill.
 */

import { formatTagTitleCase } from '../../domain/pin-intelligence.mjs';

const MIN_PAIR_SUPPORT = 2;
const MIN_TRIPLET_SUPPORT = 2;
const K_PAIR = 12;
const K_TRIPLET = 8;
const MAX_SAFE_INT_M = 100_000;
const FLAT_REDUNDANCY_MAX_M = 512;

function cmpStr(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

// Because `freqTagList` is sorted lexically by `lemma`, comparing dense IDs is identical to lexical lemma order.
function pairEntryCmp(a, b) {
  return (b.vel10 - a.vel10)
    || (b.count - a.count)
    || (b.lift - a.lift)
    || (b.saves - a.saves)
    || (a.idA - b.idA)
    || (a.idB - b.idB);
}

function tripletEntryCmp(a, b) {
  return (b.vel10 - a.vel10)
    || (b.count - a.count)
    || (b.lift - a.lift)
    || (b.saves - a.saves)
    || (a.idA - b.idA)
    || (a.idB - b.idB)
    || (a.idC - b.idC);
}

function applyCohortCap(entries, cmp, maxItems, maxPerCohort) {
  entries.sort(cmp);
  const cohortCounts = new Map();
  const selected = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const st = entry.st;
    const cohort = `${entry.count}:${st.h1}:${st.h2}`;
    const used = cohortCounts.get(cohort) || 0;
    if (used >= maxPerCohort) continue;
    cohortCounts.set(cohort, used + 1);
    selected.push(entry);
    if (selected.length >= maxItems) break;
  }
  return selected;
}

function unpackKeywords(st, kwList, useMask) {
  if (!useMask) return st.kws ? Array.from(st.kws) : [];
  let mask = st.kwMask;
  if (mask === 0) return [];
  const out = [];
  let bit = 0;
  while (mask !== 0) {
    if ((mask & 1) !== 0) out.push(kwList[bit]);
    mask >>>= 1;
    bit++;
  }
  return out;
}

export function buildTagPairsAndTriplets({
  uniqueCreativePins,
  tagMap,
  maxPairs = 100,
  maxTriplets = 60,
  maxPerCohortPair = 4,
  maxPerCohortTriplet = 3
} = {}) {
  const pins = Array.isArray(uniqueCreativePins) ? uniqueCreativePins : [];
  const N = pins.length;
  if (N < 2 || !(tagMap instanceof Map) || tagMap.size < 2) {
    return { tagPairs: [], tagTriplets: [] };
  }

  // 1. Exact lossless Apriori pruning: keep only tags with global pin_count >= 2
  const freqRaw = [];
  for (const [lemma, rec] of tagMap.entries()) {
    if (!lemma || lemma.length < 3 || !rec || Number(rec.pin_count || 0) < MIN_PAIR_SUPPORT) continue;
    freqRaw.push({
      lemma,
      display: rec.display_name || formatTagTitleCase(lemma),
      padded: ` ${lemma} `,
      globalPinCount: Number(rec.pin_count || 0),
      globalVel: Math.max(0, Number(rec.velocity_gain || 0) || 0)
    });
  }
  if (freqRaw.length < 2) {
    return { tagPairs: [], tagTriplets: [] };
  }

  freqRaw.sort((a, b) => cmpStr(a.lemma, b.lemma));
  const M = freqRaw.length;
  const freqTagList = new Array(M);
  const tagIdByLemma = new Map();
  for (let id = 0; id < M; id++) {
    freqTagList[id] = { id, ...freqRaw[id] };
    tagIdByLemma.set(freqRaw[id].lemma, id);
  }

  // Dense keyword table: 32-bit bitmask when <= 31 distinct keywords (0 per-entry Set allocations)
  const kwList = [];
  const kwIdByStr = new Map();
  const internKw = (kw) => {
    let id = kwIdByStr.get(kw);
    if (id === undefined) {
      id = kwList.length;
      kwIdByStr.set(kw, id);
      kwList.push(kw);
    }
    return id;
  };
  for (let pinIdx = 0; pinIdx < N; pinIdx++) {
    const pin = pins[pinIdx];
    const ranks = pin?.rankings;
    if (Array.isArray(ranks)) {
      for (let r = 0; r < ranks.length; r++) {
        if (ranks[r]?.keyword) internKw(ranks[r].keyword);
      }
    }
    if (pin?.newborn_seed_query) internKw(pin.newborn_seed_query);
  }
  const useKwMask = kwList.length <= 31;

  const useIntKey = M <= MAX_SAFE_INT_M;
  const pairKey = useIntKey ? (a, b) => (a * M) + b : (a, b) => `${a}|${b}`;
  const tripletKey = useIntKey ? (a, b, c) => ((a * M) + b) * M + c : (a, b, c) => `${a}|${b}|${c}`;

  // 2. Memoized symmetric word-boundary padded containment guard (flat Uint8Array fast path)
  const flatRed = M <= FLAT_REDUNDANCY_MAX_M ? new Uint8Array(M * M) : null;
  const redMap = flatRed ? null : new Map();
  const isRedundant = (idA, idB) => {
    if (flatRed) {
      const idx = (idA * M) + idB;
      const v = flatRed[idx];
      if (v !== 0) return v === 2;
      const red = freqTagList[idA].padded.includes(freqTagList[idB].padded)
        || freqTagList[idB].padded.includes(freqTagList[idA].padded);
      flatRed[idx] = red ? 2 : 1;
      return red;
    }
    const k = pairKey(idA, idB);
    const cached = redMap.get(k);
    if (cached !== undefined) return cached;
    const red = freqTagList[idA].padded.includes(freqTagList[idB].padded)
      || freqTagList[idB].padded.includes(freqTagList[idA].padded);
    redMap.set(k, red);
    return red;
  };

  // 3. Single pass over deduplicated creatives (zero per-pin Set allocations)
  const pairMap = new Map();
  const tripletMap = new Map();
  const seenStamp = new Int32Array(M);
  const freqIds = [];

  for (let pinIdx = 0; pinIdx < N; pinIdx++) {
    const pin = pins[pinIdx];
    const tags = pin?._canonical_tags;
    if (!Array.isArray(tags) || tags.length < 2) continue;

    const stamp = pinIdx + 1;
    freqIds.length = 0;
    for (let t = 0; t < tags.length; t++) {
      const id = tagIdByLemma.get(tags[t]);
      if (id !== undefined && seenStamp[id] !== stamp) {
        seenStamp[id] = stamp;
        freqIds.push(id);
      }
    }
    if (freqIds.length < 2) continue;

    // Frequency-priority ranking BEFORE K-capping guarantees tripIds ⊆ pairIds
    freqIds.sort((a, b) =>
      (freqTagList[b].globalPinCount - freqTagList[a].globalPinCount)
      || (freqTagList[b].globalVel - freqTagList[a].globalVel)
      || (a - b)
    );
    const pairLen = freqIds.length < K_PAIR ? freqIds.length : K_PAIR;
    const pairIds = freqIds.slice(0, pairLen).sort((a, b) => a - b);
    const tripIds = freqIds.length >= 3 ? freqIds.slice(0, freqIds.length < K_TRIPLET ? freqIds.length : K_TRIPLET).sort((a, b) => a - b) : null;

    const rawVel = Number(pin.effective_velocity ?? pin.daily_save_velocity ?? 0);
    const pinVel = Number.isFinite(rawVel) ? Math.max(0, rawVel) : 0;
    const rawSaves = Number(pin.save_count ?? 0);
    const pinSaves = Number.isFinite(rawSaves) ? Math.max(0, rawSaves) : 0;

    let pinKwMask = 0;
    let pinKws = null;
    const ranks = pin.rankings;
    if (useKwMask) {
      if (Array.isArray(ranks)) {
        for (let r = 0; r < ranks.length; r++) {
          const kw = ranks[r]?.keyword;
          if (kw) pinKwMask |= (1 << kwIdByStr.get(kw));
        }
      }
      if (pin.newborn_seed_query) pinKwMask |= (1 << kwIdByStr.get(pin.newborn_seed_query));
    } else {
      pinKws = [];
      if (Array.isArray(ranks)) {
        for (let r = 0; r < ranks.length; r++) {
          if (ranks[r]?.keyword) pinKws.push(ranks[r].keyword);
        }
      }
      if (pin.newborn_seed_query) pinKws.push(pin.newborn_seed_query);
    }

    const p1 = pinIdx + 1;
    const p2 = p1 + 0x9e3779b9;

    for (let i = 0; i < pairIds.length; i++) {
      const idA = pairIds[i];
      for (let j = i + 1; j < pairIds.length; j++) {
        const idB = pairIds[j];
        if (isRedundant(idA, idB)) continue;
        const pk = pairKey(idA, idB);
        let st = pairMap.get(pk);
        if (!st) {
          st = { idA, idB, count: 0, vel: 0, saves: 0, kwMask: 0, kws: useKwMask ? null : new Set(), h1: 2166136261, h2: 0x811c9dc5 };
          pairMap.set(pk, st);
        }
        st.count += 1;
        st.vel += pinVel;
        st.saves += pinSaves;
        st.h1 = Math.imul(st.h1 ^ p1, 2654435761) >>> 0;
        st.h2 = Math.imul(st.h2 ^ p2, 2246822519) >>> 0;
        if (useKwMask) st.kwMask |= pinKwMask;
        else for (let q = 0; q < pinKws.length; q++) st.kws.add(pinKws[q]);
      }
    }

    if (tripIds) {
      for (let i = 0; i < tripIds.length; i++) {
        const idA = tripIds[i];
        for (let j = i + 1; j < tripIds.length; j++) {
          const idB = tripIds[j];
          if (isRedundant(idA, idB)) continue;
          for (let k = j + 1; k < tripIds.length; k++) {
            const idC = tripIds[k];
            if (isRedundant(idA, idC) || isRedundant(idB, idC)) continue;
            const tk = tripletKey(idA, idB, idC);
            let tst = tripletMap.get(tk);
            if (!tst) {
              tst = { idA, idB, idC, count: 0, vel: 0, saves: 0, kwMask: 0, kws: useKwMask ? null : new Set(), h1: 2166136261, h2: 0x811c9dc5 };
              tripletMap.set(tk, tst);
            }
            tst.count += 1;
            tst.vel += pinVel;
            tst.saves += pinSaves;
            tst.h1 = Math.imul(tst.h1 ^ p1, 2654435761) >>> 0;
            tst.h2 = Math.imul(tst.h2 ^ p2, 2246822519) >>> 0;
            if (useKwMask) tst.kwMask |= pinKwMask;
            else for (let q = 0; q < pinKws.length; q++) tst.kws.add(pinKws[q]);
          }
        }
      }
    }
  }

  // 4. Lightweight numeric scoring before cohort cap (defer string/array materialization to winning entries only)
  const nPlus4 = N + 4;
  const nPlus4Sq = nPlus4 * nPlus4;
  const pairEntryByKey = new Map();
  const rawPairs = [];
  for (const [pk, st] of pairMap.entries()) {
    if (st.count < MIN_PAIR_SUPPORT) continue;
    const fa = freqTagList[st.idA].globalPinCount;
    const fb = freqTagList[st.idB].globalPinCount;
    const lift = Math.round((((st.count + 1) * nPlus4) / ((fa + 2) * (fb + 2))) * 100) / 100;
    const entry = {
      key: pk, st, idA: st.idA, idB: st.idB, count: st.count,
      vel10: Math.round(st.vel * 10), saves: Math.round(st.saves), lift
    };
    pairEntryByKey.set(pk, entry);
    rawPairs.push(entry);
  }

  const rawTriplets = [];
  for (const st of tripletMap.values()) {
    if (st.count < MIN_TRIPLET_SUPPORT) continue;
    const fa = freqTagList[st.idA].globalPinCount;
    const fb = freqTagList[st.idB].globalPinCount;
    const fc = freqTagList[st.idC].globalPinCount;
    const lift = Math.round((((st.count + 1) * nPlus4Sq) / ((fa + 2) * (fb + 2) * (fc + 2))) * 100) / 100;
    rawTriplets.push({
      st, idA: st.idA, idB: st.idB, idC: st.idC, count: st.count,
      vel10: Math.round(st.vel * 10), saves: Math.round(st.saves), lift
    });
  }

  // 5. Cohort diversity cap + unconditional downward-closure backfill
  const selectedTripletEntries = applyCohortCap(rawTriplets, tripletEntryCmp, maxTriplets, maxPerCohortTriplet);
  const selectedPairEntries = applyCohortCap(rawPairs, pairEntryCmp, maxPairs, maxPerCohortPair);
  const includedPairKeys = new Set(selectedPairEntries.map((e) => e.key));

  for (let i = 0; i < selectedTripletEntries.length; i++) {
    const tr = selectedTripletEntries[i];
    const pks = [pairKey(tr.idA, tr.idB), pairKey(tr.idA, tr.idC), pairKey(tr.idB, tr.idC)];
    for (let j = 0; j < 3; j++) {
      const pk = pks[j];
      if (includedPairKeys.has(pk)) continue;
      const pEntry = pairEntryByKey.get(pk);
      if (pEntry) {
        includedPairKeys.add(pk);
        selectedPairEntries.push(pEntry);
      }
    }
  }
  selectedPairEntries.sort(pairEntryCmp);

  const tagPairs = selectedPairEntries.map((e) => {
    const tA = freqTagList[e.idA];
    const tB = freqTagList[e.idB];
    const kws = unpackKeywords(e.st, kwList, useKwMask);
    return {
      tag_a: tA.display, tag_b: tB.display, raw_tag_a: tA.lemma, raw_tag_b: tB.lemma,
      joint_count: e.count, pin_count: e.count, keywords_count: kws.length, keywords: kws,
      lift: e.lift, total_velocity: e.vel10 / 10, total_saves: e.saves
    };
  });

  const tagTriplets = selectedTripletEntries.map((e) => {
    const tA = freqTagList[e.idA];
    const tB = freqTagList[e.idB];
    const tC = freqTagList[e.idC];
    const kws = unpackKeywords(e.st, kwList, useKwMask);
    return {
      tags: [tA.display, tB.display, tC.display], raw_tags: [tA.lemma, tB.lemma, tC.lemma],
      joint_count: e.count, pin_count: e.count, keywords_count: kws.length, keywords: kws,
      lift: e.lift, total_velocity: e.vel10 / 10, total_saves: e.saves
    };
  });

  return { tagPairs, tagTriplets };
}
