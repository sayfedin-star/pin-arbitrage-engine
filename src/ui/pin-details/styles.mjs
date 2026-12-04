/**
 * Pin Details UI Stylesheet (`src/ui/pin-details/styles.mjs`)
 * Pure Calm Slate Monochrome CSS tokens (Light + Dark).
 */

export function getPinDetailsStyles() {
  return `
  <style>
    :root {
      --canvas-bg: #F8FAFC;
      --surface-card: #FFFFFF;
      --surface-secondary: #F1F5F9;
      --surface-hover: #E2E8F0;
      --surface-highlight: #E2E8F0;
      --border-subtle: #E2E8F0;
      --border-divider: #F1F5F9;
      --text-primary: #0F172A;
      --text-secondary: #475569;
      --text-muted: #94A3B8;
      --signal-emerald: #047857;
      --card-shadow: 0 1px 2px 0 rgba(15, 23, 42, 0.04);
      color-scheme: light;
    }

    .dark {
      --canvas-bg: #020617;
      --surface-card: #0F172A;
      --surface-secondary: #1E293B;
      --surface-hover: #334155;
      --surface-highlight: #334155;
      --border-subtle: #1E293B;
      --border-divider: #1E293B;
      --text-primary: #F8FAFC;
      --text-secondary: #94A3B8;
      --text-muted: #64748B;
      --signal-emerald: #34D399;
      --card-shadow: 0 1px 2px 0 rgba(2, 6, 23, 0.45);
      color-scheme: dark;
    }

    select, input {
      color: var(--text-primary);
    }

    svg line.grid-line {
      stroke: var(--border-subtle);
    }
  </style>
  `;
}
