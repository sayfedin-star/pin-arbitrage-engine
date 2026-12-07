/**
 * Keywords Client App — SERP Intelligence, Pin Dossier Drawer, Visual Lens & Helpers
 */
export function getKeywordsClientIntelMembers() {
  return `        get analyzedPinsList() {
          if (this.intelScope === 'active') return this.selectedKeywordDetails?.current_pins || [];
          return this.allCombinedPins;
        },

        get totalAnalyzedPinsCount() {
          return this.analyzedPinsList.length;
        },

        get analyzedAvgSaves() {
          const list = this.analyzedPinsList;
          if (!list.length) return 0;
          const sum = list.reduce((a, p) => a + Number(p.save_count ?? p.metadata?.raw_saves ?? 0), 0);
          return Math.round(sum / list.length);
        },

        get analyzedMedianSaves() {
          const vals = this.analyzedPinsList.map(p => Number(p.save_count ?? p.metadata?.raw_saves ?? 0)).sort((a, b) => a - b);
          if (!vals.length) return 0;
          const mid = Math.floor(vals.length / 2);
          return vals.length % 2 ? vals[mid] : Math.round((vals[mid - 1] + vals[mid]) / 2);
        },

        get analyzedVisualFormats() {
          const list = this.analyzedPinsList;
          const total = list.length || 1;
          let std = 0; let tall = 0; let vid = 0;
          for (const p of list) {
            const fmt = String(p.metadata?.format || p.format || '').toUpperCase();
            if (fmt.includes('VIDEO') || fmt.includes('IDEA')) { vid++; continue; }
            const w = Number(p.metadata?.image_width || p.width || 0);
            const h = Number(p.metadata?.image_height || p.height || 0);
            if (w > 0 && h > 0 && (h / w) >= 1.8) tall++;
            else std++;
          }
          return {
            standard_pct: Math.round((std / total) * 100),
            extra_tall_pct: Math.round((tall / total) * 100),
            video_idea_pct: Math.round((vid / total) * 100)
          };
        },

        get domainBreakdownList() {
          const map = new Map();
          const list = this.analyzedPinsList;
          const total = list.length || 1;
          for (const p of list) {
            const dom = String(p.domain || '').trim().toLowerCase();
            if (!dom) continue;
            if (!map.has(dom)) map.set(dom, { domain: dom, pin_count: 0, total_saves: 0, best_rank: 9999 });
            const entry = map.get(dom);
            entry.pin_count++;
            entry.total_saves += Number(p.save_count ?? p.metadata?.raw_saves ?? 0);
            const r = Number(p.rank_position || p.last_known_rank || 9999);
            if (r < entry.best_rank) entry.best_rank = r;
          }
          return Array.from(map.values())
            .map(d => ({ ...d, best_rank: d.best_rank === 9999 ? '—' : d.best_rank, share_pct: Number(((d.pin_count / total) * 100).toFixed(1)) }))
            .sort((a, b) => b.pin_count - a.pin_count || b.total_saves - a.total_saves);
        },

        get uniqueDomainsCount() { return this.domainBreakdownList.length; },
        get repeatedDomainsCount() { return this.domainBreakdownList.filter(d => d.pin_count > 1).length; },

        filteredDomainsList() {
          const q = (this.domainSearch || '').trim().toLowerCase();
          if (!q) return this.domainBreakdownList;
          return this.domainBreakdownList.filter(d => d.domain.includes(q));
        },

        paginatedDomainsList() {
          const list = this.filteredDomainsList();
          const start = (this.domainPage - 1) * this.domainPageSize;
          return list.slice(start, start + this.domainPageSize);
        },

        totalDomainsPages() {
          return Math.max(1, Math.ceil(this.filteredDomainsList().length / this.domainPageSize));
        },

        setDomainPage(p) {
          this.domainPage = Math.min(Math.max(1, Number(p) || 1), this.totalDomainsPages());
        },

        get coreAnchorsList() {
          const counts = new Map();
          for (const p of this.analyzedPinsList) {
            for (const tag of this.getPinVisualTags(p)) {
              const key = tag.toLowerCase();
              const cur = counts.get(key) || { tag, count: 0 };
              cur.count++;
              counts.set(key, cur);
            }
          }
          return Array.from(counts.values()).sort((a, b) => b.count - a.count);
        },

        filteredAnchorsList() {
          let list = this.coreAnchorsList;
          if (this.anchorsTier === 'high') list = list.filter(a => a.count >= 10);
          else if (this.anchorsTier === 'core') list = list.filter(a => a.count >= 5);
          const q = (this.anchorsSearch || '').trim().toLowerCase();
          if (q) list = list.filter(a => a.tag.toLowerCase().includes(q));
          return list;
        },

        paginatedAnchorsTable() {
          const list = this.filteredAnchorsList();
          const start = (this.anchorsPage - 1) * this.anchorsPageSize;
          return list.slice(start, start + this.anchorsPageSize);
        },

        totalAnchorsPages() {
          return Math.max(1, Math.ceil(this.filteredAnchorsList().length / this.anchorsPageSize));
        },

        setAnchorsPage(p) {
          this.anchorsPage = Math.min(Math.max(1, Number(p) || 1), this.totalAnchorsPages());
        },

        get tagFrequencyMap() { return this._cachedTagFreqMap || {}; },
        getTagFrequency(tag) { return this.tagFrequencyMap[String(tag || '').toLowerCase()] || 0; },
        isCoreAnchorTag(tag) { return this.getTagFrequency(tag) >= 3; },

        filterByVisualTag(tag) {
          const clean = String(tag || '').trim().toLowerCase();
          this.activeVisualTagFilter = this.activeVisualTagFilter === clean ? '' : clean;
          this.activeTab = 'serp';
          this.pinPage = 1;
        },

        filterByDomain(domain) {
          const clean = String(domain || '').trim().toLowerCase();
          this.activeDomainFilter = this.activeDomainFilter === clean ? '' : clean;
          this.activeTab = 'serp';
          this.pinPage = 1;
        },

        computeSerpPowerPairs() {
          const pins = this.analyzedPinsList;
          const total = pins.length;
          if (total < 2) return [];
          const tagCounts = new Map();
          const pairCounts = new Map();
          for (const pin of pins) {
            const tags = this.getPinVisualTags(pin).slice(0, 12);
            const unique = Array.from(new Set(tags.map(t => t.toLowerCase())));
            for (const t of unique) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
            for (let i = 0; i < unique.length; i++) {
              for (let j = i + 1; j < unique.length; j++) {
                const a = unique[i] < unique[j] ? unique[i] : unique[j];
                const b = unique[i] < unique[j] ? unique[j] : unique[i];
                const key = a + '||' + b;
                pairCounts.set(key, (pairCounts.get(key) || 0) + 1);
              }
            }
          }
          const out = [];
          for (const [key, count] of pairCounts.entries()) {
            if (count < 2) continue;
            const [tagA, tagB] = key.split('||');
            const pA = (tagCounts.get(tagA) || 1) / total;
            const pB = (tagCounts.get(tagB) || 1) / total;
            const lift = Number(((count / total) / Math.max(0.0001, pA * pB)).toFixed(1));
            out.push({ tagA, tagB, count, supportPct: Math.round((count / total) * 100), lift });
          }
          return out.sort((a, b) => b.count - a.count || b.lift - a.lift).slice(0, 8);
        },

        copySerpVisualBlueprint(pair) {
          if (!pair) return;
          const kw = this.selectedKeyword?.keyword || this.activeKeywordQuery || '';
          const text = 'Visual blueprint for "' + kw + '": ' + pair.tagA + ' + ' + pair.tagB + ' (' + pair.count + ' ranking pins, ' + pair.lift + 'x lift)';
          this.copyToClipboard(text, 'Copied visual blueprint.');
        },

        async openPinInspector(pin) {
          if (!pin?.pin_id) return;
          this.activeInspectorPin = pin;
          this.activeInspectorPinIndex = this.filteredPins.findIndex(p => String(p.pin_id) === String(pin.pin_id));
          this.isPinDrawerOpen = true;
          this.dossierData = null;
          this.trajectoryData = null;
          const reqId = ++this._dossierReqCounter;
          if (this._dossierAbortController) { try { this._dossierAbortController.abort(); } catch (_) {} }
          if (this._trajectoryAbortController) { try { this._trajectoryAbortController.abort(); } catch (_) {} }
          this._dossierAbortController = new AbortController();
          this._trajectoryAbortController = new AbortController();
          this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
          await Promise.all([
            this.fetchPinDossier(pin.pin_id, this.selectedKeyword?.id, reqId, this._dossierAbortController.signal),
            this.fetchPinTrajectory(pin.pin_id, this.selectedKeyword?.id, this.trajectoryRange, reqId, this._trajectoryAbortController.signal)
          ]);
        },

        closePinInspector() {
          this.isPinDrawerOpen = false;
          if (this._dossierAbortController) { try { this._dossierAbortController.abort(); } catch (_) {} }
          if (this._trajectoryAbortController) { try { this._trajectoryAbortController.abort(); } catch (_) {} }
        },

        async fetchPinDossier(pinId, keywordId, reqId, signal) {
          this.isDossierLoading = true;
          try {
            const url = this.getApiUrl('/api/keywords/pins/dossier?pin_id=' + encodeURIComponent(pinId) + (keywordId ? '&keyword_id=' + encodeURIComponent(keywordId) : ''));
            const res = await (window.apiFetch || fetch)(url, { signal });
            if (reqId !== this._dossierReqCounter) return;
            if (res.ok) {
              const data = await res.json();
              this.dossierData = data?.dossier || data || null;
              if (this.dossierData?.destination_url) this.hydratePinUrlGlobalSaves(this.dossierData.destination_url);
            }
          } catch (_) {
          } finally {
            if (reqId === this._dossierReqCounter) {
              this.isDossierLoading = false;
              this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
            }
          }
        },

        async fetchPinTrajectory(pinId, keywordId, range, reqId, signal) {
          this.isTrajectoryLoading = true;
          try {
            const qs = '?pin_id=' + encodeURIComponent(pinId) + '&range=' + encodeURIComponent(range || '14d') + (keywordId ? '&keyword_id=' + encodeURIComponent(keywordId) : '');
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/pins/trajectory' + qs), { signal });
            if (reqId !== this._dossierReqCounter) return;
            if (res.ok) this.trajectoryData = await res.json();
          } catch (_) {
          } finally {
            if (reqId === this._dossierReqCounter) this.isTrajectoryLoading = false;
          }
        },

        changeTrajectoryRange(range) {
          this.trajectoryRange = range;
          if (!this.activeInspectorPin?.pin_id) return;
          const reqId = this._dossierReqCounter;
          this.fetchPinTrajectory(this.activeInspectorPin.pin_id, this.selectedKeyword?.id, range, reqId);
        },

        nextInspectorPin() {
          if (this.activeInspectorPinIndex < 0 || this.activeInspectorPinIndex >= this.filteredPins.length - 1) return;
          this.openPinInspector(this.filteredPins[this.activeInspectorPinIndex + 1]);
        },

        prevInspectorPin() {
          if (this.activeInspectorPinIndex <= 0) return;
          this.openPinInspector(this.filteredPins[this.activeInspectorPinIndex - 1]);
        },

        getInspectorAnnotations() {
          const fromDossier = this.dossierData?.visual_annotations || this.dossierData?.annotations || [];
          const fromPin = this.getPinVisualTags(this.activeInspectorPin);
          const merged = [...(Array.isArray(fromDossier) ? fromDossier.map(a => (typeof a === 'string' ? a : (a?.name || a?.label || ''))) : []), ...fromPin];
          return Array.from(new Set(merged.map(s => String(s || '').trim()).filter(Boolean)));
        },

        copyAllInspectorTags() {
          const tags = this.getInspectorAnnotations();
          if (!tags.length) return;
          this.copyToClipboard(tags.join(', '), 'Copied ' + tags.length + ' tags.');
        },

        computeViralityRatio(globalSaves, pinSaves) {
          const g = Number(globalSaves || 0);
          const p = Math.max(1, Number(pinSaves || 0));
          return (g / p).toFixed(1);
        },

        async hydratePinUrlGlobalSaves(url) {
          if (!url) return;
          try {
            const res = await (window.apiFetch || fetch)('/api/urls/global-saves?url=' + encodeURIComponent(url), { timeout: 6000 });
            if (res.ok) {
              const data = await res.json();
              if (data?.success && data.global_saves !== undefined) {
                if (this.dossierData) this.dossierData.url_global_saves = Number(data.global_saves);
                if (this.activeInspectorPin) this.activeInspectorPin.url_global_saves = Number(data.global_saves);
              }
            }
          } catch (_) {}
        }`;
}
