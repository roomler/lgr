import { homeRoute, withPageRules, type ModuleManifest } from 'ui-shell/module'
import { canOpenPage, pageById, type PageViewer } from 'ui-shared/nav/page-registry'

/** The app's lists, in the menu's order, by route name and page id. */
const LISTS = [
  { name: 'orders.customer', page: '/orders/customer-orders' },
  { name: 'orders.supplier', page: '/orders/supplier-orders' },
  { name: 'orders.reservations', page: '/orders/reservations' },
  // FR-35: a Seller reads the sales documents but no order (the owner, 2026-12-20: the app for its Deliveries is fine).
  { name: 'orders.deliveries', page: '/orders/deliveries' },
] as const

/**
 * The app's first page: the first list this person opens. Someone in on what inventory reads opens the supplier
 * orders alone (`orders.browse`), and would be refused the customer orders.
 */
export const ordersLanding = (who: PageViewer | null) =>
  ({ name: (LISTS.find(l => canOpenPage(pageById(l.page)!, who)) ?? LISTS[0]).name })

/**
 * FR-35 (#1437): the Orders & Deliveries app. The Orders menu of Invoicing moved here whole (the owner, 2026-12-20):
 * customer orders (ORDI, "internal" until #203), supplier orders (ORDO, "external") and reservations. Their old
 * `/invoicing/...` addresses and route names are named redirects in the invoicing manifest, so a bookmark, a ★ and a
 * `router.push({ name })` still land. The grids keep their old ids (`grid-id`), the key of a person's columns.
 *
 * Paths are relative to the module (`/orders`), never to a router's base.
 */
export const manifest: ModuleManifest = {
  id: 'orders',
  base: '/orders',
  titleKey: 'apps.orders',
  pendingChanges: true,
  menu: withPageRules('/orders', [
    {
      labelKey: 'nav.orders',
      icon: 'mdi-clipboard-list-outline',
      children: [
        { labelKey: 'nav.internalOrders', subtitleKey: 'nav.internalOrdersHint', icon: 'mdi-account-clock-outline', to: '/customer-orders' },
        { labelKey: 'nav.externalOrders', subtitleKey: 'nav.externalOrdersHint', icon: 'mdi-clipboard-list-outline', to: '/supplier-orders' },
        { labelKey: 'nav.reservations', icon: 'mdi-lock-clock', to: '/reservations' },
      ],
    },
    // FR-35: the deliveries of the sales documents, each with its handover protocol (PPP), and their certificates.
    { labelKey: 'nav.deliveries', icon: 'mdi-truck-delivery-outline', to: '/deliveries' },
  ]),
  routes: [
    // Decided after the router's guard, where the grant is learnt (`homeRoute`), never in a redirect before it.
    homeRoute('orders.home', ordersLanding),

    // ── Customer orders (ORDI) ──
    { path: 'customer-orders', name: 'orders.customer', component: () => import('./views/InternalOrdersView.vue') },
    { path: 'customer-orders/new', name: 'orders.customer.new', component: () => import('./views/InternalOrderFormView.vue') },
    { path: 'customer-orders/:id/edit', name: 'orders.customer.edit', component: () => import('./views/InternalOrderFormView.vue') },

    // ── Supplier orders (ORDO) ──
    { path: 'supplier-orders', name: 'orders.supplier', component: () => import('./views/OrdersView.vue') },
    { path: 'supplier-orders/new', name: 'orders.supplier.new', component: () => import('./views/OrderFormView.vue') },
    { path: 'supplier-orders/:id/edit', name: 'orders.supplier.edit', component: () => import('./views/OrderFormView.vue') },

    // ── Reservations (RES) ──
    { path: 'reservations', name: 'orders.reservations', component: () => import('./views/ReservationsView.vue') },
    // FR-22.37: a new reservation is made in a dialog ON the list. This path („+ Нов", ★) opens
    // it there: a redirect, so the grid keeps its own route name — the key of its column
    // preferences and of its remembered filters. `?productId=` comes along to pre-fill it.
    { path: 'reservations/new', name: 'orders.reservations.new', redirect: (to) => ({ name: 'orders.reservations', query: { ...to.query, new: '1' } }) },
    { path: 'reservations/:id', name: 'orders.reservations.detail', component: () => import('./views/ReservationDetailView.vue') },

    // ── Deliveries (FR-35) ──
    { path: 'deliveries', name: 'orders.deliveries', component: () => import('./views/DeliveriesView.vue') },
    // A new delivery is made in a dialog on the list (`?new=1`, optionally `&for=<document id>`), as a reservation is.
    { path: 'deliveries/new', name: 'orders.deliveries.new', redirect: (to) => ({ name: 'orders.deliveries', query: { ...to.query, new: '1' } }) },
    { path: 'deliveries/:id', name: 'orders.deliveries.detail', component: () => import('./views/DeliveryDetailView.vue') },
  ],
}
