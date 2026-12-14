/**
 * SERP Studio View, Header, Floating Overlays & Bulk Action Bar
 */
import { renderSerpStudioMatrixTab } from './serp-studio-matrix-tab.mjs';
import { renderSerpStudioPromotedTab } from './serp-studio-promoted-tab.mjs';
import { renderSerpStudioIntelligenceTab } from './serp-studio-intelligence-tab.mjs';

const BULK_BTN = 'px-3 py-1.5 rounded-xl font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 kw-rf';
const HDR_ICON = 'inline-flex items-center justify-center w-8 h-8 rounded-xl kw-btn focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';
const HDR_BTN = 'px-3.5 py-2 rounded-xl text-xs font-semibold kw-btn inline-flex items-center gap-1.5 kw-rf';

function renderSerpStudioHeader() {
  return `      <div class="flex items-center justify-between flex-wrap gap-2">
        <div class="flex items-center gap-2 flex-wrap">
          <button type="button" @click="switchToDashboard()" class="px-3.5 py-2 rounded-xl text-xs font-semibold kw-btn inline-flex items-center gap-2 shadow-xs kw-rf">
            <i data-lucide="arrow-left" class="w-4 h-4 kw-m" aria-hidden="true"></i>
            <span x-text="activeFolderId ? ('Back to ' + decodeText(activeFolder?.name || ('Campaign #' + activeFolderId)) + ' Keywords') : 'Back to Keywords'">Back to Keywords</span>
          </button>

          <div class="relative" @click.outside="isKeywordSwitcherOpen = false" @keydown.escape.window="isKeywordSwitcherOpen = false">
            <button type="button" @click="isKeywordSwitcherOpen = !isKeywordSwitcherOpen; if(isKeywordSwitcherOpen){ $nextTick(() => $refs.kwSwitchInput?.focus()); }"
                    aria-haspopup="listbox" :aria-expanded="isKeywordSwitcherOpen" aria-label="Switch keyword"
                    class="px-3 py-2 rounded-xl text-xs font-semibold kw-btn inline-flex items-center gap-2 shadow-xs kw-rf">
              <i data-lucide="arrow-left-right" class="w-3.5 h-3.5 kw-m" aria-hidden="true"></i>
              <span>Switch Keyword</span>
              <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-p kw-n" x-text="(keywords || []).length">0</span>
              <i data-lucide="chevron-down" class="w-3.5 h-3.5 kw-m transition-transform" :class="isKeywordSwitcherOpen ? 'rotate-180' : ''" aria-hidden="true"></i>
            </button>
            <div x-show="isKeywordSwitcherOpen" x-cloak class="absolute left-0 mt-2 w-72 max-w-full kw-s rounded-2xl shadow-xl z-50 p-2 space-y-2">
              <div class="relative">
                <i data-lucide="search" class="w-3.5 h-3.5 kw-m absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true"></i>
                <input x-ref="kwSwitchInput" type="search" x-model="keywordSwitcherQuery" aria-label="Filter keywords to switch" placeholder="Filter all keywords..." class="w-full pl-8 pr-2.5 py-1.5 rounded-xl kw-inp text-xs kw-rf">
              </div>
              <div class="max-h-72 overflow-y-auto space-y-0.5" role="listbox" aria-label="Tracked keywords">
                <template x-for="kw in switchKeywordMatches" :key="kw.id">
                  <a :href="getCanonicalKeywordHref(kw)" @click="onKeywordLinkClick($event, kw)" role="option" :aria-selected="String(selectedKeyword?.id) === String(kw.id)"
                     class="px-2.5 py-2 rounded-xl text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-between gap-2 transition kw-rf"
                     :class="String(selectedKeyword?.id) === String(kw.id) ? 'kw-pri font-semibold' : 'kw-i'">
                    <span class="truncate capitalize" x-text="decodeText(kw.keyword)"></span>
                    <span class="text-[10px] kw-n opacity-75 shrink-0" x-text="getKeywordTotalPins(kw) + ' pins'"></span>
                  </a>
                </template>
                <template x-if="switchKeywordMatches.length === 0">
                  <div class="px-3 py-4 text-center text-xs kw-m">No matching keywords found.</div>
                </template>
              </div>
            </div>
          </div>
        </div>
        <span class="text-xs kw-n kw-m">SERP Studio</span>
      </div>

    <section class="p-4 sm:p-5 rounded-2xl kw-s shadow-xs space-y-4">
      <div class="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
        <div class="flex items-start gap-3.5 min-w-0 flex-1">
          <div class="w-11 h-11 rounded-xl kw-pri flex items-center justify-center shrink-0 mt-0.5 pointer-events-none">
            <i data-lucide="search" class="w-5 h-5" aria-hidden="true"></i>
          </div>
          <div class="min-w-0 flex-1 space-y-1.5">
            <div class="flex flex-wrap items-center gap-2">
              <h2 class="text-xl sm:text-2xl font-bold kw-i capitalize" x-text="decodeText(selectedKeyword?.keyword || activeKeywordQuery || 'Enter Keyword')"></h2>
              <div class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full kw-p text-xs kw-n font-semibold" :title="leafSearchVolume !== null ? 'Pinterest Leaf Search Volume' : 'Search volume unavailable for this query'">
                <i data-lucide="bar-chart-2" class="w-3.5 h-3.5 kw-m" aria-hidden="true"></i>
                <span>Search Vol:</span>
                <span x-text="formattedLeafSearchVolume"></span>
              </div>
              <template x-if="hasSignedPct(trendsData?.weekly_change)"><span class="px-2 py-0.5 rounded-full text-[10px] kw-n font-semibold" :class="signedPctBadgeClass(trendsData?.weekly_change)" title="7-day search interest change" x-text="'7d ' + formatSignedPct(trendsData?.weekly_change)"></span></template>
              <template x-if="hasSignedPct(trendsData?.monthly_change)"><span class="px-2 py-0.5 rounded-full text-[10px] kw-n font-semibold" :class="signedPctBadgeClass(trendsData?.monthly_change)" title="30-day search interest change" x-text="'30d ' + formatSignedPct(trendsData?.monthly_change)"></span></template>
              <template x-if="hasSignedPct(trendsData?.yearly_change)"><span class="px-2 py-0.5 rounded-full text-[10px] kw-n font-semibold" :class="signedPctBadgeClass(trendsData?.yearly_change)" title="1-year search interest change" x-text="'1y ' + formatSignedPct(trendsData?.yearly_change)"></span></template>
              <template x-if="selectedKeyword?.interest_id || trendsData?.annotation_id"><span class="px-2.5 py-0.5 rounded-full text-[10px] kw-n kw-p" :title="'Pinterest Interest ID: ' + (selectedKeyword?.interest_id || trendsData?.annotation_id)" x-text="'ID: ' + (selectedKeyword?.interest_id || trendsData?.annotation_id)"></span></template>
              <span class="px-2.5 py-0.5 rounded-full text-[10px] kw-n font-semibold kw-p" x-text="'Top ' + effectiveSerpTopN + ' SERP'">Top 25 SERP</span>
              <template x-if="selectedKeyword?.last_crawled_at">
                <span class="text-[11px] kw-m kw-n inline-flex items-center gap-1"><i data-lucide="clock" class="w-3 h-3" aria-hidden="true"></i><span x-text="'Crawled ' + formatLocaleDate(selectedKeyword.last_crawled_at)"></span></span>
              </template>
            </div>

            <nav aria-label="Pinterest taxonomy breadcrumb">
              <template x-if="taxonomyBreadcrumbs.length > 0">
                <ol class="flex flex-wrap items-center gap-1">
                  <template x-for="(crumb, cIdx) in taxonomyBreadcrumbs" :key="(crumb.id || crumb.name) + '-' + cIdx">
                    <li class="inline-flex items-center gap-1">
                      <template x-if="cIdx > 0"><i data-lucide="chevron-right" class="w-3 h-3 kw-m shrink-0" aria-hidden="true"></i></template>
                      <template x-if="crumb.url">
                        <a :href="safeUrl(crumb.url)" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium kw-p hover:underline whitespace-nowrap kw-rf" :title="'Open Pinterest Idea page: ' + decodeText(crumb.name)">
                          <span x-text="decodeText(crumb.name)"></span><i data-lucide="arrow-up-right" class="w-2.5 h-2.5 kw-m shrink-0" aria-hidden="true"></i>
                        </a>
                      </template>
                      <template x-if="!crumb.url"><span class="px-2 py-0.5 rounded-md text-[11px] font-medium kw-p whitespace-nowrap" x-text="decodeText(crumb.name)"></span></template>
                    </li>
                  </template>
                </ol>
              </template>
              <template x-if="taxonomyBreadcrumbs.length === 0">
                <span class="inline-block px-2.5 py-0.5 rounded-full text-[10px] kw-n font-medium kw-p" x-text="decodeText(selectedKeyword?.category || 'Organic Search')"></span>
              </template>
            </nav>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2 shrink-0">
          <button type="button" @click="rescanActiveKeyword(true)" :disabled="isDetailsLoading || syncingKeywordId === selectedKeyword?.id" class="px-4 py-2 rounded-xl text-xs font-semibold kw-pri inline-flex items-center gap-2 shadow-xs disabled:opacity-50 kw-rf">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="(isDetailsLoading || syncingKeywordId === selectedKeyword?.id) ? 'animate-spin' : ''" aria-hidden="true"></i>
            <span x-text="'Sync Top ' + effectiveSerpTopN"></span>
          </button>

          <div class="relative" @click.outside="folderDropdownOpen = false">
            <button type="button" @click="folderDropdownOpen = !folderDropdownOpen; if(folderDropdownOpen && selectedKeyword) fetchCurrentKeywordFolders()" class="${HDR_BTN}">
              <i data-lucide="folder-plus" class="w-3.5 h-3.5 kw-m" aria-hidden="true"></i>
              <span class="hidden sm:inline">Campaign</span>
              <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-p kw-n" x-text="currentKeywordFolders.length"></span>
            </button>
            <div x-show="folderDropdownOpen" x-cloak class="absolute right-0 mt-2 w-64 kw-s rounded-xl shadow-xl z-50 p-2 space-y-1">
              <div class="p-2 border-b kw-b flex items-center justify-between">
                <span class="text-[11px] font-semibold kw-t">Campaigns</span>
                <button type="button" @click="folderDropdownOpen = false; openCreateFolderModal()" class="text-[10px] kw-t font-semibold hover:underline cursor-pointer kw-rf">+ New Campaign</button>
              </div>
              <div class="max-h-52 overflow-y-auto space-y-1">
                <template x-for="f in folders" :key="f.id">
                  <div @click="toggleCurrentKeywordFolder(f.id)" tabindex="0" role="button" @keydown.enter.prevent="toggleCurrentKeywordFolder(f.id)" @keydown.space.prevent="toggleCurrentKeywordFolder(f.id)"
                       class="px-2.5 py-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition flex items-center justify-between cursor-pointer text-xs kw-rf">
                    <div class="flex items-center gap-2 min-w-0">
                      <span class="w-2.5 h-2.5 rounded-full shrink-0" :style="{ backgroundColor: safeColor(f.color, '#64748b') }"></span>
                      <span class="truncate font-medium kw-i" x-text="decodeText(f.name)"></span>
                    </div>
                    <span x-show="isKeywordInFolder(f.id)" class="inline-flex kw-i"><i data-lucide="check-circle-2" class="w-3.5 h-3.5" aria-hidden="true"></i></span>
                    <span x-show="!isKeywordInFolder(f.id)" class="inline-flex kw-m"><i data-lucide="plus-circle" class="w-3.5 h-3.5" aria-hidden="true"></i></span>
                  </div>
                </template>
                <template x-if="folders.length === 0"><div class="p-3 text-center text-xs kw-m">No campaigns yet.</div></template>
              </div>
            </div>
          </div>

          <button type="button" @click="openFleetDispatchModal()" :disabled="isWorkflowDispatching" class="${HDR_BTN} disabled:opacity-50" title="Dispatch background fleet sync">
            <i data-lucide="play" class="w-3.5 h-3.5 kw-m" :class="isWorkflowDispatching ? 'animate-spin' : ''" aria-hidden="true"></i><span class="hidden sm:inline">Fleet Sync</span>
          </button>
          <button type="button" @click="copySEOFormula()" aria-label="Copy SEO title formula" class="${HDR_ICON}" title="Copy SEO Title Formula"><i data-lucide="copy" class="w-4 h-4" aria-hidden="true"></i></button>
          <a :href="'https://www.pinterest.com/search/pins/?q=' + encodeURIComponent(selectedKeyword?.keyword || activeKeywordQuery || '')" target="_blank" rel="noopener noreferrer" aria-label="Open keyword on Pinterest" class="${HDR_ICON}" title="Open on Pinterest"><i data-lucide="external-link" class="w-4 h-4" aria-hidden="true"></i></a>
        </div>
      </div>

      <div class="pt-3 border-t kw-b flex flex-wrap items-center justify-between gap-2.5 text-xs">
        <div class="flex flex-wrap items-center gap-2">
          <span class="inline-flex items-center gap-1.5 font-semibold kw-t"><i data-lucide="activity" class="w-3.5 h-3.5 kw-m" aria-hidden="true"></i><span>SERP Movement</span></span>
          <span class="px-2 py-0.5 rounded-lg kw-pri kw-n font-bold" x-text="serpMovementRatioLabel">0/25</span>
          <span class="text-[11px] kw-n kw-m">Auth</span>
          <template x-if="dualSerpSummary.guestGemsTotal > 0">
            <button type="button" @click="setStudioTab('serp'); setSerpScope('guest_only')" class="px-2 py-0.5 rounded-md kw-sky cursor-pointer kw-n text-[11px] font-semibold kw-rf" x-text="'+' + dualSerpSummary.guestGemsTotal + ' Guest Gems'"></button>
          </template>
          <span class="h-3.5 w-px bg-slate-200 dark:bg-slate-800 hidden sm:inline-block"></span>
          <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md kw-em kw-n text-[11px] font-semibold" title="Climbed"><i data-lucide="arrow-up" class="w-3 h-3" aria-hidden="true"></i><span x-text="selectedKeywordDetails?.stats?.climbed || 0"></span></span>
          <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md kw-p kw-n text-[11px] font-semibold" title="Dropped"><i data-lucide="arrow-down" class="w-3 h-3" aria-hidden="true"></i><span x-text="selectedKeywordDetails?.stats?.dropped || 0"></span></span>
          <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md kw-p kw-n text-[11px] font-semibold" title="Stable"><i data-lucide="minus" class="w-3 h-3" aria-hidden="true"></i><span x-text="selectedKeywordDetails?.stats?.stable || 0"></span></span>
          <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md kw-p kw-n text-[11px] font-semibold" title="New Entrants"><i data-lucide="plus" class="w-3 h-3" aria-hidden="true"></i><span x-text="selectedKeywordDetails?.stats?.new_entries || 0"></span></span>
        </div>

        <div class="flex flex-wrap items-center gap-1.5 kw-n text-[11px]">
          <span class="px-2 py-0.5 rounded-md kw-p" x-text="'Dual: ' + dualSerpSummary.dual"></span>
          <span class="px-2 py-0.5 rounded-md kw-p" x-text="'Auth Only: ' + dualSerpSummary.authOnly"></span>
          <button type="button" @click="setStudioTab('serp'); setSerpScope('guest_only')" class="px-2 py-0.5 rounded-md kw-sky cursor-pointer font-semibold kw-rf" x-text="'Guest Gems: ' + dualSerpSummary.guestGemsTotal"></button>
          <button type="button" @click="openPromotedTab()" class="px-2 py-0.5 rounded-md kw-amb cursor-pointer font-semibold kw-rf" x-text="'Promoted: ' + dualSerpSummary.promotedTotal"></button>
        </div>
      </div>
    </section>`;
}

function renderSerpStudioOverlays() {
  return `  <!-- FIXED HOVER FULL-IMAGE PREVIEW OVERLAY (UNCLIPPED BY OVERFLOW-X-AUTO) -->
  <template x-if="hoverPreview.open && safeImg(hoverPreview.src)">
    <div @keydown.escape.window="closeHoverPreview()" @scroll.window="closeHoverPreview()" role="tooltip"
         class="fixed z-50 pointer-events-none w-64 rounded-2xl kw-s shadow-2xl p-2 space-y-1.5"
         :style="{ left: hoverPreview.x + 'px', top: hoverPreview.y + 'px' }">
      <div class="w-full rounded-xl overflow-hidden bg-slate-100 dark:bg-slate-950 flex items-center justify-center">
        <img :src="safeImg(hoverPreview.src)" alt="" class="w-full max-h-80 object-contain" onerror="window.handlePinImgError&&window.handlePinImgError(this)">
      </div>
      <div class="px-1 space-y-0.5">
        <p x-show="hoverPreview.title" class="text-[11px] font-semibold kw-i line-clamp-2 leading-snug" x-text="hoverPreview.title"></p>
        <p x-show="hoverPreview.meta" class="text-[10px] kw-n kw-m truncate" x-text="hoverPreview.meta"></p>
      </div>
    </div>
  </template>

  <!-- FIXED #ANNOTATION OVERFLOW POPOVER -->
  <template x-if="annotationPopover.open && annotationPopover.tags.length > 0">
    <div @click.outside="closeAnnotationPopover()" @keydown.escape.window="closeAnnotationPopover()" role="dialog" aria-label="Additional visual annotations"
         class="fixed z-50 w-72 rounded-xl kw-s shadow-2xl p-3 space-y-2"
         :style="{ left: annotationPopover.x + 'px', top: annotationPopover.y + 'px' }">
      <div class="flex items-center justify-between gap-2 pb-1.5 border-b kw-b">
        <span class="text-[10px] font-mono uppercase tracking-wider font-semibold kw-m" x-text="annotationPopover.tags.length + ' more annotations'"></span>
        <button type="button" @click="closeAnnotationPopover()" aria-label="Close annotations popover" class="inline-flex items-center justify-center w-7 h-7 rounded-lg kw-ico kw-rf">
          <i data-lucide="x" class="w-3.5 h-3.5" aria-hidden="true"></i>
        </button>
      </div>
      <div class="flex flex-wrap gap-1 max-h-44 overflow-y-auto">
        <template x-for="vtag in annotationPopover.tags" :key="vtag">
          <button type="button" @click="filterByVisualTag(vtag); closeAnnotationPopover()" class="px-2 py-0.5 rounded-md text-[10px] kw-n transition cursor-pointer inline-flex items-center gap-1 border kw-rf" :class="serpTagBtnClass(vtag)">
            <span x-text="'#' + decodeText(vtag)"></span>
            <template x-if="getTagFrequency(vtag) > 1"><span class="text-[9px] opacity-75" x-text="getTagFrequency(vtag) + 'x'"></span></template>
          </button>
        </template>
      </div>
    </div>
  </template>`;
}

export function getKeywordsSerpStudioViewHtml() {
  return `    <div x-show="viewModeLevel === 'serp_studio'" x-cloak class="space-y-6">

${renderSerpStudioHeader()}

    <section class="rounded-2xl kw-s shadow-xs overflow-hidden">

${renderSerpStudioMatrixTab()}

${renderSerpStudioPromotedTab()}

${renderSerpStudioIntelligenceTab()}

    </section>

    </div>

${renderSerpStudioOverlays()}

  <div x-show="viewModeLevel === 'dashboard' && selectedKeywordIds.length > 0" x-cloak
       x-transition:enter="transition ease-out duration-200" x-transition:enter-start="opacity-0 translate-y-6" x-transition:enter-end="opacity-100 translate-y-0"
       x-transition:leave="transition ease-in duration-150" x-transition:leave-start="opacity-100 translate-y-0" x-transition:leave-end="opacity-0 translate-y-6"
       class="fixed bottom-6 inset-x-0 mx-auto w-fit z-50 bg-slate-900 dark:bg-slate-950 border border-slate-700 dark:border-slate-800 shadow-2xl px-4 sm:px-5 py-2.5 rounded-2xl flex flex-wrap items-center gap-2 text-xs text-slate-100">
    <span class="px-2.5 py-1 rounded-lg bg-slate-800 text-slate-100 kw-n font-semibold" x-text="selectedKeywordIds.length + ' selected'"></span>
    <div class="h-4 w-px bg-slate-700 hidden sm:block"></div>
    <button type="button" @click="bulkSyncKeywords()" :disabled="isBulkLoading" class="px-3 py-1.5 rounded-xl font-semibold bg-white text-slate-900 hover:bg-slate-100 transition inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 kw-rf">
      <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isBulkLoading ? 'animate-spin' : ''" aria-hidden="true"></i><span>Sync via Fleet</span>
    </button>
    <button type="button" @click="openBulkFolderModal()" :disabled="isBulkLoading" class="${BULK_BTN}"><i data-lucide="folder-plus" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Add to Campaign</span></button>
    <button type="button" @click="bulkToggleKeywordStatus(false)" :disabled="isBulkLoading" class="${BULK_BTN}"><i data-lucide="pause-circle" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Pause</span></button>
    <button type="button" @click="bulkToggleKeywordStatus(true)" :disabled="isBulkLoading" class="${BULK_BTN}"><i data-lucide="play-circle" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Resume</span></button>
    <template x-if="activeFolderId">
      <div class="flex items-center gap-2">
        <button type="button" @click="bulkRemoveFromActiveFolder()" :disabled="isBulkLoading" class="${BULK_BTN}" title="Remove selected keywords from this campaign (keeps global history)"><i data-lucide="folder-minus" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Remove</span></button>
        <button type="button" @click="bulkDeleteKeywords()" :disabled="isBulkLoading" class="${BULK_BTN}" title="Permanently delete selected keywords across all campaigns"><i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Delete</span></button>
      </div>
    </template>
    <template x-if="!activeFolderId">
      <button type="button" @click="bulkDeleteKeywords()" :disabled="isBulkLoading" class="${BULK_BTN}"><i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Delete</span></button>
    </template>
    <button type="button" @click="clearSelectedKeywords()" aria-label="Clear selection" class="inline-flex items-center justify-center w-7 h-7 rounded-xl hover:bg-slate-800 text-slate-300 hover:text-white transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400" title="Clear Selection">
      <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
    </button>
  </div>
`;
}
