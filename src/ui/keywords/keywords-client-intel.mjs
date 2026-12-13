/**
 * Keywords Client App — V6 Organic SERP Benchmarks, Intent Modifiers & Pin Dossier Drawer (< 430 LOC)
 * Strictly analyzes organic SERP pins (NEVER skewed by non-SERP Newborn discoveries).
 */
export function getKeywordsClientIntelMembers() {
  return `        get analyzedPinsList() {
          const active = Array.isArray(this.selectedKeywordDetails?.current_pins) ? this.selectedKeywordDetails.current_pins : [];
          if (this.intelScope === 'all') return this.organicCombinedPins;
          if (this.intelScope === 'active') return active;
          const sorted = [...active].sort((a, b) => this.getEffectiveSortRank(a) - this.getEffectiveSortRank(b));
          if (this.intelScope === 'top10') return sorted.filter((p, idx) => this.getEffectiveSortRank(p) <= 10 || idx < 10).slice(0, 10);
          return sorted.filter((p, idx) => this.getEffectiveSortRank(p) <= 25 || idx < 25).slice(0, 25);
        },

        get totalAnalyzedPinsCount() { return this.analyzedPinsList.length; },

        setIntelScope(scope) {
          const valid = ['top10', 'page1', 'active', 'all'];
          this.intelScope = valid.includes(scope) ? scope : 'page1';
          this._recomputeSerpIntelV6();
        },

        _hasDirectOutbound(pin) {
          if (!pin || pin.is_linkless === true || pin.is_go_linkless === true || pin.isGoLinkless === true) return false;
          const rawLink = String(pin.destination_url || pin.link || pin.tracked_link || pin.metadata?.destination_url || '').trim();
          const rawDom = String(pin.clean_domain || pin.domain || pin.metadata?.domain || '').trim().toLowerCase().replace(/^www\\./, '');
          if (rawDom === 'uploaded by user' || rawDom === 'uploaded-by-user' || rawDom === 'organic' || rawDom === 'pin.it' || rawDom.endsWith('pinterest.com')) return false;
          if (rawLink && /^https?:\\/\\//i.test(rawLink)) {
            try {
              const host = new URL(rawLink).hostname.toLowerCase().replace(/^www\\./, '');
              if (host && host !== 'pin.it' && !host.endsWith('pinterest.com')) return true;
            } catch (_) {}
          }
          return Boolean(rawDom && rawDom.includes('.'));
        },

        _isTrueIdeaPin(pin) {
          if (!pin || typeof pin !== 'object') return false;
          const sp = pin.story_pin_data || pin.storyPinData || pin.metadata?.story_pin_data || pin.pin_join?.story_pin_data || null;
          const pages = Array.isArray(sp?.pages) ? sp.pages : [];
          if (pages.length > 1 || Number(sp?.page_count || 0) > 1) return true;
          if (pages.length === 1 && Array.isArray(pages[0]?.blocks) && pages[0].blocks.length > 0) return true;
          if (this._hasDirectOutbound(pin)) return false;
          const fmt = String(pin.metadata?.format || pin.format || '').trim().toUpperCase();
          return Boolean(sp || pin.story_pin_data_id || pin.storyPinDataId || pin.is_story_pin === true || pin.isStoryPin === true || pin.is_idea_pin === true || fmt === 'IDEA PIN');
        },

        _pinLiveAgeDays(pin, nowMs) {
          const d = this.getPinCreatedDate(pin);
          if (d) {
            const ts = Date.parse(d);
            if (Number.isFinite(ts) && ts <= nowMs + 86400000) return Math.max(0, Math.floor((nowMs - ts) / 86400000));
          }
          const raw = pin?.pin_age_days ?? pin?.age_days ?? pin?.metadata?.pin_age_days ?? pin?.metadata?.age_days;
          return (raw !== null && raw !== undefined && raw !== '' && Number.isFinite(Number(raw))) ? Math.max(0, Math.floor(Number(raw))) : null;
        },

        _calcPercentile(sorted, q) {
          if (!sorted.length) return null;
          if (sorted.length === 1) return sorted[0];
          const pos = (sorted.length - 1) * q;
          const lo = Math.floor(pos);
          const hi = Math.ceil(pos);
          return lo === hi ? sorted[lo] : Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo));
        },

        _recomputeSerpIntelV6() {
          this._cachedSerpIntelV6 = this._computeSerpIntelV6();
          return this._cachedSerpIntelV6;
        },

        get serpIntelV6() { return this._cachedSerpIntelV6 || this._computeSerpIntelV6(); },

        _computeSerpIntelV6() {
          const pins = this.analyzedPinsList;
          const total = pins.length;
          const nowMs = Date.now();
          const bCounts = { '7d': 0, '30d': 0, '90d': 0, '365d': 0, '1y': 0 };
          const ages = []; const savesArr = []; const p1SavesArr = []; const repinsArr = [];
          let stdCount = 0; let vidCount = 0; let prodCount = 0; let ideaCount = 0;
          let directCount = 0; let linklessCount = 0;
          const domMap = new Map(); const creatorMap = new Map(); const tagMap = new Map();
          const modMap = new Map();
          const stopWords = new Set(['the','and','for','with','your','that','this','from','into','over','easy','best','ideas','idea','pins','pinterest','how','make','tips','guide','more','very','all','are','you','our','top','new']);
          const seedWords = new Set(String(this.selectedKeyword?.keyword || this.activeKeywordQuery || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));

          for (const pin of pins) {
            const ageDays = this._pinLiveAgeDays(pin, nowMs);
            if (ageDays !== null) {
              ages.push(ageDays);
              if (ageDays <= 7) bCounts['7d']++;
              else if (ageDays <= 30) bCounts['30d']++;
              else if (ageDays <= 90) bCounts['90d']++;
              else if (ageDays <= 365) bCounts['365d']++;
              else bCounts['1y']++;
            }

            const rank = this.getEffectiveSortRank(pin);
            const rawSaves = pin?.save_count ?? pin?.metadata?.raw_saves;
            const saves = (rawSaves !== null && rawSaves !== undefined && rawSaves !== '' && Number.isFinite(Number(rawSaves))) ? Number(rawSaves) : null;
            if (saves !== null) {
              savesArr.push(saves);
              if (!pin?.is_displaced && rank <= 25) p1SavesArr.push(saves);
            }
            const rawRepins = pin?.repin_count ?? pin?.metadata?.repin_count;
            const repins = (rawRepins !== null && rawRepins !== undefined && rawRepins !== '' && Number.isFinite(Number(rawRepins))) ? Number(rawRepins) : null;
            if (repins !== null) repinsArr.push(repins);
            const rawVel = pin?.daily_save_velocity;
            const vel = (rawVel !== null && rawVel !== undefined && rawVel !== '' && Number.isFinite(Number(rawVel))) ? Number(rawVel) : null;

            if (this._hasDirectOutbound(pin)) directCount++; else linklessCount++;

            const fmt = String(pin?.metadata?.format || pin?.format || '').trim().toUpperCase();
            if (pin?.is_video || fmt.includes('VIDEO')) vidCount++;
            else if (pin?.is_product || fmt.includes('PRODUCT')) prodCount++;
            else if (this._isTrueIdeaPin(pin)) ideaCount++;
            else stdCount++;

            const cleanDom = String(pin?.clean_domain || pin?.domain || '').trim().toLowerCase().replace(/^www\\./, '');
            const isExcludedDom = !cleanDom || !cleanDom.includes('.') || cleanDom.includes(' ')
              || cleanDom === 'uploaded by user' || cleanDom === 'uploaded-by-user' || cleanDom === 'organic'
              || /(?:^|\\.)(?:pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$/i.test(cleanDom);
            if (!isExcludedDom) {
              const cur = domMap.get(cleanDom) || { domain: cleanDom, pinCount: 0, totalSaves: 0, savesN: 0, bestRank: 9999, hasDomainDossier: false };
              cur.pinCount++;
              if (saves !== null) { cur.totalSaves += saves; cur.savesN++; }
              if (rank < cur.bestRank) cur.bestRank = rank;
              cur.hasDomainDossier = Boolean(cur.hasDomainDossier || pin?.has_domain_dossier === true);
              domMap.set(cleanDom, cur);
            }

            const rawHandle = (typeof this.resolveCanonicalCreatorHandle === 'function')
              ? this.resolveCanonicalCreatorHandle(pin)
              : String(pin?.creator_username || pin?.metadata?.pinner?.username || '').replace(/^@+/, '').trim();
            const rawDisplay = this.decodeText(pin?.metadata?.pinner?.full_name || '').trim();
            const creatorKey = (rawHandle || rawDisplay).toLowerCase();
            if (creatorKey) {
              const cur = creatorMap.get(creatorKey) || { key: rawHandle ? rawHandle.toLowerCase() : creatorKey, handle: rawHandle ? ('@' + rawHandle) : '', displayName: rawDisplay || ('@' + rawHandle), pinCount: 0, totalSaves: 0, savesN: 0, bestRank: 9999 };
              cur.pinCount++;
              if (saves !== null) { cur.totalSaves += saves; cur.savesN++; }
              if (rank < cur.bestRank) cur.bestRank = rank;
              creatorMap.set(creatorKey, cur);
            }

            const tags = this.getPinVisualTags(pin).slice(0, 100);
            const seenPinTag = new Set();
            for (const t of tags) {
              const lk = t.toLowerCase();
              if (seenPinTag.has(lk)) continue;
              seenPinTag.add(lk);
              const existing = tagMap.get(lk) || { tag: t, key: lk, count: 0 };
              existing.count++;
              tagMap.set(lk, existing);
            }

            // Title intent modifier extraction
            const titleTokens = this.decodeText(pin?.title || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !/^\\d+$/.test(w) && !stopWords.has(w) && !seedWords.has(w));
            const seenMod = new Set();
            for (const w of titleTokens) {
              if (seenMod.has(w)) continue;
              seenMod.add(w);
              const rec = modMap.get(w) || { term: w, pin_count: 0, total_saves: 0, saves_n: 0, vel_sum: 0, vel_n: 0, pins: [] };
              rec.pin_count++;
              if (saves !== null) { rec.total_saves += saves; rec.saves_n++; }
              if (vel !== null) { rec.vel_sum += vel; rec.vel_n++; }
              if (rec.pins.length < 24) rec.pins.push(pin);
              modMap.set(w, rec);
            }
          }

          ages.sort((a, b) => a - b);
          savesArr.sort((a, b) => a - b);
          p1SavesArr.sort((a, b) => a - b);
          repinsArr.sort((a, b) => a - b);

          const agedCount = ages.length;
          const fresh30Count = bCounts['7d'] + bCounts['30d'];
          const agePct = (n) => (agedCount > 0 ? Math.round((n / agedCount) * 100) : 0);
          const pctOf = (n) => (total > 0 ? Math.round((n / total) * 100) : 0);
          const medianSaves = this._calcPercentile(savesArr, 0.5);
          const medianRepins = this._calcPercentile(repinsArr, 0.5);
          const repinRatio = (medianRepins !== null && medianSaves !== null && medianSaves > 0) ? ((medianRepins / medianSaves).toFixed(2) + 'x') : null;

          const allDomains = Array.from(domMap.values()).map(d => {
            const share = total > 0 ? Number(((d.pinCount / total) * 100).toFixed(1)) : 0;
            const br = d.bestRank < 9999 ? d.bestRank : '—';
            return { domain: d.domain, pinCount: d.pinCount, pin_count: d.pinCount, totalSaves: d.totalSaves, total_saves: d.totalSaves, avgSaves: d.savesN > 0 ? Math.round(d.totalSaves / d.savesN) : null, bestRank: br, best_rank: br, sharePct: share, share_pct: share, hasDomainDossier: Boolean(d.hasDomainDossier), has_domain_dossier: Boolean(d.hasDomainDossier) };
          }).sort((a, b) => b.pinCount - a.pinCount || b.totalSaves - a.totalSaves);

          const allCreators = Array.from(creatorMap.values()).map(c => ({
            key: c.key, handle: c.handle, displayName: c.displayName, pinCount: c.pinCount,
            avgSaves: c.savesN > 0 ? Math.round(c.totalSaves / c.savesN) : null,
            bestRank: c.bestRank < 9999 ? c.bestRank : '—',
            sharePct: total > 0 ? Number(((c.pinCount / total) * 100).toFixed(1)) : 0
          })).sort((a, b) => b.pinCount - a.pinCount || (b.avgSaves || 0) - (a.avgSaves || 0));

          const signals = Array.from(tagMap.values()).map(s => ({ ...s, sharePct: pctOf(s.count) })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
          const intentModifiers = Array.from(modMap.values())
            .filter(m => m.pin_count >= 2)
            .map(m => ({
              key: 'mod:' + m.term,
              label: m.term.charAt(0).toUpperCase() + m.term.slice(1),
              tags: [m.term],
              pin_count: m.pin_count,
              avg_saves: m.saves_n > 0 ? Math.round(m.total_saves / m.saves_n) : null,
              daily_save_velocity: m.vel_n > 0 ? Number(m.vel_sum.toFixed(1)) : null,
              pins: m.pins
            }))
            .sort((a, b) => ((b.daily_save_velocity ?? -Infinity) - (a.daily_save_velocity ?? -Infinity)) || (b.pin_count - a.pin_count))
            .slice(0, 40);

          const frozenDomains = this._freezeRows(allDomains);
          const frozenCreators = this._freezeRows(allCreators);
          const frozenSignals = this._freezeRows(signals);
          const frozenModifiers = this._freezeRows(intentModifiers);

          return {
            total,
            freshness: {
              agedCount,
              fresh30Count,
              fresh30Pct: agePct(fresh30Count),
              medianAgeDays: this._calcPercentile(ages, 0.5),
              buckets: [
                { key: '7d', label: '<=7d', count: bCounts['7d'], pct: agePct(bCounts['7d']), isFresh30: true },
                { key: '30d', label: '8–30d', count: bCounts['30d'], pct: agePct(bCounts['30d']), isFresh30: true },
                { key: '90d', label: '31–90d', count: bCounts['90d'], pct: agePct(bCounts['90d']), isFresh30: false },
                { key: '365d', label: '91–365d', count: bCounts['365d'], pct: agePct(bCounts['365d']), isFresh30: false },
                { key: '1y', label: '1y+', count: bCounts['1y'], pct: agePct(bCounts['1y']), isFresh30: false }
              ]
            },
            benchmarks: {
              p1Floor: p1SavesArr.length ? p1SavesArr[0] : (savesArr.length ? savesArr[0] : null),
              medianSaves,
              p75Saves: this._calcPercentile(savesArr, 0.75),
              p90Saves: this._calcPercentile(savesArr, 0.9),
              avgSaves: savesArr.length ? Math.round(savesArr.reduce((s, v) => s + v, 0) / savesArr.length) : null,
              medianRepins,
              repinRatio,
              hydratedSavesCount: savesArr.length,
              hydratedRepinsCount: repinsArr.length
            },
            formats: {
              items: [
                { key: 'standard', label: 'Standard', count: stdCount, pct: pctOf(stdCount) },
                { key: 'video', label: 'Video', count: vidCount, pct: pctOf(vidCount) },
                { key: 'product', label: 'Product', count: prodCount, pct: pctOf(prodCount) },
                { key: 'idea', label: 'Idea', count: ideaCount, pct: pctOf(ideaCount) }
              ],
              directOutboundCount: directCount,
              directOutboundPct: pctOf(directCount),
              linklessCount,
              linklessPct: pctOf(linklessCount)
            },
            dominance: {
              allDomains: frozenDomains,
              allCreators: frozenCreators,
              topDomains: frozenDomains,
              topCreators: frozenCreators,
              uniqueDomains: frozenDomains.length,
              repeatedDomains: frozenDomains.filter(d => d.pinCount > 1).length,
              uniqueCreators: frozenCreators.length
            },
            signals: frozenSignals,
            intentModifiers: frozenModifiers
          };
        },

        get domainBreakdownList() { return this.serpIntelV6.dominance.allDomains; },
        get coreAnchorsList() { return this.serpIntelV6.signals; },
        get tagFrequencyMap() { return this._cachedTagFreqMap || {}; },
        getTagFrequency(tag) { return this.tagFrequencyMap[String(tag || '').toLowerCase()] || 0; },

        filterByVisualTag(tag) {
          const clean = String(tag || '').trim().toLowerCase();
          this.activeVisualTagPair = null;
          this.activeVisualTagFilter = this.activeVisualTagFilter === clean ? '' : clean;
          if (this.activeTab !== 'serp' && this.serpScope === 'newborn') this.serpScope = 'all';
          this.setStudioTab('serp');
          this.pinPage = 1;
        },

        filterByVisualTagPair(tagA, tagB, extraTags = []) {
          const a = String(tagA || '').trim();
          const b = String(tagB || '').trim();
          if (!a || !b) return;
          const isSame = this.activeVisualTagPair && this.activeVisualTagPair.tagA.toLowerCase() === a.toLowerCase() && this.activeVisualTagPair.tagB.toLowerCase() === b.toLowerCase();
          this.activeVisualTagFilter = '';
          this.activeVisualTagPair = isSame ? null : { tagA: a, tagB: b, extraTags: Array.isArray(extraTags) ? extraTags : [] };
          if (this.activeTab !== 'serp' && this.serpScope === 'newborn') this.serpScope = 'all';
          this.setStudioTab('serp');
          this.pinPage = 1;
        },

        filterByDomain(domain) {
          const clean = String(domain || '').trim().toLowerCase().replace(/^www\\./, '');
          this.activeDomainFilter = this.activeDomainFilter === clean ? '' : clean;
          if (this.activeTab !== 'serp' && this.serpScope === 'newborn') this.serpScope = 'all';
          this.setStudioTab('serp');
          this.pinPage = 1;
        },

        filterByCreator(creator) {
          const clean = this.decodeText(creator || '').replace(/^@+/, '').trim().toLowerCase();
          this.activeCreatorFilter = this.activeCreatorFilter === clean ? '' : clean;
          if (this.activeTab !== 'serp' && this.serpScope === 'newborn') this.serpScope = 'all';
          this.setStudioTab('serp');
          this.pinPage = 1;
        },

        async openPinInspector(pin) {
          if (!pin?.pin_id) return;
          this._abortReqGate('urlGlobalSaves');
          this.activeInspectorPin = pin;
          this.activeInspectorPinIndex = this.filteredPins.findIndex(p => String(p.pin_id) === String(pin.pin_id));
          this.isPinDrawerOpen = true;
          this.dossierData = null;
          const reqId = ++this._dossierReqCounter;
          if (this._dossierAbortController) { try { this._dossierAbortController.abort(); } catch (_) {} }
          this._dossierAbortController = new AbortController();
          await this.fetchPinDossier(pin.pin_id, this.selectedKeyword?.id, reqId, this._dossierAbortController.signal);
        },

        closePinInspector() {
          this.isPinDrawerOpen = false;
          this._abortReqGate('urlGlobalSaves');
          if (this._dossierAbortController) { try { this._dossierAbortController.abort(); } catch (_) {} }
        },

        async fetchPinDossier(pinId, keywordId, reqId, signal) {
          this.isDossierLoading = true;
          try {
            const qs = keywordId ? ('?keyword_id=' + encodeURIComponent(keywordId) + '&range=all') : '?range=all';
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/pins/' + encodeURIComponent(pinId) + qs), { signal });
            if (reqId !== this._dossierReqCounter) return;
            if (res.ok) {
              const data = await res.json();
              if (reqId !== this._dossierReqCounter) return;
              if (data && data.success !== false && Array.isArray(data?.trajectory?.daily_rows)) {
                data.trajectory.daily_rows = this._freezeRows(data.trajectory.daily_rows);
              }
              this.dossierData = (data && data.success !== false) ? data : null;
              if (this.dossierData && !this.dossierData?.domain_summary?.is_linkless && this.dossierData?.creative?.destination_url && this.dossierData.creative.url_global_saves == null) {
                this.hydratePinUrlGlobalSaves(this.dossierData.creative.destination_url, pinId);
              }
            }
          } catch (_) {
          } finally {
            if (reqId === this._dossierReqCounter) this.isDossierLoading = false;
          }
        },

        changeTrajectoryRange(range) { this.trajectoryRange = range; },

        visibleTrajectoryRows() {
          const raw = Array.isArray(this.dossierData?.trajectory?.daily_rows) ? this.dossierData.trajectory.daily_rows : [];
          if (!raw.length) return [];
          const asc = [...raw].sort((a, b) => {
            const dCmp = String(a?.snapshot_date || '').localeCompare(String(b?.snapshot_date || ''));
            return dCmp !== 0 ? dCmp : String(a?.recorded_at || '').localeCompare(String(b?.recorded_at || ''));
          });
          if (this.trajectoryRange === '7d') return asc.slice(-7);
          if (this.trajectoryRange === '14d') return asc.slice(-14);
          if (this.trajectoryRange === '30d') return asc.slice(-30);
          return asc;
        },

        nextInspectorPin() {
          if (this.activeInspectorPinIndex >= 0 && this.activeInspectorPinIndex < this.filteredPins.length - 1) {
            this.openPinInspector(this.filteredPins[this.activeInspectorPinIndex + 1]);
          }
        },

        prevInspectorPin() {
          if (this.activeInspectorPinIndex > 0) this.openPinInspector(this.filteredPins[this.activeInspectorPinIndex - 1]);
        },

        getInspectorAnnotations() {
          const fromDossier = this.dossierData?.creative?.visual_annotations || [];
          const fromPin = this.getPinVisualTags(this.activeInspectorPin);
          const merged = [...(Array.isArray(fromDossier) ? fromDossier.map(a => (typeof a === 'string' ? a : (a?.name || a?.label || ''))) : []), ...fromPin];
          return Array.from(new Set(merged.map(s => String(s || '').trim()).filter(Boolean)));
        },

        copyAllInspectorTags() {
          const tags = this.getInspectorAnnotations();
          if (tags.length) this.copyToClipboard(tags.join(', '), 'Copied ' + tags.length + ' tags.');
        },

        async hydratePinUrlGlobalSaves(url, expectedPinId = null) {
          if (!url) return;
          const req = this._getReqGate('urlGlobalSaves').next();
          const targetPinId = expectedPinId != null ? String(expectedPinId) : (this.activeInspectorPin?.pin_id != null ? String(this.activeInspectorPin.pin_id) : null);
          try {
            const opts = { timeout: 6000 };
            if (req.signal) opts.signal = req.signal;
            const res = await (window.apiFetch || fetch)('/api/urls/global-saves?url=' + encodeURIComponent(url), opts);
            if (!req.isCurrent()) return;
            if (res.ok) {
              const data = await res.json();
              if (!req.isCurrent()) return;
              if (targetPinId !== null && String(this.activeInspectorPin?.pin_id ?? '') !== targetPinId) return;
              if (data?.success && data.global_saves !== undefined) {
                const globalSaves = Number(data.global_saves);
                if (this.dossierData?.creative) {
                  if (!Object.isFrozen(this.dossierData.creative)) {
                    this.dossierData.creative.url_global_saves = globalSaves;
                  } else {
                    this.dossierData = {
                      ...this.dossierData,
                      creative: this._freezeShallow({ ...this.dossierData.creative, url_global_saves: globalSaves })
                    };
                  }
                }
                if (this.activeInspectorPin) {
                  const activePin = this.activeInspectorPin;
                  const activePinId = String(activePin.pin_id ?? '');
                  if (!Object.isFrozen(activePin)) {
                    activePin.url_global_saves = globalSaves;
                  } else {
                    this.activeInspectorPin = this._freezeShallow({ ...activePin, url_global_saves: globalSaves });
                  }
                  if (activePinId && typeof this._patchCachedPinById === 'function') {
                    this._patchCachedPinById(activePinId, { url_global_saves: globalSaves });
                  }
                }
              }
            }
          } catch (_) {}
        }`;
}
