/** The product form's three tabs, by the slug the Products page's address carries (`/products/:id/edit|pricing|settings`). */
export type ProductFormTab = 'edit' | 'pricing' | 'settings'

/**
 * The form's tab bar, the same on the Products page (`ProductTabBar`, which adds the article's other pages) and in the
 * New Product dialog of a document line (owner, 2026-12-14). Its own module: the article's other pages import it with
 * the tab bar, and not the form.
 */
export const PRODUCT_FORM_TABS: ReadonlyArray<{ value: ProductFormTab; labelKey: string; icon: string }> = [
  { value: 'edit', labelKey: 'warehouse.tabEdit', icon: 'mdi-pencil' },
  { value: 'pricing', labelKey: 'warehouse.tabPricing', icon: 'mdi-currency-usd' },
  { value: 'settings', labelKey: 'warehouse.tabSettings', icon: 'mdi-cog-outline' },
]
