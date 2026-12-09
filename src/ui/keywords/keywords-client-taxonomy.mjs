/**
 * Keywords Client App — Row 2 Unified Taxonomy Explorer & Bulk Actions (< 390 LOC)
 *
 * Powers:
 * - Deduplicated 5-source Explorer (Seed, Related Interests, Full-Name Guided Pivots, Expansions, SERP Annotations)
 * - Interactive Category Tree Frequency Counter synchronized bidirectionally with Row 3 Shared Visual Matrix
 * - Bulk Track Keywords, Add to Campaign, Copy, and Zero-VPS-Egress-safe Sync Taxonomy
 */
export function getKeywordsClientTaxonomyMembers() {
  return `        // Row 2 Taxonomy Explorer state
        kwTaxTreeFilter: '',
        kwTaxSearch: '',
        kwTaxSort: 'velocity',
        kwTaxSourceFilter: 'all',
        kwTaxSelectedSlugs: [],
        kwTaxBulkBusy: false,
        kwTaxSyncBusy: false,
        kwTaxCampaignFolderId: '',
        kwTaxPage: 1,
        kwTaxPageSize: 25,

        _resetKwTaxState() {
          this.kwTaxTreeFilter = '';
          this.kwTaxSearch = '';
          this.kwTaxSort = 'velocity';
          this.kwTaxSourceFilter = 'all';
          this.kwTaxSelectedSlugs = [];
          this.kwTaxBulkBusy = false;
          this.kwTaxSyncBusy = false;
          this.kwTaxPage = 1;
          this.sharedMatrixTreeFilter = '';
          this.sharedMatrixSearch = '';
          this.sharedMatrixSelectedKey = '';
          this.sharedMatrixInspectorPins = [];
        },

        kwTaxSlugify(term) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.slugifyInterestTerm === 'function') {
            return window.PAE.slugifyInterestTerm(term);
          }
          return this._slugifyIdeaTerm(this.decodeText(term || ''));
        },

        kwTaxFormatSourceLabel(src) {
          const map = { seed: 'Seed', interest: 'Related Interest', pivot: 'Guided Pivot', expansion: 'Expansion', annotation: 'SERP Annotation' };
          return map[src] || src;
        },

        _kwTaxNormalizeTreeStr(rawTree, rawLinks) {
          if (typeof rawTree === 'string' && rawTree.trim()) return this.decodeText(rawTree).trim();
          const list = Array.isArray(rawTree) && rawTree.length ? rawTree : (Array.isArray(rawLinks) ? rawLinks : []);
          return list.map(item => this.decodeText(typeof item === 'string' ? item : (item?.name || item?.label || '')).trim()).filter(Boolean).join(' > ');
        },

        _kwTaxDictionaryMap() {
          const raw = this.selectedKeywordDetails?.taxonomy_explorer?.dictionary_entries;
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
          return map;
        },

        _kwTaxSerpAnnotationStats() {
          const pins = this.organicCombinedPins.length ? this.organicCombinedPins : (this.selectedKeywordDetails?.current_pins || []);
          const bySlug = new Map();
          for (const pin of pins) {
            const tags = this.getPinVisualTags(pin);
            const rawSaves = pin?.save_count ?? pin?.metadata?.raw_saves;
            const saves = (rawSaves !== null && rawSaves !== undefined && rawSaves !== '' && Number.isFinite(Number(rawSaves))) ? Number(rawSaves) : null;
            const rawVel = pin?.daily_save_velocity;
            const vel = (rawVel !== null && rawVel !== undefined && rawVel !== '' && Number.isFinite(Number(rawVel))) ? Number(rawVel) : null;
            const seenPin = new Set();
            for (const tag of tags) {
              const slug = this.kwTaxSlugify(tag);
              if (!slug || seenPin.has(slug)) continue;
              seenPin.add(slug);
              const cur = bySlug.get(slug) || { slug, label: this.decodeText(tag).trim(), pin_count: 0, total_saves: 0, saves_n: 0, vel_sum: 0, vel_n: 0, pins: [] };
              cur.pin_count++;
              if (saves !== null) { cur.total_saves += saves; cur.saves_n++; }
              if (vel !== null) { cur.vel_sum += vel; cur.vel_n++; }
              if (cur.pins.length < 24) cur.pins.push(pin);
              bySlug.set(slug, cur);
            }
          }
          return bySlug;
        },

        get kwTaxExplorerRows() {
          const dictMap = this._kwTaxDictionaryMap();
          const serpMap = this._kwTaxSerpAnnotationStats();
          const trackedMap = new Map();
          for (const k of (this.keywords || [])) {
            const s = this.kwTaxSlugify(k?.keyword || '');
            if (s) trackedMap.set(s, k);
          }

          const rowsBySlug = new Map();
          const toNum = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;
          const seedLabel = this.decodeText(this.selectedKeyword?.keyword || this.activeKeywordQuery || '').trim();

          const upsert = (rawTerm, sourceKind, extra = {}) => {
            const label = this.decodeText(rawTerm || '').trim();
            if (!label) return;
            const slug = this.kwTaxSlugify(label);
            if (!slug) return;
            const dict = dictMap.get(slug) || null;
            const serp = serpMap.get(slug) || null;
            const tracked = trackedMap.get(slug) || null;
            const existing = rowsBySlug.get(slug);

            const dictVol = toNum(dict?.search_volume ?? dict?.exact_volume ?? dict?.internal_search_count);
            const extraVol = toNum(extra.search_volume);
            const resolvedVol = dictVol !== null ? Math.round(dictVol) : (extraVol !== null ? Math.round(extraVol) : null);
            const resolvedTree = this._kwTaxNormalizeTreeStr(dict?.category_tree || extra.category_tree, dict?.category_tree_links || dict?.seo_breadcrumbs || extra.category_tree_links);
            const resolvedStatus = String(dict?.taxonomy_status || extra.taxonomy_status || (resolvedVol !== null ? 'mapped' : 'pending')).trim().toLowerCase();
            const pinCount = Math.max(Number(extra.pin_count || 0), Number(serp?.pin_count || 0));
            const extraVel = toNum(extra.daily_save_velocity);
            const serpVel = serp && serp.vel_n > 0 ? Number(serp.vel_sum.toFixed(1)) : null;
            const resolvedVel = extraVel !== null ? extraVel : serpVel;
            const avgSaves = toNum(extra.avg_saves) ?? (serp && serp.saves_n > 0 ? Math.round(serp.total_saves / serp.saves_n) : null);

            if (!existing) {
              rowsBySlug.set(slug, {
                slug, label, sources: [sourceKind],
                search_volume: resolvedVol, taxonomy_status: resolvedStatus,
                category_tree: resolvedTree, category_tree_links: dict?.category_tree_links || extra.category_tree_links || [],
                updated_at: dict?.updated_at || extra.updated_at || this.selectedKeywordDetails?.taxonomy_explorer?.last_updated_at || null,
                pin_count: pinCount, avg_saves: avgSaves, daily_save_velocity: resolvedVel,
                is_tracked: Boolean(tracked), tracked_keyword_id: tracked?.id || null
              });
              return;
            }
            if (!existing.sources.includes(sourceKind)) existing.sources.push(sourceKind);
            if (label.length > existing.label.length && sourceKind !== 'annotation') existing.label = label;
            if (existing.search_volume === null && resolvedVol !== null) { existing.search_volume = resolvedVol; existing.taxonomy_status = 'mapped'; }
            if (!existing.category_tree && resolvedTree) existing.category_tree = resolvedTree;
            if (pinCount > existing.pin_count) existing.pin_count = pinCount;
            if (existing.daily_save_velocity === null && resolvedVel !== null) existing.daily_save_velocity = resolvedVel;
            if (existing.avg_saves === null && avgSaves !== null) existing.avg_saves = avgSaves;
          };

          if (seedLabel) {
            upsert(seedLabel, 'seed', {
              search_volume: this.leafSearchVolume,
              category_tree: this.taxonomyBreadcrumbs.map(c => c.name).join(' > '),
              category_tree_links: this.taxonomyBreadcrumbs,
              taxonomy_status: this.leafSearchVolume !== null ? 'mapped' : 'pending'
            });
          }

          const relSources = [
            ...(Array.isArray(this.trendsData?.related_interest_objects) ? this.trendsData.related_interest_objects : []),
            ...(Array.isArray(this.trendsData?.related_interests) ? this.trendsData.related_interests : []),
            ...(Array.isArray(this.relatedInterestsData?.related_interests) ? this.relatedInterestsData.related_interests : []),
            ...(Array.isArray(this.relatedInterestsData?.items) ? this.relatedInterestsData.items : [])
          ];
          for (const ri of relSources) {
            const term = typeof ri === 'string' ? ri : (ri?.full_name || ri?.name || ri?.term || ri?.label || '');
            if (term) upsert(term, 'interest', typeof ri === 'object' && ri ? { search_volume: ri.search_volume, category_tree: ri.category_tree || ri.seo_breadcrumbs } : {});
          }

          // Full-name Guided Idea Pivots ONLY (NEVER truncated suffix short_label!)
          for (const p of (Array.isArray(this.trendsData?.ideas_pivots) ? this.trendsData.ideas_pivots : [])) {
            const fullName = this.decodeText(p?.full_name || p?.name || '').trim();
            if (fullName) {
              upsert(fullName, 'pivot', {
                search_volume: p?.search_volume ?? p?.internal_search_count,
                category_tree: p?.category_tree || p?.seo_breadcrumbs
              });
            }
          }

          for (const ex of (Array.isArray(this.selectedKeywordDetails?.expansions) ? this.selectedKeywordDetails.expansions : [])) {
            const term = ex?.expanded_term || ex?.term || ex?.keyword || ex?.full_name || '';
            if (term) {
              upsert(term, 'expansion', {
                search_volume: ex?.search_volume, category_tree: ex?.category_tree || ex?.seo_breadcrumbs,
                taxonomy_status: ex?.taxonomy_status, updated_at: ex?.updated_at
              });
            }
          }

          const viTop = Array.isArray(this.selectedKeywordDetails?.visual_intelligence?.top_annotations)
            ? this.selectedKeywordDetails.visual_intelligence.top_annotations : [];
          for (const ann of viTop) {
            const term = ann?.label || ann?.tag || ann?.name || ann?.term || '';
            if (term) {
              upsert(term, 'annotation', {
                search_volume: ann?.search_volume, category_tree: ann?.category_tree || ann?.seo_breadcrumbs,
                taxonomy_status: ann?.taxonomy_status, updated_at: ann?.taxonomy_updated_at || ann?.updated_at,
                pin_count: ann?.pin_count ?? ann?.count, avg_saves: ann?.avg_saves,
                daily_save_velocity: ann?.daily_save_velocity ?? ann?.velocity_sum
              });
            }
          }
          for (const serp of serpMap.values()) {
            upsert(serp.label, 'annotation', {
              pin_count: serp.pin_count,
              avg_saves: serp.saves_n > 0 ? Math.round(serp.total_saves / serp.saves_n) : null,
              daily_save_velocity: serp.vel_n > 0 ? Number(serp.vel_sum.toFixed(1)) : null
            });
          }

          return Array.from(rowsBySlug.values());
        },

        get kwTaxCategoryTrees() {
          const map = new Map();
          for (const r of this.kwTaxExplorerRows) {
            if (!r.category_tree) continue;
            const cur = map.get(r.category_tree) || {
              category_tree: r.category_tree, leaf: this.sharedMatrixTreeLeaf(r.category_tree),
              term_count: 0, pin_count: 0, max_search_volume: 0
            };
            cur.term_count++;
            cur.pin_count += Number(r.pin_count || 0);
            if (r.search_volume != null && r.search_volume > cur.max_search_volume) cur.max_search_volume = r.search_volume;
            map.set(r.category_tree, cur);
          }
          const list = Array.from(map.values()).sort((a, b) => (b.pin_count - a.pin_count) || (b.term_count - a.term_count) || (b.max_search_volume - a.max_search_volume));
          const maxScore = Math.max(1, ...list.map(t => (t.pin_count > 0 ? t.pin_count : t.term_count)));
          return list.map(t => ({ ...t, share_pct: Math.max(8, Math.round(((t.pin_count > 0 ? t.pin_count : t.term_count) / maxScore) * 100)) }));
        },

        setKeywordTreeFilter(tree) {
          const clean = String(tree || '').trim();
          this.kwTaxTreeFilter = this.kwTaxTreeFilter === clean ? '' : clean;
          this.kwTaxPage = 1;
          this.sharedMatrixTreeFilter = this.kwTaxTreeFilter;
          if (typeof this.syncSharedMatrixSelection === 'function') this.syncSharedMatrixSelection();
        },

        get kwTaxFilteredRows() {
          let rows = [...this.kwTaxExplorerRows];
          const tf = String(this.kwTaxTreeFilter || '').trim().toLowerCase();
          if (tf) {
            rows = rows.filter(r => {
              const rt = String(r.category_tree || '').toLowerCase();
              return Boolean(rt && (rt === tf || rt.startsWith(tf + ' >') || rt.split(/\\s*[>/]\\s*/).some(s => s === tf)));
            });
          }
          if (this.kwTaxSourceFilter && this.kwTaxSourceFilter !== 'all') {
            rows = rows.filter(r => Array.isArray(r.sources) && r.sources.includes(this.kwTaxSourceFilter));
          }
          const q = String(this.kwTaxSearch || '').trim().toLowerCase();
          if (q) {
            rows = rows.filter(r => r.label.toLowerCase().includes(q) || String(r.category_tree || '').toLowerCase().includes(q));
          }
          const nv = (v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : -Infinity);
          const sort = this.kwTaxSort || 'velocity';
          rows.sort((a, b) => {
            if (sort === 'volume') return (nv(b.search_volume) - nv(a.search_volume)) || (b.pin_count - a.pin_count);
            if (sort === 'pin_count') return (b.pin_count - a.pin_count) || (nv(b.daily_save_velocity) - nv(a.daily_save_velocity));
            if (sort === 'label') return a.label.localeCompare(b.label);
            return (nv(b.daily_save_velocity) - nv(a.daily_save_velocity)) || (b.pin_count - a.pin_count) || (nv(b.search_volume) - nv(a.search_volume));
          });
          return rows;
        },

        get kwTaxTotalPages() { return Math.max(1, Math.ceil(this.kwTaxFilteredRows.length / Number(this.kwTaxPageSize || 25))); },
        get kwTaxEffectivePage() { return Math.min(Math.max(1, Number(this.kwTaxPage) || 1), this.kwTaxTotalPages); },
        get kwTaxPaginatedRows() {
          const size = Math.max(1, Number(this.kwTaxPageSize || 25));
          const start = (this.kwTaxEffectivePage - 1) * size;
          return this.kwTaxFilteredRows.slice(start, start + size);
        },

        kwTaxToggleSelect(slug) {
          this.kwTaxSelectedSlugs = this.kwTaxSelectedSlugs.includes(slug)
            ? this.kwTaxSelectedSlugs.filter(s => s !== slug)
            : [...this.kwTaxSelectedSlugs, slug];
        },
        kwTaxToggleSelectAll() {
          const pageSlugs = this.kwTaxPaginatedRows.map(r => r.slug);
          const allSel = pageSlugs.length > 0 && pageSlugs.every(s => this.kwTaxSelectedSlugs.includes(s));
          this.kwTaxSelectedSlugs = allSel
            ? this.kwTaxSelectedSlugs.filter(s => !pageSlugs.includes(s))
            : Array.from(new Set([...this.kwTaxSelectedSlugs, ...pageSlugs]));
        },
        kwTaxClearSelection() { this.kwTaxSelectedSlugs = []; },

        _kwTaxSelectedTerms() {
          const sel = new Set(this.kwTaxSelectedSlugs || []);
          return this.kwTaxExplorerRows.filter(r => sel.has(r.slug)).map(r => r.label);
        },

        async kwTaxTrackSelected() {
          const terms = this._kwTaxSelectedTerms();
          if (!terms.length || this.kwTaxBulkBusy) return;
          this.kwTaxBulkBusy = true;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/intake'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                keywords: terms, folder_id: this.activeFolderId || null,
                run_expansion: false, run_serp: false, extract_newborn_pins: false, run_newborn: false
              })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            this.showToast('Tracked ' + terms.length + ' keyword(s).', 'success');
            this.kwTaxClearSelection();
            await this.fetchKeywords(true);
          } catch (err) {
            this.showToast('Track keywords failed: ' + err.message, 'error');
          } finally {
            this.kwTaxBulkBusy = false;
          }
        },

        async kwTaxAddSelectedToCampaign() {
          const terms = this._kwTaxSelectedTerms();
          if (!terms.length || this.kwTaxBulkBusy) return;
          const folderId = Number(this.activeFolderId || this.kwTaxCampaignFolderId || this.folders?.[0]?.id || 0);
          if (!folderId) {
            this.showToast('Select or create a campaign first.', 'warning');
            return;
          }
          this.kwTaxBulkBusy = true;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/folders/' + encodeURIComponent(folderId) + '/items'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ keywords: terms })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            this.showToast('Added ' + terms.length + ' keyword(s) to campaign.', 'success');
            this.kwTaxClearSelection();
            await Promise.all([this.fetchKeywords(true), this.fetchFolders()]);
          } catch (err) {
            this.showToast('Add to campaign failed: ' + err.message, 'error');
          } finally {
            this.kwTaxBulkBusy = false;
          }
        },

        kwTaxCopySelected() {
          const terms = this._kwTaxSelectedTerms();
          if (!terms.length) return;
          this.copyToClipboard(terms.join('\\n'), 'Copied ' + terms.length + ' term(s).');
        },

        async triggerKeywordTaxonomySync(forceRefresh = false) {
          const kwId = this.selectedKeyword?.id;
          if (!kwId || this.kwTaxSyncBusy) return;
          this.kwTaxSyncBusy = true;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/' + encodeURIComponent(kwId) + '/taxonomy/sync'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ force_refresh: Boolean(forceRefresh) })
            });
            const data = await res.json().catch(() => ({}));
            if (res.status === 503) {
              this.showToast(data?.message || 'Taxonomy sync requires background automation credentials.', 'error');
              return;
            }
            if (res.status === 429) {
              this.showToast(data?.message || 'Pinterest rate limit active. Retry shortly.', 'warning');
              return;
            }
            if (!res.ok && res.status !== 202) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
            if (res.status === 202 || data?.queued || data?.execution_mode === 'fleet') {
              this.showToast('Taxonomy sync queued via Zero-Cookie background harvester.', 'success');
            } else {
              this.showToast('Taxonomy dictionary synced.', 'success');
              await this.selectKeyword(this.selectedKeyword, false);
            }
          } catch (err) {
            this.showToast('Taxonomy sync failed: ' + err.message, 'error');
          } finally {
            this.kwTaxSyncBusy = false;
          }
        }`;
}
