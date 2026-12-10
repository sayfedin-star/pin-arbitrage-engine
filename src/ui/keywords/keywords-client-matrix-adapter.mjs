/**
 * Keywords Client App — Memoized Shared Visual Annotations & Intent Matrix Host Adapter (< 205 LOC)
 *
 * Implements the 3 host contract hooks expected by `src/ui/shared/visual-annotations-matrix-client.mjs`:
 * - `getSharedMatrixDataSource()` (memoized via non-reactive store; 4 tabs, 0 Colors, full discovery union)
 * - `onSharedMatrixTreeClick(tree)` (bidirectional sync with Row 2 horizontal capsule filter)
 * - `onSharedMatrixFilterPattern(row)` (cross-filters Tab 1 SERP & Newborn Matrix)
 */
export function getKeywordsClientMatrixAdapterMembers() {
  return `        getSharedMatrixDataSource() {
          const baseRef = this.allCombinedPins.length ? this.allCombinedPins : (this.selectedKeywordDetails?.current_pins || []);
          const dictMap = this._kwTaxDictionaryMap();
          const serpMap = this._kwTaxSerpAnnotationStats();
          const vi = this.selectedKeywordDetails?.visual_intelligence || null;
          const intel = this.serpIntelV6;
          const lastUpdatedAt = this.selectedKeywordDetails?.taxonomy_explorer?.last_updated_at || null;
          const loading = Boolean(this.isDetailsLoading);
          const st = typeof this._kwTaxStore === 'function' ? this._kwTaxStore() : null;
          const matKey = String(baseRef.length) + '|' + String(lastUpdatedAt || '') + '|' + (loading ? '1' : '0') + '|' + (this.kwTaxStoreVersion || 0);
          if (st && st.matKey === matKey && st.matRefs && st.matRefs[0] === baseRef && st.matRefs[1] === dictMap
            && st.matRefs[2] === serpMap && st.matRefs[3] === vi && st.matRefs[4] === intel && st.matSrc) {
            return st.matSrc;
          }

          const pins = baseRef.filter((p) => !(p?.is_newborn_only && p?.is_repin === true));
          const stampPin = (p) => (p?.surface_badge ? p : { ...p, surface_badge: typeof this.kwTaxPinProvenanceBadge === 'function' ? this.kwTaxPinProvenanceBadge(p) : '' });
          const tagToPins = new Map();
          for (const pin of pins) {
            const seenTag = new Set();
            for (const t of this.getPinVisualTags(pin)) {
              const l = t.toLowerCase();
              if (!l || seenTag.has(l)) continue;
              seenTag.add(l);
              let bucket = tagToPins.get(l);
              if (!bucket) { bucket = []; tagToPins.set(l, bucket); }
              bucket.push(pin);
            }
          }

          const enrichFromDict = (tags) => {
            let fallback = null;
            for (const tg of tags) {
              const d = dictMap.get(this.kwTaxSlugify(tg));
              if (!d) continue;
              const entry = {
                search_volume: d.search_volume ?? d.exact_volume ?? null,
                taxonomy_status: d.taxonomy_status || (d.search_volume != null ? 'mapped' : 'pending'),
                category_tree: this._kwTaxNormalizeTreeStr(d.category_tree, d.category_tree_links || d.seo_breadcrumbs),
                parent_branch: String(d.parent_branch || '').trim(),
                display_links: Array.isArray(d.display_links) ? d.display_links : [],
                is_standalone: d.is_standalone === true ? true : (d.is_standalone === false ? false : undefined),
                standalone_url: d.standalone_url || d.canonical_url || null
              };
              if (entry.category_tree || entry.is_standalone || entry.search_volume != null) return entry;
              if (!fallback) fallback = entry;
            }
            return fallback || { search_volume: null, taxonomy_status: 'pending', category_tree: '', parent_branch: '', display_links: [], is_standalone: undefined, standalone_url: null };
          };

          const matchPinsForTags = (reqTags) => {
            const lowers = reqTags.map((t) => String(t || '').toLowerCase()).filter(Boolean);
            if (!lowers.length) return [];
            const lists = lowers.map((l) => tagToPins.get(l) || []);
            if (lists.some((arr) => arr.length === 0)) return [];
            lists.sort((a, b) => a.length - b.length);
            const [first, ...rest] = lists;
            const restSets = rest.map((arr) => new Set(arr));
            const out = [];
            for (const p of first) {
              if (restSets.every((s) => s.has(p))) {
                out.push(stampPin(p));
                if (out.length >= 24) break;
              }
            }
            return out;
          };

          const computeComboRows = (arity) => {
            const comboMap = new Map();
            for (const pin of pins) {
              const tags = this.getPinVisualTags(pin).slice(0, 12);
              if (tags.length < arity) continue;
              const uniq = [];
              const seen = new Set();
              for (const t of tags) {
                const l = t.toLowerCase();
                if (!seen.has(l)) { seen.add(l); uniq.push({ l, t }); }
              }
              uniq.sort((a, b) => a.l.localeCompare(b.l));
              const rawSaves = pin?.save_count ?? pin?.metadata?.raw_saves;
              const saves = (rawSaves !== null && rawSaves !== undefined && rawSaves !== '' && Number.isFinite(Number(rawSaves))) ? Number(rawSaves) : null;
              const rawVel = pin?.daily_save_velocity;
              const vel = (rawVel !== null && rawVel !== undefined && rawVel !== '' && Number.isFinite(Number(rawVel))) ? Number(rawVel) : null;
              const addCombo = (items) => {
                const key = items.map((x) => x.l).join('||');
                const cur = comboMap.get(key) || { key: (arity === 2 ? 'pair:' : 'trip:') + key, tags: items.map((x) => x.t), pin_count: 0, total_saves: 0, saves_n: 0, vel_sum: 0, vel_n: 0, pins: [] };
                cur.pin_count++;
                if (saves !== null) { cur.total_saves += saves; cur.saves_n++; }
                if (vel !== null) { cur.vel_sum += Math.max(0, vel); cur.vel_n++; }
                if (cur.pins.length < 24) cur.pins.push(stampPin(pin));
                comboMap.set(key, cur);
              };
              for (let i = 0; i < uniq.length; i++) {
                for (let j = i + 1; j < uniq.length; j++) {
                  if (arity === 2) addCombo([uniq[i], uniq[j]]);
                  else for (let k = j + 1; k < uniq.length; k++) addCombo([uniq[i], uniq[j], uniq[k]]);
                }
              }
            }
            return Array.from(comboMap.values())
              .filter((c) => c.pin_count >= 2)
              .map((c) => {
                const d = enrichFromDict(c.tags);
                return {
                  key: c.key, label: c.tags.join(' + '), tags: c.tags, pin_count: c.pin_count,
                  avg_saves: c.saves_n > 0 ? Math.round(c.total_saves / c.saves_n) : null,
                  daily_save_velocity: c.vel_n > 0 ? Number(c.vel_sum.toFixed(1)) : null,
                  search_volume: d.search_volume, taxonomy_status: d.taxonomy_status, category_tree: d.category_tree,
                  parent_branch: d.parent_branch, display_links: d.display_links, is_standalone: d.is_standalone, standalone_url: d.standalone_url,
                  pins: c.pins
                };
              })
              .slice(0, 60);
          };

          const hydrateServerRows = (arr, prefix) => arr.map((r, idx) => {
            const tags = Array.isArray(r?.tags) && r.tags.length ? r.tags : ([r?.tag_a, r?.tag_b, r?.tag_c].filter(Boolean));
            const fallbackDict = enrichFromDict(tags.length ? tags : [r?.label || r?.tag || '']);
            const matchedPins = (Array.isArray(r?.pins) && r.pins.length) ? r.pins : matchPinsForTags(tags.length ? tags : [r?.label || r?.tag || '']);
            return {
              ...r,
              key: r?.key || (prefix + ':' + (tags.join('|') || r?.label || idx)),
              label: r?.label || tags.join(' + '), tags,
              search_volume: r?.search_volume ?? fallbackDict.search_volume,
              taxonomy_status: r?.taxonomy_status || fallbackDict.taxonomy_status,
              category_tree: this._kwTaxNormalizeTreeStr(r?.category_tree, r?.category_tree_links) || fallbackDict.category_tree,
              parent_branch: r?.parent_branch || fallbackDict.parent_branch,
              display_links: (Array.isArray(r?.display_links) && r.display_links.length) ? r.display_links : fallbackDict.display_links,
              is_standalone: r?.is_standalone !== undefined ? r.is_standalone : fallbackDict.is_standalone,
              standalone_url: r?.standalone_url || fallbackDict.standalone_url,
              pins: matchedPins
            };
          });

          const viObj = vi || {};
          const pairRows = (Array.isArray(viObj.power_pairs) && viObj.power_pairs.length > 0) ? hydrateServerRows(viObj.power_pairs, 'pair') : computeComboRows(2);
          const tripletRows = (Array.isArray(viObj.power_triplets) && viObj.power_triplets.length > 0) ? hydrateServerRows(viObj.power_triplets, 'trip') : computeComboRows(3);
          const bridgeRows = (Array.isArray(viObj.top_annotations) && viObj.top_annotations.length > 0)
            ? hydrateServerRows(viObj.top_annotations.map((a) => ({ ...a, label: a.label || a.tag || a.name, tags: [a.label || a.tag || a.name].filter(Boolean) })), 'bridge')
            : Array.from(serpMap.values()).filter((s) => s.pin_count >= 1).map((s) => {
              const d = enrichFromDict([s.label]);
              return {
                key: 'bridge:' + s.slug, label: s.label, tags: [s.label], pin_count: s.pin_count,
                avg_saves: s.saves_n > 0 ? Math.round(s.total_saves / s.saves_n) : null,
                daily_save_velocity: s.vel_n > 0 ? Number(s.vel_sum.toFixed(1)) : null,
                search_volume: d.search_volume, taxonomy_status: d.taxonomy_status, category_tree: d.category_tree,
                parent_branch: d.parent_branch, display_links: d.display_links, is_standalone: d.is_standalone, standalone_url: d.standalone_url,
                pins: s.pins.slice(0, 24).map(stampPin)
              };
            }).slice(0, 60);
          const modifierRows = (intel?.intentModifiers || []).map((m) => {
            const d = enrichFromDict(m.tags);
            return {
              ...m, search_volume: d.search_volume, taxonomy_status: d.taxonomy_status, category_tree: d.category_tree,
              parent_branch: d.parent_branch, display_links: d.display_links, is_standalone: d.is_standalone, standalone_url: d.standalone_url
            };
          });

          const src = {
            context: 'keyword', loading, lastUpdatedAt,
            tabs: [
              { key: 'pairs', label: 'Pairs', rows: pairRows },
              { key: 'triplets', label: 'Triplets', rows: tripletRows },
              { key: 'bridges', label: 'Anchors & Bridges', rows: bridgeRows },
              { key: 'modifiers', label: 'Intent Modifiers', rows: modifierRows }
            ]
          };
          if (st) { st.matKey = matKey; st.matRefs = [baseRef, dictMap, serpMap, vi, intel]; st.matSrc = src; }
          return src;
        },

        onSharedMatrixTreeClick(tree) {
          this.kwTaxTreeFilter = String(tree || '').trim();
          this.kwTaxPage = 1;
          this.kwTaxPinsPage = 1;
        },

        onSharedMatrixFilterPattern(row) {
          if (!row) return;
          if (this.serpScope === 'newborn' || this.serpScope === 'guest_only') this.serpScope = 'all';
          if (row.tab === 'modifiers') {
            this.pinSearch = String(row.label || '').trim();
            this.activeVisualTagFilter = '';
            this.activeVisualTagPair = null;
            this.setStudioTab('serp');
            this.pinPage = 1;
            return;
          }
          const tags = Array.isArray(row.tags) ? row.tags.filter(Boolean) : [];
          if (tags.length >= 2) this.filterByVisualTagPair(tags[0], tags[1], tags.slice(2));
          else if (tags.length === 1) this.filterByVisualTag(tags[0]);
        }`;
}
