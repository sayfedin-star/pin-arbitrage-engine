/**
 * Pin Details UI Stylesheet
 * Bento SaaS Design System tokens and clean utility styles
 * Replaces legacy regex attribute hacks with standard CSS variables
 */

export function getPinDetailsStyles() {
  return `
  <style>

    /* ======================================================== */
    /* DESIGN SYSTEM TOKENS: BENTO SAAS (LIGHT DEFAULT)         */
    /* ======================================================== */
    :root {
      --canvas-bg: #F8FAFC;
      --surface-card: #FFFFFF;
      --surface-secondary: #F1F5F9;
      --surface-hover: #E2E8F0;
      --surface-highlight: #E2E8F0;
      --border-subtle: #E2E8F0;
      --border-divider: #F1F5F9;
      --text-primary: #0F172A;
      --text-secondary: #64748B;
      --text-muted: #94A3B8;
      --accent-rose: #E11D48;
      --signal-emerald: #10B981;
      --signal-amber: #F59E0B;
      --signal-sky: #0EA5E9;
      --card-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.04), 0 1px 2px -1px rgba(0, 0, 0, 0.04);
      color-scheme: light;
    }

    .dark {
      --canvas-bg: #09090B;
      --surface-card: #121215;
      --surface-secondary: #18181B;
      --surface-hover: #27272A;
      --surface-highlight: #27272A;
      --border-subtle: #27272A;
      --border-divider: #1E1E22;
      --text-primary: #FAFAFA;
      --text-secondary: #A1A1AA;
      --text-muted: #71717A;
      --accent-rose: #E11D48;
      --signal-emerald: #10B981;
      --signal-amber: #F59E0B;
      --signal-sky: #0EA5E9;
      --card-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.4);
      color-scheme: dark;
    }

    /* Form Elements & Inputs */
    select, input {
      color: var(--text-primary);
    }

    /* SVG Chart Grid Adaptations */
    svg line.grid-line {
      stroke: var(--border-subtle);
    }
    .dark svg line.grid-line {
      stroke: #27272A;
    }
  </style>
  `;
}
