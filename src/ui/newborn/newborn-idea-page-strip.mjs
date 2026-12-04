/**
 * src/ui/newborn/newborn-idea-page-strip.mjs
 *
 * Compact collapsible Idea Page Intelligence strip (`ideaPageCompact: true` default)
 * with 1-line header + expandable `Idea Pivots` and `Related Interests` pills
 * featuring click-to-basket and inspect-arrow (`arrow-up-right`) actions.
 */

export function getNewbornIdeaPageStripHtml() {
  return `
      <!-- Compact Collapsible Idea Page Intelligence Strip -->
      <template x-if="isLookingUpIdeaPage">
        <div class="flex items-center gap-2 px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
          <i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin" aria-hidden="true"></i>
          <span>Resolving official Idea Page &amp; pivot topics...</span>
        </div>
      </template>

      <template x-if="!isLookingUpIdeaPage && activeIdeaPage && activeIdeaPage.found">
        <div class="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2.5 space-y-2.5">
          <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-2">
            <div class="flex items-center gap-2 flex-wrap min-w-0">
              <span class="px-2 py-0.5 rounded-md bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-[10px] font-mono font-semibold uppercase shrink-0">Idea Page</span>
              <a :href="safeUrl(activeIdeaPage.idea_url)"
                 target="_blank"
                 rel="noopener noreferrer"
                 class="inline-flex items-center gap-1 text-xs font-semibold text-slate-800 dark:text-slate-200 hover:underline truncate max-w-md">
                <span x-text="activeIdeaPage.idea_url"></span>
                <i data-lucide="arrow-up-right" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
              </a>
            </div>

            <div class="flex items-center gap-1.5 flex-wrap font-mono tabular-nums text-xs shrink-0">
              <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100">
                <span class="text-[10px] font-sans uppercase tracking-wider text-slate-500">Vol</span>
                <strong x-text="formatNullableCount(activeIdeaPage.internal_search_count)"></strong>
              </span>
              <template x-if="activeIdeaPage.weekly_change != null">
                <span class="px-2 py-0.5 rounded-lg text-[11px] font-semibold"
                      :class="Number(activeIdeaPage.weekly_change) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'"
                      x-text="'7d ' + (Number(activeIdeaPage.weekly_change) > 0 ? '+' : '') + activeIdeaPage.weekly_change + '%'"></span>
              </template>
              <template x-if="activeIdeaPage.monthly_change != null">
                <span class="px-2 py-0.5 rounded-lg text-[11px] font-semibold"
                      :class="Number(activeIdeaPage.monthly_change) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'"
                      x-text="'30d ' + (Number(activeIdeaPage.monthly_change) > 0 ? '+' : '') + activeIdeaPage.monthly_change + '%'"></span>
              </template>
              <template x-if="activeIdeaPage.yearly_change != null">
                <span class="px-2 py-0.5 rounded-lg text-[11px] font-semibold"
                      :class="Number(activeIdeaPage.yearly_change) > 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'"
                      x-text="'1y ' + (Number(activeIdeaPage.yearly_change) > 0 ? '+' : '') + activeIdeaPage.yearly_change + '%'"></span>
              </template>
              <template x-if="getIdeaPageTotalPivotsCount() > 0">
                <button type="button"
                        @click="ideaPageCompact = !ideaPageCompact; refreshIcons()"
                        :aria-expanded="(!ideaPageCompact).toString()"
                        class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 font-sans text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer transition-colors">
                  <span x-text="ideaPageCompact ? ('Pivots & Related (' + getIdeaPageTotalPivotsCount() + ')') : 'Hide Pivots'"></span>
                  <i data-lucide="chevron-down" class="w-3 h-3 transition-transform" :class="ideaPageCompact ? '' : 'rotate-180'" aria-hidden="true"></i>
                </button>
              </template>
            </div>
          </div>

          <template x-if="!ideaPageCompact">
            <div class="space-y-2.5">
              <!-- Uncapped ideas_pivots Strip -->
              <template x-if="Array.isArray(activeIdeaPage.ideas_pivots) && activeIdeaPage.ideas_pivots.length > 0">
                <div class="space-y-1.5 pt-2 border-t border-slate-200 dark:border-slate-800">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-[11px] font-semibold text-slate-600 dark:text-slate-400" x-text="'Idea Pivots (' + activeIdeaPage.ideas_pivots.length + ' uncapped)'"></span>
                    <button type="button"
                            @click="addKeywordsToBasket(activeIdeaPage.ideas_pivots.map((p) => p.full_name || p.label || p.name).filter(Boolean))"
                            class="text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:underline cursor-pointer">
                      + Add All Pivots
                    </button>
                  </div>
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <template x-for="(piv, idx) in activeIdeaPage.ideas_pivots" :key="(piv.id || piv.full_name || piv.label || idx)">
                      <div class="inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] transition-colors"
                           :class="isInBasket(piv.full_name || piv.label || piv.name) ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900 font-semibold' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'">
                        <button type="button"
                                @click="toggleBasketKeyword(piv.full_name || piv.label || piv.name)"
                                class="cursor-pointer"
                                x-text="decodeText(piv.full_name || piv.label || piv.name)"></button>
                        <button type="button"
                                @click="inspectIdeaPillTerm(piv.full_name || piv.label || piv.name)"
                                :aria-label="'Inspect pivot term ' + decodeText(piv.full_name || piv.label || piv.name)"
                                class="opacity-70 hover:opacity-100 cursor-pointer">
                          <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                        </button>
                      </div>
                    </template>
                  </div>
                </div>
              </template>

              <!-- Related Interests Strip with Show top 10 / Show all N -->
              <template x-if="Array.isArray(activeIdeaPage.related_interests) && activeIdeaPage.related_interests.length > 0">
                <div class="space-y-1.5 pt-2 border-t border-slate-200 dark:border-slate-800">
                  <div class="flex items-center justify-between gap-2 flex-wrap">
                    <div class="flex items-center gap-2">
                      <span class="text-[11px] font-semibold text-slate-600 dark:text-slate-400" x-text="'Related Interests (' + activeIdeaPage.related_interests.length + ')'"></span>
                      <template x-if="activeIdeaPage.related_interests.length > 10">
                        <button type="button"
                                @click="ideaPageShowAllRelated = !ideaPageShowAllRelated; refreshIcons()"
                                class="text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:underline cursor-pointer"
                                x-text="ideaPageShowAllRelated ? 'Show top 10' : ('Show all ' + activeIdeaPage.related_interests.length)"></button>
                      </template>
                    </div>
                    <button type="button"
                            @click="addKeywordsToBasket(activeIdeaPage.related_interests.map((r) => typeof r === 'string' ? r : (r.name || r.key)).filter(Boolean))"
                            class="text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:underline cursor-pointer">
                      + Add All Related
                    </button>
                  </div>
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <template x-for="(rel, idx) in getVisibleIdeaRelatedInterests()" :key="(typeof rel === 'string' ? rel : (rel.name || rel.key || idx))">
                      <div class="inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] transition-colors"
                           :class="isInBasket(typeof rel === 'string' ? rel : (rel.name || rel.key)) ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900 font-semibold' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'">
                        <button type="button"
                                @click="toggleBasketKeyword(typeof rel === 'string' ? rel : (rel.name || rel.key))"
                                class="cursor-pointer"
                                x-text="decodeText(typeof rel === 'string' ? rel : (rel.name || rel.key))"></button>
                        <button type="button"
                                @click="inspectIdeaPillTerm(typeof rel === 'string' ? rel : (rel.name || rel.key))"
                                :aria-label="'Inspect related interest ' + decodeText(typeof rel === 'string' ? rel : (rel.name || rel.key))"
                                class="opacity-70 hover:opacity-100 cursor-pointer">
                          <i data-lucide="arrow-up-right" class="w-3 h-3" aria-hidden="true"></i>
                        </button>
                      </div>
                    </template>
                  </div>
                </div>
              </template>
            </div>
          </template>
        </div>
      </template>
  `;
}
