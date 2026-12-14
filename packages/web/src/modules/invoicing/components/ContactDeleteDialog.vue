<template>
  <v-dialog :model-value="modelValue" max-width="560" @update:model-value="emit('update:modelValue', $event)">
    <v-card data-testid="contact-delete-dialog">
      <v-card-title class="text-wrap">{{ $t('invoicing.contactUsage.title', { name: contact?.name || '' }) }}</v-card-title>
      <v-card-text>
        <v-progress-linear v-if="loading" indeterminate color="primary" />
        <v-alert v-else-if="failed" type="error" variant="tonal" density="compact">{{ failed }}</v-alert>
        <template v-else-if="usage">
          <p v-if="usage.deletable" data-testid="contact-usage-unused">{{ $t('invoicing.contactUsage.unused') }}</p>
          <template v-else>
            <p class="mb-2">{{ $t('invoicing.contactUsage.used', { count: usage.total }) }}</p>
            <v-table density="compact" class="mb-3">
              <tbody>
                <tr v-for="row in usage.rows" :key="`${row.kind}:${row.model || ''}`" :data-testid="`contact-usage-${row.kind}`">
                  <td>{{ kindLabel(row) }}</td>
                  <td class="text-right">
                    <router-link v-if="linkOf(row)" :to="linkOf(row)!" @click="emit('update:modelValue', false)">{{ row.count }}</router-link>
                    <span v-else>{{ row.count }}</span>
                  </td>
                </tr>
              </tbody>
            </v-table>
            <p class="text-medium-emphasis">{{ $t('invoicing.contactUsage.onlyDeactivate') }}</p>
          </template>
          <p v-if="contact?.isActive === false" class="mt-2 text-medium-emphasis">{{ $t('invoicing.contactUsage.alreadyInactive') }}</p>
        </template>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn :disabled="!!busy" @click="emit('update:modelValue', false)">{{ $t('common.cancel') }}</v-btn>
        <v-btn
          v-if="contact?.isActive !== false"
          v-cap="'contacts.delete'"
          color="warning"
          :loading="busy === 'deactivate'"
          :disabled="loading || !!busy"
          data-testid="contact-deactivate"
          @click="act('deactivate')"
        >
          {{ $t('invoicing.contactUsage.deactivate') }}
        </v-btn>
        <v-btn
          v-if="usage?.deletable"
          v-cap="'contacts.delete'"
          color="error"
          variant="flat"
          :loading="busy === 'delete'"
          :disabled="!!busy"
          data-testid="contact-delete-permanently"
          @click="act('delete')"
        >
          {{ $t('invoicing.contactUsage.deletePermanently') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { RouteLocationRaw } from 'vue-router'
import { useAccess } from 'ui-shared/access/useAccess'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { deleteContact, getContactUsage, type ContactUsage } from '../api/contacts'

/**
 * Deleting a contact (owner, 2026-12-08): first what names it, kind by kind, each count opening its list filtered to
 * the contact. A contact nothing names may be deleted for good, or deactivated; one that anything names may only be
 * deactivated, as every delete did until then. The server takes the count again before a delete for good
 * (`contact-usage.service.ts`): this dialog only asks.
 */
const props = defineProps<{
  modelValue: boolean
  contact: { id: string; name: string; isActive?: boolean } | null
}>()
const emit = defineEmits<{
  'update:modelValue': [open: boolean]
  /** It was deleted for good, or deactivated. */
  done: [what: 'deleted' | 'deactivated']
}>()

const { t } = useI18n()
const { showSuccess, showError } = useSnackbar()
const access = useAccess()

const usage = ref<ContactUsage | null>(null)
const loading = ref(false)
const failed = ref('')
const busy = ref<'' | 'delete' | 'deactivate'>('')

type Row = ContactUsage['rows'][number]

/** The list each kind opens, filtered to the contact: its page and the list's own type filter where it has one. */
const LISTS: Partial<Record<Row['kind'], { page: string; query?: Record<string, string> }>> = {
  sales_invoice: { page: '/invoicing/invoices', query: { type: 'invoice' } },
  sales_credit_note: { page: '/invoicing/invoices', query: { type: 'credit_note' } },
  sales_debit_note: { page: '/invoicing/invoices', query: { type: 'debit_note' } },
  bill: { page: '/invoicing/bills', query: { type: 'invoice' } },
  purchase_credit_note: { page: '/invoicing/bills', query: { type: 'credit_note' } },
  purchase_debit_note: { page: '/invoicing/bills', query: { type: 'debit_note' } },
  proforma: { page: '/invoicing/proforma' },
  offer: { page: '/invoicing/offer' },
  // The register's four kinds share one journal, and its kind filter is in the URL (`CashRegisterJournal`).
  cash_sale: { page: '/invoicing/cash-sales', query: { kind: 'sale' } },
  cash_storno: { page: '/invoicing/cash-sales', query: { kind: 'storno' } },
  payment_receipt: { page: '/invoicing/cash-sales', query: { kind: 'payment' } },
  payment_storno: { page: '/invoicing/cash-sales', query: { kind: 'refund' } },
  stock_movement: { page: '/inventory/movements' },
  internal_order: { page: '/invoicing/internal-orders' },
  external_order: { page: '/invoicing/orders' },
  reservation: { page: '/invoicing/reservations' },
  // A payment order and a cash order have no list since the owner took their pages away (#1223): they are
  // counted, with no link.
}

function linkOf(row: Row): RouteLocationRaw | null {
  const list = LISTS[row.kind]
  if (!list || !props.contact || !access.canOpen(list.page)) return null
  return { path: list.page, query: { ...list.query, contact: props.contact.id } }
}

function kindLabel(row: Row): string {
  return t(`invoicing.contactUsage.kinds.${row.kind}`, { model: row.model || '' })
}

/** The latest question: an answer about a contact the dialog no longer shows is dropped. */
let asked = 0

async function load() {
  const ask = ++asked
  usage.value = null
  failed.value = ''
  if (!props.contact) return
  loading.value = true
  try {
    const got = await getContactUsage(props.contact.id)
    if (ask === asked) usage.value = got
  } catch (e: any) {
    if (ask === asked) failed.value = e?.response?.data?.message || t('invoicing.contactUsage.loadFailed')
  } finally {
    if (ask === asked) loading.value = false
  }
}

watch(() => [props.modelValue, props.contact?.id], ([open]) => { if (open) load() }, { immediate: true })

async function act(what: 'delete' | 'deactivate') {
  if (!props.contact) return
  busy.value = what
  try {
    await deleteContact(props.contact.id, { permanent: what === 'delete' })
    showSuccess(t(what === 'delete' ? 'invoicing.contactUsage.deleted' : 'invoicing.contactUsage.deactivated'))
    emit('done', what === 'delete' ? 'deleted' : 'deactivated')
    emit('update:modelValue', false)
  } catch (e: any) {
    // A record may have named it since the dialog asked: the server says what does now.
    if (e?.response?.data?.code === 'contact_in_use' && e.response.data.usage) usage.value = e.response.data.usage
    showError(e?.response?.data?.message || t('common.operationFailed'))
  } finally {
    busy.value = ''
  }
}
</script>
