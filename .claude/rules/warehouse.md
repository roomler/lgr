---
paths:
  - "packages/api/src/warehouse/**"
  - "packages/web/src/modules/inventory/**"
  - "packages/api/src/invoicing/controllers/*order*"
  - "packages/api/src/invoicing/controllers/*reservation*"
  - "packages/web/src/modules/invoicing/views/**/*Order*"
  - "packages/services/src/biz/*pric*"
  - "packages/services/src/biz/*product*"
  - "packages/services/src/biz/*order*"
  - "packages/services/src/biz/*reservation*"
  - "packages/services/src/biz/*movement*"
  - "packages/services/src/biz/*stock*"
  - "packages/services/src/biz/warehouse.service.ts"
  - "packages/services/src/biz/external-warehouses.ts"
  - "packages/services/src/biz/*supplier*"
  - "packages/config/src/price-*"
---

# Rules and traps: Warehouse, products, pricing and orders

Every ⚠ and every never/always rule of this area's history, copied whole with the bullet it sits in, by section.
Why each one exists, and what was built around it: [`docs/history/warehouse.md`](../../docs/history/warehouse.md).
`unit/claude-md.test.ts` fails when a ⚠ of that history is in neither this file nor `CLAUDE.md`.

## Parts

Each sub-area's rules are in a part of their own, so a session loads the sub-area it works on and not the whole area. A part loads by itself when a session reads or edits a file it names, inside the folder the session started in. **Working anywhere else (another worktree), read the part before you change its sub-area.**

| Part | What is in it | Loads with |
|---|---|---|
| [`warehouse/products.md`](warehouse/products.md) | tag-based pricing, price tiers and „Цена с ТО" labels, the product form's Pricing tab, pinned prices, DecimalField, purchase price from „Цена 2", DIN/ISO fastener catalogue and product tags, product category, the one product search and picker, selection and orders from the Products list, the price tags filter and Update Prices, its run applied once under its Idempotency-Key | `packages/api/src/warehouse/controllers/{product,product-category,pricing,price-list,bulk-pricing}.controller.ts`, `packages/services/src/biz/*pric*`, `packages/services/src/biz/*product*`, … (21 in all) |
| [`warehouse/orders.md`](warehouse/orders.md) | ORDO outgoing and ORDI incoming orders, RES reservations and their holds and budgets, reservations staged in the order form, change and repeat a reservation, product supply, order coverage, the customer order print, cancel/complete cascade, orders as a tree (Free, Short) | `packages/api/src/invoicing/controllers/*order*`, `packages/api/src/invoicing/controllers/*reservation*`, `packages/api/src/invoicing/controllers/product-supply.controller.ts`, … (20 in all) |
| [`warehouse/movements.md`](warehouse/movements.md) | a stock booking as one transaction, external warehouse rules and transfers, the stock movement print, „Цена на изписване" line price, reverting a movement, editing a booked movement, a movement keeping its articles' prices | `packages/api/src/warehouse/controllers/{movement,movement-email,warehouse,opening-stock,stock-level,cost-layer,inventory-count}.controller.ts`, `packages/api/src/warehouse/lib/**`, `packages/services/src/biz/*movement*`, … (23 in all) |
| [`warehouse/suppliers.md`](warehouse/suppliers.md) | supplier facts read from bills and receipts, recorded suppliers (ProductSupplier, preferred), receipts naming their supplier, supplier name matching and contact aliases („Also known as"), the daily contacts import from PlusMinus partners, the receipt-supplier backfill, minimum stock levels | `packages/services/src/biz/*supplier*`, `packages/api/src/warehouse/controllers/product-supplier.controller.ts`, `packages/db/src/models/product-supplier.model.ts`, … (13 in all) |
