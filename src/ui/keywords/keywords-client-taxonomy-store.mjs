/**
 * Keywords Client App — Non-Reactive 0-15ms Taxonomy & Matrix Store (< 280 LOC)
 *
 * Keeps raw taxonomy rows, 6-surface payload caches, prefix-indexed branch lookup Maps,
 * and pre-normalized matrix tabs strictly inside a per-instance WeakMap (0 reactive Alpine proxies).
 */
export function getKeywordsClientTaxonomyStoreMembers() {
  return `        _kwTaxStore: (() => {
          const _wm = new WeakMap();
          const _fb = {};
          const makeEmpty = () => ({
            keywordId: '', surface: 'all', hasServerPayload: false,
            rawExplorer: null, dictionaryEntries: null, dictSrcRef: null, dictMap: new Map(),
            serpPinsRef: null, serpLen: -1, serpMap: null, surfaceCache: new Map(), pinsCache: new Map(),
            serverRows: [], serverBranchIndex: new Map(), serverHierarchy: { roots: [], top_niches: [], standalone: null },
            serverNodeMap: new Map(), serverMatrix: null,
            expKey: '', expRefs: null, expRows: [], localBranchIndex: new Map(),
            hierRefs: null, hierarchy: { roots: [], top_niches: [], standalone: null }, nodeMap: new Map(),
            filtKey: '', filtRowsRef: null, filtRows: [],
            pinsKey: '', pinsRowsRef: null, pinsSerpRef: null, branchPinsAll: [],
            matKey: '', matRefs: null, matSrc: null
          });
          return function () {
            const k = (this && typeof this === 'object') ? ((typeof Alpine !== 'undefined' && typeof Alpine.raw === 'function') ? (Alpine.raw(this) || this) : (this.$el || this)) : _fb;
            let st = _wm.get(k);
            if (!st && k && typeof k === 'object') {
              for (let p = Object.getPrototypeOf(k); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) { st = _wm.get(p); if (st) return st; }
            }
            if (!st) { st = makeEmpty(); _wm.set(k, st); }
            return st;
          };
        })(),

        _kwTaxClearStore() {
          const st = this._kwTaxStore();
          Object.assign(st, {
            keywordId: '', surface: 'all', hasServerPayload: false,
            rawExplorer: null, dictionaryEntries: null, dictSrcRef: null, dictMap: new Map(),
            serpPinsRef: null, serpLen: -1, serpMap: null, surfaceCache: new Map(), pinsCache: new Map(),
            serverRows: [], serverBranchIndex: new Map(), serverNodeMap: new Map(),
            serverHierarchy: { roots: [], top_niches: [], standalone: null }, serverMatrix: null,
            expKey: '', expRefs: null, expRows: [], localBranchIndex: new Map(),
            hierRefs: null, hierarchy: { roots: [], top_niches: [], standalone: null }, nodeMap: new Map(),
            filtKey: '', filtRowsRef: null, filtRows: [], pinsKey: '', pinsRowsRef: null, pinsSerpRef: null, branchPinsAll: [],
            matKey: '', matRefs: null, matSrc: null
          });
        },
        _setKwRawTaxonomyExplorer(raw) {
          const st = this._kwTaxStore();
          st.rawExplorer = (raw && typeof raw === 'object') ? raw : null;
          st.dictionaryEntries = (st.rawExplorer?.dictionary_entries && typeof st.rawExplorer.dictionary_entries === 'object') ? st.rawExplorer.dictionary_entries : null;
          st.dictSrcRef = null; st.expKey = ''; st.hierRefs = null; st.filtKey = ''; st.pinsKey = ''; st.matKey = '';
          this.kwTaxStoreVersion = (Number(this.kwTaxStoreVersion) || 0) + 1;
        },
        _getKwRawTaxonomyExplorer() {
          void this.kwTaxStoreVersion;
          const inline = this.selectedKeywordDetails?.taxonomy_explorer;
          if (inline && (inline.dictionary_entries || inline.taxonomy_hierarchy || inline.category_trees)) return inline;
          return this._kwTaxStore().rawExplorer || inline || null;
        },
        _getKwRawTaxonomyDictionary() {
          void this.kwTaxStoreVersion;
          const inlineDict = this.selectedKeywordDetails?.taxonomy_explorer?.dictionary_entries;
          return (inlineDict && typeof inlineDict === 'object') ? inlineDict : (this._kwTaxStore().dictionaryEntries || {});
        },
        _kwTaxNormalizeTreeStr(rawTree, rawLinks) {
          if (typeof rawTree === 'string' && rawTree.trim()) return this.decodeText(rawTree).trim();
          const list = Array.isArray(rawTree) && rawTree.length ? rawTree : (Array.isArray(rawLinks) ? rawLinks : []);
          return list.map((item) => this.decodeText(typeof item === 'string' ? item : (item?.name || item?.label || '')).trim()).filter(Boolean).join(' > ');
        },
        _kwTaxBuildBranchIndex(rows) {
          const map = new Map();
          const add = (key, row) => { let b = map.get(key); if (!b) { b = []; map.set(key, b); } b.push(row); };
          for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            if (r._isStandalone) { add(this.STANDALONE_TREE_KEY, r); continue; }
            const segs = r._branchSegsLower;
            if (!segs || segs.length === 0) { add(this.UNMAPPED_TREE_KEY, r); continue; }
            let prefix = '';
            for (let j = 0; j < segs.length; j++) { prefix = j === 0 ? segs[0] : (prefix + ' > ' + segs[j]); add(prefix, r); }
          }
          return map;
        },
        _kwTaxBuildNodeMap(hierarchy) {
          const nodeMap = new Map();
          const walk = (list) => {
            for (const n of (Array.isArray(list) ? list : [])) {
              if (!n || typeof n !== 'object') continue;
              const k = this.taxSplitSegments(n.path || n.category_tree || n.name || '').map((s) => s.toLowerCase()).join(' > ');
              if (k) nodeMap.set(k, n);
              if (Array.isArray(n.children) && n.children.length) walk(n.children);
            }
          };
          walk(hierarchy?.roots);
          return nodeMap;
        },
        _kwTaxEnrichRow(r) {
          r._isStandalone = this.taxIsStandaloneRow(r);
          r._crumbs = r._isStandalone ? [] : this.taxBreadcrumbSegments(r);
          r._branchPath = r._crumbs.map((c) => c.name).join(' > ');
          r._branchSegsLower = r._crumbs.map((c) => c.name.toLowerCase());
          r._standaloneUrl = r._isStandalone ? this.taxStandaloneUrl(r) : '';
          r._hasMapping = this.kwTaxHasMapping(r);
          r._status = r._isStandalone ? 'standalone' : this.kwTaxResolveStatus(r);
          r._volDisplay = this.kwTaxFormatVolume(r);
          const lblDec = this.decodeText(r.label || '').trim();
          const mc = this.decodeText(r.modifier_chip || '').trim();
          r._modifierChip = (mc && mc.toLowerCase() !== lblDec.toLowerCase()) ? mc : '';
          r._trackTerm = this.decodeText(r.track_term || r.term || r.label || '').trim() || lblDec;
          r._searchBlob = (String(r.label || '') + ' ' + r._modifierChip + ' ' + r._trackTerm + ' ' + String(r.category_tree || '') + ' ' + String(r.parent_branch || '')).toLowerCase();
          return r;
        },
        _kwTaxDictionaryMap() {
          const raw = this._getKwRawTaxonomyDictionary(); const st = this._kwTaxStore();
          if (st.dictSrcRef === raw && st.dictMap) return st.dictMap;
          const map = new Map();
          if (Array.isArray(raw)) {
            for (const entry of raw) { const slug = this.kwTaxSlugify(entry?.slug || entry?.normalized_term || entry?.term || entry?.label || ''); if (slug) map.set(slug, entry); }
          } else if (raw && typeof raw === 'object') {
            for (const [k, entry] of Object.entries(raw)) { const slug = this.kwTaxSlugify(entry?.slug || entry?.normalized_term || k); if (slug && entry && typeof entry === 'object') map.set(slug, entry); }
          }
          st.dictSrcRef = raw; st.dictMap = map;
          return map;
        },
        _kwTaxSerpAnnotationStats() {
          const base = this.allCombinedPins.length ? this.allCombinedPins : (this.selectedKeywordDetails?.current_pins || []);
          const st = this._kwTaxStore();
          if (st.serpPinsRef === base && st.serpLen === base.length && st.serpMap) return st.serpMap;
          const bySlug = new Map();
          for (const pin of base) {
            if (pin?.is_newborn_only && pin?.is_repin === true) continue;
            const rs = pin?.save_count ?? pin?.metadata?.raw_saves;
            const saves = (rs !== null && rs !== undefined && rs !== '' && Number.isFinite(Number(rs))) ? Number(rs) : null;
            const rv = pin?.daily_save_velocity;
            const vel = (rv !== null && rv !== undefined && rv !== '' && Number.isFinite(Number(rv))) ? Number(rv) : null;
            const seenPin = new Set();
            for (const tag of this.getPinVisualTags(pin)) {
              const slug = this.kwTaxSlugify(tag); if (!slug || seenPin.has(slug)) continue;
              seenPin.add(slug);
              const cur = bySlug.get(slug) || { slug, label: this.decodeText(tag).trim(), pin_count: 0, total_saves: 0, saves_n: 0, vel_sum: 0, vel_n: 0, pins: [] };
              cur.pin_count++;
              if (saves !== null) { cur.total_saves += saves; cur.saves_n++; }
              if (vel !== null) { cur.vel_sum += Math.max(0, vel); cur.vel_n++; }
              cur.pins.push(pin); bySlug.set(slug, cur);
            }
          }
          st.serpPinsRef = base; st.serpLen = base.length; st.serpMap = bySlug;
          return bySlug;
        },
        _kwTaxBuildLocalExplorerRows() {
          const dictMap = this._kwTaxDictionaryMap(); const serpMap = this._kwTaxSerpAnnotationStats(); const st = this._kwTaxStore();
          const seedLabel = this.decodeText(this.selectedKeyword?.keyword || this.activeKeywordQuery || '').trim();
          const leafVol = this.leafSearchVolume; const kwList = this.keywords || []; const det = this.selectedKeywordDetails;
          const expKey = seedLabel + '|' + String(leafVol ?? '') + '|' + kwList.length + '|' + (this.kwTaxStoreVersion || 0);
          if (st.expKey === expKey && st.expRefs && st.expRefs[0] === dictMap && st.expRefs[1] === serpMap && st.expRefs[2] === det && st.expRefs[3] === this.trendsData && st.expRefs[4] === this.relatedInterestsData && st.expRefs[5] === kwList) return st.expRows;
          const trackedMap = new Map();
          for (const k of kwList) { const s = this.kwTaxSlugify(k?.keyword || ''); if (s) trackedMap.set(s, k); }
          const rowsBySlug = new Map();
          const toNum = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;
          const lastUpd = this._getKwRawTaxonomyExplorer()?.last_updated_at || null;
          const upsert = (rawTerm, sourceKind, extra = {}) => {
            const label = this.decodeText(rawTerm || '').trim(); if (!label) return;
            const slug = this.kwTaxSlugify(label); if (!slug) return;
            const dict = dictMap.get(slug) || null; const serp = serpMap.get(slug) || null; const tracked = trackedMap.get(slug) || null;
            const existing = rowsBySlug.get(slug);
            const dictVol = toNum(dict?.search_volume ?? dict?.exact_volume ?? dict?.internal_search_count);
            const extraVol = toNum(extra.search_volume);
            const resolvedVol = dictVol !== null ? Math.round(dictVol) : (extraVol !== null ? Math.round(extraVol) : null);
            const resolvedTree = this._kwTaxNormalizeTreeStr(dict?.category_tree || extra.category_tree, dict?.category_tree_links || dict?.seo_breadcrumbs || extra.category_tree_links);
            const hasMapHint = Boolean(dict?.has_taxonomy || dict?.mapped || dict?.interest_id || dict?.is_standalone || dict?.standalone_url || resolvedTree || extra.has_taxonomy || extra.is_standalone);
            const resolvedStatus = String(dict?.taxonomy_status || extra.taxonomy_status || ((resolvedVol !== null || hasMapHint) ? 'mapped' : 'pending')).trim().toLowerCase();
            const pinCount = Math.max(Number(extra.pin_count || 0), Number(serp?.pin_count || 0));
            const serpVel = serp && serp.vel_n > 0 ? Number(serp.vel_sum.toFixed(1)) : null;
            const resolvedVel = serpVel !== null ? serpVel : toNum(extra.daily_save_velocity);
            const avgSaves = toNum(extra.avg_saves) ?? (serp && serp.saves_n > 0 ? Math.round(serp.total_saves / serp.saves_n) : null);
            const isStandalone = dict?.is_standalone === true ? true : (dict?.is_standalone === false ? false : extra.is_standalone);
            const standaloneUrl = dict?.standalone_url || dict?.canonical_url || extra.standalone_url || null;
            const parentBranch = String(dict?.parent_branch || extra.parent_branch || '').trim();
            const displayLinks = Array.isArray(dict?.display_links) && dict.display_links.length ? dict.display_links : (Array.isArray(extra.display_links) ? extra.display_links : []);
            if (!existing) {
              rowsBySlug.set(slug, {
                slug, label, sources: [sourceKind], search_volume: resolvedVol, taxonomy_status: resolvedStatus, has_taxonomy: hasMapHint,
                category_tree: resolvedTree, category_tree_links: dict?.category_tree_links || extra.category_tree_links || [],
                parent_branch: parentBranch, display_links: displayLinks, is_standalone: isStandalone, standalone_url: standaloneUrl,
                canonical_url: dict?.canonical_url || null, interest_id: dict?.interest_id || null, updated_at: dict?.updated_at || extra.updated_at || lastUpd,
                pin_count: pinCount, avg_saves: avgSaves, daily_save_velocity: resolvedVel, is_tracked: Boolean(tracked), tracked_keyword_id: tracked?.id || null
              });
              return;
            }
            if (!existing.sources.includes(sourceKind)) existing.sources.push(sourceKind);
            if (label.length > existing.label.length && sourceKind !== 'annotation') existing.label = label;
            if (existing.search_volume === null && resolvedVol !== null) { existing.search_volume = resolvedVol; existing.taxonomy_status = 'mapped'; }
            if (hasMapHint && !existing.has_taxonomy) { existing.has_taxonomy = true; if (existing.taxonomy_status === 'pending') existing.taxonomy_status = 'mapped'; }
            if (!existing.category_tree && resolvedTree) existing.category_tree = resolvedTree;
            if (!existing.parent_branch && parentBranch) existing.parent_branch = parentBranch;
            if ((!existing.display_links || !existing.display_links.length) && displayLinks.length) existing.display_links = displayLinks;
            if (existing.is_standalone === undefined && isStandalone !== undefined) existing.is_standalone = isStandalone;
            if (!existing.standalone_url && standaloneUrl) existing.standalone_url = standaloneUrl;
            if (pinCount > existing.pin_count) existing.pin_count = pinCount;
            if (existing.daily_save_velocity === null && resolvedVel !== null) existing.daily_save_velocity = resolvedVel;
            if (existing.avg_saves === null && avgSaves !== null) existing.avg_saves = avgSaves;
          };
          if (seedLabel) upsert(seedLabel, 'seed', { search_volume: leafVol, category_tree: this.taxonomyBreadcrumbs.map((c) => c.name).join(' > '), category_tree_links: this.taxonomyBreadcrumbs, taxonomy_status: (leafVol !== null || this.taxonomyBreadcrumbs.length > 0) ? 'mapped' : 'pending' });
          for (const ri of [...(Array.isArray(this.trendsData?.related_interest_objects) ? this.trendsData.related_interest_objects : []), ...(Array.isArray(this.trendsData?.related_interests) ? this.trendsData.related_interests : []), ...(Array.isArray(this.relatedInterestsData?.related_interests) ? this.relatedInterestsData.related_interests : []), ...(Array.isArray(this.relatedInterestsData?.items) ? this.relatedInterestsData.items : [])]) {
            const term = typeof ri === 'string' ? ri : (ri?.full_name || ri?.name || ri?.term || ri?.label || '');
            if (term) upsert(term, 'interest', typeof ri === 'object' && ri ? { search_volume: ri.search_volume, category_tree: ri.category_tree || ri.seo_breadcrumbs } : {});
          }
          for (const p of (Array.isArray(this.trendsData?.ideas_pivots) ? this.trendsData.ideas_pivots : [])) {
            const fn = this.decodeText(p?.full_name || p?.name || '').trim();
            if (fn) upsert(fn, 'pivot', { search_volume: p?.search_volume ?? p?.internal_search_count, category_tree: p?.category_tree || p?.seo_breadcrumbs });
          }
          for (const ex of (Array.isArray(det?.expansions) ? det.expansions : [])) {
            const term = ex?.expanded_term || ex?.term || ex?.keyword || ex?.full_name || '';
            if (term) upsert(term, 'expansion', { search_volume: ex?.search_volume, category_tree: ex?.category_tree || ex?.seo_breadcrumbs, category_tree_links: ex?.category_tree_links, parent_branch: ex?.parent_branch, display_links: ex?.display_links, is_standalone: ex?.is_standalone, standalone_url: ex?.standalone_url, taxonomy_status: ex?.taxonomy_status, updated_at: ex?.updated_at });
          }
          for (const ann of (Array.isArray(det?.visual_intelligence?.top_annotations) ? det.visual_intelligence.top_annotations : [])) {
            const term = ann?.label || ann?.tag || ann?.name || ann?.term || '';
            if (term) upsert(term, 'annotation', { search_volume: ann?.search_volume, category_tree: ann?.category_tree || ann?.seo_breadcrumbs, category_tree_links: ann?.category_tree_links, parent_branch: ann?.parent_branch, display_links: ann?.display_links, is_standalone: ann?.is_standalone, standalone_url: ann?.standalone_url, taxonomy_status: ann?.taxonomy_status, updated_at: ann?.taxonomy_updated_at || ann?.updated_at, pin_count: ann?.pin_count ?? ann?.count, avg_saves: ann?.avg_saves, daily_save_velocity: ann?.daily_save_velocity ?? ann?.velocity_sum });
          }
          for (const serp of serpMap.values()) upsert(serp.label, 'annotation', { pin_count: serp.pin_count, avg_saves: serp.saves_n > 0 ? Math.round(serp.total_saves / serp.saves_n) : null, daily_save_velocity: serp.vel_n > 0 ? Number(serp.vel_sum.toFixed(1)) : null });
          const rows = Array.from(rowsBySlug.values()).map((r) => this._kwTaxEnrichRow(r));
          st.expKey = expKey; st.expRefs = [dictMap, serpMap, det, this.trendsData, this.relatedInterestsData, kwList];
          st.expRows = rows; st.localBranchIndex = this._kwTaxBuildBranchIndex(rows);
          return rows;
        },
        _kwTaxIngestSurfacePayload(surface, data) {
          const st = this._kwTaxStore();
          const toNum = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;
          const trackedMap = new Map();
          for (const k of (this.keywords || [])) { const s = this.kwTaxSlugify(k?.keyword || ''); if (s) trackedMap.set(s, k); }
          const lastUpd = data?.last_updated_at || null;
          const rows = [];
          for (const r of (Array.isArray(data?.rows) ? data.rows : [])) {
            if (!r || typeof r !== 'object') continue;
            const label = this.decodeText(r.label || r.term || r.tag || r.name || r.slug || '').trim(); if (!label) continue;
            const slug = String(r.slug || this.kwTaxSlugify(label)).trim(); if (!slug) continue;
            const tracked = trackedMap.get(slug) || null;
            const treeStr = this._kwTaxNormalizeTreeStr(r.category_tree || r.breadcrumbs || r.seo_breadcrumbs, r.category_tree_links || r.display_links);
            const vol = toNum(r.search_volume ?? r.exact_volume ?? r.volume);
            const hasMap = Boolean(r.has_taxonomy || r.mapped || r.interest_id || r.is_standalone || r.standalone_url || r.canonical_url || treeStr || String(r.taxonomy_status || '').toLowerCase() === 'mapped');
            const status = String(r.taxonomy_status || ((vol !== null || hasMap) ? 'mapped' : 'pending')).trim().toLowerCase();
            const srcs = Array.isArray(r.sources) && r.sources.length ? r.sources : [String(r.source_type || r.source || (surface === 'keywords' ? 'expansion' : 'annotation'))];
            rows.push(this._kwTaxEnrichRow({
              ...r, slug, label, sources: srcs, search_volume: vol !== null ? Math.round(vol) : null, taxonomy_status: status, has_taxonomy: hasMap,
              category_tree: treeStr, category_tree_links: Array.isArray(r.category_tree_links) ? r.category_tree_links : [],
              parent_branch: String(r.parent_branch || '').trim(), display_links: Array.isArray(r.display_links) ? r.display_links : [],
              is_standalone: r.is_standalone === true ? true : (r.is_standalone === false ? false : undefined),
              standalone_url: r.standalone_url || r.canonical_url || r.idea_url || null, canonical_url: r.canonical_url || null, interest_id: r.interest_id || null,
              updated_at: r.updated_at || lastUpd, pin_count: Math.max(0, Number(r.pin_count ?? r.count ?? 0) || 0), avg_saves: toNum(r.avg_saves),
              daily_save_velocity: toNum(r.daily_save_velocity ?? r.velocity_sum ?? r.velocity_avg ?? r.velocity),
              is_tracked: Boolean(r.is_tracked ?? r.is_tracked_keyword ?? tracked), tracked_keyword_id: r.tracked_keyword_id || tracked?.id || null
            }));
          }
          const normHier = this.taxNormalizeHierarchy(data?.taxonomy_hierarchy, rows, Array.isArray(data?.category_trees) ? data.category_trees : [], null);
          const mat = (data?.matrix && typeof data.matrix === 'object') ? data.matrix : {};
          const normMatArr = (arr, prefix) => (Array.isArray(arr) ? arr : []).map((m, idx) => {
            const tags = Array.isArray(m?.tags) && m.tags.length ? m.tags : ([m?.tag_a, m?.tag_b, m?.tag_c].filter(Boolean));
            return { ...m, key: String(m?.key || (prefix + ':' + (tags.join('|') || m?.label || idx))), label: String(m?.label || tags.join(' + ')).trim(), tags, category_tree: this._kwTaxNormalizeTreeStr(m?.category_tree || m?.breadcrumbs, m?.category_tree_links || m?.display_links), needsRemotePins: !(Array.isArray(m?.pins) && m.pins.length > 0) };
          });
          st.keywordId = String(this.selectedKeyword?.id || data?.keyword_id || ''); st.surface = surface; st.hasServerPayload = true;
          st.serverRows = rows; st.serverBranchIndex = this._kwTaxBuildBranchIndex(rows);
          st.serverHierarchy = normHier; st.serverNodeMap = this._kwTaxBuildNodeMap(normHier);
          st.serverMatrix = { lastUpdatedAt: lastUpd, pairs: normMatArr(mat.pairs, 'pair'), triplets: normMatArr(mat.triplets, 'trip'), bridges: normMatArr(mat.bridges, 'bridge'), modifiers: normMatArr(mat.modifiers, 'mod') };
          st.filtKey = ''; st.matKey = '';
          const sc = (data?.surface_counts && typeof data.surface_counts === 'object') ? data.surface_counts : null;
          if (sc) {
            this.kwTaxSurfaceCounts = { all: Number(sc.all ?? 0), serp: Number(sc.serp ?? 0), vault: Number(sc.vault ?? 0), newborn: Number(sc.newborn ?? 0), related: Number(sc.related ?? 0), keywords: Number(sc.keywords ?? 0) };
            this.kwTaxHasServerCounts = true;
          }
          const sm = (data?.summary && typeof data.summary === 'object') ? data.summary : null;
          this.kwTaxSummary = sm ? { total_terms: Number(sm.total_terms ?? rows.length), mapped_terms: Number(sm.mapped_terms ?? 0), unmapped_terms: Number(sm.unmapped_terms ?? 0), pending_terms: Number(sm.pending_terms ?? 0), max_volume: toNum(sm.max_volume), total_volume: toNum(sm.total_volume) } : null;
          this.kwTaxLastUpdatedAt = lastUpd;
          this.kwTaxStoreVersion = (Number(this.kwTaxStoreVersion) || 0) + 1;
          if (typeof this._kwTaxPushSharedMatrix === 'function') this._kwTaxPushSharedMatrix();
        }`;
}
