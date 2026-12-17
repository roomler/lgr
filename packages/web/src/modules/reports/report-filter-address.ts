import { computed, type Ref } from 'vue'
import type { QueryParamDef } from 'ui-shared/composables/useListQueryState'
import {
  CONTACT_FILTER_KEYS,
  LEGACY_CONTACT_KEYS,
  LEGACY_PRODUCT_KEYS,
  PRODUCT_FILTER_KEYS,
} from 'config/report-filters'

/** The two parameters that are a list's filter, an object (FR-34.20 / .21). */
export type FilterParamType = 'productFilter' | 'contactFilter'

export function isFilterParamType(type: string): type is FilterParamType {
  return type === 'productFilter' || type === 'contactFilter'
}

/**
 * FR-34.20 / .21: the address of a filter parameter, for `useListQueryState`. Each key of the object is a key of the
 * address of its own (`productFilter.tags=din`), a list a comma-joined one; FR-34.43: an old link's `productId` /
 * `categoryId` / `contactId` is read into it, and the address is written in the new form. The runner and the
 * profitability page both bind theirs here, so a link of one reads the same in the other.
 */
export function filterAddressDefs(
  values: Ref<Record<string, any>>,
  key: string,
  type: FilterParamType,
  /** #1341: the keys of the filter a page offers (profitability's few); the others are neither read nor written. */
  only?: readonly string[],
): QueryParamDef[] {
  const all: readonly string[] = type === 'productFilter' ? PRODUCT_FILTER_KEYS : CONTACT_FILTER_KEYS
  const keys = only ? all.filter(k => only.includes(k)) : all
  const lists = type === 'productFilter' ? ['ids'] : ['ids', 'tags']
  const defs: QueryParamDef[] = keys.map(sub => ({
    key: `${key}.${sub}`,
    ref: filterField(values, key, sub),
    codec: lists.includes(sub) ? 'csv' : 'string',
  }))
  const legacy = type === 'productFilter' ? LEGACY_PRODUCT_KEYS : LEGACY_CONTACT_KEYS
  for (const [old, into] of Object.entries(legacy)) {
    if (only && !only.includes(into)) continue
    // #1341: read, then the address is rewritten in the new form at once.
    defs.push({ key: old, ref: legacyField(values, key, into), rewrite: true })
  }
  return defs
}

/** One key of a filter param's object; the param is gone once its object is empty. */
function filterField(values: Ref<Record<string, any>>, key: string, sub: string) {
  return computed({
    get: () => (values.value[key] as Record<string, unknown> | undefined)?.[sub],
    set: (v: any) => {
      const next: Record<string, unknown> = { ...(values.value[key] || {}) }
      const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)
      if (empty) delete next[sub]
      else next[sub] = v
      values.value[key] = Object.keys(next).length ? next : undefined
    },
  })
}

/** FR-34.43: an old link's single id, read into the filter (an id into `ids`); never written back. */
function legacyField(values: Ref<Record<string, any>>, key: string, into: string) {
  return computed({
    get: () => undefined,
    set: (v: any) => {
      if (typeof v !== 'string' || !v) return
      const cur: Record<string, unknown> = { ...(values.value[key] || {}) }
      if (into === 'ids') cur.ids = [...new Set([...((cur.ids as string[] | undefined) ?? []), v])]
      else cur[into] = v
      values.value[key] = cur
    },
  })
}
