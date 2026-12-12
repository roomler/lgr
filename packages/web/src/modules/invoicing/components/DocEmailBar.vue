<template>
  <BatchEmailBar
    :selected="selected"
    :kind="kind"
    :org-url="appStore.orgUrl()"
    preview-path="/invoicing/export/email/preview"
    email-path="/invoicing/export/email"
    :may-email="mayEmail"
    :org-name="appStore.currentOrg?.name"
    :locale="appStore.locale"
    :columns="columns"
    :line-columns="lineColumns"
    :item-line-columns="itemLineColumns"
    @update:selected="emit('update:selected', $event)"
  />
</template>

<script setup lang="ts">
import BatchEmailBar from 'ui-shared/components/BatchEmailBar.vue'
import type { DocEmailPreviewRow } from 'config/doc-email'
import { jwtUserId } from 'ui-shared/composables/useStorageIdentity'
import { useAppStore } from '../store/app.store'
import { readPrintSettings } from '../composables/print-settings'
import { lineColumnsContext, mailedLineColumns, previewRowDoc } from '../composables/print-line-columns'
import { orderTreeCodeKeys } from '../composables/order-form/tree-code-choice'
import type { Direction } from '../composables/document-form/types'

/**
 * A document list's ticked rows by e-mail (2026-11-16): the shared bar and dialog, told where invoicing's two routes
 * are. `invoice` is every document of the invoice collection (invoices, notes, proformas, offers, bills), `order` a
 * supplier order, which goes as one sheet per supplier, `internal-order` a customer order, which goes as its one
 * sheet to the client who placed it.
 *
 *     <template #bulk-bar>
 *       <DocEmailBar v-model:selected="ticked" kind="invoice" :may-email="mailsTicked" />
 *     </template>
 */
const props = defineProps<{
  selected: string[]
  kind: 'invoice' | 'order' | 'internal-order'
  /** The list's answer to "does this role mail these documents" (`composables/doc-email-access`). */
  mayEmail: boolean
  /** Its documents' direction (`incoming` on the bills' list): with a row's type, it names the row's form. */
  direction?: Direction
}>()
const emit = defineEmits<{ 'update:selected': [ids: string[]] }>()

const appStore = useAppStore()

/**
 * An invoice goes as its „Печат" prints it: with the person's own line columns (FR-22.20). An order's sheet has none
 * to choose. Read when the batch leaves, so a print made in another tab meanwhile counts.
 */
const columns = () => (props.kind === 'invoice' ? readPrintSettings().columns : undefined)

/**
 * The grid's columns, as each document's „Печат" prints them (owner, 2026-12-10). An invoice's item carries its own
 * type's line grid choice (`mailedLineColumns`: no product column leaves the house); an order's sheet takes the order
 * tree's code columns for the whole request.
 */
const itemLineColumns = (row: DocEmailPreviewRow) => (props.kind === 'invoice'
  ? mailedLineColumns(previewRowDoc(row, props.direction ?? 'outgoing'), lineColumnsContext(appStore.currentOrg))
  : undefined)
const lineColumns = () => (props.kind === 'invoice'
  ? undefined
  : orderTreeCodeKeys(props.kind === 'order' ? 'order' : 'internal_order', jwtUserId(), appStore.currentOrg?.id))
</script>
