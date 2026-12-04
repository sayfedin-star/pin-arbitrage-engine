/**
 * Pin Details UI — Right Column Overview: Provenance Badges, Annotations Inspector,
 * 5-Cell Bento KPIs & Slate Monochrome Trajectory Chart
 * (`src/ui/pin-details/view-overview.mjs`)
 */

export function getPinDetailsOverviewHtml() {
  return `
      <!-- Executive Status & Creative Card -->
      <div class="p-5 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-4 shadow-xs">

        <!-- Uniform Slate Provenance Badges -->
        <div class="flex items-center gap-2 flex-wrap text-xs">
          <template x-if="!dossier?.algorithmic_intelligence?.is_repin && dossier?.algorithmic_intelligence?.is_canonical_root !== false">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 font-medium">
              <svg class="w-3 h-3 text-slate-500 dark:text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
              <span>Original Upload</span>
            </span>
          </template>
          <template x-if="!dossier?.algorithmic_intelligence?.is_repin && dossier?.algorithmic_intelligence?.is_canonical_root === false">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 font-medium">
              <span>Canonical Variant</span>
            </span>
          </template>
          <template x-if="dossier?.algorithmic_intelligence?.is_repin">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 font-medium">
              <span>Curated Repin</span>
            </span>
          </template>

          <template x-if="dossier?.creative?.destination_url && !dossier?.algorithmic_intelligence?.is_go_linkless">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 font-medium">
              <svg class="w-3 h-3 text-slate-500 dark:text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
              <span>Direct Destination Link</span>
            </span>
          </template>
          <template x-if="!dossier?.creative?.destination_url || dossier?.algorithmic_intelligence?.is_go_linkless">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 font-medium">
              <span>Linkless Pin</span>
            </span>
          </template>

          <template x-if="!dossier?.algorithmic_intelligence?.seo_noindex_reason">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 font-medium">
              <svg class="w-3 h-3 text-slate-500 dark:text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>
              <span>Indexed in Google</span>
            </span>
          </template>
          <template x-if="dossier?.algorithmic_intelligence?.seo_noindex_reason">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 font-medium">
              <span x-text="'Noindex: ' + dossier.algorithmic_intelligence.seo_noindex_reason"></span>
            </span>
          </template>

          <template x-if="isCanonicalRoot()">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 font-mono text-[11px] tabular-nums">
              <span>Canonical Root</span>
            </span>
          </template>
          <template x-if="!isCanonicalRoot() && canonicalPinId()">
            <a
              :href="'/pin/' + encodeURIComponent(canonicalPinId())"
              class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-300 dark:border-slate-700 font-mono text-[11px] tabular-nums transition"
            >
              <span x-text="'Repin of #' + canonicalPinId()"></span>
            </a>
          </template>
        </div>

        <!-- Creative Title & Description -->
        <div class="space-y-2">
          <h1 class="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100 leading-tight" x-text="decodeText(dossier?.creative?.title || ('Pin #' + pinId))"></h1>
          <template x-if="dossier?.creative?.description">
            <p class="text-sm text-slate-600 dark:text-slate-300 leading-relaxed font-sans font-normal" x-text="decodeText(dossier.creative.description)"></p>
          </template>
        </div>

        <!-- SEO Alt-Text Row -->
        <template x-if="dossier?.creative?.alt_text">
          <div class="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/60 flex items-start justify-between gap-3 text-xs">
            <div class="space-y-1 min-w-0">
              <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Image Alt-Text</div>
              <p class="text-slate-700 dark:text-slate-200 font-sans leading-relaxed text-xs select-all" x-text="decodeText(dossier.creative.alt_text)"></p>
            </div>
            <button
              type="button"
              @click="copyAltText()"
              class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px] font-medium shrink-0 inline-flex items-center gap-1 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
            >
              <i data-lucide="copy" class="w-3 h-3" aria-hidden="true"></i>
              <span>Copy</span>
            </button>
          </div>
        </template>

        <!-- Vision Tags & On-Demand Volume / Taxonomy Table -->
        <template x-if="activeLiveTags().length > 0">
          <div class="space-y-2 pt-1">
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <span class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Vision Tags</span>
              <button
                type="button"
                @click="toggleAnnotationsIntel()"
                :aria-expanded="annotationsIntelOpen ? 'true' : 'false'"
                aria-controls="annotations-intel-panel"
                class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                :class="annotationsIntelOpen
                  ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                  : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700 dark:hover:bg-slate-700'"
                title="Inspect search volume and taxonomy tree"
              >
                <span x-text="'Inspect Volume & Taxonomy (' + activeLiveTags().length + ')'"></span>
                <svg class="w-3.5 h-3.5 transition-transform duration-150" :class="annotationsIntelOpen ? 'rotate-180' : ''" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
              </button>
            </div>
            <div class="flex items-center gap-1.5 flex-wrap">
              <template x-for="tag in activeLiveTags()" :key="tag.name">
                <span class="px-2 py-0.5 rounded-md text-[11px] font-medium bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300" x-text="decodeText(tag.name)"></span>
              </template>
            </div>

            <div
              id="annotations-intel-panel"
              x-show="annotationsIntelOpen"
              x-transition:enter="transition ease-out duration-150"
              x-transition:enter-start="opacity-0 -translate-y-1"
              x-transition:enter-end="opacity-100 translate-y-0"
              x-transition:leave="transition ease-in duration-100"
              x-transition:leave-start="opacity-100 translate-y-0"
              x-transition:leave-end="opacity-0 -translate-y-1"
              class="mt-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 overflow-hidden"
              x-cloak
            >
              <div x-show="annotationsIntelLoading" class="p-3.5 space-y-2.5 animate-pulse" aria-busy="true" aria-label="Loading annotations intelligence">
                <div class="flex items-center justify-between gap-3">
                  <div class="h-4 w-48 rounded bg-slate-200 dark:bg-slate-800"></div>
                  <div class="h-6 w-28 rounded-md bg-slate-200 dark:bg-slate-800"></div>
                </div>
                <div class="space-y-1.5 pt-1">
                  <div class="h-8 w-full rounded bg-slate-200/70 dark:bg-slate-800/70"></div>
                  <div class="h-8 w-full rounded bg-slate-200/70 dark:bg-slate-800/70"></div>
                  <div class="h-8 w-full rounded bg-slate-200/70 dark:bg-slate-800/70"></div>
                </div>
              </div>

              <div x-show="!annotationsIntelLoading && annotationsIntelError" class="p-4 flex items-center justify-between gap-3 text-xs">
                <span class="text-slate-700 dark:text-slate-300 truncate" x-text="annotationsIntelError"></span>
                <button
                  type="button"
                  @click="loadAnnotationsIntel(true)"
                  class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px] font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Retry
                </button>
              </div>

              <div x-show="!annotationsIntelLoading && !annotationsIntelError && annotationsIntelData">
                <div class="px-3.5 py-2.5 flex items-center justify-between gap-3 flex-wrap border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900">
                  <div class="flex items-center gap-2 text-xs flex-wrap">
                    <span class="text-[11px] font-medium text-slate-500 dark:text-slate-400">Total Search Volume</span>
                    <span class="font-mono tabular-nums font-bold text-sm text-slate-900 dark:text-slate-100" x-text="formatNumber(annotationsIntelData?.total_search_volume || 0)"></span>
                    <span class="text-slate-300 dark:text-slate-700" aria-hidden="true">·</span>
                    <span class="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400" x-text="(annotationsIntelData?.checked_count || 0) + ' checked' + (annotationsIntelData?.capped ? ' (top 15)' : '')"></span>
                  </div>
                  <div class="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      @click="copyAllAnnotations()"
                      class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-medium whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <span>Copy All</span>
                    </button>
                    <button
                      type="button"
                      @click="loadAnnotationsIntel(true)"
                      :disabled="annotationsIntelLoading"
                      class="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 text-[11px] font-medium whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                    >
                      <span>Refresh</span>
                    </button>
                  </div>
                </div>

                <div class="overflow-x-auto">
                  <table class="w-full text-left text-[11.5px] border-collapse">
                    <thead class="bg-slate-100/70 dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      <tr>
                        <th class="px-3 py-2 font-semibold whitespace-nowrap">Annotation</th>
                        <th class="px-3 py-2 font-semibold text-right whitespace-nowrap">Search Volume</th>
                        <th class="px-3 py-2 font-semibold whitespace-nowrap w-full">Category Tree</th>
                        <th class="px-3 py-2 font-semibold text-right whitespace-nowrap">Link</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-200/70 dark:divide-slate-800 bg-white dark:bg-slate-900">
                      <template x-for="row in annotationsIntelRows()" :key="row.annotation + '_' + (row.annotation_id || '')">
                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-colors">
                          <td
                            class="px-3 py-2 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap max-w-[220px] xl:max-w-[250px] truncate"
                            :title="[row.annotation, row.annotation_id ? ('ID: ' + row.annotation_id) : '', (row.last_updated || row.last_updated_display) ? ('Updated: ' + formatAnnotationDate(row.last_updated, row.last_updated_display)) : ''].filter(Boolean).join(' · ')"
                            x-text="decodeText(row.annotation)"
                          ></td>
                          <td class="px-3 py-2 text-right font-mono tabular-nums font-semibold whitespace-nowrap">
                            <span
                              :class="(row.resolved || (row.search_volume || 0) > 0) ? 'text-slate-900 dark:text-slate-100' : 'text-slate-400 dark:text-slate-500'"
                              x-text="(row.resolved || (row.search_volume || 0) > 0) ? formatNumber(row.search_volume || 0) : '—'"
                            ></span>
                          </td>
                          <td
                            class="px-3 py-2 text-[11px] text-slate-600 dark:text-slate-300 leading-snug break-words"
                            :title="row.category_tree_text || (Array.isArray(row.category_tree) ? row.category_tree.join(' > ') : '')"
                            x-text="row.category_tree_text || (Array.isArray(row.category_tree) && row.category_tree.length ? row.category_tree.join(' > ') : '—')"
                          ></td>
                          <td class="px-3 py-2 text-right whitespace-nowrap">
                            <a
                              :href="safeUrl(row.link)"
                              target="_blank"
                              rel="noopener noreferrer"
                              class="inline-flex items-center justify-center w-6 h-6 rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                              :aria-label="'Open ' + row.annotation + ' on Pinterest Ideas'"
                              :title="'Open ' + row.annotation + ' on Pinterest Ideas'"
                            >
                              <svg class="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M7 7h10v10"/></svg>
                            </a>
                          </td>
                        </tr>
                      </template>
                      <template x-if="annotationsIntelRows().length === 0">
                        <tr>
                          <td colspan="4" class="px-3 py-4 text-center text-xs text-slate-500 dark:text-slate-400">
                            No stored annotations available to inspect for this pin.
                          </td>
                        </tr>
                      </template>
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        </template>
      </div>

      <!-- 5-Cell Bento KPIs -->
      <div class="grid grid-cols-2 sm:grid-cols-6 xl:grid-cols-5 gap-3">
        <!-- Cell 1: Total Saves -->
        <div class="col-span-1 sm:col-span-2 xl:col-span-1 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col justify-between shadow-xs">
          <div class="flex items-center justify-between text-slate-500 dark:text-slate-400">
            <span class="text-[10.5px] font-semibold uppercase tracking-wider">Total Saves</span>
            <div class="p-1.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></svg>
            </div>
          </div>
          <div class="mt-2.5">
            <div class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="formatNumber(dossier?.creative?.save_count || 0)"></div>
            <div class="mt-1">
              <span
                class="inline-flex items-center px-1.5 py-0.5 rounded text-[10.5px] font-mono tabular-nums font-semibold"
                :class="isPositive24hGain() ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400 px-0'"
                x-text="format24hSaveDelta()"
              ></span>
            </div>
          </div>
        </div>

        <!-- Cell 2: Daily Velocity -->
        <div class="col-span-1 sm:col-span-2 xl:col-span-1 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col justify-between shadow-xs">
          <div class="flex items-center justify-between text-slate-500 dark:text-slate-400">
            <span class="text-[10.5px] font-semibold uppercase tracking-wider">Daily Velocity</span>
            <div class="p-1.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="22 7 13.5 15.5 8.5 10.5 2 17"/><polyline points="16 7 22 7 22 13"/></svg>
            </div>
          </div>
          <div class="mt-2.5">
            <div class="flex items-baseline gap-1.5">
              <span
                class="text-2xl font-bold font-mono tabular-nums"
                :class="(getLive24hVelocityNum() !== null && getLive24hVelocityNum() > 0) ? 'px-1.5 py-0.5 rounded-md bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 text-xl' : 'text-slate-900 dark:text-slate-100'"
                x-text="formatLive24hVelocity()"
              ></span>
              <span class="text-[10px] text-slate-500 dark:text-slate-400 font-mono" x-text="isSingleDayBaseline() ? 'baseline' : '24h'"></span>
            </div>
            <div class="text-[10.5px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-1 truncate" x-text="formatLifetimeVelocityCaption()"></div>
          </div>
        </div>

        <!-- Cell 3: Total Repins -->
        <div class="col-span-1 sm:col-span-2 xl:col-span-1 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col justify-between shadow-xs">
          <div class="flex items-center justify-between text-slate-500 dark:text-slate-400">
            <span class="text-[10.5px] font-semibold uppercase tracking-wider">Total Repins</span>
            <div class="p-1.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>
            </div>
          </div>
          <div class="mt-2.5">
            <div class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="formatNumber(dossier?.creative?.repin_count || 0)"></div>
            <div class="text-[10.5px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-1" x-text="formatViralityRatio()"></div>
          </div>
        </div>

        <!-- Cell 4: Best SERP Rank -->
        <div class="col-span-1 sm:col-span-3 xl:col-span-1 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col justify-between shadow-xs">
          <div class="flex items-center justify-between text-slate-500 dark:text-slate-400">
            <span class="text-[10.5px] font-semibold uppercase tracking-wider">Best SERP Rank</span>
            <div class="p-1.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/></svg>
            </div>
          </div>
          <div class="mt-2.5">
            <div class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="getBestRankDisplay()"></div>
            <div class="text-[10.5px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-1 truncate" x-text="getSerpFootprintSummary()"></div>
          </div>
        </div>

        <!-- Cell 5: Total Engagement -->
        <div class="col-span-2 sm:col-span-3 xl:col-span-1 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col justify-between shadow-xs">
          <div class="flex items-center justify-between gap-1.5 text-slate-500 dark:text-slate-400">
            <span class="text-[10.5px] font-semibold uppercase tracking-wider leading-tight min-w-0">Total Engagement</span>
            <div class="p-1.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 shrink-0">
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
            </div>
          </div>
          <div class="mt-2.5">
            <div class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="formatNumber(totalEngagementScore())"></div>
            <div class="text-[10.5px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-1 leading-snug">
              <span x-text="formatNumber(totalReactions())"></span> reactions ·
              <span x-text="formatNumber(totalComments())"></span> comments ·
              <span x-text="formatNumber(totalShares())"></span> shares
            </div>
          </div>
        </div>
      </div>

      <!-- Slate Monochrome Performance Trajectory -->
      <div class="p-5 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-4 shadow-xs">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div class="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-300">Performance Trajectory</div>
            <div class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">Historical daily save progression and velocity across tracked snapshots.</div>
          </div>

          <div class="flex items-center gap-2 flex-wrap">
            <div class="flex items-center p-0.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 text-[11px] font-mono">
              <button type="button" @click="chartMetric = 'saves'" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="chartMetric === 'saves' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'">Saves</button>
              <button type="button" @click="chartMetric = 'velocity'" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="chartMetric === 'velocity' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'">Velocity</button>
            </div>
            <div class="flex items-center p-0.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 text-[11px] font-mono">
              <button type="button" @click="chartTimeframe = '7d'" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="chartTimeframe === '7d' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'">7D</button>
              <button type="button" @click="chartTimeframe = '15d'" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="chartTimeframe === '15d' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'">15D</button>
              <button type="button" @click="chartTimeframe = '30d'" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="chartTimeframe === '30d' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'">30D</button>
              <button type="button" @click="chartTimeframe = 'all'" class="px-2.5 py-1 rounded-lg transition cursor-pointer" :class="chartTimeframe === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'">ALL</button>
            </div>
          </div>
        </div>

        <div class="relative w-full h-44 bg-slate-50/70 dark:bg-slate-950/60 rounded-xl border border-slate-200/80 dark:border-slate-800 p-2 flex items-center justify-center overflow-hidden">
          <template x-if="computeChartPoints().length >= 2">
            <div class="relative w-full h-full">
              <svg class="w-full h-full" viewBox="0 0 800 180" preserveAspectRatio="none" aria-label="Pin performance trajectory chart">
                <defs>
                  <linearGradient id="chart-area-grad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stop-color="#64748b" stop-opacity="0.22" />
                    <stop offset="100%" stop-color="#64748b" stop-opacity="0.0" />
                  </linearGradient>
                </defs>
                <line x1="40" y1="30" x2="760" y2="30" stroke="currentColor" class="text-slate-200 dark:text-slate-800" stroke-dasharray="4 4" stroke-width="1" />
                <line x1="40" y1="90" x2="760" y2="90" stroke="currentColor" class="text-slate-200 dark:text-slate-800" stroke-dasharray="4 4" stroke-width="1" />
                <line x1="40" y1="150" x2="760" y2="150" stroke="currentColor" class="text-slate-200 dark:text-slate-800" stroke-dasharray="4 4" stroke-width="1" />
                <path :d="buildSvgAreaPath()" fill="url(#chart-area-grad)" />
                <path :d="buildSvgLinePath()" fill="none" :stroke="isDark ? '#e2e8f0' : '#0f172a'" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" />
              </svg>

              <div class="absolute inset-0 pointer-events-none">
                <template x-for="(pt, idx) in computeChartPoints()" :key="idx">
                  <div
                    class="absolute pointer-events-auto cursor-pointer rounded-full transition-transform hover:scale-150 -translate-x-1/2 -translate-y-1/2"
                    :style="'left: ' + ((pt.x / 800) * 100) + '%; top: ' + ((pt.y / 180) * 100) + '%; width: 8px; height: 8px; background-color: ' + (isDark ? '#f8fafc' : '#0f172a') + '; border: 1.5px solid ' + (isDark ? '#0f172a' : '#ffffff') + ';'"
                    @mouseenter="hoveredChartPoint = pt"
                    @mouseleave="hoveredChartPoint = null"
                  ></div>
                </template>
              </div>
            </div>
          </template>

          <template x-if="computeChartPoints().length < 2">
            <div class="text-xs text-slate-500 dark:text-slate-400 font-mono text-center space-y-1.5 py-6">
              <div class="flex items-center justify-center gap-1.5 font-semibold text-slate-700 dark:text-slate-300">
                <svg class="w-4 h-4 text-slate-500 dark:text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/></svg>
                <span>Single Snapshot Registered</span>
              </div>
              <div class="text-[11px] text-slate-500 dark:text-slate-400">Trajectory curve activates as subsequent daily snapshots record progression.</div>
            </div>
          </template>

          <template x-if="hoveredChartPoint">
            <div
              class="absolute z-20 pointer-events-none min-w-[140px] px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md shadow-lg text-xs font-mono tabular-nums space-y-0.5"
              :style="'left: ' + Math.min(72, Math.max(4, (hoveredChartPoint.x / 800) * 100)) + '%; top: 12px;'"
            >
              <div class="text-slate-500 dark:text-slate-400 font-semibold" x-text="hoveredChartPoint.snapshot?.snapshot_date"></div>
              <div class="text-slate-900 dark:text-slate-100 font-bold" x-text="formatNumber(hoveredChartPoint.snapshot?.save_count) + ' saves'"></div>
              <div class="text-slate-600 dark:text-slate-300 text-[10.5px]" x-text="'Velocity: ' + formatRowVelocity(hoveredChartPoint.snapshot)"></div>
            </div>
          </template>
        </div>
      </div>
  `;
}
