export interface PendingChangeEntry {
  id: string
  orgId: string
  userId: string
  appId: string
  entityType: string
  mode: 'create' | 'edit'
  entityId?: string
  routeName?: string
  routeParams?: Record<string, string>
  routePath?: string
  formData: Record<string, any>
  /** #1801: what the form knew of its record when this was kept (a movement: its status, its revision). None before. */
  record?: Record<string, unknown>
  /** What the person knows it by: its party, its first article, its name (#1801). */
  previewFields: { label: string; value: string }[]
  capturedAt: string
  icon?: string
}
