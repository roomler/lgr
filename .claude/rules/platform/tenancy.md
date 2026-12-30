---
paths:
  - "packages/api/src/**"
  - "packages/services/src/**"
  - "packages/db/src/**"
  - "packages/dal/**"
  - "packages/dal-mongo/**"
  - "packages/config/src/access/**"
  - "packages/tests/src/integration/**"
  - "packages/tests/src/unit/server-owned*"
  - "packages/tests/src/unit/replication-meta*"
  - "scripts/**"
---

# Rules and traps: Platform: Tenancy, controllers and models

Part of [`platform.md`](../platform.md), the rule of its area: multi-tenancy, the org guard, capabilities of a route, what a 500 says, secrets in answers, references of another org, by-id routes, the controller pattern, a body never choosing a server field, the model pattern and replication classes, soft delete
Every section stands here as it stood in `CLAUDE.md` until #1197, which keeps one line of each rule there and points here.

## Multi-Tenancy

Every data model uses `tenantPlugin`, which adds an indexed, required `orgId` field, the write guards described below and a time limit on reads. It does **not** filter queries (`packages/db/src/plugins/tenant.plugin.ts`). A `Model.find({})` returns every org's rows; passing `{ orgId }` is on the caller.

All API routes are scoped: `/api/org/:orgId/[module]/[resource]`, and **that is where tenancy is enforced**. `isForeignOrg` (`packages/services/src/biz/tenant-guard.ts`) is registered as a `beforeHandle` hook by `AuthService` and by `AppAuthService` (`services/http/app-auth.service.ts`, one copy since FR-24.30, re-exported by each domain's `api/src/<domain>/auth/`), so every authenticated route whose path carries `:orgId` rejects a caller whose JWT names a different org with **403**. It is applied by default — there is nothing for a new controller to opt into, and no exception list (roomler/lgr#41). The property is asserted over the real route table by `packages/tests/src/integration/tenant-isolation.flow.test.ts`.

**A write needs the capability its route names** (S-28, FR-27.2). Every non-GET route under `/api/org/:orgId` resolves to a rule in `packages/config/src/access/routes.ts`: the capabilities it needs (`anyOf`: `sales-docs.create`, `journal.post`, …), `self` (the controller guards itself, e.g. `canAccessReport`; its `floor` is refused first) or `member` (any member, e.g. a note). The two auth plugins (`AuthService`, `AppAuthService`) enforce it in a **transform** hook (`access/evaluate.ts#decideAccess`, on the person's role), so a caller without it gets 403 before the body is validated; the Administrator (`grant.all`) always passes. (FR-27 P3-6: the legacy permission rules of `route-permission.ts` and `permissionRefusal` are gone.) ⚠ A new write route fails `route-permission.flow.test.ts` until it has a rule, and is refused at runtime meanwhile. ⚠ The refusal is THROWN (a transform hook cannot return one), and `spaErrorHandler` passes a thrown status through; anything else it is handed becomes a 500.

**A 500 says only what `api/src/lib/server-error.ts` lets through** (S-12). The server's own words pass (`throw new Error('Insufficient stock for …')`, and every class of ours), and the UI shows them. The machinery's never do: the runtime's (`TypeError`…), Mongoose's and the driver's, the OS's (`ENOENT`…), and any message quoting a server path become `Internal server error (ref <10 hex>)`, and so does an error whose `cause` is one of those (a wrapper that copies its message). A schema rejection and a duplicate key are said as field names. Every 500 carries `ref`, and the log line has the same `ref` with the method, path and whole error: find a user's report by it. ⚠ To tell a person something, throw an `Error` written for them; a driver's or Mongoose's text never reaches them. ⚠ A controller that catches and answers `status(500, { message: e.message })` itself bypasses all of this: rethrow instead.

**No answer carries a secret** (S-14). `no-secrets-in-responses.flow.test.ts` puts a marker in every secret-looking field of every model (a password, a verifier, a token or its hash, an OAuth link's provider tokens) and calls every route as an admin: a route that answers with one fails it. A user leaves the server through `USER_PUBLIC_PROJECTION` / `publicUser` (`services/dao/user.dao.ts`). ⚠ `User.password` is deliberately NOT `select: false`: backups, org moves and FR-20's replication read `User` through Mongoose and must carry the hash. **An anonymous caller gets 401 before validation** (S-15): all four auth plugins refuse in their transform hook, so a route's schema is never described to someone without a credential; a new auth plugin needs the same. **A password a person sets has at least 12 characters** (S-09): a body field named like a password either sets one with `minLength: 12` or is listed in `password-minimum.flow.test.ts` as only proving one.

**So does a read** (S-29). Every GET under an org resolves to a read rule in `config/access/routes.ts` (`READ_PREFIXES`, `EXACT_READS`), the same three kinds, enforced by the same hook.

**A document names records of its own org only** (S-35). `db/plugins/reference-guard.ts`, installed by `tenantPlugin` beside the home guard, reads the reference fields from the schemas (`ref:`) and refuses a write made inside a request whose NEW references name a record of another org: 422 `{ code: 'foreign_reference', path }`. It sees create/save, insertMany, the update queries (`$set` on dotted paths, `$setOnInsert`, `$push`, `$addToSet`, plain fields) and bulkWrite, and a saved document only in the paths the save changes. ⚠ An id that names NO record passes: old documents keep references to deleted records (many on production), and a transaction may name what it created a moment ago. ⚠ It is off outside a request (scripts, migrations and the test-org copy job write as trusted code), and raw driver writes pass, as with the home guard. The views that resolve a stored id (a list's contact names, an invoice's contact) filter by the org too: `foreign-references.flow.test.ts` tests each side alone, and fails on a controller `findMany({ id: { $in } })` that names no org.
- A feature's reads accept its `view`, `browse` and `lookup`, since a role that works on it reads it.
- Reference data that another app reads also accepts that app's capability, and its comment names the app. For example, the invoicing app's cash and payment orders read `accounting/account` and `accounting/bank-account`, and the inventory app's supplier picker reads `invoicing/contact`.
- ⚠ A new GET route fails `read-permission.flow.test.ts` until it has a rule. When an app starts reading another module's route, widen the rule and add the read to the test's `APP_READS`, the test that holds each built-in role to what its apps read.
- The audit trail is `audit-log.view`'s (`auditReadScope`). Anyone else reads the history of ONE record (`entityType` + `entityId`), and only entries of modules they read: that is what the history and notes panels need.
- An org is never serialised with its integration fields' tokens: `orgForClient` / `settingsForClient` on `GET /org/:orgId` and `/auth/me`.

⚠ **The guard checks the URL's `:orgId`, not the id after it.** A route that takes a document id
from its URL loads and writes it with the repository's **`findByIdInOrg` / `updateInOrg` /
`deleteInOrg`** (`{_id, orgId}`), never `findById` / `update` / `delete`, which take no org
(FR-20.7). `updateInOrg` also drops `orgId` from the data, so a document never changes org; a PUT
without a full body schema carries `t.Object({ orgId: t.Optional(t.Never()) }, { additionalProperties: true })`.
`tenant-isolation.flow.test.ts` probes every by-id route with another org's document and fails on
a controller that passes a URL id to an unscoped method. An id from
the query or the body goes the same way: `products`, `contacts` and `warehouses` are never read by `findById`, in a
service either (the same test file).

⚠ **An id in an org address that cannot name a record is 404 before the handler** (#1474). The session plugins'
transform hook asks `services/biz/route-ids.ts#malformedRouteId`, after the access checks and before the body is
validated: every `:id` and `:xxxId` (`orgId` aside) of a route under `/api/org/:orgId` must be 24 hex digits, or
the answer is 404 `{ code: 'no_such_record', message, param }`. Before it, a handler that read the id with
`findOne({ _id: id })` answered `GET /invoices/undefined` with a Mongoose CastError, a 500 logged at error level
(114 routes did, measured over the route table). A new route needs nothing for it. A route whose id-style
parameter holds another kind of key (an app, a report, a SUPTO table, a server's node id) is listed in
`KEYED_PARAMS` with the shape its value takes, and `integration/malformed-route-id.flow.test.ts` fails on an
entry that names no route, on a listed key the guard refuses, and on any other id-style route that does not
answer the 404 to `undefined` and `not-an-id`.
⚠ A keyed parameter of shape `null` lets any key through: its handler refuses a key its catalogue does not have,
before it reads or writes (`apps/:appId` answers 404 `unknown_app`, `app-hub.service.ts#UnknownAppError`; #1477: the
activate route stored an `OrgApp` row for `not-an-id`).

## Controller Pattern

```typescript
// Route prefix: /org/:orgId/[module]/[resource]
export const fooController = new Elysia({ prefix: '/org/:orgId/module/foo' })
  .use(AppAuthService)                      // a domain's controller; one of the portal's uses AuthService
  .get('/', handler, { isSignIn: true })    // List (returns { foos: data, total, page, pageSize })
  .post('/', handler, { isSignIn: true, body: t.Object({...}) })  // Create
  .get('/:id', handler, { isSignIn: true }) // Get one
  .put('/:id', handler, { isSignIn: true, body: t.Object({...}) })  // Update
  .delete('/:id', handler, { isSignIn: true }) // Delete
```

**Store response contract**: List endpoints must return a named key matching the store's expectation (e.g., `{ products: data, total }` not `{ data, total }`). Each Pinia store destructures a specific key.

**A body never chooses a field the server sets** (S-36). A route either declares its body (`t.Object({...})`: Elysia drops what a schema does not declare, a field or a `lines.0.cost` path) or, if it stores the body as the document, passes it through `services/biz/server-owned.ts`: `clientCreate(model, body, initial)` on a create, `clientUpdate(model, body, stored)` on a save. Twelve controllers do the second (bank-account, exchange-rate, fiscal-period, fiscal-year, fixed-asset, reconciliation, cash-order, payment-order, payslip, timesheet, inventory-count, price-list).
- `SERVER_OWNED` lists, per model, what only the server sets: a number it allocates, who did something (`createdBy`, `completedBy`, `approvedBy`), a step with its own route (a count's `completed` is `POST /:id/complete`, a payment order's `executed` is `POST /:id/execute`), a seal, a ledger link. `_id`, `orgId` and the timestamps are the server's on every model.
- A body may RESTATE such a field (what a new document starts with, or what the stored one holds), so a document sent back as it was loaded still saves. Choosing one answers 422 `{ code: 'server_owned_field', path }`. Refused, never dropped: a caller that asked for `status: 'completed'` and got 200 would believe it.
- ⚠ Update syntax in a body (`$set`, `lines.0.varianceCost`) is refused too. `updateInOrg` puts a body in a `$set`, where a dotted key writes inside a field the handler has just computed.
- ⚠ A status the screens change with a plain save stays the body's (a fiscal year's lock, a timesheet's approval, a fixed asset's disposal). The stamp beside it is the server's, and the controller sets it as the status changes (`approvedBy`, `reconciledBy` / `reconciledAt`, a price list's `deactivatedAt`).
- `unit/server-owned.test.ts` holds the table to the schemas, fails on a new stamp field (`…By`, `…At`) that is neither listed nor waived, and fails on a controller that hands a body to the store without being reviewed for it. `integration/server-owned-fields.flow.test.ts` runs every field over the real routes.

## DB Model Pattern

```typescript
const schema = new Schema<IFoo>({ /* fields */ }, { timestamps: true })
schema.plugin(tenantPlugin)  // Adds orgId and its write guards. NOT a query filter: the caller passes { orgId }
schema.index({ orgId: 1, someField: 1 }, { unique: true })
replicate(schema, { class: 'R' })  // FR-20.62: what replicates (R, S, N or G): required
export const Foo = model<IFoo>('Foo', schema)
```

⚠ **Every model decides what replicates** (FR-20.62, `db/replication/declare.ts`): `R` the whole document
from its home, `S` split by field owner (home / global / node, on dotted paths, the most specific
wins), `N` never leaves the node, `G` people's or everyone's. Then `bun run gen:replication-meta` and
commit `db/replication/meta.generated.ts`: `unit/replication-meta.test.ts` fails the build on a model
with no decision, a stale file, or a split field with no single owner.

Models export both the interface (`IFoo`) and the model (`Foo`) from `db/models` barrel.

## Soft-Delete Pattern

- ⚠ **A deleted row keeps its name, code or number, and a create or a rename that meets it is told so** (#1805): a 409 `name_taken_by_deleted`, given once for all
  lists where a request's error ends (`spa-fallback.ts`, `services/biz/taken-name.ts`). A new model with `isActive` and a unique key a person types goes in
  `TAKEN_LISTS` (`taken-names.flow.test.ts` fails until then). Never free the name, rename the deleted row or bring it back on a create: documents name it.
- ⚠ **A route that writes twice and can be refused between writes in one transaction** (#1832): a unique index refuses the LAST write, after the first is
  saved. What is made beside a saved record (its tags) never refuses.
- ⚠ **An error's own message goes into an answer, a job or a result through `duplicate-words.ts#errorWords`** (#1832): a duplicate key's names the org, the
  database and the index. A duplicate outside `TAKEN_LISTS` stays a 500 (`duplicate_record`): who sends again on a 500 must go on doing so.
- `updateInOrg` with `isActive: true` takes `deactivatedAt` away (#1832); the caller that sets that day itself decides.

Nomenclature models use `isActive: boolean` + `deactivatedAt?: Date` instead of hard-delete. DELETE endpoints set `isActive: false` + `deactivatedAt: new Date()`. Applies to: Product, Contact, Warehouse, PriceList, ProductCategory, User, FiscalDevice, Workstation, Equipment, Vehicle, Employee, JobPosition. A product nothing uses is removed for good instead (#1564, `product-delete.service.ts`), and a contact on request (`contact-usage.service.ts`): a reader of `Product` by id takes a missing one.
