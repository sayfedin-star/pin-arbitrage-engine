/**
 * Pin Details Client App — Non-Reactive Single-Pin Category Bubbles Mixin (< 270 LOC)
 * WeakMap-backed prefix tree (`0-15ms` drill-down, zero Alpine deep-proxying, honest volumes).
 * Strictly exposes Category Name, Tag Recurrence Count, and Search Volume (zero saves/velocity).
 */

export function getPinDetailsClientTaxonomyMembers() {
  return `        PIN_TAX_STANDALONE_KEY: '__standalone__',
        PIN_TAX_NEEDS_SYNC_KEY: '__needs_sync__',
        pinTaxTreeFilter: '', pinTaxBreadcrumbs: [], pinTaxBubbles: [],
        pinTaxVisibleTags: [], pinTaxHasHierarchy: false, pinTaxFilterVersion: 0, _pinTaxInstKey: () => 0,

        _pinTaxGetStore: (() => {
          const wm = new WeakMap(); const fallback = {};
          return function () {
            const k = (this && typeof this._pinTaxInstKey === 'function')
              ? this._pinTaxInstKey
              : ((this && (typeof this === 'object' || typeof this === 'function')) ? this : fallback);
            let st = wm.get(k);
            if (!st) {
              st = { pinId: '', roots: [], nodeMap: new Map(), standalone: null, unmappedTerms: new Set(), unmappedSlugs: new Set(), pendingTerms: new Set(), pendingSlugs: new Set(), liveTags: [], activeTermKeys: null, activeTermSlugs: null };
              wm.set(k, st);
            }
            return st;
          };
        })(),

        _pinTaxSlug(term) {
          const raw = this.decodeText(term || '').trim();
          if (!raw) return '';
          if (typeof window !== 'undefined' && window.PAE?.slugifyInterestTerm) return window.PAE.slugifyInterestTerm(raw);
          return raw.toLowerCase().replace(/['\\u2019\\u2018\\u201B\\u02BC\`\\u00B4]+/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        },

        _pinTaxSplitSegs(raw) {
          if (Array.isArray(raw)) {
            return raw.map((seg) => this.decodeText(typeof seg === 'string' ? seg : (seg?.name || seg?.label || seg?.title || '')).trim()).filter(Boolean);
          }
          const clean = this.decodeText(raw || '').trim();
          return clean ? clean.split(/\\s*>\\s*/).map((s) => s.trim()).filter(Boolean) : [];
        },

        _pinTaxParseVol(v) {
          if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
          const n = Number(v);
          return (Number.isFinite(n) && n >= 0) ? Math.round(n) : null;
        },

        pinTaxResolveStatus(vol, status, hasMapping = false) {
          const st = String(status || '').trim().toLowerCase();
          if (st === 'mapped' || hasMapping === true || this._pinTaxParseVol(vol) !== null) return 'mapped';
          return (st === 'unmapped' || st === 'not_found') ? 'unmapped' : 'pending';
        },

        formatPinTaxTagCount(count) {
          const n = Math.max(0, Math.round(Number(count || 0)));
          return n === 1 ? '1 tag' : (this.formatNumber(n) + ' tags');
        },

        _pinTaxNeedsSyncLabel(pendingCnt, unmappedCnt) {
          if (pendingCnt <= 0 && unmappedCnt > 0) return 'Unmapped';
          if (unmappedCnt <= 0 && pendingCnt > 0) return 'Pending';
          return 'Pending / Unmapped';
        },

        _pinTaxExtractNormalizedRows(dossier, liveTags) {
          const seo = dossier?.seo || {};
          const rawCatRows = Array.isArray(seo.pin_category_rows) ? seo.pin_category_rows : [];
          if (rawCatRows.length > 0) {
            return rawCatRows.filter((r) => r && typeof r === 'object').map((r) => {
              const breadcrumbs = this._pinTaxSplitSegs(r.breadcrumbs || r.category_tree || r.seo_breadcrumbs);
              const vol = this._pinTaxParseVol(r.search_volume ?? r.internal_search_count);
              const hasMap = Boolean(breadcrumbs.length > 0 || r.idea_url || r.interest_id || r.mapped === true);
              return { term: this.decodeText(r.term || r.label || r.annotation || '').trim(), recurrence_count: Math.max(1, Math.round(Number(r.recurrence_count || 1))), taxonomy_status: this.pinTaxResolveStatus(vol, r.taxonomy_status, hasMap), search_volume: vol, breadcrumbs };
            });
          }
          const cacheRows = Array.isArray(seo.taxonomy_cache_rows) ? seo.taxonomy_cache_rows : [];
          if (cacheRows.length > 0) {
            const slugMap = new Map();
            for (const lt of liveTags) if (lt._slug && !slugMap.has(lt._slug)) slugMap.set(lt._slug, lt.name);
            return cacheRows.filter((e) => e && typeof e === 'object').map((entry) => {
              const p = (entry.payload && typeof entry.payload === 'object' && !Array.isArray(entry.payload)) ? entry.payload : entry;
              const fKey = this._pinTaxSlug(entry.filter_key || p.url_name || p.key || p.annotation || '');
              const term = slugMap.get(fKey) || this.decodeText(p.annotation || p.key || entry.filter_key || '').trim();
              const crumbs = this._pinTaxSplitSegs(p.seo_breadcrumb_links || p.seo_breadcrumbs || p.category_tree || p.breadcrumbs);
              const isUnmapped = p.mapped === false || entry.mapped === false;
              const rawVol = p.search_volume ?? p.internal_search_count ?? entry.search_volume ?? entry.internal_search_count;
              const vol = (!isUnmapped && (p.has_explicit_volume !== false || Number(rawVol) > 0)) ? this._pinTaxParseVol(rawVol) : null;
              const hasMap = !isUnmapped && Boolean(crumbs.length > 0 || p.id || p.interest_id || p.url_name || p.mapped === true);
              return { term, recurrence_count: 1, taxonomy_status: isUnmapped ? 'unmapped' : this.pinTaxResolveStatus(vol, p.taxonomy_status, hasMap), search_volume: vol, breadcrumbs: isUnmapped ? [] : crumbs };
            });
          }
          const domTrees = Array.isArray(seo.dominant_category_trees) ? seo.dominant_category_trees : [];
          if (domTrees.length > 0) {
            const out = [];
            for (const tr of domTrees) {
              const crumbs = this._pinTaxSplitSegs(tr?.path || tr?.path_text);
              if (!crumbs.length) continue;
              const vol = Number(tr?.max_search_volume || 0) > 0 ? this._pinTaxParseVol(tr.max_search_volume) : null;
              const matched = Array.isArray(tr?.matched_annotations) ? tr.matched_annotations.filter(Boolean) : [];
              if (matched.length > 0) {
                for (const ann of matched) out.push({ term: this.decodeText(ann).trim(), recurrence_count: 1, taxonomy_status: 'mapped', search_volume: vol, breadcrumbs: crumbs });
              } else {
                out.push({ term: '', recurrence_count: Math.max(1, Number(tr?.hit_count || 1)), taxonomy_status: 'mapped', search_volume: vol, breadcrumbs: crumbs });
              }
            }
            return out;
          }
          const fbCrumbs = this._pinTaxSplitSegs(seo.category_breadcrumbs);
          return fbCrumbs.length > 0 ? [{ term: '', recurrence_count: 1, taxonomy_status: 'mapped', search_volume: null, breadcrumbs: fbCrumbs }] : [];
        },

        rebuildPinTaxonomyStore(dossier) {
          const st = this._pinTaxGetStore();
          const prevPinId = st.pinId; const nextPinId = String(dossier?.pin_id || this.pinId || '');
          const liveTags = this.activeLiveTags().map((t) => {
            const name = this.decodeText(t?.name || '').trim();
            return { name, is_live: t?.is_live !== false, _key: name.toLowerCase(), _slug: this._pinTaxSlug(name) };
          }).filter((t) => t.name);
          const rows = this._pinTaxExtractNormalizedRows(dossier, liveTags);
          const multiRoots = new Set(rows.filter((r) => r.taxonomy_status === 'mapped' && r.breadcrumbs.length >= 2).map((r) => r.breadcrumbs[0].toLowerCase()));
          const makeBucket = (path, name, depth) => ({ path, name, depth, termKeys: new Set(), termSlugs: new Set(), recurrenceSum: 0, maxVol: null, childMap: new Map() });
          const addHit = (b, tKey, tSlug, recCount, vol) => {
            if (tKey) { if (!b.termKeys.has(tKey)) { b.termKeys.add(tKey); b.recurrenceSum += recCount; } if (tSlug) b.termSlugs.add(tSlug); }
            else { b.recurrenceSum += recCount; }
            if (vol !== null) b.maxVol = b.maxVol === null ? vol : Math.max(b.maxVol, vol);
          };
          const nodeMap = new Map(); const rootKeys = new Set();
          const stBucket = makeBucket(this.PIN_TAX_STANDALONE_KEY, 'Standalone', 0);
          const unmappedTerms = new Set(); const unmappedSlugs = new Set();
          const pendingTerms = new Set(); const pendingSlugs = new Set();
          for (const r of rows) {
            const tKey = r.term ? r.term.toLowerCase() : ''; const tSlug = r.term ? this._pinTaxSlug(r.term) : '';
            if (r.taxonomy_status === 'unmapped') { if (tKey) unmappedTerms.add(tKey); if (tSlug) unmappedSlugs.add(tSlug); continue; }
            if (r.taxonomy_status === 'pending') { if (tKey) pendingTerms.add(tKey); if (tSlug) pendingSlugs.add(tSlug); continue; }
            let segs = r.breadcrumbs.slice();
            if (segs.length >= 2 && tSlug && this._pinTaxSlug(segs[segs.length - 1]) === tSlug) segs.pop();
            if (segs.length === 1 && tSlug && this._pinTaxSlug(segs[0]) === tSlug && !multiRoots.has(segs[0].toLowerCase())) segs = [];
            if (segs.length === 0) { addHit(stBucket, tKey, tSlug, r.recurrence_count, r.search_volume); continue; }
            let parent = null;
            for (let i = 0; i < segs.length; i++) {
              const pStr = segs.slice(0, i + 1).join(' > ');
              const key = segs.slice(0, i + 1).map((s) => s.toLowerCase()).join(' > ');
              let node = nodeMap.get(key);
              if (!node) { node = makeBucket(pStr, segs[i], i); nodeMap.set(key, node); }
              addHit(node, tKey, tSlug, r.recurrence_count, r.search_volume);
              if (i === 0) rootKeys.add(key); else if (parent) parent.childMap.set(key, node);
              parent = node;
            }
          }
          const cmp = (a, b) => (b.tag_count - a.tag_count) || ((b.max_search_volume ?? -1) - (a.max_search_volume ?? -1)) || a.name.localeCompare(b.name);
          const finalMap = new Map();
          const finalize = (raw) => {
            const children = Array.from(raw.childMap.values()).map((c) => finalize(c)).sort(cmp);
            const built = { path: raw.path, name: raw.name, depth: raw.depth, tag_count: Math.max(raw.termKeys.size, raw.recurrenceSum), max_search_volume: raw.maxVol, taxonomy_status: 'mapped', child_count: children.length, children, termKeys: raw.termKeys, termSlugs: raw.termSlugs };
            finalMap.set(raw.path.toLowerCase(), built);
            return built;
          };
          const roots = Array.from(rootKeys).map((rk) => finalize(nodeMap.get(rk))).sort(cmp);
          const standalone = stBucket.recurrenceSum > 0 ? { path: this.PIN_TAX_STANDALONE_KEY, name: 'Standalone', depth: 0, tag_count: Math.max(stBucket.termKeys.size, stBucket.recurrenceSum), max_search_volume: stBucket.maxVol, taxonomy_status: 'mapped', child_count: 0, children: [], termKeys: stBucket.termKeys, termSlugs: stBucket.termSlugs } : null;
          Object.assign(st, { pinId: nextPinId, roots, nodeMap: finalMap, standalone, unmappedTerms, unmappedSlugs, pendingTerms, pendingSlugs, liveTags });
          this.pinTaxHasHierarchy = Boolean(roots.length > 0 || standalone || unmappedTerms.size > 0 || pendingTerms.size > 0);
          if (prevPinId !== nextPinId || (this.pinTaxTreeFilter && !this._pinTaxHasBranch(st, this.pinTaxTreeFilter))) this.pinTaxTreeFilter = '';
          this._pinTaxRecomputeView();
        },

        _pinTaxHasBranch(st, path) {
          if (!path) return true;
          if (path === this.PIN_TAX_STANDALONE_KEY) return Boolean(st.standalone);
          if (path === this.PIN_TAX_NEEDS_SYNC_KEY) return (st.unmappedTerms.size + st.pendingTerms.size) > 0;
          return st.nodeMap.has(String(path).toLowerCase());
        },

        _pinTaxToBubble(node, isStandalone = false) {
          return { path: node.path, name: node.name, depth: node.depth, tag_count: node.tag_count, max_search_volume: node.max_search_volume, taxonomy_status: 'mapped', child_count: node.child_count || 0, is_standalone: isStandalone, is_needs_sync: false };
        },

        _pinTaxRecomputeView() {
          const st = this._pinTaxGetStore(); const tf = String(this.pinTaxTreeFilter || '').trim();
          const needsSyncCnt = st.pendingTerms.size + st.unmappedTerms.size;
          const needsSyncLbl = this._pinTaxNeedsSyncLabel(st.pendingTerms.size, st.unmappedTerms.size);
          if (!tf) {
            this.pinTaxBreadcrumbs = [];
            const caps = st.roots.map((r) => this._pinTaxToBubble(r, false));
            if (st.standalone) caps.push(this._pinTaxToBubble(st.standalone, true));
            if (needsSyncCnt > 0) caps.push({ path: this.PIN_TAX_NEEDS_SYNC_KEY, name: needsSyncLbl, depth: 0, tag_count: needsSyncCnt, max_search_volume: null, taxonomy_status: st.pendingTerms.size > 0 ? 'pending' : 'unmapped', status_label: needsSyncLbl, child_count: 0, is_standalone: false, is_needs_sync: true });
            this.pinTaxBubbles = caps; st.activeTermKeys = null; st.activeTermSlugs = null; this.pinTaxVisibleTags = st.liveTags;
          } else if (tf === this.PIN_TAX_STANDALONE_KEY && st.standalone) {
            this.pinTaxBreadcrumbs = [{ name: 'Standalone', path: this.PIN_TAX_STANDALONE_KEY, isCurrent: true }];
            this.pinTaxBubbles = [];
            st.activeTermKeys = st.standalone.termKeys; st.activeTermSlugs = st.standalone.termSlugs;
            this.pinTaxVisibleTags = st.standalone.termKeys.size > 0 ? st.liveTags.filter((t) => st.standalone.termKeys.has(t._key) || st.standalone.termSlugs.has(t._slug)) : st.liveTags;
          } else if (tf === this.PIN_TAX_NEEDS_SYNC_KEY && needsSyncCnt > 0) {
            this.pinTaxBreadcrumbs = [{ name: needsSyncLbl, path: this.PIN_TAX_NEEDS_SYNC_KEY, isCurrent: true }];
            this.pinTaxBubbles = [];
            st.activeTermKeys = new Set([...st.unmappedTerms, ...st.pendingTerms]);
            st.activeTermSlugs = new Set([...st.unmappedSlugs, ...st.pendingSlugs]);
            this.pinTaxVisibleTags = st.liveTags.filter((t) => st.activeTermKeys.has(t._key) || st.activeTermSlugs.has(t._slug));
          } else {
            const node = st.nodeMap.get(tf.toLowerCase()) || null;
            const segs = this._pinTaxSplitSegs(node ? node.path : tf);
            this.pinTaxBreadcrumbs = segs.map((name, idx) => ({ name, path: segs.slice(0, idx + 1).join(' > '), isCurrent: idx === segs.length - 1 }));
            this.pinTaxBubbles = node ? node.children.map((c) => this._pinTaxToBubble(c, false)) : [];
            st.activeTermKeys = node ? node.termKeys : null; st.activeTermSlugs = node ? node.termSlugs : null;
            this.pinTaxVisibleTags = (node && node.termKeys.size > 0) ? st.liveTags.filter((t) => node.termKeys.has(t._key) || node.termSlugs.has(t._slug)) : st.liveTags;
          }
          this.pinTaxFilterVersion += 1;
        },

        visibleLiveTags() {
          void this.pinTaxFilterVersion;
          return this.pinTaxTreeFilter ? this.pinTaxVisibleTags : (this.pinTaxVisibleTags.length > 0 ? this.pinTaxVisibleTags : this.activeLiveTags());
        },

        pinTaxClickBubble(cap) { if (!cap || !cap.path) return; this.pinTaxTreeFilter = (this.pinTaxTreeFilter === cap.path) ? '' : cap.path; this._pinTaxRecomputeView(); },
        pinTaxJumpToBreadcrumb(path) { this.pinTaxTreeFilter = String(path || '').trim(); this._pinTaxRecomputeView(); },
        pinTaxResetFilter() { if (!this.pinTaxTreeFilter) return; this.pinTaxTreeFilter = ''; this._pinTaxRecomputeView(); },

        filteredAnnotationsIntelRows() {
          void this.pinTaxFilterVersion;
          const rows = this.annotationsIntelRows(); const tf = String(this.pinTaxTreeFilter || '').trim();
          if (!tf) return rows;
          const st = this._pinTaxGetStore(); const tfLow = tf.toLowerCase();
          return rows.filter((row) => {
            if (!row || typeof row !== 'object') return false;
            const label = this.decodeText(row.annotation || row.term || '').trim();
            if (st.activeTermKeys?.size > 0 && (st.activeTermKeys.has(label.toLowerCase()) || st.activeTermSlugs?.has(this._pinTaxSlug(label)))) return true;
            if (tf === this.PIN_TAX_STANDALONE_KEY) return Boolean(row.is_standalone);
            if (tf === this.PIN_TAX_NEEDS_SYNC_KEY) return !Boolean(row.category_tree_text || (Array.isArray(row.category_tree) && row.category_tree.length)) && !row.is_standalone && this._pinTaxParseVol(row.search_volume) === null;
            const segs = this._pinTaxSplitSegs(row.category_tree_text || row.category_tree);
            if (!segs.length) return false;
            const pathLow = segs.map((s) => s.toLowerCase()).join(' > ');
            return pathLow === tfLow || pathLow.startsWith(tfLow + ' > ');
          });
        },

        pinTaxFilteredIntelVolume() {
          if (!this.pinTaxTreeFilter && this.dossier?.seo?.total_search_volume !== undefined) {
            return Number(this.dossier.seo.total_search_volume || 0);
          }
          return this.filteredAnnotationsIntelRows().reduce((acc, r) => acc + (this._pinTaxParseVol(r?.search_volume) ?? 0), 0);
        },

        _pinTaxMatchesCombo(item, st) {
          if (!item || typeof item !== 'object') return false;
          const keys = st?.activeTermKeys;
          const slugs = st?.activeTermSlugs;
          const hasKeys = Boolean(keys && keys.size > 0);
          const hasSlugs = Boolean(slugs && slugs.size > 0);
          if (!hasKeys && !hasSlugs) return true;
          const rawSlugs = Array.isArray(item.slugs) ? item.slugs : [];
          for (const s of rawSlugs) {
            const clean = String(s || '').trim().toLowerCase();
            if (!clean || !hasSlugs) continue;
            if (slugs.has(clean)) return true;
            const norm = this._pinTaxSlug(s);
            if (norm && slugs.has(norm)) return true;
          }
          const rawTags = Array.isArray(item.tags) ? item.tags : [];
          for (const t of rawTags) {
            const dec = this.decodeText(t || '').trim();
            if (!dec) continue;
            if (hasKeys && keys.has(dec.toLowerCase())) return true;
            if (hasSlugs && slugs.has(this._pinTaxSlug(dec))) return true;
          }
          return false;
        },

        totalWinningTagCombosCount() {
          return (this.dossier?.seo?.winning_tag_pairs || []).length + (this.dossier?.seo?.winning_tag_triplets || []).length;
        },

        filteredWinningTagPairs() {
          void this.pinTaxFilterVersion;
          const list = Array.isArray(this.dossier?.seo?.winning_tag_pairs) ? this.dossier.seo.winning_tag_pairs : [];
          if (!String(this.pinTaxTreeFilter || '').trim()) return list;
          const st = this._pinTaxGetStore();
          return list.filter((item) => this._pinTaxMatchesCombo(item, st));
        },

        filteredWinningTagTriplets() {
          void this.pinTaxFilterVersion;
          const list = Array.isArray(this.dossier?.seo?.winning_tag_triplets) ? this.dossier.seo.winning_tag_triplets : [];
          if (!String(this.pinTaxTreeFilter || '').trim()) return list;
          const st = this._pinTaxGetStore();
          return list.filter((item) => this._pinTaxMatchesCombo(item, st));
        },

        isWinningCombosFiltered() {
          void this.pinTaxFilterVersion;
          if (!String(this.pinTaxTreeFilter || '').trim()) return false;
          const fil = this.filteredWinningTagPairs().length + this.filteredWinningTagTriplets().length;
          return fil < this.totalWinningTagCombosCount();
        },

        formatWinningCombosSummary() {
          void this.pinTaxFilterVersion;
          const totP = (this.dossier?.seo?.winning_tag_pairs || []).length;
          const totT = (this.dossier?.seo?.winning_tag_triplets || []).length;
          const tot = totP + totT;
          const filP = this.filteredWinningTagPairs().length;
          const filT = this.filteredWinningTagTriplets().length;
          const fil = filP + filT;
          if (this.pinTaxTreeFilter && fil < tot) {
            const sub = [];
            if (filP > 0) sub.push(filP + (filP === 1 ? ' pair' : ' pairs'));
            if (filT > 0) sub.push(filT + (filT === 1 ? ' triplet' : ' triplets'));
            return fil + ' / ' + tot + (sub.length ? (' · ' + sub.join(' · ')) : '');
          }
          const parts = [];
          if (totP > 0) parts.push(totP + (totP === 1 ? ' pair' : ' pairs'));
          if (totT > 0) parts.push(totT + (totT === 1 ? ' triplet' : ' triplets'));
          return parts.join(' · ') || '0 combos';
        }`;
}
