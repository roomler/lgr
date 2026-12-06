# LeaveBalance

One person's paid leave for one year (FR-25 §3.10). About one person, so it is read and written with the payroll's people capabilities.

## Entity Interface

```typescript
export interface ILeaveBalance extends Document {
  orgId: Types.ObjectId
  employeeId: Types.ObjectId
  year: number
  entitled: number
  carried: number
  taken: number
  createdAt: Date
  updatedAt: Date
}
```

Model: `packages/db/src/models/leave-balance.model.ts`. Collection: `leavebalances`. Replicated (class `R`).

## Field Reference

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| orgId | ObjectId | Yes | - | Tenant organization |
| employeeId | ObjectId | Yes | - | The `Employee` whose leave this is |
| year | number | Yes | - | Calendar year |
| entitled | number | Yes | 0 | Days of paid leave the year gives |
| carried | number | Yes | 0 | Days brought over from earlier years |
| taken | number | Yes | 0 | Days used |
| createdAt | Date | Yes | now | Record creation timestamp |
| updatedAt | Date | Yes | now | Record last-update timestamp |

## Indexes

- `{ orgId, employeeId, year }` (unique): one row per person and year.
- `{ orgId }` (the tenant plugin's).

## API Endpoints (prefix: `/api/org/:orgId/payroll/leave-balance`)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/` | `payroll-people.view` | The org's leave balances, newest year first. Filters: `employeeId`, `year`. Returns `{ leaveBalances, total }`. |
| PUT | `/` | `payroll-people.edit` | Sets a person's balance for a year (`employeeId`, `year`, and any of `entitled`, `carried`, `taken`); makes the row when there is none. Returns `{ leaveBalance }`. |

The capabilities are the route rules' (`packages/config/src/access/routes.ts`).

Controller: `packages/api/src/payroll/controllers/contract.controller.ts` (`leaveBalanceController`).

## History

The first HR module kept one row per person, year **and leave type** (`leaveTypeId`, `pending`, `remaining`,
`carriedOver`), unique on `{ orgId, employeeId, leaveTypeId, year }`, with `LeaveType` and `LeaveRequest` beside it.
That module was removed on 2026-03-23, and its rows and its key stayed in databases that already had them. FR-25
brought `LeaveBalance` back in the shape above (2026-11-03).

On such a database the declared key could not be built over the old rows (several per person and year), and failed
at every start. Migration `0025-leave-balance-year-key` moves every row that still has a `leaveTypeId` into
`leavebalances_archive`, as it was, with `archivedAt`; then builds the declared key and drops the old one. No row of
the new shape is made from the old ones. No server release ever carried the old shape, so only a database older than
the removal has anything to move.
