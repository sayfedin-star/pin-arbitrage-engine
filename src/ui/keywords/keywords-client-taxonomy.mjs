/**
 * Keywords Client App — Row 2 Non-Reactive Taxonomy Store, Progressive Horizontal Sub-Niche Rail
 * & Uncapped Paginated Branch Pins (< 445 LOC)
 */
import { getTaxonomyTreeClientMembers } from '../shared/taxonomy-tree-client.mjs';

export function getKeywordsClientTaxonomyMembers() {
  return `${getTaxonomyTreeClientMembers()},
        UNMAPPED_TREE_KEY: '__pending_unmapped__',
        kwTaxTreeFilter: '', kwTaxStatusFilter: 'all', kwTaxViewMode: 'terms', kwTaxSearch: '',
        kwTaxSort: 'velocity', kwTaxSourceFilter: 'all', kwTaxSelectedSlugs: [], kwTaxBulkBusy: false,
        kwTaxSyncBusy: false, kwTaxCampaignFolderId: '', kwTaxPage: 1, kwTaxPageSize: 25,
        kwTaxPinsSort: 'velocity', kwTaxPinsPage: 1, kwTaxPinsPageSize: 48, kwTaxStoreVersion: 0,

        _kwTaxStore: (() => {
          const _kwTaxNonReactive = new WeakMap();
          const _slot = {};
          return () => {
            let st = _kwTaxNonReactive.get(_slot);
            if (!st) {
              st = { rawExplorer: null, dictionaryEntries: null, dictSrcRef: null, dictMap: new Map(), serpPinsRef: null, serpLen: -1, serpMap: null, expKey: '', expRefs: null, expRows: [], hierRefs: null, hierarchy: { roots: [], top_niches: [], standalone: null }, nodeMap: new Map(), filtKey: '', filtRowsRef: null, filtRows: [], pinsKey: '', pinsRowsRef: null, pinsSerpRef: null, branchPinsAll: [], matKey: '', matRefs: null, matSrc: null };
              _kwTaxNonReactive.set(_slot, st);
            }
            return st;
          };
        })(),

        _setKwRawTaxonomyExplorer(raw) {
          const st = this._kwTaxStore();
          st.rawExplorer = (raw && typeof raw === 'object') ? raw : null;
          st.dictionaryEntries = (st.rawExplorer && st.rawExplorer.dictionary_entries && typeof st.rawExplorer.dictionary_entries === 'object') ? st.rawExplorer.dictionary_entries : null;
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
          if (inlineDict && typeof inlineDict === 'object') return inlineDict;
          return this._kwTaxStore().dictionaryEntries || {};
        },

        _resetKwTaxState() {
          this.kwTaxTreeFilter = ''; this.kwTaxStatusFilter = 'all'; this.kwTaxViewMode = 'terms';
          this.kwTaxSearch = ''; this.kwTaxSort = 'velocity'; this.kwTaxSourceFilter = 'all';
          this.kwTaxSelectedSlugs = []; this.kwTaxBulkBusy = false; this.kwTaxSyncBusy = false;
          this.kwTaxPage = 1; this.kwTaxPinsSort = 'velocity'; this.kwTaxPinsPage = 1;
          this.sharedMatrixTreeFilter = ''; this.sharedMatrixSearch = ''; this.sharedMatrixSelectedKey = ''; this.sharedMatrixInspectorPins = [];
          this._setKwRawTaxonomyExplorer(null);
        },

        kwTaxSlugify(term) { return (typeof window !== 'undefined' && window.PAE?.slugifyInterestTerm) ? window.PAE.slugifyInterestTerm(term) : this._slugifyIdeaTerm(this.decodeText(term || '')); },
        kwTaxFormatSourceLabel(src) { return ({ seed: 'Seed', interest: 'Related Interest', pivot: 'Guided Pivot', expansion: 'Expansion', annotation: 'SERP Annotation' })[src] || src; },
        kwTaxSegCls(active) { return active ? 'kw-pri font-semibold' : 'kw-m hover:text-slate-900 dark:hover:text-slate-100'; },
        kwTaxCrumbCls(path) { return this.kwTaxTreeFilter === path ? 'kw-pri border-slate-900 dark:border-slate-100' : 'kw-p hover:border-slate-400'; },
        kwTaxCapsuleCls(path) { return this.kwTaxTreeFilter === path ? 'kw-pri border-slate-900 dark:border-slate-100' : 'kw-btn hover:border-slate-400 dark:hover:border-slate-600'; },
        kwTaxStatusPillCls(status) { return this.kwTaxStatusFilter === status ? 'kw-pri border-slate-900 dark:border-slate-100 font-semibold' : 'kw-btn'; },
        kwTaxVelCls(v) { return (v !== null && v !== undefined && v !== '' && Number(v) > 0) ? 'kw-em' : 'kw-p'; },
        kwTaxVolCls(row) { return this.sharedMatrixVolumeIsMapped(row?.search_volume, row?.taxonomy_status) ? 'font-semibold kw-i' : 'inline-flex px-1.5 py-0.5 rounded text-[10px] font-sans font-medium kw-p'; },
        kwTaxTreeVelCls(v, active) { return active ? 'opacity-85' : ((v !== null && v !== undefined && v !== '' && Number(v) > 0) ? 'text-emerald-700 dark:text-emerald-400' : 'kw-m'); },

        kwTaxPinProvenanceBadge(pin) {
          if (!pin || typeof pin !== 'object') return '';
          if (pin.rank_position != null && pin.rank_position !== '') return '#' + pin.rank_position;
          if (pin.guest_rank_position != null && pin.guest_rank_position !== '') return 'Guest #' + pin.guest_rank_position;
          if (pin.is_displaced) return 'Vault';
          if (pin.is_newborn_only || pin.is_newborn) return 'Newborn';
          return String(pin.surface_badge || '').trim();
        },
        kwTaxPinDestUrl(pin) {
          const raw = String(pin?.destination_url || pin?.link || pin?.metadata?.destination_url || '').trim();
          const safe = raw && typeof this.safeUrl === 'function' ? this.safeUrl(raw) : '';
          return /^https?:\\/\\//i.test(safe) ? safe : '';
        },
        kwTaxPinDomainLabel(pin) {
          const dom = String(pin?.clean_domain || pin?.domain || pin?.metadata?.domain || '').trim().toLowerCase().replace(/^www\\./, '');
          return (!dom || dom === 'uploaded by user' || dom === 'uploaded-by-user' || dom === 'organic') ? '' : dom;
        },
        _kwTaxDiscoveryPins() {
          const base = this.allCombinedPins.length ? this.allCombinedPins : (this.selectedKeywordDetails?.current_pins || []);
          return base.filter((p) => !(p?.is_newborn_only && p?.is_repin === true));
        },
        _kwTaxNormalizeTreeStr(rawTree, rawLinks) {
          if (typeof rawTree === 'string' && rawTree.trim()) return this.decodeText(rawTree).trim();
          const list = Array.isArray(rawTree) && rawTree.length ? rawTree : (Array.isArray(rawLinks) ? rawLinks : []);
          return list.map((item) => this.decodeText(typeof item === 'string' ? item : (item?.name || item?.label || '')).trim()).filter(Boolean).join(' > ');
        },
        _kwTaxDictionaryMap() {
          const raw = this._getKwRawTaxonomyDictionary();
          const st = this._kwTaxStore();
          if (st.dictSrcRef === raw && st.dictMap) return st.dictMap;
          const map = new Map();
          if (Array.isArray(raw)) {
            for (const entry of raw) {
              const slug = this.kwTaxSlugify(entry?.slug || entry?.normalized_term || entry?.term || entry?.label || '');
              if (slug) map.set(slug, entry);
            }
          } else if (raw && typeof raw === 'object') {
            for (const [k, entry] of Object.entries(raw)) {
              const slug = this.kwTaxSlugify(entry?.slug || entry?.normalized_term || k);
              if (slug && entry && typeof entry === 'object') map.set(slug, entry);
            }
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
            const rawSaves = pin?.save_count ?? pin?.metadata?.raw_saves;
            const saves = (rawSaves !== null && rawSaves !== undefined && rawSaves !== '' && Number.isFinite(Number(rawSaves))) ? Number(rawSaves) : null;
            const rawVel = pin?.daily_save_velocity;
            const vel = (rawVel !== null && rawVel !== undefined && rawVel !== '' && Number.isFinite(Number(rawVel))) ? Number(rawVel) : null;
            const seenPin = new Set();
            for (const tag of this.getPinVisualTags(pin)) {
              const slug = this.kwTaxSlugify(tag);
              if (!slug || seenPin.has(slug)) continue;
              seenPin.add(slug);
              const cur = bySlug.get(slug) || { slug, label: this.decodeText(tag).trim(), pin_count: 0, total_saves: 0, saves_n: 0, vel_sum: 0, vel_n: 0, pins: [] };
              cur.pin_count++;
              if (saves !== null) { cur.total_saves += saves; cur.saves_n++; }
              if (vel !== null) { cur.vel_sum += Math.max(0, vel); cur.vel_n++; }
              cur.pins.push(pin);
              bySlug.set(slug, cur);
            }
          }
          st.serpPinsRef = base; st.serpLen = base.length; st.serpMap = bySlug;
          return bySlug;
        },
        _kwTaxRowStatus(row) {
          if (!row) return 'pending';
          if (row._isStandalone) return 'standalone';
          if (this.sharedMatrixVolumeIsMapped(row.search_volume, row.taxonomy_status)) return 'mapped';
          const st = String(row.taxonomy_status || '').trim().toLowerCase();
          return (st === 'unmapped' || st === 'not_found') ? 'unmapped' : 'pending';
        },
        _kwTaxRowMatchesBranch(row, tf) {
          if (!tf) return true;
          if (tf === this.UNMAPPED_TREE_KEY) return !row._isStandalone && (!row._crumbs || row._crumbs.length === 0);
          const branchPath = Array.isArray(row._crumbs) ? row._crumbs.map((c) => c.name).join(' > ') : (row.parent_branch || row.category_tree);
          return this.taxMatchesBranch(branchPath, tf, Boolean(row._isStandalone));
        },
        _kwTaxRowMatchesStatus(row, sf) {
          if (!sf || sf === 'all') return true;
          if (sf === 'standalone') return Boolean(row._isStandalone);
          if (sf === 'mapped') return this.sharedMatrixVolumeIsMapped(row.search_volume, row.taxonomy_status);
          return this._kwTaxRowStatus(row) === sf;
        },

        get kwTaxExplorerRows() {
          const dictMap = this._kwTaxDictionaryMap();
          const serpMap = this._kwTaxSerpAnnotationStats();
          const st = this._kwTaxStore();
          const seedLabel = this.decodeText(this.selectedKeyword?.keyword || this.activeKeywordQuery || '').trim();
          const leafVol = this.leafSearchVolume;
          const kwList = this.keywords || [];
          const det = this.selectedKeywordDetails;
          const expKey = seedLabel + '|' + String(leafVol ?? '') + '|' + kwList.length + '|' + (this.kwTaxStoreVersion || 0);
          if (st.expKey === expKey && st.expRefs && st.expRefs[0] === dictMap && st.expRefs[1] === serpMap
            && st.expRefs[2] === det && st.expRefs[3] === this.trendsData && st.expRefs[4] === this.relatedInterestsData
            && st.expRefs[5] === kwList) return st.expRows;

          const trackedMap = new Map();
          for (const k of kwList) { const s = this.kwTaxSlugify(k?.keyword || ''); if (s) trackedMap.set(s, k); }
          const rowsBySlug = new Map();
          const toNum = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;
          const lastUpd = this._getKwRawTaxonomyExplorer()?.last_updated_at || null;

          const upsert = (rawTerm, sourceKind, extra = {}) => {
            const label = this.decodeText(rawTerm || '').trim(); if (!label) return;
            const slug = this.kwTaxSlugify(label); if (!slug) return;
            const dict = dictMap.get(slug) || null; const serp = serpMap.get(slug) || null;
            const tracked = trackedMap.get(slug) || null; const existing = rowsBySlug.get(slug);
            const dictVol = toNum(dict?.search_volume ?? dict?.exact_volume ?? dict?.internal_search_count);
            const extraVol = toNum(extra.search_volume);
            const resolvedVol = dictVol !== null ? Math.round(dictVol) : (extraVol !== null ? Math.round(extraVol) : null);
            const resolvedTree = this._kwTaxNormalizeTreeStr(dict?.category_tree || extra.category_tree, dict?.category_tree_links || dict?.seo_breadcrumbs || extra.category_tree_links);
            const resolvedStatus = String(dict?.taxonomy_status || extra.taxonomy_status || (resolvedVol !== null ? 'mapped' : 'pending')).trim().toLowerCase();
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
                slug, label, sources: [sourceKind], search_volume: resolvedVol, taxonomy_status: resolvedStatus,
                category_tree: resolvedTree, category_tree_links: dict?.category_tree_links || extra.category_tree_links || [],
                parent_branch: parentBranch, display_links: displayLinks, is_standalone: isStandalone,
                standalone_url: standaloneUrl, canonical_url: dict?.canonical_url || null, interest_id: dict?.interest_id || null,
                updated_at: dict?.updated_at || extra.updated_at || lastUpd,
                pin_count: pinCount, avg_saves: avgSaves, daily_save_velocity: resolvedVel,
                is_tracked: Boolean(tracked), tracked_keyword_id: tracked?.id || null
              });
              return;
            }
            if (!existing.sources.includes(sourceKind)) existing.sources.push(sourceKind);
            if (label.length > existing.label.length && sourceKind !== 'annotation') existing.label = label;
            if (existing.search_volume === null && resolvedVol !== null) { existing.search_volume = resolvedVol; existing.taxonomy_status = 'mapped'; }
            if (!existing.category_tree && resolvedTree) existing.category_tree = resolvedTree;
            if (!existing.parent_branch && parentBranch) existing.parent_branch = parentBranch;
            if ((!existing.display_links || !existing.display_links.length) && displayLinks.length) existing.display_links = displayLinks;
            if (existing.is_standalone === undefined && isStandalone !== undefined) existing.is_standalone = isStandalone;
            if (!existing.standalone_url && standaloneUrl) existing.standalone_url = standaloneUrl;
            if (pinCount > existing.pin_count) existing.pin_count = pinCount;
            if (existing.daily_save_velocity === null && resolvedVel !== null) existing.daily_save_velocity = resolvedVel;
            if (existing.avg_saves === null && avgSaves !== null) existing.avg_saves = avgSaves;
          };

          if (seedLabel) upsert(seedLabel, 'seed', { search_volume: leafVol, category_tree: this.taxonomyBreadcrumbs.map((c) => c.name).join(' > '), category_tree_links: this.taxonomyBreadcrumbs, taxonomy_status: leafVol !== null ? 'mapped' : 'pending' });
          for (const ri of [...(Array.isArray(this.trendsData?.related_interest_objects) ? this.trendsData.related_interest_objects : []), ...(Array.isArray(this.trendsData?.related_interests) ? this.trendsData.related_interests : []), ...(Array.isArray(this.relatedInterestsData?.related_interests) ? this.relatedInterestsData.related_interests : []), ...(Array.isArray(this.relatedInterestsData?.items) ? this.relatedInterestsData.items : [])]) {
            const term = typeof ri === 'string' ? ri : (ri?.full_name || ri?.name || ri?.term || ri?.label || '');
            if (term) upsert(term, 'interest', typeof ri === 'object' && ri ? { search_volume: ri.search_volume, category_tree: ri.category_tree || ri.seo_breadcrumbs } : {});
          }
          for (const p of (Array.isArray(this.trendsData?.ideas_pivots) ? this.trendsData.ideas_pivots : [])) {
            const fullName = this.decodeText(p?.full_name || p?.name || '').trim();
            if (fullName) upsert(fullName, 'pivot', { search_volume: p?.search_volume ?? p?.internal_search_count, category_tree: p?.category_tree || p?.seo_breadcrumbs });
          }
          for (const ex of (Array.isArray(det?.expansions) ? det.expansions : [])) {
            const term = ex?.expanded_term || ex?.term || ex?.keyword || ex?.full_name || '';
            if (term) upsert(term, 'expansion', { search_volume: ex?.search_volume, category_tree: ex?.category_tree || ex?.seo_breadcrumbs, category_tree_links: ex?.category_tree_links, parent_branch: ex?.parent_branch, display_links: ex?.display_links, is_standalone: ex?.is_standalone, standalone_url: ex?.standalone_url, taxonomy_status: ex?.taxonomy_status, updated_at: ex?.updated_at });
          }
          for (const ann of (Array.isArray(det?.visual_intelligence?.top_annotations) ? det.visual_intelligence.top_annotations : [])) {
            const term = ann?.label || ann?.tag || ann?.name || ann?.term || '';
            if (term) upsert(term, 'annotation', { search_volume: ann?.search_volume, category_tree: ann?.category_tree || ann?.seo_breadcrumbs, category_tree_links: ann?.category_tree_links, parent_branch: ann?.parent_branch, display_links: ann?.display_links, is_standalone: ann?.is_standalone, standalone_url: ann?.standalone_url, taxonomy_status: ann?.taxonomy_status, updated_at: ann?.taxonomy_updated_at || ann?.updated_at, pin_count: ann?.pin_count ?? ann?.count, avg_saves: ann?.avg_saves, daily_save_velocity: ann?.daily_save_velocity ?? ann?.velocity_sum });
          }
          for (const serp of serpMap.values()) {
            upsert(serp.label, 'annotation', { pin_count: serp.pin_count, avg_saves: serp.saves_n > 0 ? Math.round(serp.total_saves / serp.saves_n) : null, daily_save_velocity: serp.vel_n > 0 ? Number(serp.vel_sum.toFixed(1)) : null });
          }
          const rows = Array.from(rowsBySlug.values());
          for (const r of rows) {
            r._isStandalone = this.taxIsStandaloneRow(r);
            r._crumbs = r._isStandalone ? [] : this.taxBreadcrumbSegments(r);
            r._standaloneUrl = r._isStandalone ? this.taxStandaloneUrl(r) : '';
          }
          st.expKey = expKey; st.expRefs = [dictMap, serpMap, det, this.trendsData, this.relatedInterestsData, kwList]; st.expRows = rows;
          return rows;
        },

        get kwTaxHierarchy() {
          const rows = this.kwTaxExplorerRows; const serpMap = this._kwTaxSerpAnnotationStats(); const rawExp = this._getKwRawTaxonomyExplorer();
          const st = this._kwTaxStore();
          if (st.hierRefs && st.hierRefs[0] === rows && st.hierRefs[1] === serpMap && st.hierRefs[2] === rawExp) return st.hierarchy;
          let hier = this.taxBuildClientHierarchy(rows, serpMap);
          if (hier.roots.length === 0 && !hier.standalone) hier = this.taxNormalizeHierarchy(rawExp?.taxonomy_hierarchy, [], rawExp?.category_trees || [], null);
          const nodeMap = new Map();
          const idx = (list) => {
            for (const n of (Array.isArray(list) ? list : [])) {
              const k = n && typeof n === 'object' ? this.taxSplitSegments(n.path || n.name || '').map((s) => s.toLowerCase()).join(' > ') : '';
              if (k) nodeMap.set(k, n);
              if (Array.isArray(n?.children) && n.children.length) idx(n.children);
            }
          };
          idx(hier.roots);
          st.hierRefs = [rows, serpMap, rawExp]; st.hierarchy = hier; st.nodeMap = nodeMap;
          return hier;
        },
        get kwTaxTopNiches() { return this.kwTaxHierarchy.top_niches; },
        get kwTaxCategoryTrees() { return this.kwTaxTopNiches.map((n) => ({ ...n, category_tree: n.path, leaf: n.name, term_count: n.annotation_count })); },
        get kwTaxStandaloneBucket() {
          const st = this.kwTaxHierarchy.standalone;
          if (st && st.annotation_count > 0) return st;
          const cnt = Number(this._getKwRawTaxonomyExplorer()?.standalone_count || 0);
          return cnt > 0 ? { path: this.STANDALONE_TREE_KEY, name: 'Standalone Interests', annotation_count: cnt, pin_count: 0, velocity_sum: null } : null;
        },
        get kwTaxUnmappedBucket() {
          const rows = this.kwTaxExplorerRows.filter((r) => !r._isStandalone && (!r._crumbs || r._crumbs.length === 0));
          if (!rows.length) return null;
          const serpMap = this._kwTaxSerpAnnotationStats(); const pinVel = new Map();
          for (const r of rows) {
            for (const p of (serpMap.get(r.slug)?.pins || [])) {
              const pid = String(p?.pin_id || '').trim(); if (!pid) continue;
              const rv = p?.daily_save_velocity;
              const v = (rv !== null && rv !== undefined && rv !== '' && Number.isFinite(Number(rv))) ? Math.max(0, Number(rv)) : null;
              if (!pinVel.has(pid) || (pinVel.get(pid) === null && v !== null)) pinVel.set(pid, v);
            }
          }
          let sum = 0; let vn = 0;
          for (const v of pinVel.values()) { if (v !== null) { sum += v; vn += 1; } }
          return { path: this.UNMAPPED_TREE_KEY, name: 'Pending / Unmapped', annotation_count: rows.length, pin_count: pinVel.size, velocity_sum: vn > 0 ? Math.round(sum * 10) / 10 : null, child_count: 0, kind: 'unmapped' };
        },
        kwTaxPruneMicroLeaves(nodes) {
          if (!Array.isArray(nodes) || !nodes.length) return [];
          return nodes.filter((n) => n && typeof n === 'object' && !(Number(n.depth ?? 0) >= 1 && !(Array.isArray(n.children) && n.children.length) && Number(n.annotation_count ?? n.term_count ?? 0) <= 1 && Number(n.pin_count ?? 0) <= 1));
        },
        _kwTaxActiveNode() {
          const tf = String(this.kwTaxTreeFilter || '').trim();
          if (!tf || tf === this.STANDALONE_TREE_KEY || tf === this.UNMAPPED_TREE_KEY) return null;
          void this.kwTaxHierarchy;
          return this._kwTaxStore().nodeMap.get(this.taxSplitSegments(tf).map((s) => s.toLowerCase()).join(' > ')) || null;
        },
        get kwTaxBreadcrumbTrail() {
          const tf = String(this.kwTaxTreeFilter || '').trim();
          if (!tf) return [];
          if (tf === this.STANDALONE_TREE_KEY) return [{ name: 'Standalone', path: this.STANDALONE_TREE_KEY, isCurrent: true }];
          if (tf === this.UNMAPPED_TREE_KEY) return [{ name: 'Pending / Unmapped', path: this.UNMAPPED_TREE_KEY, isCurrent: true }];
          const segs = this.taxSplitSegments(tf);
          return segs.map((name, idx) => ({ name, path: segs.slice(0, idx + 1).join(' > '), isCurrent: idx === segs.length - 1 }));
        },
        get kwTaxSubNicheCapsules() {
          const tf = String(this.kwTaxTreeFilter || '').trim();
          const toCap = (n, depth) => ({ path: n.path, name: n.name, depth, annotation_count: Number(n.annotation_count || 0), pin_count: Number(n.pin_count || 0), velocity_sum: n.velocity_sum ?? null, child_count: Array.isArray(n.children) ? n.children.length : 0, kind: 'branch' });
          if (!tf) {
            const caps = (this.kwTaxHierarchy.roots || []).map((n) => toCap(n, 0));
            const st = this.kwTaxStandaloneBucket; if (st && st.annotation_count > 0) caps.push({ ...st, name: 'Standalone', depth: 0, child_count: 0, kind: 'standalone' });
            const unm = this.kwTaxUnmappedBucket; if (unm && unm.annotation_count > 0) caps.push(unm);
            return caps;
          }
          if (tf === this.STANDALONE_TREE_KEY || tf === this.UNMAPPED_TREE_KEY) return [];
          const kids = Array.isArray(this._kwTaxActiveNode()?.children) ? this._kwTaxActiveNode().children : [];
          return this.kwTaxPruneMicroLeaves(kids).map((n) => toCap(n, Number(n.depth ?? 1)));
        },
        get kwTaxFoldedMicroLeafCount() {
          const active = this._kwTaxActiveNode();
          if (!active) return 0;
          const kids = Array.isArray(active.children) ? active.children : [];
          return Number(active.folded_micro_leaf_count || 0) + Math.max(0, kids.length - this.kwTaxPruneMicroLeaves(kids).length);
        },
        get kwTaxStatusCounts() {
          const tf = String(this.kwTaxTreeFilter || '').trim();
          const scoped = tf ? this.kwTaxExplorerRows.filter((r) => this._kwTaxRowMatchesBranch(r, tf)) : this.kwTaxExplorerRows;
          const counts = { all: scoped.length, mapped: 0, standalone: 0, pending: 0, unmapped: 0 };
          for (const r of scoped) {
            if (r._isStandalone) counts.standalone++;
            if (this.sharedMatrixVolumeIsMapped(r.search_volume, r.taxonomy_status)) counts.mapped++;
            else if (this._kwTaxRowStatus(r) === 'unmapped') counts.unmapped++;
            else counts.pending++;
          }
          return counts;
        },
        get kwTaxActiveBranchSummary() {
          const tf = String(this.kwTaxTreeFilter || '').trim();
          const active = this._kwTaxActiveNode();
          let velocity = active ? (active.velocity_sum ?? null) : null;
          if (!tf) {
            let sum = 0; let vn = 0;
            for (const p of this.kwTaxBranchPinsAll) {
              const rv = p?.daily_save_velocity;
              if (rv !== null && rv !== undefined && rv !== '' && Number.isFinite(Number(rv))) { sum += Math.max(0, Number(rv)); vn++; }
            }
            velocity = vn > 0 ? Math.round(sum * 10) / 10 : null;
          } else if (tf === this.STANDALONE_TREE_KEY) velocity = this.kwTaxStandaloneBucket?.velocity_sum ?? null;
          else if (tf === this.UNMAPPED_TREE_KEY) velocity = this.kwTaxUnmappedBucket?.velocity_sum ?? null;
          return { terms: this.kwTaxFilteredRows.length, pins: this.kwTaxBranchPinsTotal, velocity };
        },
        kwTaxBranchDisplayLabel(tree) { const c = String(tree || '').trim(); return c === this.UNMAPPED_TREE_KEY ? 'Pending / Unmapped' : this.taxBranchLabel(c); },
        kwTaxClearTreeFilter() { this.kwTaxSelectBranch(''); },
        kwTaxSelectBranch(tree) {
          const clean = String(tree || '').trim();
          this.kwTaxTreeFilter = clean; this.kwTaxPage = 1; this.kwTaxPinsPage = 1;
          this.sharedMatrixTreeFilter = clean === this.UNMAPPED_TREE_KEY ? '' : clean;
          if (typeof this.syncSharedMatrixSelection === 'function') this.syncSharedMatrixSelection();
        },
        setKeywordTreeFilter(tree) { const c = String(tree || '').trim(); this.kwTaxSelectBranch(this.kwTaxTreeFilter === c ? '' : c); },
        setKwTaxStatusFilter(status) { this.kwTaxStatusFilter = ['all', 'mapped', 'standalone', 'pending', 'unmapped'].includes(status) ? status : 'all'; this.kwTaxPage = 1; this.kwTaxPinsPage = 1; },
        kwTaxInspectBranchPins(tree) { const c = String(tree || '').trim(); if (!c) return; this.kwTaxViewMode = 'pins'; this.kwTaxSelectBranch(c); },

        get kwTaxFilteredRows() {
          const baseRows = this.kwTaxExplorerRows;
          const tf = String(this.kwTaxTreeFilter || '').trim(); const sf = String(this.kwTaxStatusFilter || 'all');
          const srcF = String(this.kwTaxSourceFilter || 'all'); const q = String(this.kwTaxSearch || '').trim().toLowerCase();
          const sort = this.kwTaxSort || 'velocity'; const st = this._kwTaxStore();
          const filtKey = [tf, sf, srcF, q, sort].join('\\u001f');
          if (st.filtRowsRef === baseRows && st.filtKey === filtKey) return st.filtRows;
          let rows = baseRows;
          if (tf) rows = rows.filter((r) => this._kwTaxRowMatchesBranch(r, tf));
          if (sf !== 'all') rows = rows.filter((r) => this._kwTaxRowMatchesStatus(r, sf));
          if (srcF !== 'all') rows = rows.filter((r) => Array.isArray(r.sources) && r.sources.includes(srcF));
          if (q) rows = rows.filter((r) => r.label.toLowerCase().includes(q) || String(r.category_tree || '').toLowerCase().includes(q));
          const sorted = rows === baseRows ? [...rows] : rows;
          const nv = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : -1e15);
          sorted.sort((a, b) => {
            if (sort === 'volume') return (nv(b.search_volume) - nv(a.search_volume)) || (b.pin_count - a.pin_count);
            if (sort === 'pin_count') return (b.pin_count - a.pin_count) || (nv(b.daily_save_velocity) - nv(a.daily_save_velocity));
            if (sort === 'label') return a.label.localeCompare(b.label);
            return (nv(b.daily_save_velocity) - nv(a.daily_save_velocity)) || (b.pin_count - a.pin_count) || (nv(b.search_volume) - nv(a.search_volume));
          });
          st.filtRowsRef = baseRows; st.filtKey = filtKey; st.filtRows = sorted;
          return sorted;
        },
        get kwTaxBranchPinsAll() {
          const tf = String(this.kwTaxTreeFilter || '').trim(); const serpMap = this._kwTaxSerpAnnotationStats();
          const sourceRows = tf ? this.kwTaxExplorerRows.filter((r) => this._kwTaxRowMatchesBranch(r, tf)) : this.kwTaxFilteredRows;
          const sort = String(this.kwTaxPinsSort || 'velocity'); const st = this._kwTaxStore();
          const pinsKey = [tf, sort, tf ? '' : this.kwTaxStatusFilter, tf ? '' : this.kwTaxSourceFilter, tf ? '' : this.kwTaxSearch].join('\\u001f');
          const rowsAnchor = tf ? this.kwTaxExplorerRows : sourceRows;
          if (st.pinsKey === pinsKey && st.pinsRowsRef === rowsAnchor && st.pinsSerpRef === serpMap) return st.branchPinsAll;
          const byPin = new Map();
          for (const r of sourceRows) {
            const hit = r.slug ? serpMap.get(r.slug) : null;
            if (!hit || !hit.pins.length) continue;
            for (const pin of hit.pins) {
              const pid = String(pin?.pin_id || '').trim(); if (!pid) continue;
              let entry = byPin.get(pid);
              if (!entry) { entry = { ...pin, matching_tags: [r.label], surface_badge: this.kwTaxPinProvenanceBadge(pin) }; byPin.set(pid, entry); }
              else if (!entry.matching_tags.includes(r.label)) entry.matching_tags.push(r.label);
            }
          }
          const out = Array.from(byPin.values());
          const nv = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : -1e15);
          out.sort((a, b) => {
            if (sort === 'saves') return (nv(b.save_count ?? b.metadata?.raw_saves) - nv(a.save_count ?? a.metadata?.raw_saves)) || (nv(b.daily_save_velocity) - nv(a.daily_save_velocity)) || (this.getEffectiveSortRank(a) - this.getEffectiveSortRank(b));
            if (sort === 'age') return ((new Date(this.getPinCreatedDate(b) || 0).getTime() || 0) - (new Date(this.getPinCreatedDate(a) || 0).getTime() || 0)) || (nv(b.daily_save_velocity) - nv(a.daily_save_velocity));
            return (nv(b.daily_save_velocity) - nv(a.daily_save_velocity)) || (nv(b.save_count ?? b.metadata?.raw_saves) - nv(a.save_count ?? a.metadata?.raw_saves)) || (this.getEffectiveSortRank(a) - this.getEffectiveSortRank(b));
          });
          st.pinsKey = pinsKey; st.pinsRowsRef = rowsAnchor; st.pinsSerpRef = serpMap; st.branchPinsAll = out;
          return out;
        },
        get kwTaxBranchPinsTotal() { return this.kwTaxBranchPinsAll.length; },
        get kwTaxPinsTotalPages() { return Math.max(1, Math.ceil(this.kwTaxBranchPinsTotal / Math.max(1, Number(this.kwTaxPinsPageSize || 48)))); },
        get kwTaxPinsEffectivePage() { return Math.min(Math.max(1, Number(this.kwTaxPinsPage) || 1), this.kwTaxPinsTotalPages); },
        get kwTaxBranchPins() { const sz = Math.max(1, Number(this.kwTaxPinsPageSize || 48)); const start = (this.kwTaxPinsEffectivePage - 1) * sz; return this.kwTaxBranchPinsAll.slice(start, start + sz); },
        get kwTaxTotalPages() { return Math.max(1, Math.ceil(this.kwTaxFilteredRows.length / Number(this.kwTaxPageSize || 25))); },
        get kwTaxEffectivePage() { return Math.min(Math.max(1, Number(this.kwTaxPage) || 1), this.kwTaxTotalPages); },
        get kwTaxPaginatedRows() { const sz = Math.max(1, Number(this.kwTaxPageSize || 25)); const start = (this.kwTaxEffectivePage - 1) * sz; return this.kwTaxFilteredRows.slice(start, start + sz); },
        kwTaxToggleSelect(slug) { this.kwTaxSelectedSlugs = this.kwTaxSelectedSlugs.includes(slug) ? this.kwTaxSelectedSlugs.filter((s) => s !== slug) : [...this.kwTaxSelectedSlugs, slug]; },
        kwTaxToggleSelectAll() {
          const pageSlugs = this.kwTaxPaginatedRows.map((r) => r.slug);
          const allSel = pageSlugs.length > 0 && pageSlugs.every((s) => this.kwTaxSelectedSlugs.includes(s));
          this.kwTaxSelectedSlugs = allSel ? this.kwTaxSelectedSlugs.filter((s) => !pageSlugs.includes(s)) : Array.from(new Set([...this.kwTaxSelectedSlugs, ...pageSlugs]));
        },
        kwTaxClearSelection() { this.kwTaxSelectedSlugs = []; },
        _kwTaxSelectedTerms() { const sel = new Set(this.kwTaxSelectedSlugs || []); return this.kwTaxExplorerRows.filter((r) => sel.has(r.slug)).map((r) => r.label); },
        async kwTaxTrackSelected() {
          const terms = this._kwTaxSelectedTerms(); if (!terms.length || this.kwTaxBulkBusy) return;
          this.kwTaxBulkBusy = true;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/intake'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keywords: terms, folder_id: this.activeFolderId || null, run_expansion: false, run_serp: false, extract_newborn_pins: false, run_newborn: false }) });
            const data = await res.json().catch(() => ({})); if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            this.showToast('Tracked ' + terms.length + ' keyword(s).', 'success'); this.kwTaxClearSelection(); await this.fetchKeywords(true);
          } catch (err) { this.showToast('Track keywords failed: ' + err.message, 'error'); } finally { this.kwTaxBulkBusy = false; }
        },
        async kwTaxAddSelectedToCampaign() {
          const terms = this._kwTaxSelectedTerms(); if (!terms.length || this.kwTaxBulkBusy) return;
          const folderId = Number(this.activeFolderId || this.kwTaxCampaignFolderId || this.folders?.[0]?.id || 0);
          if (!folderId) { this.showToast('Select or create a campaign first.', 'warning'); return; }
          this.kwTaxBulkBusy = true;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/folders/' + encodeURIComponent(folderId) + '/items'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keywords: terms }) });
            const data = await res.json().catch(() => ({})); if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            this.showToast('Added ' + terms.length + ' keyword(s) to campaign.', 'success'); this.kwTaxClearSelection(); await Promise.all([this.fetchKeywords(true), this.fetchFolders()]);
          } catch (err) { this.showToast('Add to campaign failed: ' + err.message, 'error'); } finally { this.kwTaxBulkBusy = false; }
        },
        kwTaxCopySelected() { const terms = this._kwTaxSelectedTerms(); if (terms.length) this.copyToClipboard(terms.join('\\n'), 'Copied ' + terms.length + ' term(s).'); },
        async triggerKeywordTaxonomySync(forceRefresh = false) {
          const kwId = this.selectedKeyword?.id; if (!kwId || this.kwTaxSyncBusy) return;
          this.kwTaxSyncBusy = true;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/' + encodeURIComponent(kwId) + '/taxonomy/sync'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force_refresh: Boolean(forceRefresh) }) });
            const data = await res.json().catch(() => ({}));
            if (res.status === 503) { this.showToast(data?.message || 'Taxonomy sync requires background automation credentials.', 'error'); return; }
            if (res.status === 429) { this.showToast(data?.message || 'Pinterest rate limit active. Retry shortly.', 'warning'); return; }
            if (!res.ok && res.status !== 202) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            if (res.status === 202 || data?.queued || data?.execution_mode === 'fleet') this.showToast('Taxonomy sync queued via Zero-Cookie background harvester.', 'success');
            else { this.showToast('Taxonomy dictionary synced.', 'success'); await this.selectKeyword(this.selectedKeyword, false); }
          } catch (err) { this.showToast('Taxonomy sync failed: ' + err.message, 'error'); } finally { this.kwTaxSyncBusy = false; }
        }`;
}
