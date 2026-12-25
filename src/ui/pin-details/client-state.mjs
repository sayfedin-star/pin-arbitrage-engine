/**
 * Pin Details Client App — Core State, Theme, Shell Helpers & Breadcrumb Navigation
 * (`src/ui/pin-details/client-state.mjs`)
 */

import { getPinDetailsClientTaxonomyMembers } from './client-taxonomy.mjs';
import { getPinDetailsClientBreadcrumbMembers } from './client-breadcrumbs.mjs';

export function getPinDetailsClientStateMembers() {
  return `        ...window.PAE.createStudioBaseMethods({
          defaultColorFallback: '#94a3b8',
          defaultToastType: 'success',
          confirmMethodName: '_confirmAction',
          onToggleSidebar() { this._refreshIcons(); }
        }),
        ...window.PAE.createVisualFeedMixin({ toastMethodName: 'showToast' }),
${getPinDetailsClientTaxonomyMembers()},
        pinId,
        ...(typeof window !== 'undefined' && window.PAE && typeof window.PAE.readStudioShellState === 'function'
          ? window.PAE.readStudioShellState()
          : { isDark: false, isSidebarCollapsed: false }),
        isMobileMenuOpen: false,
        loading: true,
        isDbBusy: false,
        errorMessage: '',
        isSilentRefreshing: false,
        dossier: null,
        activeTab: (() => {
          try {
            const raw = (typeof window !== 'undefined' && window.location && window.location.search)
              ? String(new URLSearchParams(window.location.search).get('tab') || '').trim().toLowerCase()
              : '';
            const aliases = { intelligence: 'intelligence', ledger: 'ledger', snapshots: 'ledger', rankings: 'rankings', serp: 'rankings', trends: 'rankings', related: 'related', related_pins: 'related' };
            return aliases[raw] || 'intelligence';
          } catch (_) { return 'intelligence'; }
        })(),
        tabOrder: ['intelligence', 'ledger', 'rankings', 'related'],
        _resolveTabAlias(raw) {
          const aliases = { intelligence: 'intelligence', ledger: 'ledger', snapshots: 'ledger', rankings: 'rankings', serp: 'rankings', trends: 'rankings', related: 'related', related_pins: 'related' };
          return aliases[String(raw || '').trim().toLowerCase()] || '';
        },
        onTabKeydown(event, idx) {
          if (!event || !Array.isArray(this.tabOrder) || !this.tabOrder.length) return;
          const k = event.key;
          let nextIdx = null;
          if (k === 'ArrowRight') nextIdx = (idx + 1) % this.tabOrder.length;
          else if (k === 'ArrowLeft') nextIdx = (idx - 1 + this.tabOrder.length) % this.tabOrder.length;
          else if (k === 'Home') nextIdx = 0;
          else if (k === 'End') nextIdx = this.tabOrder.length - 1;
          if (nextIdx === null) return;
          event.preventDefault();
          const nextTab = this.tabOrder[nextIdx];
          this.activeTab = nextTab;
          if (typeof document !== 'undefined') {
            const btn = document.getElementById('pin-tab-' + nextTab);
            if (btn && typeof btn.focus === 'function') btn.focus();
          }
        },
        chartTimeframe: '7d',
        chartMetric: 'saves',
        hoveredChartPoint: null,
        techSpecsOpen: false,
        techSpecsPinned: false,
        openTechSpecsPopover() { this.techSpecsOpen = true; },
        closeTechSpecsPopoverIfNotPinned() { if (!this.techSpecsPinned) this.techSpecsOpen = false; },
        toggleTechSpecsPopover() {
          this.techSpecsPinned = !this.techSpecsPinned;
          this.techSpecsOpen = this.techSpecsPinned;
        },
        closeTechSpecsPopover() {
          this.techSpecsPinned = false;
          this.techSpecsOpen = false;
        },
        realWidth: 0,
        realHeight: 0,
        pinIdCopied: false,
        _pinIdCopyTimer: null,
        isDeleting: false,
        isSyncing: false,
        isLaunchingRelatedFleet: false,
        v4WatchlistBusy: false,
        isWatchlisted: false,
        watchlistItemId: null,
        isCreatorWatchlistBusy: false,
        isCreatorWatchlisted: false,
        isDomainWatchlistBusy: false,
        isDomainWatchlisted: false,
        v4CampaignModalOpen: false,
        v4CampaignActionBusy: false,
        v4CampaignFolders: [],
        v4SelectedFolderId: '',
        _campaignFoldersPromise: null,
        trackedCampaigns: [],
        annotationsIntelOpen: false,
        winningCombosOpen: false,
        altTextPreviewOpen: false,
        kwShowAll: false,
        selectedKeywordFilter: 'ALL',
        expandedDays: {},
        searchKeywordInput: '',
        _cachedDateMap: null,
        originSource: '',
        originCreator: '',
        originBoard: '',
        originKeywordId: null,
        originKeyword: '',
        originFolderId: null,
        originFolderName: '',
        originDomain: '',
        originReturnUrl: '',
        detectedPersonalHandles: {},
        enrolledCreatorsMap: {},
        watchlistedCreatorsMap: {},
        creatorWatchlistBusyMap: {},
        trackCreatorModalOpen: false,
        trackCreatorHandle: '',
        trackCreatorDomain: '',
        trackCreatorFolderId: '',
        trackCreatorMode: 'metrics_only',
        trackCreatorSubmitting: false,
        _pendingQuickPeekHandle: '',

        initTheme() {
          const saved = typeof localStorage !== 'undefined'
            ? localStorage.getItem('pa_theme')
            : null;
          this.isDark = saved === 'dark';
          if (typeof document !== 'undefined' && document.documentElement && document.documentElement.classList) {
            document.documentElement.classList.toggle('dark', this.isDark);
          }
        },

        copyText(text, label = 'Text') {
          if (!text) return;
          window.PAE.copyText(String(text), {
            toast: true,
            successMessage: label + ' copied to clipboard',
            errorMessage: 'Failed to copy ' + label
          });
        },

        copyPinId() {
          if (!this.pinId) return;
          this.copyText(String(this.pinId), 'Pin ID #' + this.pinId);
          this.pinIdCopied = true;
          if (this._pinIdCopyTimer && typeof clearTimeout === 'function') {
            clearTimeout(this._pinIdCopyTimer);
          }
          if (typeof setTimeout === 'function') {
            this._pinIdCopyTimer = setTimeout(() => { this.pinIdCopied = false; }, 1800);
          }
        },

        copyUrl(url) { this.copyText(url, 'Destination URL'); },
        copyAltText() { const text = this.decodeText(this.dossier?.creative?.alt_text || ''); if (text) this.copyText(text, 'Alt-Text'); },
        isCreatorContext() { return this.originSource === 'creator' && Boolean(this.originCreator); },

        buildKeywordHref(term) {
          if (typeof window !== 'undefined' && window.PAE?.nav?.keywordHref) return window.PAE.nav.keywordHref(term);
          return window.PAE.keywordHref(term);
        },

${getPinDetailsClientBreadcrumbMembers()},

        async init() {
          this.initTheme();
          this._refreshIcons();
          if (typeof this.$watch === 'function') {
            this.$watch('visualFeedUser', (u) => {
              if (typeof this._syncPersonalAccountFromVisualFeed === 'function') {
                this._syncPersonalAccountFromVisualFeed(u);
              }
            });
            this.$watch('searchKeywordInput', () => {
              this.serpKeywordsPage = 1;
            });
          }
          const bootFolders = this.getBootstrapSlice('folders');
          const hydratedFolders = Array.isArray(bootFolders?.folders) ? bootFolders.folders : (Array.isArray(bootFolders) ? bootFolders : null);
          if (hydratedFolders !== null && !bootFolders?.partial) {
            this.v4CampaignFolders = hydratedFolders;
            this.relatedCampaignOptionsLoaded = true;
          }
          this._hydrateBreadcrumbContext();
          if (!this.pinId) {
            this.loading = false;
            return;
          }
          await this.loadDossier();
          this._finalizeBreadcrumbContext();
          if (this._pendingQuickPeekHandle && typeof this.openCreatorVisualFeed === 'function') {
            const qpHandle = this._pendingQuickPeekHandle;
            this._pendingQuickPeekHandle = '';
            if (!this.isHandlePersonalAccount(qpHandle)) {
              this.openCreatorVisualFeed(qpHandle, { pinId: this.pinId, domain: this.getPinDomain() });
            }
          }
        }`;
}
