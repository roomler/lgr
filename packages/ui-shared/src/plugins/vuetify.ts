import 'vuetify/styles'
// FR-30.21: the icons the app uses, and no other (`scripts/build-icon-subset.ts`). The whole font was 395 KB of the
// sign-in page's first load; `@mdi/font/css/materialdesignicons.css` back in place of this line is the rollback.
import '../styles/icons/mdi-subset.css'
// Loaded here rather than per app: every UI goes through createVuetifyPlugin, so this is the
// one choke point that reaches all of them (desktop-ui included). See the file for why.
import '../styles/tooltip.css'
// The same choke point: a row of line controls lines up on every screen that has one.
import '../styles/line-grid.css'
// And again: a list fits 1366 px by one class, whether `ListScaffold` places its table or the view does.
import '../styles/list-fit.css'
// And for a hovered row of every grid: orange, with contrast, on both themes (#1265).
import '../styles/row-hover.css'
import { createVuetify } from 'vuetify'
import { createVueI18nAdapter } from 'vuetify/locale/adapters/vue-i18n'
import { useI18n } from 'vue-i18n'
import type { I18n } from 'vue-i18n'
import { i18n as defaultI18n } from './i18n'

/**
 * Factory function to create a Vuetify instance.
 * Takes an i18n instance as parameter (instead of importing it directly)
 * to support per-app i18n configurations.
 */
export function createVuetifyPlugin(i18nInstance?: I18n) {
  const i18n = i18nInstance || defaultI18n

  return createVuetify({
    locale: {
      adapter: createVueI18nAdapter({ i18n, useI18n }),
    },
    theme: {
      defaultTheme: localStorage.getItem('lgr_theme') || 'light',
      themes: {
        light: {
          dark: false,
          colors: {
            primary: '#7364DB',
            secondary: '#58bad7',
            accent: '#68B3C8',
            surface: '#ffffff',
            background: '#f5f5f9',
            // ⚠ `surface-variant` is the PAGE BACKGROUND here (AppShell.vue), not Vuetify's
            // stock dark #424242. Its ink must be overridden with it — Vuetify's default
            // `on-surface-variant` is #EEEEEE, which is invisible on this.
            'surface-variant': '#f5f5f9',
            'on-surface-variant': '#1a1a2e',
            'on-surface': '#1a1a2e',
            'on-background': '#1a1a2e',
            success: '#56c760',
            warning: '#f0a901',
            error: '#f34f4f',
            info: '#58bad7',
            // A stock badge's ink (owner, 2026-12-10: "darker text, dark green / dark red"). On a badge's own 12 %
            // tint, `success` reads at 2.0:1 and `error` at 3.0:1; these read at about 6.5:1 and 6.6:1.
            'stock-in': '#1b5e20',
            'stock-out': '#9b1c1c',
            // A hovered grid row (#1265, `styles/row-hover.css`): at 22 % over white the row reads about 13:1 with
            // its ink, and stands apart from its neighbours; the strip at its start is the colour itself.
            'row-hover': '#ef6c00',
          },
          variables: {
            'high-emphasis-opacity': 1.0,
            'medium-emphasis-opacity': 0.76,
            'border-color': '0, 0, 0',
            'border-opacity': 0.08,
            'row-hover-opacity': 0.22,
          },
        },
        dark: {
          dark: true,
          colors: {
            primary: '#9b8ce8',
            secondary: '#68B3C8',
            accent: '#68B3C8',
            surface: '#1e1e2d',
            background: '#151521',
            // Same pairing rule as the light theme above.
            'surface-variant': '#151521',
            'on-surface-variant': '#e0e0e0',
            'on-surface': '#e0e0e0',
            'on-background': '#e0e0e0',
            success: '#56c760',
            warning: '#f0a901',
            error: '#f34f4f',
            info: '#58bad7',
            // On a dark surface the contrast runs the other way: a LIGHT green and red (about 6.5:1 and 6.1:1).
            'stock-in': '#81c784',
            'stock-out': '#ef9a9a',
            // A lighter orange, stronger: at 28 % on the dark surface the row reads about 7:1 with its light ink.
            'row-hover': '#ffa726',
          },
          variables: {
            'high-emphasis-opacity': 1.0,
            'medium-emphasis-opacity': 0.70,
            'border-color': '255, 255, 255',
            'border-opacity': 0.06,
            'row-hover-opacity': 0.28,
          },
        },
      },
    },
    defaults: {
      VCard: { elevation: 0, rounded: 'lg', border: true },
      VBtn: { variant: 'flat' },
      VTextField: { variant: 'outlined', density: 'comfortable' },
      VSelect: { variant: 'outlined', density: 'comfortable' },
      VDataTable: { density: 'compact', hover: true },
      VDataTableServer: { density: 'compact', hover: true },
    },
  })
}

// Default singleton for backward compatibility
export const vuetify = createVuetifyPlugin()
