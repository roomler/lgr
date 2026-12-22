<template>
  <v-dialog :model-value="!!contact" max-width="520" data-testid="contact-exists-dialog" @update:model-value="(v: boolean) => { if (!v) contact = null }">
    <v-card v-if="contact">
      <v-card-title class="text-wrap">{{ $t('invoicing.contactExists.title') }}</v-card-title>
      <v-card-text>
        <p class="text-body-1 mb-3">{{ $t(edited ? 'invoicing.contactExists.textEdit' : 'invoicing.contactExists.text', { number: contact.number }) }}</p>
        <v-sheet border rounded class="pa-3" data-testid="contact-exists-card">
          <div class="d-flex align-center flex-wrap ga-2">
            <span class="text-subtitle-1 font-weight-bold">{{ contact.name }}</span>
            <v-chip size="x-small" label variant="tonal">{{ $t(`invoicing.${contact.type}`) }}</v-chip>
            <v-chip v-if="contact.isActive === false" size="x-small" label color="error" variant="tonal">{{ $t('common.inactive') }}</v-chip>
          </div>
          <div v-if="eik" class="text-body-2">{{ $t('invoicing.taxNumber') }}: {{ eik }}</div>
          <div v-if="contact.vatNumber" class="text-body-2">{{ $t('invoicing.vatNumber') }}: {{ contact.vatNumber }}</div>
          <div v-if="address" class="text-body-2 text-medium-emphasis">{{ address }}</div>
        </v-sheet>
        <p v-if="contact.isActive === false" class="text-body-2 mt-3 mb-0">{{ $t('invoicing.contactExists.inactive') }}</p>
      </v-card-text>
      <v-card-actions class="flex-wrap">
        <v-btn variant="text" data-testid="contact-exists-close" @click="contact = null">{{ $t('common.close') }}</v-btn>
        <v-spacer />
        <!-- A new tab: the document, or the contact being typed, stays as it is. -->
        <v-btn variant="text" :href="`/invoicing/contacts/${contact._id}/edit`" target="_blank" append-icon="mdi-open-in-new" data-testid="contact-exists-open">
          {{ $t('invoicing.contactExists.open') }}
        </v-btn>
        <v-btn v-if="canUse && contact.isActive !== false" color="primary" variant="flat" :loading="using" data-testid="contact-exists-use" @click="emit('use')">
          {{ $t('invoicing.contactExists.use') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
/**
 * A new contact, or an edit that changed a number, was refused: the company is on file (#1502; owner, 2026-12-22). Says exactly which contact holds the ЕИК
 * or VAT number, and opens it; from a document (`canUse`) it can be taken at once. A deactivated contact cannot go on a
 * document, so it is only opened, to be made active again.
 */
import { computed } from 'vue'
import type { ContactOnFile } from '../composables/contact-on-file'

const contact = defineModel<ContactOnFile | null>({ required: true })
defineProps<{ canUse?: boolean; using?: boolean; /** The refused save was an edit (#1508). */ edited?: boolean }>()
const emit = defineEmits<{ use: [] }>()

const eik = computed(() => contact.value?.taxNumber || contact.value?.taxId || '')
const address = computed(() => {
  const list = contact.value?.addresses ?? []
  const a = list.find(x => x.isDefault) ?? list[0]
  return a ? [a.street, [a.postalCode, a.city].filter(Boolean).join(' ')].filter(Boolean).join(', ') : ''
})
</script>
