<template>
  <div>
    <v-autocomplete
      ref="fieldRef"
      :model-value="modelValue"
      @update:model-value="$emit('update:modelValue', $event)"
      @update:search="onSearch"
      :label="label"
      :items="allItems"
      :item-title="contactTitle"
      item-value="_id"
      :item-props="itemProps"
      :rules="required ? [rules.required] : []"
      clearable
      no-filter
      :loading="loading"
      :disabled="disabled"
    >
      <!-- A party that was deactivated after the document named it: it stays, and says what it is. -->
      <template v-if="chosenInactive" #append-inner>
        <v-chip size="x-small" color="error" variant="tonal" label data-testid="contact-inactive-chip">{{ $t('common.inactive') }}</v-chip>
      </template>
      <template #append-item>
        <!-- Only for a session that may create one: the save would be refused otherwise. -->
        <div v-cap="'contacts.create'">
          <v-divider />
          <v-list-item prepend-icon="mdi-plus" :title="$t('invoicing.createContact')" data-testid="create-contact-option" @click="openCreateDialog" />
        </div>
      </template>
    </v-autocomplete>

    <!-- The contact dialog: a new contact, or the chosen one edited (owner, 2026-12-13). -->
    <ContactDialog ref="dialogRef" :org-url="orgUrl" :new-contact-type="newContactType" @created="onCreated" @updated="onUpdated" />
  </div>
</template>

<script setup lang="ts">
/**
 * A party picker that can also create the party: every document form's customer or supplier (an
 * offer's, a proforma's and a bill's too), the cash sale's customer and the goods receipt's
 * „Доставчик". Creating needs `contacts.create`: without it the entry at the foot of the list is
 * hidden (`v-cap`), and the picker only picks. The chosen contact is edited in the same dialog
 * (`openEditDialog`, `ContactDialog`), from a button the form shows to a person with `contacts.edit`.
 *
 * Promoted from the invoicing module (FR-22.6) so the receipt form in inventory could use it. It only
 * SHOWS `contacts`: the caller owns the list and answers `update:search` with a server query —
 * `useContactSearch` does that for a form that has no list of its own, `useDocumentForm` does it
 * for the invoice forms.
 *
 * A deactivated contact (deleted on the Contacts page) is listed, marked „Inactive", and cannot be
 * chosen, unless the field holds it already or it is among `keepIds`, the stored document's party
 * (`composables/inactive-contact.ts`).
 */
import { ref, computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { contactTitle } from '../composables/useContactSearch'
import { inactiveContactItemProps, isInactiveContact } from '../composables/inactive-contact'
import ContactDialog from './ContactDialog.vue'

interface Contact { _id: string; companyName?: string; [key: string]: any }

const props = defineProps<{
  modelValue: string | null | undefined
  contacts: Contact[]
  label: string
  /** `/org/<id>` of the tab's org: where a new contact is created and looked up. */
  orgUrl: string
  required?: boolean
  loading?: boolean
  disabled?: boolean
  /** The type a contact created here starts as: a supplier on a receipt, a customer elsewhere. */
  newContactType?: 'customer' | 'supplier' | 'both'
  /**
   * Contacts that stay choosable although deactivated: the party the stored document was made out to, which an
   * edit may keep. The field's own value always is.
   */
  keepIds?: ReadonlyArray<string | null | undefined>
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
  'update:search': [value: string]
  'contact-created': [contact: Contact]
  /** The chosen contact, edited in the dialog: the route's answer. The field keeps it; the caller's list takes it. */
  'contact-updated': [contact: Contact]
}>()

const { t } = useI18n()

/**
 * Vuetify writes the chosen contact's name back into the search box. That is not a query: passed
 * on, it would narrow the list to the one contact already chosen.
 */
function onSearch(text: string) {
  const chosen = props.contacts.find(c => c._id === props.modelValue)
  if (chosen && text === contactTitle(chosen)) return
  emit('update:search', text)
}

const dialogRef = ref<InstanceType<typeof ContactDialog> | null>(null)

const allItems = computed(() => props.contacts)
const itemProps = computed(() => inactiveContactItemProps(
  () => t('common.inactive'),
  () => [props.modelValue, ...(props.keepIds ?? [])],
))
/** The chosen contact is a deactivated one: an older document's party. */
const chosenInactive = computed(() => isInactiveContact(props.contacts.find(c => c._id === props.modelValue)))
const rules = {
  required: (v: string) => !!v || t('validation.required'),
}

function openCreateDialog() {
  dialogRef.value?.openCreate()
}

/**
 * The chosen contact, edited where the document is (owner, 2026-12-13): the same dialog, read from the contact as
 * stored. A form shows its way in beside its create button, to a person with `contacts.edit`.
 */
function openEditDialog() {
  if (props.modelValue) void dialogRef.value?.openEdit(props.modelValue)
}

function onCreated(created: Contact) {
  emit('contact-created', created)
  emit('update:modelValue', created._id || created.id)
}

function onUpdated(updated: Contact) {
  emit('contact-updated', updated)
}

const fieldRef = ref<{ validate: () => Promise<string[]>; focus: () => void } | null>(null)

/**
 * #1263: a document is issued only with its party. Its form asks this when an issue finds none: the field says it is
 * required (its own `required` rule, which a draft's save never asks) and takes the focus.
 */
async function markRequired() {
  await fieldRef.value?.validate()
  fieldRef.value?.focus()
}

// The document banner has its own "new contact" and "edit contact" buttons: the create entry at the
// foot of the dropdown is only found by scrolling past every listed contact.
defineExpose({ openCreateDialog, openEditDialog, markRequired })
</script>
