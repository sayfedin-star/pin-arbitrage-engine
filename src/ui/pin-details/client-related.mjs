/**
 * Pin Details Client App — Related Pins V6 Composable Filters, Server Sorting/Pagination,
 * Zero-Cookie Pidgets Hydration, Multi-Select & Campaign vs Watchlist Bulk Track
 * (`src/ui/pin-details/client-related.mjs`, < 440 LOC)
 */

import { getPinDetailsClientRelatedTrackMembers } from './client-related-track.mjs';

export function getPinDetailsClientRelatedMembers() {
  return `        relatedSearchQuery: '',
        relatedLinkFilter: 'all',
        relatedMinAgeDays: '',
        relatedMaxAgeDays: '',
        relatedAgeMinStrict: false,
        relatedMinSaves: '',
        relatedMinRepins: '',
        relatedSortBy: 'velocity',
        relatedPage: 1,
        relatedPageSize: 25,
        trackingRelatedPinIds: {},
        relatedSelectedIds: [],
        isBulkTrackingRelated: false,
        relatedHydratingPidgets: false,
        isLoadingRelatedPage: false,
        _relatedLoadSeq: 0,
        _relatedServerFiltered: false,
        relatedTargetFolderId: '',
        relatedCampaignOptionsLoaded: false,
        relatedAgePresets: [['all', 'All'], ['lte14', '<= 14d'], ['lte30', '<= 30d'], ['lte60', '<= 60d'], ['gt14', '> 14d'], ['gt30', '> 30d'], ['gt60', '> 60d']],
        relatedSavesPresets: [['', 'All'], ['500', '500+'], ['1000', '1K+'], ['2000', '2K+'], ['5000', '5K+']],
        relatedRepinsPresets: [['', 'All'], ['50', '50+'], ['100', '100+'], ['500', '500+'], ['1000', '1K+']],

        getRelatedNodeId(node) { return String(node?.pin_id || node?.candidate_pin_id || '').trim(); },
        isRelatedNodeTracked(node) { return Boolean(node && (node.is_tracked === true || node.is_watchlisted === true)); },

        async onRelatedSortOrFilterChange() {
          this.relatedPage = 1;
          await this.loadRelatedPinsServerPage(1);
        },

        async loadRelatedPinsServerPage(page = 1) {
          if (!this.pinId || !this.dossier?.related_pins) return;
          const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
          if (!fetcher) return;
          const seq = ++this._relatedLoadSeq;
          const pageSize = 500;
          const maxPages = 10;
          const cleanQuery = String(this.relatedSearchQuery || '').trim();
          this.isLoadingRelatedPage = true;
          try {
            const collected = [];
            const seen = new Set();
            let offset = 0;
            let expectedTotal = null;
            let lastData = null;
            for (let iter = 0; iter < maxPages; iter += 1) {
              const params = new URLSearchParams();
              params.set('limit', String(pageSize));
              params.set('offset', String(offset));
              params.set('sort', String(this.relatedSortBy || 'velocity'));
              if (this.relatedLinkFilter && this.relatedLinkFilter !== 'all') params.set('link_filter', String(this.relatedLinkFilter));
              if (cleanQuery) params.set('q', cleanQuery);
              const res = await fetcher('/api/pins/' + encodeURIComponent(this.pinId) + '/related-pins?' + params.toString(), { headers: { Accept: 'application/json' } });
              if (!res || !res.ok || seq !== this._relatedLoadSeq) return;
              const data = await res.json().catch(() => null);
              if (!data || data.success === false || seq !== this._relatedLoadSeq) return;
              lastData = data;
              const batch = Array.isArray(data.nodes) ? data.nodes : [];
              for (const n of batch) {
                const nid = this.getRelatedNodeId(n);
                if (!nid || seen.has(nid)) continue;
                seen.add(nid);
                collected.push(n);
              }
              if (expectedTotal === null) {
                const rawTotal = data.filtered_total ?? data.total_related_pins ?? batch.length;
                expectedTotal = Math.max(collected.length, Number(rawTotal) || 0);
              }
              if (batch.length < pageSize || collected.length >= expectedTotal) break;
              offset += batch.length;
            }
            if (seq !== this._relatedLoadSeq || !lastData) return;
            this._relatedServerFiltered = Boolean(cleanQuery || (this.relatedLinkFilter && this.relatedLinkFilter !== 'all'));
            this.dossier.related_pins.nodes = collected;
            if (lastData.summary && typeof lastData.summary === 'object') this.dossier.related_pins.summary = lastData.summary;
            if (lastData.total_related_pins !== undefined) this.dossier.related_pins.total_related_pins = Number(lastData.total_related_pins || 0);
            if (lastData.filtered_total !== undefined) this.dossier.related_pins.filtered_total = Number(lastData.filtered_total || 0);
            this.relatedPage = Math.max(1, Number(page) || 1);
          } catch (_) {
          } finally {
            if (seq === this._relatedLoadSeq) this.isLoadingRelatedPage = false;
          }
        },

        async hydrateRelatedPinsPidgets() {
          if (this.relatedHydratingPidgets || !this.pinId) return;
          this.relatedHydratingPidgets = true;
          try {
            const fetcher = typeof window !== 'undefined' ? (window.safeApiFetch || fetch) : fetch;
            const visibleIds = this.getPaginatedRelatedNodes().map((n) => this.getRelatedNodeId(n)).filter(Boolean);
            const res = await fetcher('/api/pins/' + encodeURIComponent(this.pinId) + '/related-pins/hydrate', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify({ candidate_pin_ids: visibleIds.length > 0 ? visibleIds : undefined, limit: 60 })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success !== false) {
              this.showToast('Hydrated ' + this.formatNumber(data.hydrated_count || 0) + ' related pins via Pidgets.');
              await this.loadRelatedPinsServerPage(this.relatedPage);
            } else if (res.status === 429) {
              const waitHint = data?.retry_after ? (' Retry in ' + data.retry_after + 's.') : '';
              this.showToast(data?.message || ('Pidgets rate limit active.' + waitHint), 'error');
            } else {
              this.showToast(data?.message || data?.error || ('Hydration failed (HTTP ' + res.status + ')'), 'error');
            }
          } catch (err) {
            this.showToast('Hydration error: ' + err.message, 'error');
          } finally {
            this.relatedHydratingPidgets = false;
          }
        },

        _parseRelatedNum(val) {
          if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) return null;
          const n = Number(val);
          return Number.isFinite(n) ? n : null;
        },

        _getRelatedNodeAgeDays(node) {
          const rawDate = node?.pin_created_at || node?.created_at_pinterest;
          if (rawDate) {
            const ms = Date.parse(String(rawDate));
            if (Number.isFinite(ms)) return Math.max(0, (Date.now() - ms) / 86400000);
          }
          const age = this._parseRelatedNum(node?.age_days);
          return (age !== null && age >= 0) ? age : null;
        },

        getRelatedNodeDomain(node) { return (!node || node.is_linkless === true) ? '' : String(node.clean_domain || node.domain || '').trim(); },
        isRelatedNodeLinkless(node) { return !node || node.is_linkless === true || (!node.destination_url && !this.getRelatedNodeDomain(node)); },

        getRelatedNodeVelocity(node) {
          if (!node || node.is_day1_baseline) return null;
          return this._parseRelatedNum(node.daily_save_velocity);
        },

        formatRelatedVelocity(val) {
          const num = this._parseRelatedNum(val);
          if (num === null) return '—';
          const abs = Math.abs(num);
          const isInt = Math.abs(abs - Math.round(abs)) < 0.05;
          const rounded = isInt ? Math.round(abs) : Number(abs.toFixed(1));
          if (rounded === 0) return '0/d';
          const fmt = isInt ? this.formatNumber(rounded) : rounded.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
          return (num > 0 ? '+' : '-') + fmt + '/d';
        },

        getRelatedNodeDistinctOcr(node) {
          const ocr = this.decodeText(node?.ocr_text || '').trim();
          if (!ocr) return '';
          if (/\\b(?:is|are)\\s+shown\\s+(?:in|on|with|against|at|inside|next\\s+to|sitting|resting|standing|surrounded)\\b/i.test(ocr)) return '';
          if (/^(?:a|an|the|two|three|four|five|six|several|some|many|assorted|close[- ]?up|overhead|top\\s+view)\\b[^.!?]{2,110}\\b(?:is|are)\\s+(?:shown|pictured|displayed|seen|arranged|placed)\\b/i.test(ocr)) return '';
          const title = this.decodeText(node?.title || '').trim();
          const norm = (s) => s.toLowerCase().replace(/\\s+/g, ' ').trim();
          return (title && norm(ocr) === norm(title)) ? '' : ocr;
        },

        getAllRelatedNodes() { return Array.isArray(this.dossier?.related_pins?.nodes) ? this.dossier.related_pins.nodes : []; },

        getRelatedSummary() {
          const nodes = this.getAllRelatedNodes();
          const srv = (this.dossier?.related_pins?.summary && typeof this.dossier.related_pins.summary === 'object') ? this.dossier.related_pins.summary : null;
          let fresh = 0; let linked = 0; let linkless = 0; let tracked = 0; let topSaves = 0; let topVel = null;
          const domains = new Set();
          for (const n of nodes) {
            if (!n) continue;
            const age = this._getRelatedNodeAgeDays(n);
            if (age !== null && age <= 30) fresh += 1;
            const dom = this.getRelatedNodeDomain(n);
            if (this.isRelatedNodeLinkless(n)) linkless += 1;
            else { linked += 1; if (dom) domains.add(dom.toLowerCase()); }
            if (this.isRelatedNodeTracked(n)) tracked += 1;
            const sv = this._parseRelatedNum(n.save_count);
            if (sv !== null && sv > topSaves) topSaves = sv;
            const vel = this.getRelatedNodeVelocity(n);
            if (vel !== null && (topVel === null || vel > topVel)) topVel = vel;
          }
          return {
            total_extracted: Math.max(Number(srv?.total_extracted ?? this.dossier?.related_pins?.total_related_pins ?? 0), nodes.length),
            fresh_30d_count: Number(srv?.fresh_30d_count ?? this.dossier?.related_pins?.fresh_30d_count ?? fresh),
            linked_count: Number(srv?.linked_count ?? linked),
            linkless_count: Number(srv?.linkless_count ?? linkless),
            unique_domains_count: Number(srv?.unique_domains_count ?? domains.size),
            tracked_count: Math.max(Number(srv?.tracked_count ?? 0), tracked),
            top_saves: Math.max(Number(srv?.top_saves ?? 0), topSaves),
            top_velocity: srv?.top_velocity != null ? Math.max(Number(srv.top_velocity), topVel ?? 0) : topVel
          };
        },

        applyRelatedAgePreset(preset) {
          const map = { all: ['', '', false], lte14: ['', '14', false], lte30: ['', '30', false], lte60: ['', '60', false], gt14: ['14', '', true], gt30: ['30', '', true], gt60: ['60', '', true] };
          const next = (preset !== 'all' && this.isRelatedAgePresetActive(preset)) ? map.all : (map[preset] || map.all);
          this.relatedMinAgeDays = next[0]; this.relatedMaxAgeDays = next[1]; this.relatedAgeMinStrict = next[2]; this.relatedPage = 1;
        },

        isRelatedAgePresetActive(preset) {
          const min = String(this.relatedMinAgeDays ?? '').trim();
          const max = String(this.relatedMaxAgeDays ?? '').trim();
          const strict = Boolean(this.relatedAgeMinStrict);
          if (preset === 'all') return !min && !max;
          if (preset === 'lte14') return !min && max === '14';
          if (preset === 'lte30') return !min && max === '30';
          if (preset === 'lte60') return !min && max === '60';
          if (preset === 'gt14') return min === '14' && !max && strict;
          if (preset === 'gt30') return min === '30' && !max && strict;
          if (preset === 'gt60') return min === '60' && !max && strict;
          return false;
        },

        setRelatedMinSavesPreset(val) { const next = String(val ?? ''); this.relatedMinSaves = (next && String(this.relatedMinSaves) === next) ? '' : next; this.relatedPage = 1; },
        setRelatedMinRepinsPreset(val) { const next = String(val ?? ''); this.relatedMinRepins = (next && String(this.relatedMinRepins) === next) ? '' : next; this.relatedPage = 1; },

        hasActiveRelatedFilters() {
          return Boolean(String(this.relatedSearchQuery || '').trim() || (this.relatedLinkFilter && this.relatedLinkFilter !== 'all') || String(this.relatedMinAgeDays ?? '').trim() !== '' || String(this.relatedMaxAgeDays ?? '').trim() !== '' || String(this.relatedMinSaves ?? '').trim() !== '' || String(this.relatedMinRepins ?? '').trim() !== '');
        },

        getFilteredRelatedNodes() {
          const rawNodes = this.getAllRelatedNodes();
          const q = String(this.relatedSearchQuery || '').trim().toLowerCase();
          const linkFilter = String(this.relatedLinkFilter || 'all').toLowerCase();
          const minAge = this._parseRelatedNum(this.relatedMinAgeDays);
          const maxAge = this._parseRelatedNum(this.relatedMaxAgeDays);
          const strictMinAge = Boolean(this.relatedAgeMinStrict);
          const minSaves = this._parseRelatedNum(this.relatedMinSaves);
          const minRepins = this._parseRelatedNum(this.relatedMinRepins);
          const sortBy = String(this.relatedSortBy || 'velocity').toLowerCase();

          const filtered = rawNodes.filter((node) => {
            if (!node) return false;
            const isLinkless = this.isRelatedNodeLinkless(node);
            if ((linkFilter === 'linked' || linkFilter === 'direct') && isLinkless) return false;
            if (linkFilter === 'linkless' && !isLinkless) return false;
            if (minAge !== null || maxAge !== null) {
              const age = this._getRelatedNodeAgeDays(node);
              if (age === null) return false;
              if (minAge !== null && (strictMinAge ? !(age > minAge) : !(age >= minAge))) return false;
              if (maxAge !== null && !(age <= maxAge)) return false;
            }
            if (minSaves !== null && minSaves > 0) { const sv = this._parseRelatedNum(node.save_count); if (sv === null || sv < minSaves) return false; }
            if (minRepins !== null && minRepins > 0) { const rp = this._parseRelatedNum(node.repins ?? node.repin_count); if (rp === null || rp < minRepins) return false; }
            if (q) {
              const hay = [node.title, this.getRelatedNodeDomain(node), node.ocr_text, this.getRelatedNodeId(node), node.creator_username].filter(Boolean).join(' ').toLowerCase();
              if (!hay.includes(q)) return false;
            }
            return true;
          });

          const cmpDesc = (av, bv) => (av === null && bv === null ? 0 : (av === null ? 1 : (bv === null ? -1 : bv - av)));
          const cmpAsc = (av, bv) => (av === null && bv === null ? 0 : (av === null ? 1 : (bv === null ? -1 : av - bv)));
          return filtered.slice().sort((a, b) => {
            let diff = 0;
            if (sortBy === 'repins') diff = cmpDesc(this._parseRelatedNum(a.repins ?? a.repin_count), this._parseRelatedNum(b.repins ?? b.repin_count));
            else if (sortBy === 'newest' || sortBy === 'age') diff = cmpAsc(this._getRelatedNodeAgeDays(a), this._getRelatedNodeAgeDays(b));
            else if (sortBy === 'oldest') diff = cmpDesc(this._getRelatedNodeAgeDays(a), this._getRelatedNodeAgeDays(b));
            else if (sortBy === 'saves') diff = cmpDesc(this._parseRelatedNum(a.save_count), this._parseRelatedNum(b.save_count));
            else if (sortBy === 'domain') diff = (this.getRelatedNodeDomain(a) || 'zzz').localeCompare(this.getRelatedNodeDomain(b) || 'zzz');
            else diff = cmpDesc(this.getRelatedNodeVelocity(a), this.getRelatedNodeVelocity(b)) || cmpDesc(this._parseRelatedNum(a.save_count), this._parseRelatedNum(b.save_count));
            return diff || this.getRelatedNodeId(a).localeCompare(this.getRelatedNodeId(b));
          });
        },

        getTrackableFilteredRelatedNodes() { return this.getFilteredRelatedNodes().filter((n) => this.getRelatedNodeId(n) && !this.isRelatedNodeTracked(n)); },
        getRelatedTotalPages() { return Math.max(1, Math.ceil(this.getFilteredRelatedNodes().length / (this.relatedPageSize || 25))); },

        getPaginatedRelatedNodes() {
          const all = this.getFilteredRelatedNodes();
          const pageSize = this.relatedPageSize || 25;
          const safePage = Math.min(Math.max(1, Number(this.relatedPage) || 1), Math.max(1, Math.ceil(all.length / pageSize)));
          return all.slice((safePage - 1) * pageSize, safePage * pageSize);
        },

        getRelatedPageSummary() {
          const total = this.getFilteredRelatedNodes().length;
          if (total === 0) return 'Showing 0 of 0 extracted pins';
          const pageSize = this.relatedPageSize || 25;
          const safePage = Math.min(Math.max(1, Number(this.relatedPage) || 1), Math.max(1, Math.ceil(total / pageSize)));
          return 'Showing ' + ((safePage - 1) * pageSize + 1) + '–' + Math.min(total, safePage * pageSize) + ' of ' + this.formatNumber(total) + ' extracted pins';
        },

        prevRelatedPage() { if (this.relatedPage > 1) this.relatedPage -= 1; },
        nextRelatedPage() { if (this.relatedPage < this.getRelatedTotalPages()) this.relatedPage += 1; },

        resetRelatedFilters() {
          const hadServerFilter = Boolean(this._relatedServerFiltered);
          this._relatedServerFiltered = false;
          this.relatedSearchQuery = ''; this.relatedLinkFilter = 'all'; this.relatedMinAgeDays = ''; this.relatedMaxAgeDays = '';
          this.relatedAgeMinStrict = false; this.relatedMinSaves = ''; this.relatedMinRepins = ''; this.relatedSortBy = 'velocity'; this.relatedPage = 1;
          if (hadServerFilter) this.loadRelatedPinsServerPage(1);
        },

${getPinDetailsClientRelatedTrackMembers()}`;
}
