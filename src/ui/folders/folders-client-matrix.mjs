/**
 * Campaign Folders Client Mixin — Visual Annotations & Co-Occurrence Matrix (< 340 LOC)
 */
export function getFoldersClientMatrixMembers() {
  return `
        visualHubTab: 'pairs',
        anchorsTier: 'all',
        selectedMatrixIndex: 0,
        selectedMatrixItem: null,
        matrixSearch: '',
        matrixSort: 'velocity_desc',
        matrixListLimit: 30,
        powerPairs: [],
        powerTriplets: [],
        _matrixDataVersion: 0,
        _lookupSourceRef: null,
        _pinCanonicalSets: null,
        _pinRawTagLowerSets: null,
        _pinSearchBlobs: null,
        _activeMatrixCacheKey: '',
        _activeMatrixCacheItems: null,
        _inspectorMatchCache: null,
        _tableMatchCountCache: null,

        getSortedPinRankings(sp) {
          const list = Array.isArray(sp?.rankings) ? sp.rankings.slice() : [];
          return list.sort((a, b) => ((a.is_displaced ? 1 : 0) - (b.is_displaced ? 1 : 0)) || ((Number(a.rank_position) || 999) - (Number(b.rank_position) || 999)));
        },

        normalizeClientTagLemma(raw) {
          if (!raw) return '';
          const str = typeof raw === 'object' && raw !== null ? String(raw.name || raw.tag || raw.label || raw.term || raw.display_label || '') : String(raw || '');
          const clean = str.trim().toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/  +/g, ' ').trim();
          if (!clean) return '';
          return clean.split(' ').filter(Boolean).map((w) => {
            if (w.length <= 3) return w;
            if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y';
            if (w.endsWith('ches') || w.endsWith('shes') || w.endsWith('xes') || w.endsWith('zes')) return w.slice(0, -2);
            if (w.endsWith('ves') && w.length > 4) return w.slice(0, -3) + 'f';
            if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) return w.slice(0, -1);
            return w;
          }).join(' ');
        },

        _getMatrixPinSource() {
          return (this.crossoverData?.all_pins?.length > 0) ? this.crossoverData.all_pins : (this.crossoverData?.super_pins || []);
        },

        _rebuildMatrixLookupCaches() {
          const source = this._getMatrixPinSource();
          const canonSets = new Map();
          const rawLowerSets = new Map();
          const searchBlobs = new Map();
          for (const pin of source) {
            if (!pin) continue;
            const pid = String(pin.pin_id || '');
            const cSet = new Set();
            if (Array.isArray(pin.canonical_tags) && pin.canonical_tags.length > 0) {
              for (const ct of pin.canonical_tags) { const c = String(ct || '').trim().toLowerCase(); if (c) cSet.add(c); }
            } else {
              for (const va of (pin.visual_annotations || [])) { const l = this.normalizeClientTagLemma(va); if (l) cSet.add(l); }
            }
            const rSet = new Set();
            for (const va of (pin.visual_annotations || [])) {
              const rawStr = (typeof va === 'object' && va !== null) ? String(va.name || va.tag || va.label || va.term || '') : String(va || '');
              const lower = rawStr.trim().toLowerCase();
              if (lower) rSet.add(lower);
            }
            const normTxt = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/  +/g, ' ').trim();
            canonSets.set(pid, cSet);
            rawLowerSets.set(pid, rSet);
            searchBlobs.set(pid, ' ' + Array.from(cSet).join('  ') + '  ' + normTxt(pin.title) + '  ' + normTxt(pin.seo_title) + ' ');
          }
          this._lookupSourceRef = source;
          this._pinCanonicalSets = canonSets;
          this._pinRawTagLowerSets = rawLowerSets;
          this._pinSearchBlobs = searchBlobs;
          this._inspectorMatchCache = new Map();
          this._tableMatchCountCache = new Map();
        },

        _ensureMatrixLookupCaches() {
          if (!this._pinCanonicalSets || this._lookupSourceRef !== this._getMatrixPinSource()) this._rebuildMatrixLookupCaches();
        },

        switchMatrixTab(tab) {
          this.visualHubTab = tab;
          this.selectedMatrixIndex = 0;
          this.selectedMatrixItem = null;
          this.matrixListLimit = 30;
        },

        getActiveMatrixTitle() {
          const map = { triplets: '3-Tag Triplets', anchors: '1-Tag Visual Bridges', guided: 'Guided Search Capsules', colors: 'Dominant Color Swatches' };
          return map[this.visualHubTab] || '2-Tag Visual Pairs';
        },

        getActiveMatrixItems() {
          const tab = this.visualHubTab;
          const q = (this.matrixSearch || '').toLowerCase().trim();
          const sort = this.matrixSort || 'velocity_desc';
          const cacheKey = tab + '|' + this.anchorsTier + '|' + q + '|' + sort + '|' + (this._matrixDataVersion || 0)
            + '|' + (this.powerPairs?.length || 0) + ':' + (this.powerTriplets?.length || 0)
            + ':' + (this.crossoverData?.tag_bridges?.length || 0) + ':' + (this.crossoverData?.guided_pivots?.length || 0)
            + ':' + (this.crossoverData?.dominant_colors?.length || 0);
          if (this._activeMatrixCacheKey === cacheKey && this._activeMatrixCacheItems) return this._activeMatrixCacheItems;

          let items = [];
          if (tab === 'triplets') {
            items = (this.powerTriplets || []).map((tr, i) => ({ ...tr, _type: 'triplet', _key: 'tr_' + (tr.raw_tags || tr.tags || []).join('|') + '_' + i }));
            if (q) items = items.filter((tr) => (tr.tags || []).some((t) => t.toLowerCase().includes(q)) || (tr.raw_tags || []).some((t) => t.toLowerCase().includes(q)) || (tr.keywords || []).some((k) => k.toLowerCase().includes(q)));
          } else if (tab === 'anchors') {
            items = (this.coreAnchorsList || []).map((a, i) => ({ ...a, _type: 'anchor', _key: 'anc_' + (a.raw_tag || a.tag || i) }));
            if (this.anchorsTier === 'universal') items = items.filter((a) => (a.overlap_percentage || 0) >= 50 || a.is_universal);
            else if (this.anchorsTier === 'whales') items = items.filter((a) => (a.pin_count || a.count || 0) >= 25);
            if (q) items = items.filter((a) => String(a.tag || '').toLowerCase().includes(q) || String(a.raw_tag || '').toLowerCase().includes(q) || (a.keywords || []).some((k) => k.toLowerCase().includes(q)));
          } else if (tab === 'guided') {
            items = (this.crossoverData?.guided_pivots || []).map((gp, i) => ({ ...gp, _type: 'capsule', _key: 'gp_' + (gp.term || i) }));
            if (q) items = items.filter((gp) => String(gp.display_label || gp.term || '').toLowerCase().includes(q));
          } else if (tab === 'colors') {
            items = (this.crossoverData?.dominant_colors || []).map((sw, i) => ({ ...sw, _type: 'color', _key: 'sw_' + (sw.hex || i) }));
            if (q) items = items.filter((sw) => String(sw.hex || '').toLowerCase().includes(q));
          } else {
            items = (this.powerPairs || []).map((p, i) => ({ ...p, _type: 'pair', _key: 'pr_' + (p.raw_tag_a || p.tag_a) + '|' + (p.raw_tag_b || p.tag_b) + '_' + i }));
            if (q) items = items.filter((p) => String(p.tag_a || '').toLowerCase().includes(q) || String(p.tag_b || '').toLowerCase().includes(q) || String(p.raw_tag_a || '').toLowerCase().includes(q) || String(p.raw_tag_b || '').toLowerCase().includes(q) || (p.keywords || []).some((k) => k.toLowerCase().includes(q)));
          }

          const sorted = items.slice().sort((a, b) => {
            const aVel = Number(a.total_velocity ?? a.velocity_gain ?? 0);
            const bVel = Number(b.total_velocity ?? b.velocity_gain ?? 0);
            const aPins = Number(a.joint_count ?? a.pin_count ?? a.count ?? 0);
            const bPins = Number(b.joint_count ?? b.pin_count ?? b.count ?? 0);
            const aKws = Number(a.keywords_count ?? a.keyword_count ?? a.shared_count ?? a.keyword_overlap_count ?? 0);
            const bKws = Number(b.keywords_count ?? b.keyword_count ?? b.shared_count ?? b.keyword_overlap_count ?? 0);
            const aLift = Number(a.lift ?? a.composite_score ?? a.overlap_percentage ?? 0);
            const bLift = Number(b.lift ?? b.composite_score ?? b.overlap_percentage ?? 0);
            if (sort === 'freq_desc') return bPins - aPins || bVel - aVel;
            if (sort === 'keywords_desc') return bKws - aKws || bVel - aVel;
            if (sort === 'lift_desc') return bLift - aLift || bVel - aVel;
            if (sort === 'saves_desc') return Number(b.total_saves || 0) - Number(a.total_saves || 0);
            return bVel - aVel || bPins - aPins;
          });
          this._activeMatrixCacheKey = cacheKey;
          this._activeMatrixCacheItems = sorted;
          return sorted;
        },

        selectMatrixItem(item, idx = 0) { this.selectedMatrixIndex = idx; this.selectedMatrixItem = item; },

        isMatrixItemSelected(item, idx) {
          const cur = this.getSelectedMatrixItem();
          if (!cur || !item) return idx === 0;
          return (cur._key && item._key) ? cur._key === item._key : this.selectedMatrixIndex === idx;
        },

        getSelectedMatrixItem() {
          const list = this.getActiveMatrixItems();
          if (!list.length) return null;
          if (this.selectedMatrixItem) {
            const found = list.find((x) => x._key && x._key === this.selectedMatrixItem._key);
            if (found) return found;
          }
          return list[Math.min(Math.max(0, this.selectedMatrixIndex || 0), list.length - 1)] || list[0];
        },

        getMatrixItemLabel(item) {
          if (!item) return '';
          const tab = item._type || this.visualHubTab;
          if (tab === 'triplets' || tab === 'triplet') return (item.tags || []).map((t) => '#' + t).join(' + ');
          if (tab === 'anchors' || tab === 'anchor') return '#' + (item.tag || item.raw_tag || '');
          if (tab === 'guided' || tab === 'capsule') return 'Capsule: ' + (item.display_label || item.term || '');
          if (tab === 'colors' || tab === 'color') return 'Color: ' + (item.hex || '');
          return '#' + (item.tag_a || '') + ' + #' + (item.tag_b || '');
        },

        isTagHighlightedInSelectedPattern(rawTag) {
          const item = this.getSelectedMatrixItem();
          if (!item || !rawTag) return false;
          const lower = String(rawTag).trim().toLowerCase();
          const lemma = this.normalizeClientTagLemma(rawTag);
          const tab = item._type || this.visualHubTab;
          const hit = (rawKey, disp) => (rawKey && (lower === String(rawKey).toLowerCase() || lemma === String(rawKey).toLowerCase())) || (disp && lemma === this.normalizeClientTagLemma(disp));
          if (tab === 'pairs' || tab === 'all' || tab === 'pair') return hit(item.raw_tag_a, item.tag_a) || hit(item.raw_tag_b, item.tag_b);
          if (tab === 'triplets' || tab === 'triplet') return (item.raw_tags || []).some((t) => hit(t, '')) || (item.tags || []).some((t) => hit('', t));
          if (tab === 'anchors' || tab === 'anchor') return hit(item.raw_tag, item.tag);
          return false;
        },

        pinMatchesMatrixItem(pin, item, tabOverride = null) {
          if (!pin || !item) return false;
          this._ensureMatrixLookupCaches();
          const tab = tabOverride || item._type || this.visualHubTab;
          const pid = String(pin.pin_id || '');
          const canonSet = this._pinCanonicalSets?.get(pid) || new Set(Array.isArray(pin.canonical_tags) && pin.canonical_tags.length > 0
            ? pin.canonical_tags.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean)
            : (pin.visual_annotations || []).map((va) => this.normalizeClientTagLemma(va)).filter(Boolean));
          const rawSet = this._pinRawTagLowerSets?.get(pid) || new Set((pin.visual_annotations || []).map((va) => String(typeof va === 'object' && va !== null ? (va.name || va.tag || va.label || va.term || '') : (va || '')).trim().toLowerCase()).filter(Boolean));

          if (tab === 'pairs' || tab === 'all' || tab === 'pair') {
            const aKey = String(item.raw_tag_a || '').trim().toLowerCase() || this.normalizeClientTagLemma(item.tag_a);
            const bKey = String(item.raw_tag_b || '').trim().toLowerCase() || this.normalizeClientTagLemma(item.tag_b);
            return Boolean(aKey && bKey && canonSet.has(aKey) && canonSet.has(bKey));
          }
          if (tab === 'triplets' || tab === 'triplet') {
            const req = (Array.isArray(item.raw_tags) && item.raw_tags.length > 0)
              ? item.raw_tags.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean)
              : (item.tags || []).map((t) => this.normalizeClientTagLemma(t)).filter(Boolean);
            return req.length > 0 && req.every((r) => canonSet.has(r));
          }
          if (tab === 'anchors' || tab === 'anchor') {
            const rawCand = String(item.raw_tag || item.tag || '').trim().toLowerCase();
            if (!rawCand) return false;
            if (canonSet.has(rawCand) || rawSet.has(rawCand)) return true;
            const normCand = this.normalizeClientTagLemma(rawCand);
            return Boolean(normCand && canonSet.has(normCand));
          }
          if (tab === 'guided' || tab === 'capsule') {
            const cleanTxt = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/  +/g, ' ').trim();
            const blob = this._pinSearchBlobs?.get(pid) || (' ' + Array.from(canonSet).join('  ') + '  ' + cleanTxt(pin.title) + '  ' + cleanTxt(pin.seo_title) + ' ');
            const termNorm = cleanTxt(item.term);
            const dispNorm = cleanTxt(item.display_label);
            return Boolean((termNorm && blob.includes(' ' + termNorm + ' ')) || (dispNorm && dispNorm !== termNorm && blob.includes(' ' + dispNorm + ' ')));
          }
          if (tab === 'colors' || tab === 'color') {
            return String(pin.dominant_color || '').trim().toUpperCase() === String(item.hex || '').trim().toUpperCase();
          }
          return false;
        },

        deduplicateCreativePins(pinsList) {
          if (!Array.isArray(pinsList) || pinsList.length <= 1) return pinsList || [];
          const velOf = (p) => { const r = p?.effective_velocity ?? p?.daily_save_velocity; return (r == null || !Number.isFinite(Number(r))) ? -Infinity : Number(r); };
          const sorted = pinsList.slice().sort((a, b) => (velOf(b) - velOf(a)) || ((b.save_count || 0) - (a.save_count || 0)));
          const seenImg = new Set(), seenTd = new Set(), seenLt = new Set(), out = [];
          for (const p of sorted) {
            if (!p) continue;
            const rawImg = String(p.image_url || '').trim().toLowerCase().split('?')[0];
            const seg = rawImg ? (rawImg.split('/').pop() || '').replace(/\\.[a-z0-9]+$/i, '') : '';
            const imgSig = seg.length >= 8 ? ('img:' + seg) : '';
            const domRaw = String(p.domain || '').toLowerCase().replace(/^www\\./, '').trim();
            const cleanDom = (domRaw && domRaw !== 'uploaded by user' && domRaw !== 'uploaded-by-user' && domRaw !== 'organic') ? domRaw : '';
            const normTitle = String(p.raw_title || p.title || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/  +/g, ' ').trim();
            const hasRealTitle = normTitle.length >= 4 && normTitle !== 'untitled' && normTitle !== 'untitled pin';
            const tdSig = (hasRealTitle && cleanDom) ? ('td:' + normTitle + '|' + cleanDom) : '';
            const ltSig = (hasRealTitle && normTitle.split(' ').length >= 3 && normTitle.length >= 14) ? ('lt:' + normTitle) : '';
            if ((imgSig && seenImg.has(imgSig)) || (tdSig && seenTd.has(tdSig)) || (ltSig && seenLt.has(ltSig))) continue;
            if (imgSig) seenImg.add(imgSig);
            if (tdSig) seenTd.add(tdSig);
            if (ltSig) seenLt.add(ltSig);
            out.push(p);
          }
          return out;
        },

        _getMatrixItemCacheKey(item, tabOverride = null) {
          const tab = tabOverride || item?._type || this.visualHubTab;
          return (item?._key || this.getMatrixItemLabel(item)) + '|' + tab + '|' + (this._matrixDataVersion || 0) + '|' + this._getMatrixPinSource().length;
        },

        getInspectorMatchingPins(item, tabOverride = null) {
          if (!item) return [];
          this._ensureMatrixLookupCaches();
          const key = this._getMatrixItemCacheKey(item, tabOverride);
          if (this._inspectorMatchCache?.has(key)) return this._inspectorMatchCache.get(key);
          const allPins = this._getMatrixPinSource();
          const res = !allPins.length
            ? this.deduplicateCreativePins(item.matching_pins || item.pins || [])
            : this.deduplicateCreativePins(allPins.filter((p) => this.pinMatchesMatrixItem(p, item, tabOverride)));
          if (this._inspectorMatchCache) this._inspectorMatchCache.set(key, res);
          return res;
        },

        getTableMatchingPinsCount(item, tabOverride = null) {
          if (!item) return 0;
          this._ensureMatrixLookupCaches();
          const key = this._getMatrixItemCacheKey(item, tabOverride);
          if (this._tableMatchCountCache?.has(key)) return this._tableMatchCountCache.get(key);
          const allPins = this._getMatrixPinSource();
          let count = 0;
          for (let i = 0; i < allPins.length; i++) { if (this.pinMatchesMatrixItem(allPins[i], item, tabOverride)) count++; }
          if (this._tableMatchCountCache) this._tableMatchCountCache.set(key, count);
          return count;
        },

        getMatchingPinsForMatrixItem(item, tabOverride = null) { return this.getInspectorMatchingPins(item, tabOverride); },

        applyMatrixFilter(item, tabOverride = null) {
          if (!item) return;
          const tab = tabOverride || item._type || this.visualHubTab;
          const badgeMap = { pairs: '2-Tag Pair', pair: '2-Tag Pair', triplets: '3-Tag Triplet', triplet: '3-Tag Triplet', anchors: 'Visual Bridge', anchor: 'Visual Bridge', guided: 'Guided Capsule', capsule: 'Guided Capsule', colors: 'Color Swatch', color: 'Color Swatch' };
          this.activeMatrixFilter = { type: tab, badge: badgeMap[tab] || 'Pattern', label: this.getMatrixItemLabel({ ...item, _type: tab }), item };
          this.currentPage = 1;
          this._pinsCacheKey = '';
          this.scrollToSection('pins-table-section');
        },

        clearMatrixFilter() { this.activeMatrixFilter = null; this.currentPage = 1; this._pinsCacheKey = ''; },

        copyMatrixItemBlueprint(item, tabOverride = null) {
          if (!item) return;
          const label = this.getMatrixItemLabel({ ...item, _type: tabOverride || item._type || this.visualHubTab });
          const text = 'Pattern: ' + label + '\\nPins: ' + (item.joint_count || item.pin_count || item.count || 0) + '\\nVelocity: ' + this.formatVelocityPill(item.total_velocity ?? item.velocity_gain);
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.copyText === 'function') window.PAE.copyText(text, { toast: true, successMessage: 'Copied blueprint: ' + label });
        },

        copyVisualBlueprint(pair) { this.copyMatrixItemBlueprint(pair, 'pair'); },

        copyAnnotation(tag) {
          if (tag && typeof window !== 'undefined' && window.PAE && typeof window.PAE.copyText === 'function') window.PAE.copyText(String(tag), { toast: true, successMessage: 'Copied annotation "' + tag + '"' });
        },

        copyAnnotations() {
          const list = this.filteredTagBridges();
          if (!list.length) return this.showToast('No annotations to copy', 'warning');
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.copyText === 'function') window.PAE.copyText(list.map((tb) => tb.tag).join(', '), { toast: true, successMessage: 'Copied ' + list.length + ' annotations' });
        },

        filteredTagBridges() {
          const list = this.crossoverData?.tag_bridges || [];
          const q = this.searchQuery.toLowerCase().trim();
          return q ? list.filter((tb) => (tb.tag || '').toLowerCase().includes(q) || (tb.keywords || []).some((k) => k.toLowerCase().includes(q))) : list;
        },

        get coreAnchorsList() {
          return (Array.isArray(this.crossoverData?.tag_bridges) ? this.crossoverData.tag_bridges : []).map((tb) => ({
            ...tb,
            tag: tb.tag || tb.raw_tag, raw_tag: tb.raw_tag || tb.tag,
            count: tb.pin_count ?? tb.count ?? 0, pin_count: tb.pin_count ?? tb.count ?? 0,
            keywords_count: tb.keyword_overlap_count ?? tb.keywords_count ?? (tb.keywords ? tb.keywords.length : 0),
            total_velocity: tb.total_velocity ?? tb.velocity_gain ?? 0
          }));
        },

        computePowerPairs() {
          this._matrixDataVersion = (this._matrixDataVersion || 0) + 1;
          this._activeMatrixCacheKey = '';
          this._activeMatrixCacheItems = null;
          this._rebuildMatrixLookupCaches();
          if (Array.isArray(this.crossoverData?.tag_pairs) || Array.isArray(this.crossoverData?.tag_triplets)) {
            this.powerPairs = Array.isArray(this.crossoverData.tag_pairs) ? this.crossoverData.tag_pairs : [];
            this.powerTriplets = Array.isArray(this.crossoverData.tag_triplets) ? this.crossoverData.tag_triplets : [];
            return;
          }
          // Legacy mock payload fallback ONLY (enforces Apriori minSup = 2 for both pairs & triplets)
          const pins = this.deduplicateCreativePins(this._getMatrixPinSource());
          if (!pins || pins.length < 2) { this.powerPairs = []; this.powerTriplets = []; return; }
          const N = pins.length, tagFreq = new Map(), pairMap = new Map(), tripMap = new Map();
          const isRed = (a, b) => (' ' + a + ' ').includes(' ' + b + ' ') || (' ' + b + ' ').includes(' ' + a + ' ');
          const toTitle = (s) => s.split(' ').filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
          const acc = (map, key, vel, saves, kws) => {
            let st = map.get(key);
            if (!st) { st = { count: 0, vel: 0, saves: 0, kws: new Set() }; map.set(key, st); }
            st.count++; st.vel += vel; st.saves += saves; kws.forEach((k) => st.kws.add(k));
          };
          for (const pin of pins) {
            const lemmas = Array.from(this._pinCanonicalSets?.get(String(pin.pin_id || '')) || []).filter((l) => l.length >= 3).slice(0, 12).sort();
            const rawVel = Number(pin.effective_velocity ?? pin.daily_save_velocity ?? 0);
            const vel = Number.isFinite(rawVel) ? Math.max(0, rawVel) : 0;
            const saves = Math.max(0, Number(pin.save_count || 0) || 0);
            const kws = (pin.rankings || []).map((r) => r.keyword).filter(Boolean);
            if (pin.newborn_seed_query) kws.push(pin.newborn_seed_query);
            for (let i = 0; i < lemmas.length; i++) {
              tagFreq.set(lemmas[i], (tagFreq.get(lemmas[i]) || 0) + 1);
              for (let j = i + 1; j < lemmas.length; j++) {
                if (isRed(lemmas[i], lemmas[j])) continue;
                acc(pairMap, lemmas[i] + '|||' + lemmas[j], vel, saves, kws);
                if (j < 8) {
                  for (let k = j + 1; k < Math.min(lemmas.length, 8); k++) {
                    if (!isRed(lemmas[i], lemmas[k]) && !isRed(lemmas[j], lemmas[k])) acc(tripMap, lemmas[i] + '|||' + lemmas[j] + '|||' + lemmas[k], vel, saves, kws);
                  }
                }
              }
            }
          }
          const byScore = (a, b) => b.total_velocity - a.total_velocity || b.joint_count - a.joint_count || b.lift - a.lift;
          this.powerPairs = Array.from(pairMap.entries()).filter(([, st]) => st.count >= 2).map(([key, st]) => {
            const [t1, t2] = key.split('|||');
            const lift = Number((((st.count + 1) * (N + 4)) / (((tagFreq.get(t1) || 1) + 2) * ((tagFreq.get(t2) || 1) + 2))).toFixed(2));
            return { tag_a: toTitle(t1), tag_b: toTitle(t2), raw_tag_a: t1, raw_tag_b: t2, joint_count: st.count, pin_count: st.count, keywords_count: st.kws.size, keywords: Array.from(st.kws), lift, total_velocity: Math.round(st.vel * 10) / 10, total_saves: st.saves };
          }).sort(byScore).slice(0, 100);
          this.powerTriplets = Array.from(tripMap.entries()).filter(([, st]) => st.count >= 2).map(([key, st]) => {
            const rt = key.split('|||');
            const lift = Number((((st.count + 1) * (N + 4) * (N + 4)) / (((tagFreq.get(rt[0]) || 1) + 2) * ((tagFreq.get(rt[1]) || 1) + 2) * ((tagFreq.get(rt[2]) || 1) + 2))).toFixed(2));
            return { tags: rt.map(toTitle), raw_tags: rt, joint_count: st.count, pin_count: st.count, keywords_count: st.kws.size, keywords: Array.from(st.kws), lift, total_velocity: Math.round(st.vel * 10) / 10, total_saves: st.saves };
          }).sort(byScore).slice(0, 60);
        }`;
}
