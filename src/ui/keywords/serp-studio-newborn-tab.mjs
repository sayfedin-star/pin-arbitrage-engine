/**
 * SERP Studio — Tab 5: Standalone Newborn Discoveries (`GET /api/keywords/:id/newborn`) (< 180 LOC)
 */
const ICON_ACT = 'inline-flex items-center justify-center w-7 h-7 rounded-lg kw-act focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';
const SEL_CLS = 'px-2.5 py-1.5 rounded-xl kw-s kw-t text-xs font-medium cursor-pointer kw-rf';

export function renderSerpStudioNewbornTab() {
  return `      <!-- TAB 5: STANDALONE NEWBORN DISCOVERIES -->
      <div x-show="activeTab === 'newborn'" class="p-4 sm:p-6 space-y-4">

        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b kw-b">
          <div>
            <div class="flex items-center gap-2">
              <h3 class="text-sm font-semibold kw-i">Newborn Discoveries</h3>
              <span class="px-2 py-0.5 rounded-full text-[10px] kw-n font-semibold kw-em" x-text="newbornTotal + ' matching'"></span>
            </div>
            <p class="text-xs kw-m mt-0.5">Freshly surfaced breakout pins linked to this keyword across Search, Idea Pages, and Boards.</p>
          </div>
          <div class="flex flex-wrap items-center gap-2 shrink-0">
            <button type="button" @click="fetchKeywordNewborn(true)" :disabled="isNewbornLoading || !selectedKeyword?.id" class="px-3 py-1.5 rounded-xl text-xs font-semibold kw-btn inline-flex items-center gap-1.5 disabled:opacity-50 kw-rf">
              <i data-lucide="refresh-cw" class="w-3.5 h-3.5" :class="isNewbornLoading ? 'animate-spin' : ''" aria-hidden="true"></i>
              <span>Refresh</span>
            </button>
            <button type="button" @click="extractKeywordNewborn()" :disabled="isExtractingNewborn || !selectedKeyword?.id" class="px-3.5 py-1.5 rounded-xl text-xs font-semibold kw-pri inline-flex items-center gap-1.5 disabled:opacity-50 shadow-xs kw-rf">
              <i data-lucide="sprout" class="w-3.5 h-3.5" :class="isExtractingNewborn ? 'animate-spin' : ''" aria-hidden="true"></i>
              <span x-text="isExtractingNewborn ? 'Queueing...' : 'Extract Newborn Pins'">Extract Newborn Pins</span>
            </button>
          </div>
        </div>

        <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
          <div class="flex flex-wrap items-center gap-1.5">
            <template x-for="w in [{k:'today', l:'Today'}, {k:'yesterday', l:'Yesterday'}, {k:'7d', l:'Last 7 Days'}, {k:'all', l:'All'}]" :key="w.k">
              <button type="button" @click="setNewbornWindow(w.k)" class="px-3 py-1.5 rounded-xl text-xs transition cursor-pointer inline-flex items-center gap-1.5 border kw-rf" :class="newbornWindowBtnClass(w.k)">
                <span x-text="w.l"></span>
                <span class="px-1.5 py-0.2 rounded-full text-[10px] kw-n" :class="newbornWindow === w.k ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900' : 'kw-p'" x-text="newbornWindowCounts[w.k] ?? 0"></span>
              </button>
            </template>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <select x-model="newbornStage" @change="fetchKeywordNewborn(true)" aria-label="Filter newborn stage" class="${SEL_CLS}">
              <option value="all">All Active Stages</option>
              <option value="discovered">Discovered</option>
              <option value="watchlist">Watchlist</option>
              <option value="promoted">Promoted</option>
              <option value="discarded">Discarded</option>
            </select>
            <select x-model="newbornSort" @change="fetchKeywordNewborn(true)" aria-label="Sort newborn pins" class="${SEL_CLS}">
              <option value="recent">Sort: First Seen</option>
              <option value="saves">Sort: Saves</option>
              <option value="repins">Sort: Repins</option>
              <option value="velocity">Sort: Velocity</option>
              <option value="fresh">Sort: Newest Pin</option>
              <option value="golden_score">Sort: Golden Score</option>
            </select>
          </div>
        </div>

        <!-- 5-Cell Integrated Telemetry Ribbon -->
        <div class="rounded-2xl kw-w grid grid-cols-2 sm:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x kw-d overflow-hidden kw-n">
          <div class="p-3 space-y-0.5"><span class="text-[10px] uppercase tracking-wider kw-m block">Newborn Pins</span><span class="text-base font-bold kw-i" x-text="formatNumber(newbornSummary.total_pins ?? newbornTotal)"></span></div>
          <div class="p-3 space-y-0.5"><span class="text-[10px] uppercase tracking-wider kw-m block">Median Saves</span><span class="text-base font-bold kw-i" x-text="newbornSummary.median_saves != null ? formatNumber(newbornSummary.median_saves) : '—'"></span></div>
          <div class="p-3 space-y-0.5"><span class="text-[10px] uppercase tracking-wider kw-m block">Median Repins</span><span class="text-base font-bold kw-i" x-text="newbornSummary.median_repins != null ? formatNumber(newbornSummary.median_repins) : '—'"></span></div>
          <div class="p-3 space-y-0.5"><span class="text-[10px] uppercase tracking-wider kw-m block">Median Age</span><span class="text-base font-bold kw-i" x-text="newbornSummary.median_age_days != null ? formatAge(newbornSummary.median_age_days) : '—'"></span></div>
          <div class="p-3 space-y-0.5 col-span-2 kw-rib-end"><span class="text-[10px] uppercase tracking-wider kw-m block">Avg Velocity</span><span class="text-base font-bold kw-i" x-text="formatVelocitySafe(newbornSummary.avg_daily_save_velocity)"></span></div>
        </div>

        <template x-if="isNewbornLoading">
          <div class="py-12 text-center space-y-2"><i data-lucide="loader-2" class="w-5 h-5 animate-spin kw-m mx-auto" aria-hidden="true"></i><p class="text-xs font-semibold kw-t">Loading newborn discoveries...</p></div>
        </template>

        <template x-if="!isNewbornLoading && newbornError">
          <div class="p-6 rounded-xl kw-w text-center space-y-2">
            <i data-lucide="alert-triangle" class="w-5 h-5 kw-m mx-auto" aria-hidden="true"></i>
            <p class="text-xs font-semibold kw-i" x-text="newbornError"></p>
            <button type="button" @click="fetchKeywordNewborn(true)" class="px-3 py-1.5 rounded-xl kw-pri text-xs font-semibold kw-rf">Retry</button>
          </div>
        </template>

        <template x-if="!isNewbornLoading && !newbornError && newbornPins.length === 0">
          <div class="py-12 text-center space-y-3 rounded-xl kw-w">
            <i data-lucide="sprout" class="w-6 h-6 kw-m mx-auto" aria-hidden="true"></i>
            <p class="text-xs font-semibold kw-t">No newborn pins captured for this window yet.</p>
            <p class="text-[11px] kw-m">Launch a standalone fleet extraction to harvest fresh pins for this keyword.</p>
            <button type="button" @click="extractKeywordNewborn()" :disabled="isExtractingNewborn || !selectedKeyword?.id" class="px-4 py-2 rounded-xl kw-pri text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 kw-rf">
              <i data-lucide="sprout" class="w-3.5 h-3.5" aria-hidden="true"></i><span>Extract Newborn Pins</span>
            </button>
          </div>
        </template>

        <template x-if="!isNewbornLoading && !newbornError && newbornPins.length > 0">
          <div class="overflow-x-auto rounded-xl border kw-b">
            <table class="w-full text-left border-collapse text-xs">
              <thead class="kw-w border-b kw-b text-[10px] font-semibold uppercase tracking-wider kw-m kw-n">
                <tr>
                  <th class="py-2.5 px-3 w-14">Pin</th>
                  <th class="py-2.5 px-3 min-w-[220px]">Title &amp; Signals</th>
                  <th class="py-2.5 px-3 w-36">Stage / Surface</th>
                  <th class="py-2.5 px-3 w-20 text-right">Saves</th>
                  <th class="py-2.5 px-3 w-20 text-right">Repins</th>
                  <th class="py-2.5 px-3 w-16 text-right">Age</th>
                  <th class="py-2.5 px-3 w-24 text-right">Velocity</th>
                  <th class="py-2.5 px-3 w-28 text-right">Actions</th>
                </tr>
              </thead>
              <tbody class="divide-y kw-d">
                <template x-for="pin in newbornPins" :key="pin.pin_id">
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition cursor-pointer" @click="openPinInspector(pin)">
                    <td class="py-2.5 px-3" @click.stop>
                      <div class="w-10 h-14 rounded-lg overflow-hidden kw-p" @mouseenter="openHoverPreview(pin.image_url, pin.title || 'Newborn Pin', formatNewbornSurface(pin), $event)" @mouseleave="closeHoverPreview()">
                        <template x-if="safeImg(pin.image_url)"><img :src="safeImg(pin.image_url)" alt="" class="w-full h-full object-cover" onerror="window.handlePinImgError&&window.handlePinImgError(this)"></template>
                        <template x-if="!safeImg(pin.image_url)"><div class="w-full h-full flex items-center justify-center"><i data-lucide="image" class="w-3.5 h-3.5" aria-hidden="true"></i></div></template>
                      </div>
                    </td>
                    <td class="py-2.5 px-3 min-w-[220px]">
                      <div class="font-semibold kw-i line-clamp-2 leading-snug" x-text="decodeText(pin.title || 'Untitled Pin')"></div>
                      <div class="flex flex-wrap items-center gap-1.5 text-[10px] kw-n kw-m mt-0.5">
                        <span x-text="'ID: ' + pin.pin_id"></span>
                        <template x-if="pin.clean_domain || pin.domain"><span class="truncate max-w-[130px]" x-text="pin.clean_domain || pin.domain"></span></template>
                        <template x-if="pin.creator_username"><span class="truncate max-w-[110px]" x-text="'@' + pin.creator_username"></span></template>
                      </div>
                    </td>
                    <td class="py-2.5 px-3 kw-n">
                      <div class="flex flex-wrap items-center gap-1 text-[10px]">
                        <span class="px-1.5 py-0.5 rounded border capitalize font-semibold" :class="newbornStageBadgeClass(pin.stage)" x-text="pin.stage || 'discovered'"></span>
                        <span class="px-1.5 py-0.5 rounded kw-p" x-text="formatNewbornSurface(pin)"></span>
                      </div>
                    </td>
                    <td class="py-2.5 px-3 text-right kw-n font-semibold kw-i" x-text="formatNumber(pin.save_count ?? pin.saves)"></td>
                    <td class="py-2.5 px-3 text-right kw-n kw-t" x-text="(pin.repin_count ?? pin.repins) != null ? formatNumber(pin.repin_count ?? pin.repins) : '—'"></td>
                    <td class="py-2.5 px-3 text-right kw-n kw-m" x-text="formatNewbornAge(pin)"></td>
                    <td class="py-2.5 px-3 text-right kw-n"><span class="px-2 py-0.5 rounded-lg text-[11px] font-semibold inline-block" :class="pinVelocityBadgeClass(pin)" x-text="formatVelocitySafe(pin.daily_save_velocity)"></span></td>
                    <td class="py-2.5 px-3 text-right" @click.stop>
                      <div class="flex items-center justify-end gap-1">
                        <button type="button" @click="openPinInspector(pin)" aria-label="Inspect newborn pin dossier" title="Inspect Dossier" class="${ICON_ACT}"><i data-lucide="eye" class="w-3.5 h-3.5" aria-hidden="true"></i></button>
                        <button type="button" @click="toggleNewbornWatchlist(pin)" :disabled="newbornWatchlistBusyId === String(pin.pin_id)" :aria-label="pin.is_watchlisted ? 'Remove pin from watchlist' : 'Add pin to watchlist'" :title="pin.is_watchlisted ? 'Remove from Watchlist' : 'Add to Watchlist'" class="inline-flex items-center justify-center w-7 h-7 rounded-lg transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400" :class="pin.is_watchlisted ? 'kw-sky' : 'kw-act'"><i data-lucide="bookmark" class="w-3.5 h-3.5" aria-hidden="true"></i></button>
                        <a :href="'https://www.pinterest.com/pin/' + encodeURIComponent(pin.pin_id) + '/'" target="_blank" rel="noopener noreferrer" aria-label="Open pin on Pinterest" title="Open on Pinterest" class="${ICON_ACT}"><i data-lucide="arrow-up-right" class="w-3.5 h-3.5" aria-hidden="true"></i></a>
                      </div>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
        </template>

      </div>`;
}
