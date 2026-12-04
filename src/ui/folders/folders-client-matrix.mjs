/**
 * Campaign Folders Client Mixin — Visual Annotations & Co-Occurrence Matrix (< 380 LOC)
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

        getSortedPinRankings(sp) {
          const list = Array.isArray(sp?.rankings) ? sp.rankings.slice() : [];
          return list.sort((a, b) => {
            const aDisp = a.is_displaced ? 1 : 0;
            const bDisp = b.is_displaced ? 1 : 0;
            if (aDisp !== bDisp) return aDisp - bDisp;
            return (Number(a.rank_position) || 999) - (Number(b.rank_position) || 999);
          });
        },

        normalizeClientTagLemma(raw) {
          if (!raw) return '';
          const str = typeof raw === 'object' && raw !== null
            ? String(raw.name || raw.tag || raw.label || raw.term || raw.display_label || '')
            : String(raw || '');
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

        switchMatrixTab(tab) {
          this.visualHubTab = tab;
          this.selectedMatrixIndex = 0;
          this.selectedMatrixItem = null;
          this.matrixListLimit = 30;
        },

        getActiveMatrixTitle() {
          const tab = this.visualHubTab;
          if (tab === 'triplets') return '3-Tag Triplets';
          if (tab === 'anchors') return '1-Tag Visual Bridges';
          if (tab === 'guided') return 'Guided Search Capsules';
          if (tab === 'colors') return 'Dominant Color Swatches';
          return '2-Tag Visual Pairs';
        },

        getActiveMatrixItems() {
          const tab = this.visualHubTab;
          const q = (this.matrixSearch || '').toLowerCase().trim();
          const sort = this.matrixSort || 'velocity_desc';
          let items = [];

          if (tab === 'triplets') {
            items = (this.powerTriplets || []).map((tr, i) => ({ ...tr, _type: 'triplet', _key: 'tr_' + (tr.tags || []).join('|') + '_' + i }));
            if (q) items = items.filter((tr) => (tr.tags || []).some((t) => t.toLowerCase().includes(q)) || (tr.keywords || []).some((k) => k.toLowerCase().includes(q)));
          } else if (tab === 'anchors') {
            items = (this.coreAnchorsList || []).map((a, i) => ({ ...a, _type: 'anchor', _key: 'anc_' + (a.raw_tag || a.tag || i) }));
            if (this.anchorsTier === 'universal') items = items.filter((a) => (a.overlap_percentage || 0) >= 50 || a.is_universal);
            else if (this.anchorsTier === 'whales') items = items.filter((a) => (a.pin_count || a.count || 0) >= 25);
            if (q) items = items.filter((a) => String(a.tag || '').toLowerCase().includes(q) || (a.keywords || []).some((k) => k.toLowerCase().includes(q)));
          } else if (tab === 'guided') {
            items = (this.crossoverData?.guided_pivots || []).map((gp, i) => ({ ...gp, _type: 'capsule', _key: 'gp_' + (gp.term || i) }));
            if (q) items = items.filter((gp) => String(gp.display_label || gp.term || '').toLowerCase().includes(q));
          } else if (tab === 'colors') {
            items = (this.crossoverData?.dominant_colors || []).map((sw, i) => ({ ...sw, _type: 'color', _key: 'sw_' + (sw.hex || i) }));
            if (q) items = items.filter((sw) => String(sw.hex || '').toLowerCase().includes(q));
          } else {
            items = (this.powerPairs || []).map((p, i) => ({ ...p, _type: 'pair', _key: 'pr_' + p.tag_a + '|' + p.tag_b + '_' + i }));
            if (q) items = items.filter((p) => String(p.tag_a || '').toLowerCase().includes(q) || String(p.tag_b || '').toLowerCase().includes(q));
          }

          return items.slice().sort((a, b) => {
            const aVel = Number(a.total_velocity ?? a.velocity_gain ?? 0);
            const bVel = Number(b.total_velocity ?? b.velocity_gain ?? 0);
            const aPins = Number(a.joint_count ?? a.pin_count ?? a.count ?? 0);
            const bPins = Number(b.joint_count ?? b.pin_count ?? b.count ?? 0);
            const aKws = Number(a.keywords_count ?? a.keyword_count ?? a.shared_count ?? a.keyword_overlap_count ?? 1);
            const bKws = Number(b.keywords_count ?? b.keyword_count ?? b.shared_count ?? b.keyword_overlap_count ?? 1);
            const aLift = Number(a.lift ?? a.composite_score ?? a.overlap_percentage ?? 0);
            const bLift = Number(b.lift ?? b.composite_score ?? b.overlap_percentage ?? 0);
            if (sort === 'freq_desc') return bPins - aPins || bVel - aVel;
            if (sort === 'keywords_desc') return bKws - aKws || bVel - aVel;
            if (sort === 'lift_desc') return bLift - aLift || bVel - aVel;
            if (sort === 'saves_desc') return Number(b.total_saves || 0) - Number(a.total_saves || 0);
            return bVel - aVel || bPins - aPins;
          });
        },

        selectMatrixItem(item, idx = 0) {
          this.selectedMatrixIndex = idx;
          this.selectedMatrixItem = item;
        },

        isMatrixItemSelected(item, idx) {
          const current = this.getSelectedMatrixItem();
          if (!current || !item) return idx === 0;
          if (current._key && item._key) return current._key === item._key;
          return this.selectedMatrixIndex === idx;
        },

        getSelectedMatrixItem() {
          const list = this.getActiveMatrixItems();
          if (!list.length) return null;
          if (this.selectedMatrixItem) {
            const found = list.find((x) => x._key && x._key === this.selectedMatrixItem._key);
            if (found) return found;
          }
          const idx = Math.min(Math.max(0, this.selectedMatrixIndex || 0), list.length - 1);
          return list[idx] || list[0];
        },

        getMatrixItemLabel(item) {
          if (!item) return '';
          const tab = this.visualHubTab;
          if (tab === 'triplets' || item._type === 'triplet') return (item.tags || []).map((t) => '#' + t).join(' + ');
          if (tab === 'anchors' || item._type === 'anchor') return '#' + (item.tag || item.raw_tag || '');
          if (tab === 'guided' || item._type === 'capsule') return 'Capsule: ' + (item.display_label || item.term || '');
          if (tab === 'colors' || item._type === 'color') return 'Color: ' + (item.hex || '');
          return '#' + (item.tag_a || '') + ' + #' + (item.tag_b || '');
        },

        isTagHighlightedInSelectedPattern(rawTag) {
          const item = this.getSelectedMatrixItem();
          if (!item || !rawTag) return false;
          const lemma = this.normalizeClientTagLemma(rawTag);
          if (!lemma) return false;
          const tab = this.visualHubTab;
          if (tab === 'pairs' || tab === 'all' || item._type === 'pair') return lemma === this.normalizeClientTagLemma(item.tag_a) || lemma === this.normalizeClientTagLemma(item.tag_b);
          if (tab === 'triplets' || item._type === 'triplet') return (item.tags || []).some((t) => this.normalizeClientTagLemma(t) === lemma);
          if (tab === 'anchors' || item._type === 'anchor') return lemma === this.normalizeClientTagLemma(item.raw_tag || item.tag);
          return false;
        },

        pinMatchesMatrixItem(pin, item, tabOverride = null) {
          if (!pin || !item) return false;
          const tab = tabOverride || item._type || this.visualHubTab;
          const pinLemmas = new Set();
          for (const va of (pin.visual_annotations || [])) {
            const l = this.normalizeClientTagLemma(va);
            if (l) pinLemmas.add(l);
          }
          if (tab === 'pairs' || tab === 'all' || tab === 'pair') {
            return Boolean(pinLemmas.has(this.normalizeClientTagLemma(item.tag_a)) && pinLemmas.has(this.normalizeClientTagLemma(item.tag_b)));
          }
          if (tab === 'triplets' || tab === 'triplet') {
            const req = (item.tags || []).map((t) => this.normalizeClientTagLemma(t)).filter(Boolean);
            return req.length > 0 && req.every((r) => pinLemmas.has(r));
          }
          if (tab === 'anchors' || tab === 'anchor') {
            return pinLemmas.has(this.normalizeClientTagLemma(item.raw_tag || item.tag));
          }
          if (tab === 'guided' || tab === 'capsule') {
            const term = this.normalizeClientTagLemma(item.term || item.display_label);
            if (!term) return false;
            const padded = ' ' + term + ' ';
            if (pinLemmas.has(term)) return true;
            const normTitle = ' ' + String(pin.title || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/  +/g, ' ').trim() + ' ';
            return normTitle.includes(padded);
          }
          if (tab === 'colors' || tab === 'color') {
            return String(pin.dominant_color || '').trim().toUpperCase() === String(item.hex || '').trim().toUpperCase();
          }
          return false;
        },

        deduplicateCreativePins(pinsList) {
          if (!Array.isArray(pinsList) || pinsList.length <= 1) return pinsList || [];
          const sorted = pinsList.slice().sort((a, b) => Number(b.effective_velocity ?? b.daily_save_velocity ?? 0) - Number(a.effective_velocity ?? a.daily_save_velocity ?? 0));
          const seenImg = new Set();
          const uniqueList = [];
          for (const p of sorted) {
            if (!p) continue;
            const rawImg = String(p.image_url || '').trim().toLowerCase().split('?')[0];
            const seg = rawImg ? (rawImg.split('/').pop() || '').replace(/\\.[a-z0-9]+$/i, '') : '';
            if (seg.length >= 8) {
              if (seenImg.has(seg)) continue;
              seenImg.add(seg);
            }
            uniqueList.push(p);
          }
          return uniqueList;
        },

        getMatchingPinsForMatrixItem(item, tabOverride = null) {
          if (!item) return [];
          const allPins = (this.crossoverData?.all_pins?.length > 0) ? this.crossoverData.all_pins : (this.crossoverData?.super_pins || []);
          if (!allPins.length) return this.deduplicateCreativePins(item.matching_pins || item.pins || []);
          const matched = allPins.filter((p) => this.pinMatchesMatrixItem(p, item, tabOverride));
          return this.deduplicateCreativePins(matched.length ? matched : (item.matching_pins || item.pins || []));
        },

        applyMatrixFilter(item, tabOverride = null) {
          if (!item) return;
          const tab = tabOverride || item._type || this.visualHubTab;
          const badgeMap = { pairs: '2-Tag Pair', pair: '2-Tag Pair', triplets: '3-Tag Triplet', triplet: '3-Tag Triplet', anchors: 'Visual Bridge', anchor: 'Visual Bridge', guided: 'Guided Capsule', capsule: 'Guided Capsule', colors: 'Color Swatch', color: 'Color Swatch' };
          const label = this.getMatrixItemLabel(item);
          this.activeMatrixFilter = { type: tab, badge: badgeMap[tab] || 'Pattern', label, item };
          this.currentPage = 1;
          this._pinsCacheKey = '';
          this.scrollToSection('pins-table-section');
        },

        clearMatrixFilter() {
          this.activeMatrixFilter = null;
          this.currentPage = 1;
          this._pinsCacheKey = '';
        },

        copyMatrixItemBlueprint(item, tabOverride = null) {
          if (!item) return;
          const label = this.getMatrixItemLabel(item);
          const text = 'Pattern: ' + label + '\\nPins: ' + (item.joint_count || item.pin_count || item.count || 0) + '\\nVelocity: ' + this.formatVelocityPill(item.total_velocity ?? item.velocity_gain);
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.copyText === 'function') {
            window.PAE.copyText(text, { toast: true, successMessage: 'Copied blueprint: ' + label });
          }
        },

        copyVisualBlueprint(pair) {
          this.copyMatrixItemBlueprint(pair, 'pair');
        },

        copyAnnotation(tag) {
          if (!tag) return;
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.copyText === 'function') {
            window.PAE.copyText(String(tag), { toast: true, successMessage: 'Copied annotation "' + tag + '"' });
          }
        },

        copyAnnotations() {
          const list = this.filteredTagBridges();
          if (!list.length) return this.showToast('No annotations to copy', 'warning');
          const tags = list.map((tb) => tb.tag).join(', ');
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.copyText === 'function') {
            window.PAE.copyText(tags, { toast: true, successMessage: 'Copied ' + list.length + ' annotations' });
          }
        },

        filteredTagBridges() {
          let list = this.crossoverData?.tag_bridges || [];
          if (this.searchQuery.trim()) {
            const q = this.searchQuery.toLowerCase().trim();
            list = list.filter((tb) => (tb.tag || '').toLowerCase().includes(q) || (tb.keywords || []).some((k) => k.toLowerCase().includes(q)));
          }
          return list;
        },

        get coreAnchorsList() {
          if (Array.isArray(this.crossoverData?.tag_bridges) && this.crossoverData.tag_bridges.length > 0) {
            return this.crossoverData.tag_bridges.map((tb) => ({
              ...tb,
              tag: tb.tag || tb.raw_tag,
              raw_tag: tb.raw_tag || tb.tag,
              count: tb.pin_count ?? tb.count ?? 0,
              pin_count: tb.pin_count ?? tb.count ?? 0,
              keywords_count: tb.keyword_overlap_count ?? tb.keywords_count ?? (tb.keywords ? tb.keywords.length : 1),
              total_velocity: tb.total_velocity ?? tb.velocity_gain ?? 0
            }));
          }
          return [];
        },

        computePowerPairs() {
          const source = (this.crossoverData?.all_pins?.length > 0) ? this.crossoverData.all_pins : (this.crossoverData?.super_pins || []);
          const pins = this.deduplicateCreativePins(source);
          if (!pins || pins.length < 2) {
            this.powerPairs = [];
            this.powerTriplets = [];
            return;
          }
          const N = pins.length;
          const tagFreq = new Map();
          const pairMap = new Map();
          const tripletMap = new Map();
          const skipWords = new Set(['pin', 'pins', 'recipe', 'recipes', 'idea', 'ideas', 'food', 'dinner', 'meal', 'meals', 'easy', 'quick', 'best', 'simple', 'diy']);
          const toTitle = (s) => s.split(' ').filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

          for (const pin of pins) {
            const lemmas = Array.from(new Set((pin.visual_annotations || []).map((v) => this.normalizeClientTagLemma(v)).filter((l) => l.length >= 3 && l.length <= 35 && !skipWords.has(l)))).slice(0, 8).sort();
            const vel = Number(pin.effective_velocity ?? pin.daily_save_velocity ?? 0);
            const saves = Number(pin.save_count || 0);
            const kws = (pin.rankings || []).map((r) => r.keyword).filter(Boolean);
            for (let i = 0; i < lemmas.length; i++) {
              tagFreq.set(lemmas[i], (tagFreq.get(lemmas[i]) || 0) + 1);
              for (let j = i + 1; j < lemmas.length; j++) {
                if (lemmas[i].includes(lemmas[j]) || lemmas[j].includes(lemmas[i])) continue;
                const pKey = lemmas[i] + '|||' + lemmas[j];
                let st = pairMap.get(pKey);
                if (!st) { st = { count: 0, vel: 0, saves: 0, kws: new Set(), pins: [] }; pairMap.set(pKey, st); }
                st.count++; st.vel += vel; st.saves += saves; kws.forEach((k) => st.kws.add(k));
                if (st.pins.length < 12) st.pins.push(pin);
                for (let k = j + 1; k < lemmas.length; k++) {
                  if (lemmas[k].includes(lemmas[i]) || lemmas[k].includes(lemmas[j])) continue;
                  const tKey = pKey + '|||' + lemmas[k];
                  let tst = tripletMap.get(tKey);
                  if (!tst) { tst = { count: 0, vel: 0, saves: 0, kws: new Set(), pins: [] }; tripletMap.set(tKey, tst); }
                  tst.count++; tst.vel += vel; tst.saves += saves; kws.forEach((kw) => tst.kws.add(kw));
                  if (tst.pins.length < 12) tst.pins.push(pin);
                }
              }
            }
          }

          const minSup = N > 500 ? 5 : (N > 100 ? 3 : 2);
          this.powerPairs = Array.from(pairMap.entries())
            .filter(([, st]) => st.count >= minSup)
            .map(([key, st]) => {
              const [t1, t2] = key.split('|||');
              const lift = Number((((st.count + 1) * (N + 4)) / (((tagFreq.get(t1) || 1) + 2) * ((tagFreq.get(t2) || 1) + 2))).toFixed(2));
              return { tag_a: toTitle(t1), tag_b: toTitle(t2), joint_count: st.count, keywords_count: st.kws.size || 1, keywords: Array.from(st.kws), lift, total_velocity: Math.round(st.vel * 10) / 10, total_saves: st.saves, pins: st.pins, matching_pins: st.pins };
            })
            .sort((a, b) => b.joint_count - a.joint_count || b.total_velocity - a.total_velocity);

          this.powerTriplets = Array.from(tripletMap.entries())
            .filter(([, st]) => st.count >= 2)
            .map(([key, st]) => ({ tags: key.split('|||').map(toTitle), joint_count: st.count, keywords_count: st.kws.size || 1, keywords: Array.from(st.kws), total_velocity: Math.round(st.vel * 10) / 10, total_saves: st.saves, pins: st.pins, matching_pins: st.pins }))
            .sort((a, b) => b.total_velocity - a.total_velocity || b.joint_count - a.joint_count)
            .slice(0, 60);
        }`;
}
