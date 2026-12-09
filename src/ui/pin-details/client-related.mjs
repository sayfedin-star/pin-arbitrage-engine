/**
 * Pin Details Client App — Related Pins Interactive Sort, Filter & Pagination Helpers
 * (`src/ui/pin-details/client-related.mjs`, <= 160 LOC)
 */

export function getPinDetailsClientRelatedMembers() {
  return `        relatedSearchQuery: '',
        relatedLinkFilter: 'all',
        relatedEngineFilter: 'all',
        relatedSortBy: 'saves',
        relatedPage: 1,
        relatedPageSize: 25,
        trackingRelatedPinIds: {},

        isTrackingRelatedPin(pinIdVal) {
          const k = String(pinIdVal || '').trim();
          return Boolean(k && this.trackingRelatedPinIds[k]);
        },

        _matchesRelatedEngine(node, filterKey) {
          if (!filterKey || filterKey === 'all') return true;
          const eng = String(node?.provenance_engine || '').trim().toLowerCase();
          if (filterKey === 'recgpt') return eng.includes('recgpt');
          if (filterKey === 'navboost') return eng.includes('navboost');
          if (filterKey === 'two_tower') return eng.includes('two_tower') || eng.includes('two-tower') || eng.includes('twotower');
          if (filterKey === 'randomwalk') return eng.includes('randomwalk') || eng.includes('random_walk') || eng.includes('random-walk');
          return true;
        },

        _getRelatedNodeAgeDays(node) {
          const rawDate = node?.pin_created_at || node?.created_at_pinterest;
          if (rawDate) {
            const ms = Date.parse(String(rawDate));
            if (Number.isFinite(ms)) return Math.max(0, (Date.now() - ms) / 86400000);
          }
          if (node?.age_days !== null && node?.age_days !== undefined && String(node.age_days).trim() !== '') {
            const n = Number(node.age_days);
            if (Number.isFinite(n) && n >= 0) return n;
          }
          return null;
        },

        getFilteredRelatedNodes() {
          const rawNodes = Array.isArray(this.dossier?.related_pins?.nodes) ? this.dossier.related_pins.nodes : [];
          const q = String(this.relatedSearchQuery || '').trim().toLowerCase();
          const linkFilter = String(this.relatedLinkFilter || 'all');
          const engineFilter = String(this.relatedEngineFilter || 'all');
          const sortBy = String(this.relatedSortBy || 'saves');

          const filtered = rawNodes.filter((node) => {
            if (!node) return false;
            const isLinkless = Boolean(node.is_linkless || (!node.destination_url && !node.domain));
            if (linkFilter === 'direct' && isLinkless) return false;
            if (linkFilter === 'linkless' && !isLinkless) return false;
            if (!this._matchesRelatedEngine(node, engineFilter)) return false;
            if (q) {
              const hay = [node.title, node.domain, node.ocr_text, node.pin_id, node.creator_username, node.provenance_engine]
                .filter(Boolean)
                .join(' ')
                .toLowerCase();
              if (!hay.includes(q)) return false;
            }
            return true;
          });

          const numOrNull = (val) => {
            if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) return null;
            const n = Number(val);
            return Number.isFinite(n) ? n : null;
          };

          const sorted = filtered.slice().sort((a, b) => {
            if (sortBy === 'repins') {
              const av = numOrNull(a.repins ?? a.repin_count);
              const bv = numOrNull(b.repins ?? b.repin_count);
              if (av === null && bv === null) return 0;
              if (av === null) return 1;
              if (bv === null) return -1;
              if (bv !== av) return bv - av;
            } else if (sortBy === 'age') {
              const av = this._getRelatedNodeAgeDays(a);
              const bv = this._getRelatedNodeAgeDays(b);
              if (av === null && bv === null) return 0;
              if (av === null) return 1;
              if (bv === null) return -1;
              if (av !== bv) return av - bv;
            } else if (sortBy === 'velocity') {
              const av = numOrNull(a.daily_save_velocity);
              const bv = numOrNull(b.daily_save_velocity);
              if (av === null && bv === null) return 0;
              if (av === null) return 1;
              if (bv === null) return -1;
              if (bv !== av) return bv - av;
            } else {
              const av = numOrNull(a.save_count);
              const bv = numOrNull(b.save_count);
              if (av === null && bv === null) return 0;
              if (av === null) return 1;
              if (bv === null) return -1;
              if (bv !== av) return bv - av;
            }
            return String(a.pin_id || '').localeCompare(String(b.pin_id || ''));
          });

          return sorted;
        },

        getRelatedTotalPages() {
          const total = this.getFilteredRelatedNodes().length;
          return Math.max(1, Math.ceil(total / (this.relatedPageSize || 25)));
        },

        getPaginatedRelatedNodes() {
          const all = this.getFilteredRelatedNodes();
          const pageSize = this.relatedPageSize || 25;
          const totalPages = Math.max(1, Math.ceil(all.length / pageSize));
          const safePage = Math.min(Math.max(1, Number(this.relatedPage) || 1), totalPages);
          const start = (safePage - 1) * pageSize;
          return all.slice(start, start + pageSize);
        },

        getRelatedPageSummary() {
          const total = this.getFilteredRelatedNodes().length;
          if (total === 0) return 'Showing 0 of 0 extracted pins';
          const pageSize = this.relatedPageSize || 25;
          const totalPages = Math.max(1, Math.ceil(total / pageSize));
          const safePage = Math.min(Math.max(1, Number(this.relatedPage) || 1), totalPages);
          const start = (safePage - 1) * pageSize + 1;
          const end = Math.min(total, safePage * pageSize);
          return 'Showing ' + start + '–' + end + ' of ' + this.formatNumber(total) + ' extracted pins';
        },

        prevRelatedPage() {
          if (this.relatedPage > 1) this.relatedPage -= 1;
        },

        nextRelatedPage() {
          if (this.relatedPage < this.getRelatedTotalPages()) this.relatedPage += 1;
        },

        resetRelatedFilters() {
          this.relatedSearchQuery = '';
          this.relatedLinkFilter = 'all';
          this.relatedEngineFilter = 'all';
          this.relatedSortBy = 'saves';
          this.relatedPage = 1;
        }`;
}
