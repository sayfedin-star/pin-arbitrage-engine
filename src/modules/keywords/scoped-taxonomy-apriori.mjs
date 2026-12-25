/**
 * src/modules/keywords/scoped-taxonomy-apriori.mjs
 *
 * Ultra-Fast In-Memory 100-Tag Visual Annotation Extractor & Apriori Orchestrator (`< 240 LOC`, 0 SCCs).
 *
 * Pass 1 interns normalized tags into dense integer IDs (`0..T-1`) while accumulating single-tag
 * support, saves, velocity, and tombstone counts; delegates transpose-sorted CSR construction and
 * downward-closure L2/L3 Apriori mining to `./scoped-taxonomy-apriori-kernels.mjs`.
 */

import {
  MAX_VISUAL_ANNOTATION_TAGS,
  formatTagTitleCase
} from '../../domain/pin-intelligence-titles.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { round1 } from './taxonomy-sql-shared.mjs';
import { sanitizeFallbackDomain } from './campaign-taxonomy-helpers.mjs';
import {
  MIN_APRIORI_SUPPORT,
  buildSortedL1Csr,
  mineTopL2Pairs,
  materializePairsAndMineTriplets
} from './scoped-taxonomy-apriori-kernels.mjs';

const MAX_TAGS_PER_PIN = MAX_VISUAL_ANNOTATION_TAGS;

function trimFast(s) {
  const len = s.length;
  if (len === 0) return '';
  const first = s.charCodeAt(0);
  const last = s.charCodeAt(len - 1);
  if (first > 32 && first < 127 && last > 32 && last < 127) return s;
  return s.trim();
}

/** Appends 0-based pin index `i` (ascending, deduped) to every `-`-delimited token posting list of `slug`. */
function indexPinSlugTokens(tokenToPinIdxs, slug, i) {
  if (!slug) return;
  const toks = slug.split('-');
  for (let t = 0; t < toks.length; t++) {
    const tok = toks[t];
    if (!tok) continue;
    let list = tokenToPinIdxs.get(tok);
    if (list === undefined) { list = []; tokenToPinIdxs.set(tok, list); }
    if (list[list.length - 1] !== i) list.push(i);
  }
}

function buildSingleTagRecord(
  pins, rawS, slug, lbl, tombCnt, sSum, sN, vSum, vN,
  pinDomId, pinKwLists, domScratch, kwScratch, sp, includeKwCount
) {
  const pLen = pins.length;
  let domCount = 0;
  let kwCount = 0;
  const pinIdxs = new Array(pLen);
  if (includeKwCount) {
    for (let k = 0; k < pLen; k++) {
      const pi = pins[k];
      pinIdxs[k] = pi + 1;
      const dId = pinDomId[pi];
      if (dId > 0 && domScratch[dId] !== sp) { domScratch[dId] = sp; domCount += 1; }
      const kws = pinKwLists[pi];
      for (let m = 0; m < kws.length; m++) {
        const ki = kws[m];
        if (kwScratch[ki] !== sp) { kwScratch[ki] = sp; kwCount += 1; }
      }
    }
  } else {
    for (let k = 0; k < pLen; k++) {
      const pi = pins[k];
      pinIdxs[k] = pi + 1;
      const dId = pinDomId[pi];
      if (dId > 0 && domScratch[dId] !== sp) { domScratch[dId] = sp; domCount += 1; }
    }
  }
  return {
    slug, label: lbl, sample_tag: rawS, pin_idxs: pinIdxs,
    pin_count: pLen, tombstoned_count: tombCnt,
    total_saves: Math.round(sSum), avg_saves: sN > 0 ? Math.round(sSum / sN) : null,
    velocity_sum: vN > 0 ? round1(vSum) : null, velocity_avg: vN > 0 ? round1(vSum / vN) : null,
    domain_count: domCount, kw_count: kwCount
  };
}

function extractScopedPinIndex(rows, includeKwCount) {
  const N = rows.length;
  const pinSaves = new Float64Array(N);
  const pinHasSaves = new Uint8Array(N);
  const pinVel = new Float64Array(N);
  const pinHasVel = new Uint8Array(N);
  const pinTomb = new Uint8Array(N);
  const pinDomId = new Int32Array(N);
  const pinKwLists = includeKwCount ? new Array(N) : [];
  const pinMetricsByKey = new Map();
  const pinProjections = new Array(N);
  const pinRecords = new Array(N);
  const tokenToPinIdxs = new Map();
  const zeroAnnotationPinIdxs = [];
  const domainIdMap = new Map();
  const rawDomMemo = new Map();
  let nextDomId = 1;
  const kwIdMap = new Map();
  let nextKwId = 1;
  let maxPinVel = 0;
  const rawToTagId = new Map();
  const slugToTagId = new Map();
  const tagSlugs = [];
  const tagRawSample = [];
  const tagPins = [];
  let cap = 128;
  let tagStampArr = new Int32Array(cap);
  let tagTombCnt = new Int32Array(cap);
  let tagSavesSum = new Float64Array(cap);
  let tagSavesN = new Int32Array(cap);
  let tagVelSum = new Float64Array(cap);
  let tagVelN = new Int32Array(cap);
  let stamp = 0;

  for (let i = 0; i < N; i++) {
    const r = rows[i];
    const pid = typeof r?.pin_id === 'string' ? trimFast(r.pin_id) : String(r?.pin_id || '').trim();
    const isTomb = Boolean(r?.is_tombstoned || r?.is_deleted);
    const saves = toNullableNumber(r?.save_count);
    const rawVel = isTomb ? null : toNullableNumber(r?.daily_save_velocity ?? r?.ws_vel);
    const vel = (rawVel !== null && rawVel >= 0) ? rawVel : null;
    const rawDom = r?.domain || r?.clean_domain || '';
    let dId = 0;
    if (rawDom) {
      dId = rawDomMemo.get(rawDom);
      if (dId === undefined) {
        const dom = sanitizeFallbackDomain(rawDom);
        if (dom) {
          dId = domainIdMap.get(dom) || 0;
          if (!dId) { dId = nextDomId++; domainIdMap.set(dom, dId); }
        } else {
          dId = 0;
        }
        rawDomMemo.set(rawDom, dId);
      }
    }
    if (includeKwCount) {
      const kwList = [];
      const srcKw = r?.kw_ids;
      if (Array.isArray(srcKw)) {
        for (let m = 0; m < srcKw.length; m++) {
          const kv = Number(srcKw[m]);
          if (!Number.isInteger(kv) || kv <= 0) continue;
          let kid = kwIdMap.get(kv) || 0;
          if (!kid) { kid = nextKwId++; kwIdMap.set(kv, kid); }
          kwList.push(kid);
        }
      }
      pinKwLists[i] = kwList;
    }

    const hasSaves = saves !== null;
    const hasVel = vel !== null;
    if (hasSaves) { pinSaves[i] = saves; pinHasSaves[i] = 1; }
    if (hasVel) { pinVel[i] = vel; pinHasVel[i] = 1; if (vel > maxPinVel) maxPinVel = vel; }
    if (isTomb) pinTomb[i] = 1;
    pinDomId[i] = dId;

    const pinIdx = i + 1;
    pinMetricsByKey.set(pinIdx, { saves, vel });

    stamp = (stamp + 1) | 0;
    const rawAnns = Array.isArray(r?.visual_annotations) ? r.visual_annotations : null;
    const uSlugs = [];
    if (rawAnns !== null) {
      const aLen = rawAnns.length;
      for (let aIdx = 0; aIdx < aLen && uSlugs.length < MAX_TAGS_PER_PIN; aIdx++) {
        const item = rawAnns[aIdx];
        let rawStr;
        if (typeof item === 'string') {
          rawStr = item;
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          rawStr = typeof item.name === 'string' ? item.name : (typeof item.label === 'string' ? item.label : (typeof item.term === 'string' ? item.term : ''));
        } else {
          continue;
        }
        if (!rawStr) continue;
        let tid = rawToTagId.get(rawStr);
        if (tid === undefined) {
          const trimmed = trimFast(rawStr);
          if (!trimmed) { rawToTagId.set(rawStr, -1); continue; }
          tid = rawToTagId.get(trimmed);
          if (tid === undefined) {
            const sl = slugifyInterestTerm(trimmed);
            if (!sl || sl.length < 2) {
              rawToTagId.set(trimmed, -1);
              if (trimmed !== rawStr) rawToTagId.set(rawStr, -1);
              continue;
            }
            tid = slugToTagId.get(sl);
            if (tid === undefined) {
              tid = tagSlugs.length;
              slugToTagId.set(sl, tid);
              tagSlugs.push(sl);
              tagRawSample.push(trimmed);
              tagPins.push([]);
              if (tid >= cap) {
                const nextCap = cap * 2;
                const g1 = new Int32Array(nextCap); g1.set(tagStampArr); tagStampArr = g1;
                const g2 = new Int32Array(nextCap); g2.set(tagTombCnt); tagTombCnt = g2;
                const g3 = new Float64Array(nextCap); g3.set(tagSavesSum); tagSavesSum = g3;
                const g4 = new Int32Array(nextCap); g4.set(tagSavesN); tagSavesN = g4;
                const g5 = new Float64Array(nextCap); g5.set(tagVelSum); tagVelSum = g5;
                const g6 = new Int32Array(nextCap); g6.set(tagVelN); tagVelN = g6;
                cap = nextCap;
              }
            } else if (trimmed.length < tagRawSample[tid].length) {
              tagRawSample[tid] = trimmed;
            }
            rawToTagId.set(trimmed, tid);
          }
          if (trimmed !== rawStr) rawToTagId.set(rawStr, tid);
        }
        if (tid < 0 || tagStampArr[tid] === stamp) continue;
        tagStampArr[tid] = stamp;
        tagPins[tid].push(i);
        if (isTomb) tagTombCnt[tid] += 1;
        if (hasSaves) { tagSavesSum[tid] += saves; tagSavesN[tid] += 1; }
        if (hasVel) { tagVelSum[tid] += vel; tagVelN[tid] += 1; }
        uSlugs.push(tagSlugs[tid]);
      }
    }

    if (uSlugs.length === 0 && !isTomb && pid) zeroAnnotationPinIdxs.push(i);
    const rawTitle = r?.title != null ? String(r.title) : '';
    const titleSlug = rawTitle ? slugifyInterestTerm(rawTitle) : '';
    indexPinSlugTokens(tokenToPinIdxs, titleSlug, i);
    for (let u = 0; u < uSlugs.length; u++) indexPinSlugTokens(tokenToPinIdxs, uSlugs[u], i);
    pinProjections[i] = {
      pin_idx: pinIdx, title_slug: titleSlug, tag_slugs: uSlugs, saves, vel, is_tombstoned: isTomb,
      _paddedTitle: titleSlug ? '-' + titleSlug + '-' : '', _paddedTags: uSlugs.map((s) => '-' + s + '-')
    };
    const imgSig = r?.image_signature != null ? String(r.image_signature).trim().toLowerCase() : '';
    pinRecords[i] = { ...r, pin_id: pid, image_signature: imgSig || null, is_tombstoned: isTomb, daily_save_velocity: vel, save_count: saves, _slugs: uSlugs, _titleSlug: titleSlug };
  }

  return {
    N, T: tagSlugs.length, tagSlugs, tagRawSample, tagPins, tagTombCnt, tagSavesSum, tagSavesN, tagVelSum, tagVelN,
    pinSaves, pinHasSaves, pinVel, pinHasVel, pinTomb, pinDomId, pinKwLists, nextDomId, nextKwId, maxPinVel,
    pinMetricsByKey, pinProjections, pinRecords, tokenToPinIdxs, zeroAnnotationPinIdxs, includeKwCount
  };
}

function buildSingleTagsAndL1(ex) {
  const { T, tagSlugs, tagRawSample, tagPins, tagTombCnt, tagSavesSum, tagSavesN, tagVelSum, tagVelN, pinDomId, pinKwLists, nextDomId, nextKwId, includeKwCount } = ex;
  const tagLabels = new Array(T);
  const slugToPinIdxs = new Map();
  const domScratch = new Uint32Array(nextDomId + 1);
  const kwScratch = new Uint32Array(nextKwId + 1);
  let aggStamp = 1;
  const singleTags = new Array(T);
  const l1Orig = [];
  const tagVelRank = new Float64Array(T);

  for (let tid = 0; tid < T; tid++) {
    const rawS = tagRawSample[tid];
    const lbl = formatTagTitleCase((rawS.includes('&') ? decodeHtmlEntities(rawS).trim() : rawS) || rawS);
    tagLabels[tid] = lbl;
    const pins = tagPins[tid];
    slugToPinIdxs.set(tagSlugs[tid], pins);
    if (pins.length >= MIN_APRIORI_SUPPORT) l1Orig.push(tid);
    const vN = tagVelN[tid];
    const vSum = tagVelSum[tid];
    tagVelRank[tid] = vN > 0 ? vSum : -1;
    aggStamp = (aggStamp + 1) | 0;
    if (aggStamp >= 0x3fffffff) { domScratch.fill(0); kwScratch.fill(0); aggStamp = 1; }
    singleTags[tid] = buildSingleTagRecord(
      pins, rawS, tagSlugs[tid], lbl, tagTombCnt[tid],
      tagSavesSum[tid], tagSavesN[tid], vSum, vN,
      pinDomId, pinKwLists, domScratch, kwScratch, aggStamp, includeKwCount
    );
  }
  return { tagLabels, slugToPinIdxs, domScratch, kwScratch, aggStamp, singleTags, l1Orig, tagVelRank };
}

export function indexAndMineScopedPins(pinRows, { totalScopedPins = 0, includeKwCount = false } = {}) {
  const rows = Array.isArray(pinRows) ? pinRows : [];
  const effN = Math.max(rows.length, Number(totalScopedPins || 0));
  const ex = extractScopedPinIndex(rows, includeKwCount);
  const s2 = buildSingleTagsAndL1(ex);
  let rawPairs = [];
  let rawTriplets = [];
  if (s2.l1Orig.length >= 2) {
    const csr = buildSortedL1Csr(ex.N, ex.tagPins, ex.tagSlugs, s2.l1Orig, s2.tagVelRank);
    const pairHeap = mineTopL2Pairs(csr, ex.tagPins, ex.tagSlugs, s2.l1Orig, ex.pinVel, ex.pinHasVel, effN);
    const res = materializePairsAndMineTriplets(ex, s2, csr, pairHeap, effN);
    rawPairs = res.rawPairs;
    rawTriplets = res.rawTriplets;
  }
  return {
    singleTags: s2.singleTags,
    rawPairs,
    rawTriplets,
    pinMetricsByKey: ex.pinMetricsByKey,
    pinProjections: ex.pinProjections,
    pinRecords: ex.pinRecords,
    slugToPinIdxs: s2.slugToPinIdxs,
    tokenToPinIdxs: ex.tokenToPinIdxs,
    zeroAnnotationPinIdxs: ex.zeroAnnotationPinIdxs
  };
}
