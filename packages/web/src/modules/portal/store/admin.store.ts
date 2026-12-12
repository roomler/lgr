import { defineStore } from 'pinia'
import { ref } from 'vue'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { useAppStore } from './app.store'

export const useAdminStore = defineStore('admin', () => {
  const appStore = useAppStore()
  const auditLogs = ref<any[]>([])
  const total = ref(0)
  const page = ref(0)
  const totalPages = ref(0)
  const loading = ref(false)
  /** The last request asked: an answer to an earlier one (a page clicked past, a filter changed) is dropped. */
  let asked = 0

  /**
   * One page of the trail. `query` is the list's query as the server reads it (`page` from 0, `size`, the filters:
   * `views/admin/audit-query.ts#auditListQuery`).
   */
  async function fetchAuditLogs(query: Record<string, string | number>) {
    const orgId = appStore.currentOrg?.id
    if (!orgId) return
    const mine = ++asked
    loading.value = true
    try {
      const { data } = await httpClient.get(`/org/${orgId}/audit-logs`, { params: query })
      if (mine !== asked) return
      auditLogs.value = data.auditLogs || []
      total.value = data.total || 0
      page.value = data.page || 0
      totalPages.value = data.totalPages || 0
    } catch {
      if (mine !== asked) return
      auditLogs.value = []
      total.value = 0
    } finally {
      if (mine === asked) loading.value = false
    }
  }

  return {
    auditLogs,
    total,
    page,
    totalPages,
    loading,
    fetchAuditLogs,
  }
})
