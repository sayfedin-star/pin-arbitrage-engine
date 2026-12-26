/**
 * src/ui/watchlist/watchlist-client-computed.mjs
 *
 * Computed getters for `/watchlist` Creators, Domains, and Saved Pins tabs
 * (composed into `watchlist-client-app.mjs`).
 */

export function getWatchlistClientComputedJs() {
  return `
    get creatorSegmentCounts() {
      const creators = (this.items || []).filter((it) => it && it.entity_type === 'creator');
      return {
        all: creators.length,
        watched_domains: creators.filter((it) => Array.isArray(it.linked_watched_domains) && it.linked_watched_domains.length > 0).length,
        metrics_only: creators.filter((it) => !this.isFullSweep(it)).length,
        full_sweep: creators.filter((it) => this.isFullSweep(it)).length,
        paused: creators.filter((it) => Boolean(it.is_paused)).length
      };
    },

    get availableCreatorTags() {
      const countsMap = {};
      for (const it of (this.items || [])) {
        if (!it || it.entity_type !== 'creator') continue;
        for (const t of this.getItemTags(it)) {
          countsMap[t] = (countsMap[t] || 0) + 1;
        }
      }
      return Object.keys(countsMap).sort().map((tag) => ({ tag, count: countsMap[tag] }));
    },

    get allSelectedCreatorsPaused() {
      const ids = new Set(this.selectedCreatorIds.map((x) => String(x)));
      if (ids.size === 0) return false;
      const selected = (this.items || []).filter((it) => it && it.entity_type === 'creator' && ids.has(String(it.id)));
      return selected.length > 0 && selected.every((it) => Boolean(it.is_paused));
    },

    get filteredCreators() {
      const q = String(this.searchQuery || '').trim().toLowerCase();
      const qNoAt = q.replace(/^@+/, '');
      const qNoHash = q.replace(/^#+/, '');
      const seg = this.creatorSegment || 'all';
      const act = this.creatorActivityFilter || 'all';
      const tagFilter = this.creatorTagFilter || 'all';

      const list = (this.items || []).filter((item) => {
        if (!item || item.entity_type !== 'creator') return false;
        if (seg === 'watched_domains' && !(Array.isArray(item.linked_watched_domains) && item.linked_watched_domains.length > 0)) return false;
        if (seg === 'metrics_only' && this.isFullSweep(item)) return false;
        if (seg === 'full_sweep' && !this.isFullSweep(item)) return false;
        if (seg === 'paused' && !item.is_paused) return false;
        if (act !== 'all' && String(item.creator_activity_bucket || 'unknown') !== act) return false;
        const itemTags = this.getItemTags(item);
        if (tagFilter !== 'all' && !itemTags.includes(tagFilter)) return false;
        if (!q) return true;
        const handle = String(item.entity_key || '').toLowerCase();
        const label = String(item.creator_display_name || item.display_label || '').toLowerCase();
        const notes = String(item.notes || '').toLowerCase();
        const linked = Array.isArray(item.linked_watched_domains) ? item.linked_watched_domains.join(' ').toLowerCase() : '';
        const verified = String(item.creator_verified_domain || '').toLowerCase();
        return handle.includes(qNoAt)
          || ('@' + handle).includes(q)
          || label.includes(q)
          || notes.includes(q)
          || linked.includes(q)
          || verified.includes(q)
          || itemTags.some((t) => t.includes(qNoHash) || ('#' + t).includes(q));
      });

      const col = this.creatorSortBy || 'monthly_reach';
      const dir = this.creatorSortDir === 'asc' ? 'asc' : 'desc';
      const rawMetric = (it) => {
        if (col === 'profile_views') return it.creator_profile_views;
        if (col === 'total_pins') return it.creator_total_pins;
        if (col === 'total_boards') return it.creator_total_boards;
        if (col === 'activity') return it.creator_activity_days;
        return it.creator_monthly_reach;
      };
      const cmp = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.compareNullable === 'function')
        ? window.PAE.compareNullable
        : (av, bv, d) => {
          const p = (v) => (v === null || v === undefined || typeof v === 'boolean' || (typeof v === 'string' && v.trim() === '') ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
          const na = p(av), nb = p(bv);
          if (na === null && nb === null) return 0;
          if (na === null) return 1;
          if (nb === null) return -1;
          return d === 'asc' ? (na - nb) : (nb - na);
        };
      return list.slice().sort((a, b) => {
        const diff = cmp(rawMetric(a), rawMetric(b), dir);
        if (diff !== 0) return diff;
        return String(a.entity_key || '').localeCompare(String(b.entity_key || ''));
      });
    },

    get creatorTotals() {
      const list = this.filteredCreators;
      const totals = {
        monthly_reach: 0,
        delta_reach_24h: 0,
        profile_views: 0,
        delta_views_24h: 0,
        total_pins: 0,
        total_boards: 0,
        active_7d_count: 0
      };
      for (const it of list) {
        const reach = Number(it.creator_monthly_reach);
        if (Number.isFinite(reach) && reach > 0) totals.monthly_reach += (reach === 10000001 ? 10000000 : reach);
        const dr = this.creatorGrowth24h(it);
        if (dr !== null) totals.delta_reach_24h += dr;
        const views = Number(it.creator_profile_views);
        if (Number.isFinite(views) && views > 0) totals.profile_views += (views === 10000001 ? 10000000 : views);
        const dv = it.creator_is_removed_404 === true ? NaN : Number(it.creator_delta_views_24h);
        if (Number.isFinite(dv)) totals.delta_views_24h += Math.round(dv);
        const pins = Number(it.creator_total_pins);
        if (Number.isFinite(pins) && pins > 0) totals.total_pins += pins;
        const boards = Number(it.creator_total_boards);
        if (Number.isFinite(boards) && boards > 0) totals.total_boards += boards;
        if (it.creator_activity_bucket === 'active_7d') totals.active_7d_count += 1;
      }
      return totals;
    },

    get filteredDomains() {
      const q = String(this.searchQuery || '').trim().toLowerCase();
      return (this.items || []).filter((item) => {
        if (!item || item.entity_type !== 'domain') return false;
        if (!q) return true;
        return String(item.entity_key || '').toLowerCase().includes(q)
          || String(item.notes || '').toLowerCase().includes(q)
          || String(item.domain_ad_network || '').toLowerCase().includes(q);
      });
    },

    get filteredPins() {
      const q = String(this.searchQuery || '').trim().toLowerCase();
      return (this.items || []).filter((item) => {
        if (!item || item.entity_type !== 'pin') return false;
        if (!q) return true;
        return String(item.entity_key || '').toLowerCase().includes(q)
          || String(item.pin_title || '').toLowerCase().includes(q)
          || String(item.pin_domain || '').toLowerCase().includes(q);
      });
    }`;
}
