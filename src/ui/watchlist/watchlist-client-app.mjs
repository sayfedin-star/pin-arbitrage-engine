/**
 * src/ui/watchlist/watchlist-client-app.mjs
 *
 * Calm Slate Monochrome Alpine.js client controller assembler for `/watchlist`.
 * Routes entity decoding, toasts, and confirmations through `window.PAE` and
 * composes mutation/sync methods from `./watchlist-client-actions.mjs`.
 */

import { getWatchlistClientActionsJs } from './watchlist-client-actions.mjs';

export function getWatchlistClientAppJs() {
  return `
window.watchlistApp = function watchlistApp() {
  const boot = window.__PAE_PAGE_DATA__ || window.__PAE_PAGE_BOOTSTRAP__ || {};
  const tabMap = { creator: 'creator', creators: 'creator', domain: 'domain', domains: 'domain', pin: 'pin', pins: 'pin' };
  let rawTab = String(boot.initialTab || '').trim().toLowerCase();
  try {
    const qsTab = new URLSearchParams(window.location.search).get('tab');
    if (qsTab) rawTab = String(qsTab).trim().toLowerCase();
  } catch (_) {}
  const initTab = tabMap[rawTab] || 'creator';

  return {
    ...window.PAE.createStudioBaseMethods({
      defaultColorFallback: '#64748b',
      decodeMethodNames: ['decodeTitle'],
      refreshIconsMethodName: 'refreshIcons',
      onToggleTheme() { this.refreshIcons(); }
    }),
    ...window.PAE.createVisualFeedMixin({ toastMethodName: 'showToast' }),
    isDark: false,
    isSidebarCollapsed: false,
    isMobileMenuOpen: false,

    activeTab: initTab,
    isLoading: false,
    errorMessage: '',

    items: [],
    counts: { all: 0, creator: 0, domain: 0, pin: 0 },
    searchQuery: '',

    showAddCreatorModal: false,
    newCreatorInput: '',
    newCreatorMode: 'metrics_only',
    newCreatorNotes: '',
    isSubmittingCreator: false,

    showAddDomainModal: false,
    newDomainInput: '',
    newDomainNotes: '',
    isSubmittingDomain: false,

    togglingModeIds: {},
    togglingPauseIds: {},
    syncingCreatorKeys: {},
    extractingPinKeys: {},
    isBulkExtractingPins: false,
    watchlistPinsAutoRelatedEnabled: false,
    watchlistPinsRelatedLimit: 30,
    isSavingPinsAutoRelated: false,
    removingIds: {},
    isImportingFromRadar: false,

    showPinCampaignModal: false,
    pinCampaignTarget: null,
    workspaceFolders: [],
    pinCampaignFoldersLoading: false,
    pinCampaignBusy: false,
    _hasInitialized: false,

    async init() {
      if (this._hasInitialized) return;
      this._hasInitialized = true;
      this.isDark = typeof document !== 'undefined' && document.documentElement
        ? document.documentElement.classList.contains('dark')
        : false;
      try {
        this.isSidebarCollapsed = localStorage.getItem('pae_sidebar_collapsed') === 'true';
      } catch (_) {}

      await Promise.all([
        this.loadWatchlist(),
        this.loadWatchlistPinSettings()
      ]);
      this.refreshIcons();
      if (typeof this.$watch === 'function') {
        const refresh = () => this.refreshIcons();
        this.$watch('activeTab', refresh);
        this.$watch('showAddCreatorModal', refresh);
        this.$watch('showAddDomainModal', refresh);
        this.$watch('isVisualFeedModalOpen', refresh);
      }
    },

    _reqFetch(url, opts) {
      return (typeof window !== 'undefined' && typeof window.apiFetch === 'function')
        ? window.apiFetch(url, opts)
        : fetch(url, opts);
    },

    fmtNum(n) {
      if (n === null || n === undefined || n === '') return '—';
      const v = Number(n);
      if (!Number.isFinite(v)) return '—';
      if (Math.abs(v) >= 1_000_000) return (v / 1_000_000).toFixed(1).replace(/\\.0$/, '') + 'M';
      if (Math.abs(v) >= 1_000) return (v / 1_000).toFixed(1).replace(/\\.0$/, '') + 'K';
      return Math.round(v).toLocaleString('en-US');
    },

    isFullSweep(item) {
      if (!item) return false;
      const mode = String(item.sweep_mode || item.creator_tracking_mode || '').toLowerCase();
      return mode === 'full_sweep';
    },

    creatorGrowth24h(item) {
      if (!item) return null;
      const raw = item.creator_delta_reach_24h ?? item.delta_reach_24h ?? item.delta_audience_24h ?? null;
      if (raw === null || raw === undefined || raw === '') return null;
      const n = Number(raw);
      return Number.isFinite(n) ? Math.round(n) : null;
    },

    formatSignedGrowth(val) {
      return window.PAE.formatSignedDelta(val, { compact: true });
    },

    formatNextSweep(item) {
      if (!item || item.is_paused || !this.isFullSweep(item)) return '—';
      const raw = item.next_sweep_at;
      if (!raw) return 'Scheduled';
      try {
        const dt = new Date(raw);
        if (Number.isNaN(dt.getTime())) return '—';
        return dt.toISOString().slice(0, 10);
      } catch (_) {
        return '—';
      }
    },

    savedPinVelocity(item) {
      if (!item) return null;
      const raw24 = item.pin_delta_saves_24h;
      if (raw24 !== null && raw24 !== undefined && raw24 !== '') {
        const d24 = Number(raw24);
        if (Number.isFinite(d24)) return Math.round(d24);
      }
      const rawVel = item.pin_daily_save_velocity;
      if (rawVel !== null && rawVel !== undefined && rawVel !== '') {
        const v = Number(rawVel);
        if (Number.isFinite(v)) return Math.round(v);
      }
      return null;
    },

    savedPinRepinDelta(item) {
      if (!item) return null;
      const raw24 = item.pin_delta_repins_24h;
      if (raw24 !== null && raw24 !== undefined && raw24 !== '') {
        const d24 = Number(raw24);
        if (Number.isFinite(d24)) return Math.round(d24);
      }
      const rawVel = item.pin_daily_repin_velocity;
      if (rawVel !== null && rawVel !== undefined && rawVel !== '') {
        const v = Number(rawVel);
        if (Number.isFinite(v)) return Math.round(v);
      }
      return null;
    },

    formatVelocityPill(v) {
      return window.PAE.formatSignedDelta(v, { suffix: '/d', compact: true });
    },

    isSavedPinInFolder(item, folderId) {
      if (!item || !Array.isArray(item.campaigns)) return false;
      const fid = Number(folderId);
      return item.campaigns.some((c) => Number(c.folder_id) === fid);
    },

    async openPinCampaignModal(item) {
      if (!item) return;
      this.pinCampaignTarget = item;
      this.showPinCampaignModal = true;
      this.pinCampaignFoldersLoading = true;
      try {
        const res = await this._reqFetch('/api/folders?lite=true', { headers: { Accept: 'application/json' } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        this.workspaceFolders = Array.isArray(data.folders) ? data.folders : [];
      } catch (err) {
        this.showToast(err.message || 'Failed to load workspace campaigns', 'error');
      } finally {
        this.pinCampaignFoldersLoading = false;
      }
    },

    closePinCampaignModal() {
      this.showPinCampaignModal = false;
      this.pinCampaignTarget = null;
    },

    async assignSavedPinToFolder(item, folder) {
      if (!item || !folder || this.pinCampaignBusy) return;
      this.pinCampaignBusy = true;
      try {
        const res = await this._reqFetch('/api/folders/' + encodeURIComponent(folder.id) + '/tracked-pins', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ pin_ids: [String(item.entity_key)], source_type: 'related', source_ref: 'watchlist' })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.error || 'Failed to assign pin to campaign');
        }
        if (!Array.isArray(item.campaigns)) item.campaigns = [];
        if (!item.campaigns.some((c) => Number(c.folder_id) === Number(folder.id))) {
          item.campaigns = [...item.campaigns, {
            folder_id: Number(folder.id),
            folder_name: folder.name || ('Campaign #' + folder.id),
            folder_color: folder.color || null,
            source_type: 'related'
          }];
        }
        this.showToast('Added Pin #' + item.entity_key + ' to ' + (folder.name || ('Campaign #' + folder.id)), 'success');
      } catch (err) {
        this.showToast(err.message || 'Could not assign pin to campaign', 'error');
      } finally {
        this.pinCampaignBusy = false;
      }
    },

    async removeSavedPinFromFolder(item, folder) {
      if (!item || !folder || this.pinCampaignBusy) return;
      this.pinCampaignBusy = true;
      try {
        const res = await this._reqFetch('/api/folders/' + encodeURIComponent(folder.id) + '/tracked-pins/' + encodeURIComponent(String(item.entity_key)), {
          method: 'DELETE',
          headers: { Accept: 'application/json' }
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.error || 'Failed to remove pin from campaign');
        }
        if (Array.isArray(item.campaigns)) {
          item.campaigns = item.campaigns.filter((c) => Number(c.folder_id) !== Number(folder.id));
        }
        this.showToast('Removed Pin #' + item.entity_key + ' from ' + (folder.name || ('Campaign #' + folder.id)), 'success');
      } catch (err) {
        this.showToast(err.message || 'Could not remove pin from campaign', 'error');
      } finally {
        this.pinCampaignBusy = false;
      }
    },

    async loadWatchlist() {
      this.isLoading = true;
      this.errorMessage = '';
      try {
        const res = await this._reqFetch('/api/watchlist?limit=500', { headers: { Accept: 'application/json' } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.error || data.message || ('HTTP ' + res.status));
        }
        this.items = Array.isArray(data.items) ? data.items : [];
        this.counts = data.counts || { all: this.items.length, creator: 0, domain: 0, pin: 0 };
      } catch (err) {
        this.errorMessage = err.message || 'Failed to load workspace watchlist.';
      } finally {
        this.isLoading = false;
        this.refreshIcons();
      }
    },

    get filteredCreators() {
      const q = String(this.searchQuery || '').trim().toLowerCase();
      return this.items.filter((item) => {
        if (item.entity_type !== 'creator') return false;
        if (!q) return true;
        return String(item.entity_key || '').toLowerCase().includes(q)
          || String(item.display_label || '').toLowerCase().includes(q)
          || String(item.notes || '').toLowerCase().includes(q);
      });
    },

    get filteredDomains() {
      const q = String(this.searchQuery || '').trim().toLowerCase();
      return this.items.filter((item) => {
        if (item.entity_type !== 'domain') return false;
        if (!q) return true;
        return String(item.entity_key || '').toLowerCase().includes(q)
          || String(item.notes || '').toLowerCase().includes(q);
      });
    },

    get filteredPins() {
      const q = String(this.searchQuery || '').trim().toLowerCase();
      return this.items.filter((item) => {
        if (item.entity_type !== 'pin') return false;
        if (!q) return true;
        return String(item.entity_key || '').toLowerCase().includes(q)
          || String(item.pin_title || '').toLowerCase().includes(q)
          || String(item.pin_domain || '').toLowerCase().includes(q);
      });
    },
${getWatchlistClientActionsJs()}
  };
};
`;
}
