<template>
  <!-- Wide, mirrors ContactFormView's layout. -->
  <v-dialog v-model="open" max-width="1400" scrollable persistent>
    <v-card data-testid="contact-dialog" :data-mode="mode">
      <v-toolbar color="surface" flat density="compact">
        <v-toolbar-title class="text-body-1 font-weight-bold">{{ mode === 'edit' ? $t('invoicing.editContact') : $t('invoicing.createContact') }}</v-toolbar-title>
        <v-spacer />
        <v-btn :aria-label="$t('common.close')" :title="$t('common.close')" icon="mdi-close" variant="text" size="small" @click="open = false" />
      </v-toolbar>
      <v-progress-linear v-if="loadingContact" indeterminate color="primary" />
      <v-card-text class="pa-4">
        <v-form ref="formRef" :disabled="loadingContact">
          <v-defaults-provider :defaults="{
            VTextField: { density: 'compact', variant: 'outlined' },
            VSelect: { density: 'compact', variant: 'outlined' },
            VAutocomplete: { density: 'compact', variant: 'outlined' },
            VTextarea: { density: 'compact', variant: 'outlined' },
          }">
            <h3 class="text-subtitle-2 font-weight-bold mb-2">{{ $t('invoicing.generalInfo') }}</h3>
            <v-row dense>
              <v-col cols="12" md="6">
                <v-text-field v-model="contact.companyName" :label="`${$t('invoicing.companyName')} *`" :rules="[rules.required]" autofocus />
              </v-col>
              <v-col cols="12" md="6">
                <v-select
                  v-model="contact.type"
                  :label="`${$t('common.type')} *`"
                  :items="[
                    { title: $t('invoicing.customer'), value: 'customer' },
                    { title: $t('invoicing.supplier'), value: 'supplier' },
                    { title: $t('invoicing.both'), value: 'both' },
                  ]"
                  :rules="[rules.required]"
                />
              </v-col>
            </v-row>
            <v-row dense>
              <v-col cols="12" md="4">
                <v-text-field v-model="contact.firstName" :label="$t('common.firstName')" />
              </v-col>
              <v-col cols="12" md="4">
                <v-text-field v-model="contact.lastName" :label="$t('common.lastName')" />
              </v-col>
              <v-col cols="12" md="4">
                <v-text-field v-model="contact.email" :label="$t('invoicing.email')" type="email" :rules="[rules.email]" />
              </v-col>
            </v-row>
            <v-row dense>
              <v-col cols="12" md="4">
                <v-text-field v-model="contact.phone" :label="$t('invoicing.phone')" />
              </v-col>
              <v-col cols="12" md="4">
                <v-text-field v-model="contact.mobile" :label="$t('invoicing.mobile')" />
              </v-col>
              <v-col cols="12" md="4">
                <v-text-field v-model="contact.taxId" :label="$t('invoicing.taxId')" />
              </v-col>
            </v-row>
            <v-row dense>
              <v-col cols="12" sm="6" md="3">
                <v-text-field v-model="contact.taxNumber" :label="$t('invoicing.taxNumber')">
                  <template #append-inner>
                    <v-btn icon="mdi-magnify" size="x-small" variant="text" :loading="lookingUp" :title="$t('invoicing.lookupCompany')" @click="doLookup(contact.taxNumber)" />
                  </template>
                </v-text-field>
              </v-col>
              <v-col cols="12" sm="6" md="3">
                <v-text-field v-model="contact.vatNumber" :label="$t('invoicing.vatNumber')">
                  <template #append-inner>
                    <v-btn icon="mdi-magnify" size="x-small" variant="text" :loading="lookingUp" :title="$t('invoicing.lookupCompany')" @click="doLookup(contact.vatNumber)" />
                  </template>
                </v-text-field>
              </v-col>
              <v-col cols="12" sm="6" md="3">
                <CompanyLookupSourceSelect v-model="lookupSource" />
              </v-col>
              <v-col cols="12" sm="6" md="3">
                <v-text-field v-model="contact.website" :label="$t('invoicing.website')" />
              </v-col>
            </v-row>

            <v-divider class="my-4" />

            <AddressBankEditor v-model:addresses="contact.addresses" v-model:bankDetails="contact.bankDetails" />

            <p class="text-caption text-medium-emphasis mt-3 mb-0">{{ $t('common.requiredFieldsNote') }}</p>
          </v-defaults-provider>
        </v-form>
      </v-card-text>
      <v-card-actions class="px-4 py-2">
        <v-spacer />
        <v-btn variant="text" @click="open = false">{{ $t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="saving" :disabled="loadingContact" data-testid="contact-dialog-save" @click="save">{{ $t('common.save') }}</v-btn>
      </v-card-actions>
    </v-card>

    <ContactExistsDialog v-model="onFile" @use="useOnFile" :can-use="mode === 'create'" :edited="mode === 'edit'" :using="usingOnFile" />
  </v-dialog>
</template>

<script setup lang="ts">
/**
 * The party picker's contact dialog: a new contact (`openCreate`), or the chosen one edited where the document is
 * (`openEdit`, owner, 2026-12-13). One dialog for both, the fields of `contactDialogForm`: an edit saves those and no
 * other (`PUT /invoicing/contact/:id`, the body `buildContactPayload(…, 'update')` builds, as the Contacts page saves),
 * so the notes, the МОЛ and the other names the page holds stay as stored.
 *
 * `ContactAutocompleteWithCreate` holds one (`openCreateDialog`, `openEditDialog`); the stock movement, the orders and
 * a reservation's client open one through `ContactEditButton`. The server's own check decides the save
 * (`contacts.create` / `contacts.edit`); the caller shows the way in only to a person who has it (`v-cap`).
 */
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { httpClient } from '../composables/useHttpClient'
import { useSnackbar } from '../composables/useSnackbar'
import { buildContactPayload, contactDialogForm, isValidOptionalEmail } from '../composables/contact-payload'
import AddressBankEditor from './AddressBankEditor.vue'
import ContactExistsDialog from './ContactExistsDialog.vue'
import { contactOnFileOf, type ContactOnFile } from '../composables/contact-on-file'
import CompanyLookupSourceSelect from './CompanyLookupSourceSelect.vue'
import { useCompanyLookupSource } from '../composables/useCompanyLookupSource'

interface Contact { _id: string; companyName?: string; [key: string]: any }

const props = defineProps<{
  /** `/org/<id>` of the tab's org: where the contact is created, read and saved. */
  orgUrl: string
  /** The type a new contact starts as: a supplier on a receipt or a bill, a customer elsewhere. */
  newContactType?: 'customer' | 'supplier' | 'both'
}>()

const emit = defineEmits<{
  /** The route's answer to the create, or the contact on file the person took instead of it. */
  created: [contact: Contact]
  /** The route's answer to the edit: the contact as stored now. */
  updated: [contact: Contact]
}>()

const { t, te } = useI18n()
const { showSuccess, showError } = useSnackbar()

const open = ref(false)
const mode = ref<'create' | 'edit'>('create')
/** The contact an edit saves to. */
const editingId = ref('')
const formRef = ref()
const saving = ref(false)
/** The contact that already holds the number typed (#1502): the save was refused over it. */
const onFile = ref<ContactOnFile | null>(null)
const usingOnFile = ref(false)
const lookingUp = ref(false)
const lookupSource = useCompanyLookupSource()
const loadingContact = ref(false)
const contact = ref(contactDialogForm(null, props.newContactType || 'customer'))

const rules = {
  required: (v: string) => !!v || t('validation.required'),
  email: (v: string) => isValidOptionalEmail(v) || t('validation.invalidEmail'),
}

function openCreate() {
  mode.value = 'create'
  editingId.value = ''
  contact.value = contactDialogForm(null, props.newContactType || 'customer')
  open.value = true
}

/** The contact as stored, read by its id (the picker's row may be the list's short one), into the dialog. */
async function openEdit(id: string) {
  if (!id) return
  mode.value = 'edit'
  editingId.value = id
  contact.value = contactDialogForm(null, props.newContactType || 'customer')
  open.value = true
  loadingContact.value = true
  try {
    const { data } = await httpClient.get(`${props.orgUrl}/invoicing/contact/${encodeURIComponent(id)}`)
    // A second open while this one read: the later one owns the dialog.
    if (editingId.value === id) contact.value = contactDialogForm(data.contact)
  } catch (e: any) {
    showError(e?.response?.data?.message || t('common.operationFailed'))
    open.value = false
  } finally {
    if (editingId.value === id) loadingContact.value = false
  }
}

async function doLookup(value: string) {
  if (!value?.trim()) return
  lookingUp.value = true
  try {
    const { data } = await httpClient.get(`${props.orgUrl}/invoicing/contact/lookup/${encodeURIComponent(value.trim())}`, { params: { source: lookupSource.value } })
    const info = data.company || data
    if (info.taxNumber) contact.value.taxNumber = info.taxNumber
    if (info.vatNumber) contact.value.vatNumber = info.vatNumber
    if (info.companyName) contact.value.companyName = info.companyName
    if (info.address) {
      const billing = contact.value.addresses.find(a => a.type === 'billing') || { type: 'billing', street: '', city: '', postalCode: '', country: '', isDefault: true }
      billing.street = info.address.street || billing.street
      billing.city = info.address.city || billing.city
      billing.postalCode = info.address.postalCode || billing.postalCode
      billing.country = info.address.country || billing.country
      if (!contact.value.addresses.includes(billing)) contact.value.addresses.push(billing)
    }
    showSuccess(info.companyName ? t('invoicing.companyFound') : t('invoicing.vatConfirmed'))
  } catch (e: any) {
    // Why the check could not run, in the person's language. An answer with no reason it knows (an
    // older server) reads as before.
    const reason = e?.response?.data?.reason
    const why = typeof reason === 'string' ? `invoicing.vatLookupUnavailable.${reason}` : ''
    showError(why && te(why) ? t(why) : t('invoicing.companyNotFound'))
  } finally {
    lookingUp.value = false
  }
}

async function save() {
  const { valid } = await formRef.value.validate()
  if (!valid) return
  saving.value = true
  try {
    if (mode.value === 'edit') {
      const { data } = await httpClient.put(`${props.orgUrl}/invoicing/contact/${encodeURIComponent(editingId.value)}`, buildContactPayload(contact.value, 'update'))
      showSuccess(t('common.savedSuccessfully'))
      emit('updated', data.contact)
    } else {
      const { data } = await httpClient.post(`${props.orgUrl}/invoicing/contact`, buildContactPayload(contact.value, 'create'))
      showSuccess(t('invoicing.contactCreated'))
      emit('created', data.contact || data)
    }
    open.value = false
  } catch (e: any) {
    onFile.value = contactOnFileOf(e)
    if (!onFile.value) showError(e?.response?.data?.message || t('common.operationFailed'))
  } finally {
    saving.value = false
  }
}

/** The contact on file goes on the document, as a created one would. */
async function useOnFile() {
  const id = onFile.value?._id
  if (!id) return
  usingOnFile.value = true
  try {
    const { data } = await httpClient.get(`${props.orgUrl}/invoicing/contact/${encodeURIComponent(id)}`)
    onFile.value = null
    open.value = false
    emit('created', data.contact)
  } catch (e: any) {
    showError(e?.response?.data?.message || t('common.operationFailed'))
  } finally {
    usingOnFile.value = false
  }
}

defineExpose({ openCreate, openEdit })
</script>
