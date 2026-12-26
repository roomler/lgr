<template>
  <!-- Shown for a chosen contact, to a person who may edit contacts; the server's own check decides the save. -->
  <v-btn
    v-if="contactId"
    v-cap="'contacts.edit'"
    v-bind="$attrs"
    icon="mdi-account-edit"
    :size="size || 'small'"
    variant="text"
    color="primary"
    tabindex="-1"
    :title="$t('invoicing.editContact')"
    :aria-label="$t('invoicing.editContact')"
    data-testid="edit-contact-btn"
    @click="openEdit"
  />
  <ContactDialog ref="dialogRef" :org-url="orgUrl" @updated="(c) => emit('updated', c)" />
</template>

<script setup lang="ts">
/**
 * „Edit contact" beside a party field: the contact the field holds, edited in the party picker's dialog
 * (`ContactDialog`), without leaving the document (owner, 2026-12-13). The stock movement's partner, the orders'
 * supplier and customer, a reservation's client. The document forms open the same dialog through their picker's
 * `openEditDialog`, right of „Create New Contact". The field keeps the contact; `updated` hands the form the contact as
 * stored now, for the names it shows. Offered on a booked or issued document too: it edits the contact, not the
 * document.
 */
import { ref } from 'vue'
import ContactDialog from './ContactDialog.vue'

// Two roots (the button and its dialog): a class given to the component goes to the button.
defineOptions({ inheritAttrs: false })

const props = defineProps<{
  /** The contact the field holds: no button without one. */
  contactId: string | null | undefined
  /** `/org/<id>` of the tab's org. */
  orgUrl: string
  size?: 'x-small' | 'small' | 'default'
}>()

const emit = defineEmits<{ updated: [contact: { _id: string; companyName?: string; [key: string]: any }] }>()

const dialogRef = ref<InstanceType<typeof ContactDialog> | null>(null)

function openEdit() {
  if (props.contactId) void dialogRef.value?.openEdit(props.contactId)
}
</script>
