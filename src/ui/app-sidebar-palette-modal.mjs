/**
 * src/ui/app-sidebar-palette-modal.mjs
 *
 * Calm Slate Monochrome Global Command Palette Modal (`⌘K`) fragment
 * extracted from `src/ui/app-sidebar.mjs` to stay well below the LOC ceiling.
 */

export function renderCommandPaletteModalHtml() {
  return `
  <!-- Global Command Palette Modal -->
  <div
    x-data="paeCommandPalette()"
    @pae:open-command-palette.window="openCmd()"
    @keydown.window.cmd.k.prevent="openCmd()"
    @keydown.window.ctrl.k.prevent="openCmd()"
    x-show="isCommandOpen"
    x-cloak
    class="fixed inset-0 z-[60] overflow-y-auto p-4 sm:p-6 md:p-16 bg-slate-950/60 backdrop-blur-xs flex items-start justify-center"
    @click="closeCmd()"
    @keydown.escape.window="if (isCommandOpen) closeCmd()">

    <div
      class="w-full max-w-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden"
      role="dialog"
      aria-modal="true"
      aria-label="Global Command Palette and Multi-Entity Live Search"
      @click.stop>

      <!-- Input Header -->
      <div class="p-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center gap-3 bg-slate-50/80 dark:bg-slate-950/60">
        <span x-show="!cmdLoading" class="inline-flex items-center justify-center shrink-0">
          <i data-lucide="search" class="w-4 h-4 text-slate-500 dark:text-slate-400" aria-hidden="true"></i>
        </span>
        <span x-show="cmdLoading" class="inline-flex items-center justify-center shrink-0">
          <i data-lucide="loader-2" class="w-4 h-4 text-slate-700 dark:text-slate-300 animate-spin" aria-hidden="true"></i>
        </span>
        <input
          id="pae-global-cmd-input"
          type="text"
          autocomplete="off"
          spellcheck="false"
          x-model="cmdQuery"
          @input="onCmdInput()"
          @keydown.arrow-down.prevent="moveCmdSelection(1)"
          @keydown.arrow-up.prevent="moveCmdSelection(-1)"
          @keydown.enter.prevent="handleCmdSubmit()"
          aria-label="Search keywords, pins, creators, campaigns, domains, or Pin ID"
          placeholder="Search keywords, pins, @creators, campaigns, domains, or paste Pin ID..."
          class="flex-1 bg-transparent border-0 text-sm font-medium text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none"
        />
        <div class="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            x-show="cmdQuery.length > 0"
            @click="clearCmdQuery()"
            class="px-1.5 py-0.5 text-[10px] font-mono rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer"
            aria-label="Clear search query">Clear</button>
          <kbd class="px-1.5 py-0.5 text-[10px] font-mono rounded bg-white dark:bg-slate-900 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700 shadow-2xs">ESC</kbd>
        </div>
      </div>

      <!-- Results & Quick Jump Viewport -->
      <div class="max-h-[26rem] overflow-y-auto p-2 space-y-1.5" role="listbox" aria-label="Search results">

        <!-- 1-char hint -->
        <template x-if="cmdTrimmed.length === 1 && !/^[0-9]+$/.test(cmdTrimmed)">
          <div class="px-3 py-2 text-[11px] text-slate-500 dark:text-slate-400 flex items-center justify-between bg-slate-50 dark:bg-slate-950/60 rounded-xl border border-slate-200 dark:border-slate-800">
            <span>Type at least <strong class="text-slate-800 dark:text-slate-200 font-mono">2</strong> characters to search keywords, pins, creators, campaigns &amp; domains</span>
            <span class="font-mono text-[10px] text-slate-400">min 2 chars</span>
          </div>
        </template>

        <!-- Error / Degraded Notice -->
        <template x-if="cmdError">
          <div role="alert" class="px-3 py-2 text-[11px] text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800/80 rounded-xl border border-slate-300 dark:border-slate-700 border-l-4 border-l-slate-900 dark:border-l-slate-100" x-text="cmdError"></div>
        </template>

        <!-- Active Query Results (grouped) -->
        <template x-if="cmdTrimmed.length > 0">
          <div class="space-y-2">
            <template x-for="group in groupedCmdSections" :key="group.key">
              <div class="space-y-0.5">
                <div class="px-2.5 pt-1 pb-0.5 flex items-center justify-between">
                  <span class="text-[10px] font-mono uppercase tracking-wider font-bold text-slate-500 dark:text-slate-400" x-text="group.title"></span>
                  <span x-show="group.badge" class="text-[10px] font-mono tabular-nums text-slate-400 dark:text-slate-500" x-text="group.badge"></span>
                </div>

                <template x-for="item in group.items" :key="item.uid">
                  <a
                    :href="cmdSafeUrl(item.url)"
                    :data-cmd-idx="item.idx"
                    role="option"
                    :aria-selected="cmdActiveIndex === item.idx ? 'true' : 'false'"
                    @mouseenter="cmdActiveIndex = item.idx"
                    @click.prevent="navigateToCmdUrl(item.url)"
                    class="flex items-center justify-between gap-3 px-2.5 py-2 rounded-xl text-xs transition border"
                    :class="cmdActiveIndex === item.idx ? 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100' : 'border-transparent hover:bg-slate-50 dark:hover:bg-slate-800/60 text-slate-700 dark:text-slate-200'">

                    <div class="flex items-center gap-2.5 min-w-0 flex-1">
                      <template x-if="item.kind === 'creator' && safeAvatarUrl(item.avatarUrl)">
                        <img :src="safeAvatarUrl(item.avatarUrl)" alt="" class="w-6 h-6 rounded-full object-cover border border-slate-200 dark:border-slate-700 shrink-0" referrerpolicy="no-referrer" />
                      </template>
                      <template x-if="item.kind === 'folder'">
                        <span class="w-6 h-6 rounded-lg flex items-center justify-center bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 shrink-0 text-[11px] font-bold">
                          <i data-lucide="folder" class="w-3.5 h-3.5" aria-hidden="true"></i>
                        </span>
                      </template>
                      <template x-if="item.kind !== 'folder' && !(item.kind === 'creator' && safeAvatarUrl(item.avatarUrl))">
                        <span class="w-6 h-6 rounded-lg flex items-center justify-center text-[10px] font-mono font-bold shrink-0 border" :class="item.iconClass" x-text="item.iconGlyph"></span>
                      </template>

                      <div class="min-w-0 flex-1">
                        <div class="flex items-center gap-1.5 min-w-0">
                          <span x-show="item.kind === 'keyword'" class="w-1.5 h-1.5 rounded-full shrink-0" :class="item.isActive ? 'bg-slate-900 dark:bg-slate-100' : 'bg-slate-400 dark:bg-slate-600'"></span>
                          <span class="font-semibold truncate" x-text="item.title"></span>
                        </div>
                        <div x-show="item.subtitle" class="text-[10px] text-slate-500 dark:text-slate-400 truncate font-mono" x-text="item.subtitle"></div>
                      </div>
                    </div>

                    <div class="flex items-center gap-2 shrink-0">
                      <span x-show="item.metric" class="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700" x-text="item.metric"></span>
                      <span x-show="cmdActiveIndex === item.idx" class="text-[10px] font-mono text-slate-700 dark:text-slate-300 font-bold" aria-hidden="true">&#8629;</span>
                    </div>
                  </a>
                </template>
              </div>
            </template>

            <template x-if="!cmdLoading && cmdTrimmed.length >= 2 && cmdHasQueried && cmdTotalMatches === 0">
              <div class="px-3 py-2 text-[11px] text-slate-500 dark:text-slate-400 text-center">
                No exact database matches for "<span class="font-mono font-semibold text-slate-700 dark:text-slate-200" x-text="cmdTrimmed"></span>". Use a studio filter option above.
              </div>
            </template>
          </div>
        </template>

        <!-- Static Quick Jump Links (when input is empty) -->
        <template x-if="cmdTrimmed.length === 0">
          <div class="space-y-1">
            <template x-for="group in staticCmdSections" :key="group.key">
              <div class="space-y-0.5">
                <div class="px-2.5 pt-2 pb-1 text-[10px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400 font-bold" x-text="group.title"></div>
                <template x-for="item in group.items" :key="item.uid">
                  <a
                    :href="cmdSafeUrl(item.url)"
                    :data-cmd-idx="item.idx"
                    role="option"
                    :aria-selected="cmdActiveIndex === item.idx ? 'true' : 'false'"
                    @mouseenter="cmdActiveIndex = item.idx"
                    @click.prevent="navigateToCmdUrl(item.url)"
                    class="flex items-center justify-between p-2 rounded-xl text-xs transition border"
                    :class="cmdActiveIndex === item.idx ? 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100' : 'border-transparent hover:bg-slate-50 dark:hover:bg-slate-800/60 text-slate-700 dark:text-slate-200'">
                    <div class="flex items-center gap-2.5">
                      <span class="w-5 h-5 rounded-md flex items-center justify-center text-[10px] font-mono font-bold border" :class="item.iconClass" x-text="item.iconGlyph"></span>
                      <span class="font-medium" x-text="item.title"></span>
                    </div>
                    <span class="text-[10px] font-mono text-slate-500 dark:text-slate-400" x-text="item.metric"></span>
                  </a>
                </template>
              </div>
            </template>
          </div>
        </template>
      </div>

      <!-- Footer Quick Keys -->
      <div class="p-2.5 px-4 bg-slate-50 dark:bg-slate-950 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 font-mono">
        <div class="flex items-center gap-3">
          <span><kbd class="px-1 py-0.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">Up</kbd> <kbd class="px-1 py-0.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">Down</kbd> navigate</span>
          <span><kbd class="px-1 py-0.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">Enter</kbd> select</span>
          <span><kbd class="px-1 py-0.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">Esc</kbd> close</span>
        </div>
        <span class="text-slate-700 dark:text-slate-300 font-semibold">PAE</span>
      </div>
    </div>
  </div>`;
}
