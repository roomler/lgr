<template>
  <v-container fluid>
    <div class="d-flex align-center mb-4 flex-wrap ga-2">
      <v-btn icon="mdi-arrow-left" variant="text" :to="backRoute" :aria-label="$t('cashRegister.detail.back')" />
      <h1 class="text-h5" data-testid="journal-document-title">{{ doc ? doc.row.number || $t('cashRegister.receipt.noNumber') : '' }}</h1>
      <template v-if="doc">
        <v-chip size="small" label :color="kindColor(doc.row.kind)">{{ $t(`cashRegister.kind.${doc.row.kind}`) }}</v-chip>
        <v-chip size="small" label :color="statusColor(doc.row.status)" data-testid="journal-document-status">{{ $t(`cashRegister.status.${doc.row.status}`) }}</v-chip>
        <v-chip size="small" variant="tonal">{{ $t(`cashRegister.origin.${doc.row.origin}`) }}</v-chip>
      </template>
      <v-spacer />
      <!-- What the app around it offers on the document (the invoicing app: Печат). -->
      <slot v-if="doc" name="actions" :row="doc.row" />
      <v-btn v-if="doc && documentLink" variant="outlined" prepend-icon="mdi-file-document-outline" :to="documentLink">
        {{ $t('cashRegister.detail.openDocument') }}
      </v-btn>
      <!-- #145: STORNO from the document itself, as in the journal. -->
      <v-btn
        v-if="doc && canStorno"
        color="error"
        variant="tonal"
        prepend-icon="mdi-undo-variant"
        data-testid="storno-button"
        @click="stornoOpen = true"
      >
        {{ $t('pos.storno.button') }}
      </v-btn>
    </div>

    <v-progress-linear v-if="loading" indeterminate class="mb-4" />
    <v-alert v-if="notFound" type="warning" variant="tonal">{{ $t('cashRegister.detail.notFound') }}</v-alert>

    <template v-if="doc">
      <!-- #1608: it printed, and LGR has that on record, but its money was left out: one press books it, and nobody looks at the device. -->
      <v-alert v-if="unbooked" type="warning" variant="tonal" class="mb-4" data-testid="receipt-unbooked">
        {{ $t(doc.row.kind === 'payment' ? 'cashRegister.receipt.paymentUnbooked' : 'cashRegister.receipt.stornoUnbooked') }}
        <div v-if="canSettle" class="mt-2">
          <v-btn size="small" variant="outlined" class="by-hand" :loading="settlingNow" data-testid="receipt-book-printed" @click="settle">{{ $t('cashRegister.receipt.bookPrinted') }}</v-btn>
        </div>
        <div v-else class="mt-2 text-caption">{{ $t('cashRegister.receipt.settleWho') }}</div>
      </v-alert>
      <!-- FR-23: nothing could prove whether this receipt or storno printed. Someone looks at the device and says. -->
      <v-alert v-else-if="doc.row.fiscal.inDoubt" type="warning" variant="tonal" class="mb-4" data-testid="receipt-in-doubt">
        {{ $t(`cashRegister.receipt.${settleWords.inDoubt}`) }}
        <div v-if="canSettle" class="mt-2 d-flex flex-wrap ga-2">
          <v-btn size="small" variant="outlined" data-testid="receipt-settle-printed" @click="settling = 'printed'">{{ $t('cashRegister.receipt.settlePrinted') }}</v-btn>
          <v-btn size="small" variant="outlined" data-testid="receipt-settle-not-printed" @click="settling = 'notPrinted'">{{ $t('cashRegister.receipt.settleNotPrinted') }}</v-btn>
        </div>
        <div v-else class="mt-2 text-caption">{{ $t('cashRegister.receipt.settleWho') }}</div>
      </v-alert>

      <!-- #1553: nothing was ever sent of it, so nobody looks at the device: it has no receipt, and can have one while its session is open. -->
      <v-alert v-if="doc.row.fiscal.notSent" type="warning" variant="tonal" class="mb-4" data-testid="receipt-not-sent">
        {{ $t(doc.row.fiscal.printableBy ? 'cashRegister.receipt.notSent' : 'cashRegister.receipt.notSentClosed') }}
        <SaleNumberDevice :device="doc.row.fiscal.numberOf" :printable="!!doc.row.fiscal.printableBy" />
        <div v-if="canPrintLater || canSayByHand" class="mt-2 d-flex flex-wrap ga-2">
          <v-btn v-if="canPrintLater" size="small" variant="outlined" prepend-icon="mdi-printer" :loading="printingLater" data-testid="receipt-print-later" @click="printLater">{{ $t('cashRegister.receipt.printLater') }}</v-btn>
          <v-btn v-if="canSayByHand" size="small" variant="outlined" :disabled="printingLater" class="by-hand" data-testid="receipt-by-hand" @click="openByHand">{{ $t('cashRegister.byHand.button') }}</v-btn>
        </div>
        <ByHandFirst ref="byHandFirst" />
      </v-alert>
      <!-- #1583: sent, and the printer did not print it: no printing later here, but a person may have printed it by hand. -->
      <v-alert v-else-if="doc.row.fiscal.failedReceipt && (!doc.row.fiscal.alsoPrinted || doc.row.fiscal.alsoPrinted.said)" type="warning" variant="tonal" class="mb-4" data-testid="receipt-failed">
        {{ $t('cashRegister.byHand.failed') }}
        <div v-if="canSayByHand" class="mt-2">
          <v-btn size="small" variant="outlined" class="by-hand" data-testid="receipt-by-hand" @click="openByHand">{{ $t('cashRegister.byHand.button') }}</v-btn>
        </div>
      </v-alert>
      <!-- #1608: LGR's own came out after all, beside one by hand or a sale settled as not printed (#1617). A person reverses it on the device: nothing here does, and says so here. -->
      <v-alert v-if="doc.row.fiscal.alsoPrinted?.said" type="info" variant="tonal" class="mb-4" data-testid="receipt-twice-said">
        {{ ownText(`said.${doc.row.fiscal.alsoPrinted.said}`) }}
        <v-btn v-if="quietTakeBack.its" size="x-small" variant="text" class="by-hand px-0" data-testid="own-take-back-quiet" @click="openTakeBack(quietTakeBack.its)">{{ $t('cashRegister.byHand.own.takeBack', { number: quietTakeBack.its }) }}</v-btn>
      </v-alert>
      <v-alert v-else-if="doc.row.fiscal.alsoPrinted" type="error" variant="tonal" class="mb-4" data-testid="receipt-twice">
        {{ $t(doc.row.fiscal.byHand ? 'cashRegister.byHand.twice' : 'cashRegister.byHand.printedAfterAll', { byHand: doc.row.fiscal.receiptNumber || $t('cashRegister.byHand.twiceNoNumber'), lgr: doc.row.fiscal.alsoPrinted.receiptNumber || $t('cashRegister.byHand.twiceNoNumber') }) }}
        <!-- Below they say it of LGR's. A storno cites the one by hand, so where that one was reversed its number is put right first. -->
        <template v-if="doc.row.fiscal.byHand && canCorrectNumber">{{ ownText('byHandReversed') }}</template>
        <!-- In place of "LGR did not print it" above, which is no longer so. -->
        <div v-if="canSettle" class="mt-2 d-flex flex-wrap ga-2">
          <v-btn size="small" variant="outlined" class="by-hand" data-testid="own-became-none" @click="settling = 'ownBecameNone'">{{ ownText('button.none') }}</v-btn>
          <v-btn size="small" variant="outlined" class="by-hand" data-testid="own-became-reversed" @click="settling = 'ownBecameReversed'">{{ ownText('button.reversed') }}</v-btn>
          <v-btn v-if="canCorrectOwn" size="small" variant="outlined" class="by-hand" data-testid="own-receipt-correct" @click="openOwn(true)">{{ $t(doc.row.fiscal.alsoPrinted.receiptNumber ? 'cashRegister.byHand.own.correct' : 'cashRegister.receipt.bringNumber') }}</v-btn>
          <v-btn v-if="canSayByHand" size="small" variant="outlined" class="by-hand" data-testid="receipt-by-hand" @click="openByHand">{{ $t('cashRegister.byHand.button') }}</v-btn>
        </div>
        <div v-else class="mt-2 text-caption">{{ $t('cashRegister.receipt.settleWho') }}</div>
      </v-alert>
      <!-- #1632: of one said to be reversed before another took its place. -->
      <div v-for="its in quietTakeBack.earlier" :key="its" class="mb-4 text-body-2" data-testid="own-reversed-earlier">
        {{ $t('cashRegister.byHand.own.earlierReversed', { number: its }) }}
        <v-btn size="x-small" variant="text" class="by-hand px-0" @click="openTakeBack(its)">{{ $t('cashRegister.byHand.own.takeBack', { number: its }) }}</v-btn>
      </div>
      <!-- #1632: a number typed wrong for it, said to be reversed since, is refused for the sale itself. While the sale has no number of its own that is a dead end, so it is said in a box. -->
      <v-alert v-for="its in doc.row.fiscal.numberMissing ? takeBacks : []" :key="its" type="info" variant="tonal" class="mb-4" data-testid="own-typed-wrong">
        {{ $t('cashRegister.byHand.own.typedWrong', { number: its }) }}
        <div class="mt-2"><v-btn size="small" variant="outlined" class="by-hand" data-testid="own-take-back" @click="openTakeBack(its)">{{ $t('cashRegister.byHand.own.takeBack', { number: its }) }}</v-btn></div>
      </v-alert>
      <!-- #1608: and where only the device's counter says so, a person looks, and says it here (#1617). Once more after what they said, where one more may have. -->
      <v-alert v-if="doc.row.fiscal.mayHavePrinted" type="warning" variant="tonal" class="mb-4" data-testid="receipt-maybe-twice">
        {{ $t('cashRegister.byHand.maybeTwice', { lgr: doc.row.fiscal.mayHavePrinted.receiptNumber || $t('cashRegister.byHand.twiceNoNumber') }) }}
        <div v-if="canSettle" class="mt-2 d-flex flex-wrap ga-2">
          <v-btn size="small" variant="outlined" class="by-hand" data-testid="own-receipt-printed" @click="openOwn(false)">{{ $t('cashRegister.byHand.own.printed') }}</v-btn>
          <v-btn size="small" variant="outlined" class="by-hand" data-testid="own-receipt-none" @click="settling = 'ownNone'">{{ $t('cashRegister.byHand.own.none') }}</v-btn>
        </div>
        <div v-else class="mt-2 text-caption">{{ $t('cashRegister.receipt.settleWho') }}</div>
      </v-alert>
      <!-- #1617: a receipt of this document came out that it does not stand printed with. A person looks at the paper. -->
      <v-alert v-if="doc.row.fiscal.cameOut?.said" type="info" variant="tonal" class="mb-4" data-testid="receipt-came-out-said">{{ cameOutText(`said.${doc.row.fiscal.cameOut.said}`) }}</v-alert>
      <v-alert v-else-if="doc.row.fiscal.cameOut" type="error" variant="tonal" class="mb-4" data-testid="receipt-came-out">
        {{ $t(cameOutKey, { number: doc.row.fiscal.receiptNumber, lgr: doc.row.fiscal.cameOut.receiptNumber }) }}
        <!-- Only where the door takes a number: of one LGR printed itself, and of a storno, it takes none. -->
        <template v-if="canCorrectNumber">{{ $t('cashRegister.receipt.cameOutCorrect') }}</template>
        <div v-if="canSettle" class="mt-2 d-flex flex-wrap ga-2">
          <v-btn size="small" variant="outlined" class="by-hand" data-testid="came-out-none" @click="settling = 'cameOutNone'">{{ cameOutText('button.none') }}</v-btn>
          <v-btn size="small" variant="outlined" class="by-hand" data-testid="came-out-reversed" @click="settling = 'cameOutReversed'">{{ cameOutText('button.reversed') }}</v-btn>
        </div>
        <div v-else class="mt-2 text-caption">{{ $t('cashRegister.receipt.settleWho') }}</div>
      </v-alert>
      <!-- #1617: it printed, and LGR could not read its number. -->
      <v-alert v-if="doc.row.fiscal.numberUnread" type="warning" variant="tonal" class="mb-4" data-testid="receipt-number-unread">
        {{ $t('cashRegister.receipt.numberUnread') }}
        <template v-if="canCorrectNumber">{{ $t('cashRegister.receipt.numberUnreadAdd') }}</template>
      </v-alert>
      <ByHandDialog
        v-if="doc.row.fiscal.failedReceipt || doc.row.fiscal.byHand || doc.row.fiscal.momentTyped"
        v-model="byHandOpen"
        :org-url="orgUrl"
        :row="doc.row"
        :total="fmtCurrency(doc.row.total, doc.row.currency)"
        :number-only="!!(doc.row.fiscal.byHand || doc.row.fiscal.momentTyped)"
        :own="ownOpen"
        :corrects="ownCorrects"
        :session-closed="!!doc.session && doc.session.status !== 'open'"
        @saved="onByHand"
        @stale="load"
      />

      <v-dialog :model-value="!!settling" max-width="480" @update:model-value="settling = null">
        <v-card>
          <v-card-title>{{ doc.row.number }}</v-card-title>
          <v-card-text>
            {{ settleAsks }}
            <!-- A shop can have two devices, and the number is off a slip of this one. -->
            <p v-if="(settling === 'ownPrinted' || settling === 'ownCorrect') && slipDevice(doc.row.fiscal)" class="font-weight-medium mt-3" data-testid="receipt-settle-device">{{ $t('cashRegister.byHand.device', { device: slipDevice(doc.row.fiscal) }) }}</p>
            <!-- A storno cites it, and only the slip knows it. -->
            <v-text-field
              v-if="settling === 'correct' || settling === 'ownPrinted' || settling === 'ownCorrect' || (settling === 'printed' && takesNumber)"
              v-model="settleNumber"
              :label="$t('cashRegister.receipt.receiptNumber')"
              :hint="doc.row.kind === 'payment' ? $t('cashRegister.receipt.receiptNumberHint') : undefined"
              :persistent-hint="doc.row.kind === 'payment'"
              :hide-details="doc.row.kind !== 'payment'"
              inputmode="numeric"
              class="mt-3"
              data-testid="receipt-settle-number"
            />
            <!-- The number collides with what LGR knows, and only the slip can say which is wrong. -->
            <v-alert v-if="numberQuestion" type="warning" variant="tonal" density="compact" class="mt-3" data-testid="receipt-number-question">{{ numberQuestion }}</v-alert>
          </v-card-text>
          <v-card-actions>
            <v-spacer />
            <v-btn variant="text" :disabled="settlingNow" @click="settling = null">{{ $t('common.cancel') }}</v-btn>
            <v-btn color="primary" variant="flat" :loading="settlingNow" :disabled="settleNumberBad" data-testid="receipt-settle-confirm" @click="settle">{{ numberQuestion ? $t('cashRegister.receipt.slipSaysThisNumber') : $t('common.confirm') }}</v-btn>
          </v-card-actions>
        </v-card>
      </v-dialog>

      <v-card class="mb-4">
        <v-card-text>
          <v-row dense>
            <v-col cols="12" sm="6" md="3"><div class="text-caption text-medium-emphasis">{{ $t('cashRegister.columns.date') }}</div><div>{{ fmtDate(doc.row) }}</div></v-col>
            <v-col cols="12" sm="6" md="3"><div class="text-caption text-medium-emphasis">{{ $t('cashRegister.columns.customer') }}</div><div>{{ doc.row.contactName || '—' }}</div></v-col>
            <v-col cols="12" sm="6" md="3"><div class="text-caption text-medium-emphasis">{{ $t('cashRegister.columns.session') }}</div><div>{{ doc.session?.number || doc.row.sessionNumber || '—' }}</div></v-col>
            <v-col cols="12" sm="6" md="3"><div class="text-caption text-medium-emphasis">{{ $t('cashRegister.columns.cashier') }}</div><div>{{ doc.row.cashierName || '—' }}</div></v-col>
            <v-col cols="12" sm="6" md="3"><div class="text-caption text-medium-emphasis">{{ $t('cashRegister.columns.warehouse') }}</div><div>{{ doc.row.warehouseName || '—' }}</div></v-col>
            <v-col cols="12" sm="6" md="3"><div class="text-caption text-medium-emphasis">{{ $t('cashRegister.columns.fiscal') }}</div><div data-testid="journal-document-unp">{{ doc.row.fiscal.unp || '—' }}</div></v-col>
            <v-col cols="12" sm="6" md="3"><div class="text-caption text-medium-emphasis">{{ $t('cashRegister.columns.device') }}</div><div>{{ doc.row.fiscal.deviceNumber || '—' }}<span v-if="doc.row.fiscal.receiptNumber" data-testid="journal-document-receipt-number"> · {{ doc.row.fiscal.receiptNumber }}</span></div>
              <!-- FR-23: typed off the slip by a person, so a person can correct it until something cites it. -->
              <v-btn v-if="canCorrectNumber" size="x-small" variant="text" class="px-0" data-testid="receipt-correct-number" @click="openCorrection">{{ $t(doc.row.fiscal.numberMissing ? 'cashRegister.receipt.bringNumber' : 'cashRegister.receipt.correctNumber') }}</v-btn>
            </v-col>
            <v-col cols="12" sm="6" md="3"><div class="text-caption text-medium-emphasis">{{ $t('cashRegister.columns.stock') }}</div><div :class="{ 'text-error': doc.row.stock === 'error' }">{{ $t(`cashRegister.stock.${doc.row.stock}`) }}</div></v-col>
            <v-col v-if="doc.row.fiscal.state && doc.row.fiscal.state !== 'none'" cols="12" sm="6" md="3">
              <div class="text-caption text-medium-emphasis">{{ $t('cashRegister.filters.fiscalState') }}</div>
              <!-- #1583: never "Printed" alone, which reads as LGR's. -->
              <div data-testid="journal-document-fiscal-state">{{ $t(doc.row.fiscal.byHand ? 'cashRegister.byHand.state' : `cashRegister.fiscalState.${doc.row.fiscal.state}`) }}</div>
              <ByHandBack v-if="doc.row.fiscal.byHandBack && canSettle && !doc.row.fiscal.numberCited" :org-url="orgUrl" :id="id" @done="load" />
            </v-col>
            <v-col v-if="doc.row.reference" cols="12" sm="6" md="3"><div class="text-caption text-medium-emphasis">{{ $t('cashRegister.columns.reference') }}</div><div>{{ doc.row.reference }}</div></v-col>
            <!-- FR-23: the invoice a payment's receipt took money for, or the credit note a refund's storno gave it back on. -->
            <v-col v-for="inv in doc.row.kind === 'payment' || doc.row.kind === 'refund' ? doc.row.invoices : []" :key="inv.id" cols="12" sm="6" md="3">
              <div class="text-caption text-medium-emphasis">{{ doc.row.kind === 'refund' ? $t('cashRegister.receipt.refundOf') : $t('cashRegister.receipt.paidInvoice') }}</div>
              <router-link v-if="invoiceRoute" :to="invoiceRoute(inv)" class="text-decoration-none" data-testid="journal-paid-invoice">{{ inv.number }}</router-link>
              <span v-else data-testid="journal-paid-invoice">{{ inv.number }}</span>
            </v-col>
          </v-row>
        </v-card-text>
      </v-card>

      <!-- The storno chain, both ways. -->
      <v-card v-if="doc.related.length" class="mb-4">
        <v-card-title class="text-subtitle-1">{{ $t('cashRegister.detail.related') }}</v-card-title>
        <v-card-text>
          <div v-for="r in doc.related" :key="r.id" class="d-flex align-center ga-2 mb-1" data-testid="journal-related">
            <span class="text-caption text-medium-emphasis">{{ givesBack(r.kind) ? $t('cashRegister.detail.stornoedBy') : $t('cashRegister.detail.stornoOf') }}</span>
            <router-link :to="relatedRoute(r)" class="text-decoration-none">{{ r.number }}</router-link>
            <span>{{ fmtCurrency(givesBack(r.kind) ? -r.total : r.total, r.currency) }}</span>
            <v-chip v-if="r.status === 'inDoubt'" size="x-small" label color="warning" data-testid="journal-related-in-doubt">{{ $t('cashRegister.status.inDoubt') }}</v-chip>
          </div>
        </v-card-text>
      </v-card>

      <v-card class="mb-4">
        <v-card-title class="text-subtitle-1">{{ $t('cashRegister.detail.lines') }}</v-card-title>
        <v-card-text>
          <v-table density="compact">
            <thead>
              <tr>
                <th>{{ $t('common.description') }}</th>
                <th class="text-end">{{ $t('pos.quantity') }}</th>
                <th class="text-end">{{ $t('invoicing.unitPrice') }}</th>
                <th class="text-end">%</th>
                <th class="text-end">{{ $t('cashRegister.columns.vat') }}</th>
                <th class="text-end">{{ $t('cashRegister.columns.total') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(l, i) in doc.lines" :key="i" data-testid="journal-line">
                <td>
                  {{ l.description }}
                  <v-chip v-if="l.unmatched" size="x-small" color="warning" variant="tonal" class="ml-1" :title="$t('cashRegister.detail.unmatched')">!</v-chip>
                </td>
                <td class="text-end">
                  {{ l.quantity }} {{ l.unit || '' }}
                  <div v-if="l.returned" class="text-caption text-medium-emphasis" data-testid="journal-line-returned">{{ $t('pos.storno.returned', { quantity: l.returned }) }}</div>
                </td>
                <td class="text-end">{{ fmtPrice(l.unitPrice, doc.row.currency) }}</td>
                <td class="text-end">{{ l.taxRate }}</td>
                <td class="text-end">{{ fmtCurrency(l.taxAmount, doc.row.currency) }}</td>
                <td class="text-end">{{ fmtCurrency(l.lineTotal, doc.row.currency) }}</td>
              </tr>
            </tbody>
          </v-table>
          <div class="d-flex flex-column align-end mt-3">
            <div>{{ $t('cashRegister.columns.subtotal') }}: {{ fmtCurrency(doc.row.subtotal, doc.row.currency) }}</div>
            <div>{{ $t('cashRegister.columns.vat') }}: {{ fmtCurrency(doc.row.taxTotal, doc.row.currency) }}</div>
            <div class="text-h6" data-testid="journal-document-total">{{ $t('cashRegister.columns.total') }}: {{ fmtCurrency(doc.row.total, doc.row.currency) }}</div>
          </div>
        </v-card-text>
      </v-card>

      <v-row>
        <v-col cols="12" md="6">
          <v-card class="mb-4">
            <v-card-title class="text-subtitle-1">{{ $t('cashRegister.detail.payments') }}</v-card-title>
            <v-card-text>
              <div v-for="(p, i) in doc.row.payments" :key="i" class="d-flex justify-space-between">
                <span>{{ $t(paymentMethodKey(p.method)) }}</span>
                <span>
                  {{ fmtCurrency(p.amount, doc.row.currency) }}
                  <span v-if="p.tendered !== undefined" class="text-caption text-medium-emphasis">
                    ({{ $t('cashRegister.detail.tendered') }} {{ fmtCurrency(p.tendered, doc.row.currency) }},
                    {{ $t('cashRegister.detail.change') }} {{ fmtCurrency(p.tendered - p.amount, doc.row.currency) }})
                  </span>
                </span>
              </div>
              <div v-if="!doc.row.payments.length" class="text-medium-emphasis">—</div>
            </v-card-text>
          </v-card>
        </v-col>
        <v-col cols="12" md="6">
          <v-card class="mb-4">
            <v-card-title class="text-subtitle-1">{{ $t('cashRegister.detail.movements') }}</v-card-title>
            <v-card-text>
              <div v-for="m in doc.movements" :key="m.id" data-testid="journal-movement">{{ m.number }} · {{ m.type }} · {{ m.status }}</div>
              <div v-if="!doc.movements.length" class="text-medium-emphasis">—</div>
              <div v-if="doc.session?.journalEntryId" class="text-caption text-medium-emphasis mt-2">
                {{ $t('cashRegister.detail.journalEntry') }}: {{ doc.session.journalEntryId }}
              </div>
            </v-card-text>
          </v-card>
        </v-col>
      </v-row>

      <v-card v-if="doc.notes" class="mb-4">
        <v-card-title class="text-subtitle-1">{{ $t('cashRegister.detail.notes') }}</v-card-title>
        <v-card-text style="white-space: pre-line">{{ doc.notes }}</v-card-text>
      </v-card>
    </template>

    <StornoDialog
      v-model="stornoOpen"
      :sale="stornoTarget"
      :org-url="orgUrl"
      :user-id="userId"
      :locale="locale"
      @done="onStornoDone"
      @held="load"
    />
  </v-container>
</template>

<script setup lang="ts">
import { formatPrice, intlLocale } from '../../format/format'
/**
 * FR-21.13 — one cash-register sale or storno in full (`GET /cash-register/documents/:id`), from
 * whichever store holds it: its lines (an imported free-text line included, which counts and moves
 * nothing), its payments with what was tendered, its storno chain both ways, its stock and session.
 */
import { ref, computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { RouteLocationRaw } from 'vue-router'
import StornoDialog from './StornoDialog.vue'
import ByHandDialog from './ByHandDialog.vue'
import { httpClient } from '../../composables/useHttpClient'
import { useCurrency } from '../../composables/useCurrency'
import { useSnackbar } from '../../composables/useSnackbar'
import ByHandFirst from './ByHandFirst.vue'
import ByHandBack from './ByHandBack.vue'
import SaleNumberDevice from './SaleNumberDevice.vue'
import { paymentMethodKey } from '../../composables/usePaymentMethods'
import { canStornoJournalRow } from '../../cash-register/storno'
import { can } from 'config/access'
import { accessGrant } from '../../access/useAccess'
import { givesBack, kindColor } from '../../cash-register/journal-kind'
import { receiptRefusalMessage, saleReceiptMessage } from '../../cash-register/receipt-refusal'
import { printReceiptLater } from '../../cash-register/print-later'
import { slipDevice } from '../../cash-register/slip-device'

const props = defineProps<{
  orgUrl: string
  id: string
  locale?: string
  userId?: string
  backRoute: RouteLocationRaw
  /** Where a row of the storno chain opens. */
  relatedRoute: (row: any) => RouteLocationRaw
  /** The full document page for a row (print, email), or null where there is none. */
  documentRoute?: (row: any) => RouteLocationRaw | null
  /** Where the invoice a payment's receipt paid opens. A reader with no such page gets its number alone. */
  invoiceRoute?: (inv: { id: string; number: string }) => RouteLocationRaw
}>()

const { t } = useI18n()
const { formatCurrency } = useCurrency()
const { showSuccess, showSnackbar, withdraw } = useSnackbar()

const doc = ref<any | null>(null)
const loading = ref(false)
const notFound = ref(false)

async function load() {
  loading.value = true
  notFound.value = false
  try {
    const { data } = await httpClient.get(`${props.orgUrl}/cash-register/documents/${props.id}`)
    doc.value = data
  } catch (e: any) {
    doc.value = null
    notFound.value = e?.response?.status === 404
  } finally {
    loading.value = false
  }
}

watch(() => [props.orgUrl, props.id], () => { if (props.id) void load() }, { immediate: true })

// FR-23: a payment's receipt has no form of its own: it names the invoice it paid, on this page. A refund's storno, the credit note.
const documentLink = computed(() => (doc.value && props.documentRoute && doc.value.row.kind !== 'payment' && doc.value.row.kind !== 'refund' ? props.documentRoute(doc.value.row) : null))
// FR-27.5: the session's grant (the role, live, in an org on `roles`), as the server's storno and settle doors decide.
const canStorno = computed(() => canStornoJournalRow(doc.value?.row, accessGrant()))

/** #1617: a receipt that came out beside the one on record. A number nobody knows has a sentence of its own, in no other one's place. */
const cameOutKey = computed(() => {
  const its = doc.value?.row.fiscal.cameOut?.receiptNumber
  if (doc.value?.row.status === 'voided') return its ? 'cashRegister.receipt.cameOutVoided' : 'cashRegister.receipt.cameOutVoidedUnknown'
  if (doc.value?.row.fiscal.receiptNumber) return its ? 'cashRegister.receipt.cameOut' : 'cashRegister.receipt.cameOutUnknown'
  return its ? 'cashRegister.receipt.cameOutNoNumber' : 'cashRegister.receipt.cameOutNeither'
})
const localeCode = computed(() => intlLocale(props.locale || 'en'))
function fmtCurrency(amount: number, currency?: string) {
  return formatCurrency(amount, currency || 'EUR', localeCode.value)
}
/** A unit price (FR-31 D-5): four decimals at least, up to the eight a price keeps (#1254). */
function fmtPrice(amount: number, currency?: string) {
  return formatPrice(amount, currency || 'EUR', { lang: localeCode.value })
}

const pad = (n: number) => String(n).padStart(2, '0')
function fmtDate(row: any): string {
  const d = new Date(row.date)
  if (Number.isNaN(d.getTime())) return ''
  if (!row.hasTime) return `${row.date.slice(0, 10)} (${t('cashRegister.noTime')})`
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function statusColor(s: string) {
  return ({ completed: 'success', partial: 'warning', stornoed: 'warning', voided: 'grey-darken-1', inDoubt: 'warning' } as Record<string, string>)[s] || 'grey'
}

// ── FR-23: a receipt in doubt ──
// It decides what happened to money, so the same people as a storno, and asked twice.
const settleWords = computed(() => (({
  storno: { inDoubt: 'stornoInDoubt', confirm: 'settleConfirmStorno', done: 'stornoSettled' },
  refund: { inDoubt: 'refundInDoubt', confirm: 'settleConfirmRefund', done: 'refundSettled' },
  sale: { inDoubt: 'saleInDoubt', confirm: 'settleConfirmSale', done: 'saleSettled' },
} as Record<string, { inDoubt: string; confirm: string; done: string }>)[doc.value?.row.kind] ?? { inDoubt: 'inDoubt', confirm: 'settleConfirm', done: 'settled' }))
/** #1608: it stands printed, and in doubt all the same. A sale's money stands either way, so it is never one. */
const unbooked = computed(() => !!doc.value?.row.fiscal.moneyMissing)
const settleNumber = ref('')
// FR-27: the settle door's right, `cash-sales.settle` (a storno's roles).
const canSettle = computed(() => can(accessGrant(), 'cash-sales.settle'))
// #1553: the cashier of its open session, or who may settle, as the server's door decides.
const canPrintLater = computed(() => {
  const by = doc.value?.row.fiscal.printableBy
  return !!by && (by === props.userId || canSettle.value)
})
// #1583: a person printed on the device what LGR could not: the settle door's right, and only of a print that failed.
const canSayByHand = computed(() => !!doc.value?.row.fiscal.failedReceipt && canSettle.value)
const byHandOpen = ref(false)
// #1617: the same dialog for LGR's own receipt, found after its sale was settled as not printed.
const ownOpen = ref(false)
const ownCorrects = ref<string>()
function openByHand() {
  ownOpen.value = false
  byHandOpen.value = true
}
const canCorrectOwn = computed(() => !!doc.value?.row.fiscal.alsoPrinted?.correctable && canSettle.value)
/** Where nothing of the sale was reversed that receipt becomes its own, with its date and time; else only its number is said, beside it. */
function openOwn(correcting: boolean) {
  const fiscal = doc.value?.row.fiscal
  ownCorrects.value = correcting ? fiscal?.alsoPrinted?.receiptNumber ?? '' : undefined
  if (fiscal?.failedReceipt) {
    ownOpen.value = true
    byHandOpen.value = true
    return
  }
  settleNumber.value = ownCorrects.value ?? ''
  settling.value = correcting ? 'ownCorrect' : 'ownPrinted'
}
function onByHand() {
  const { byHand, momentTyped } = doc.value?.row.fiscal ?? {}
  const key = ownOpen.value ? 'cashRegister.byHand.own.done' : byHand || momentTyped ? 'cashRegister.receipt.numberCorrected' : 'cashRegister.byHand.done'
  sayOfSettle(() => showSuccess(t(key)))
  void load()
}
const printingLater = ref(false)
const byHandFirst = ref<InstanceType<typeof ByHandFirst>>()
async function printLater() {
  if (doc.value?.row.fiscal.printerAway && !(await byHandFirst.value?.ask())) return // #1712
  printingLater.value = true
  try {
    const r = await printReceiptLater(props.orgUrl, props.id, !!doc.value?.row.fiscal.printerAway)
    sayOfSettle(() => (r.printed ? showSuccess(t('cashRegister.receipt.printedLater')) : showSnackbar(saleReceiptMessage(t, r.document?.row?.fiscal, r.receiptError), 'error', 12000)))
  } catch (e: any) {
    const refusal = receiptRefusalMessage(t, e, t('common.operationFailed'))
    sayOfSettle(() => showSnackbar(refusal, 'error', 12000), refusal)
  } finally {
    printingLater.value = false
    void load()
  }
}
// #1617: a receipt came out beside the one on record, or of a document given up. Whoever looked says what became of it.
const voided = computed(() => doc.value?.row.status === 'voided')
/** The number of the one that came out, in brackets after the word for it, or that nobody knows it. */
const itsNumber = (number?: string) => ` ${number ? t('cashRegister.receipt.itsNumber', { number }) : t('cashRegister.receipt.itsNumberUnknown')}`
const cameOutText = (key: string) => {
  const { receiptNumber: number, cameOut } = doc.value?.row.fiscal ?? {}
  return t(`cashRegister.receipt.${voided.value ? 'cameOutOfVoided' : 'cameOutOfStanding'}.${key}`, {
    number: !number ? '' : key.startsWith('button.') ? `: ${number}` : ` (${number})`, lgr: itsNumber(cameOut?.receiptNumber),
  })
}
const CAME_OUT: Record<string, 'none' | 'reversed'> = { cameOutNone: 'none', cameOutReversed: 'reversed', ownBecameNone: 'none', ownBecameReversed: 'reversed' }
/** The same of LGR's own receipt beside one by hand, or of a sale reversed with nothing printed. */
const ownText = (key: string) => {
  const number = doc.value?.row.fiscal.alsoPrinted?.receiptNumber
  return t(`cashRegister.byHand.own.became.${key}`, { lgr: itsNumber(number), number: number ? ` (${number})` : '' })
}
const settling = ref<'printed' | 'notPrinted' | 'correct' | 'ownPrinted' | 'ownCorrect' | 'ownNone' | 'ownBecameNone' | 'ownBecameReversed' | 'ownTakeBack' | 'cameOutNone' | 'cameOutReversed' | null>(null)
/** #1632: numbers a person typed for LGR's own receipt, which whoever may settle takes back. */
const takeBacks = computed<string[]>(() => (canSettle.value && doc.value?.row.fiscal.takeBack) || [])
/** Where the sale has a number of its own nothing waits for it: a quiet button beside the receipt it is about, `earlier` where another stands there since. */
const quietTakeBack = computed(() => {
  const fiscal = doc.value?.row.fiscal
  const all = fiscal?.numberMissing ? [] : takeBacks.value
  const its = fiscal?.alsoPrinted?.said ? all.find(n => n === fiscal.alsoPrinted.receiptNumber) : undefined
  return { its, earlier: all.filter(n => n !== its) }
})
/** The one that is taken back. */
const takingBack = ref('')
function openTakeBack(number: string) {
  takingBack.value = number
  settling.value = 'ownTakeBack'
}
/** What the dialog asks to be confirmed. `own…`: whether LGR's own receipt came out beside what was settled (#1617). */
const settleAsks = computed(() => {
  const fiscal = doc.value?.row.fiscal
  switch (settling.value) {
    case null: return ''
    case 'ownPrinted': case 'ownCorrect':
      return [t(`cashRegister.byHand.own.${settling.value === 'ownPrinted' ? 'confirmPrinted' : 'confirmCorrect'}`), ...(fiscal?.byHand && fiscal.receiptNumber ? [t('cashRegister.byHand.own.correctIsByHand', { byHand: fiscal.receiptNumber })] : [])].join(' ')
    case 'ownBecameNone': return ownText('confirm.none')
    // Only of a number a person typed can it be undone (#1632).
    case 'ownBecameReversed': return ownText(`confirm.${fiscal?.alsoPrinted?.mayTakeBack ? 'reversedTyped' : 'reversed'}`)
    case 'cameOutNone': case 'cameOutReversed': return cameOutText(`confirm.${CAME_OUT[settling.value]}`)
    case 'ownNone': return t('cashRegister.byHand.own.confirmNone')
    case 'ownTakeBack': return t('cashRegister.byHand.own.confirmTakeBack', { number: takingBack.value })
    case 'correct':
      if (!fiscal?.numberMissing) return t('cashRegister.receipt.correctNumberConfirm')
      return t(doc.value?.row.kind === 'sale' ? 'cashRegister.byHand.bringNumber' : 'cashRegister.receipt.bringNumberConfirm')
    default: return t(`cashRegister.receipt.${settleWords.value.confirm}.${settling.value}`)
  }
})
/**
 * A storno cites the number: a sale must bring it, and a fiscal receipt may (R2's refund cites it). A fiscal
 * storno may bring its own too (#454): SUPTO 18.4 lists it by that number.
 */
const takesNumber = computed(() => doc.value?.row.kind === 'sale' || (['payment', 'storno', 'refund'].includes(doc.value?.row.kind ?? '') && !!doc.value?.row.fiscal?.isFiscal))
const settleNumberBad = computed(() => {
  const typed = settleNumber.value.trim()
  const digits = /^\d{1,10}$/.test(typed)
  if (settling.value === 'correct' || settling.value === 'ownPrinted' || settling.value === 'ownCorrect') return !digits
  if (settling.value !== 'printed' || !takesNumber.value) return false
  return !digits && (doc.value?.row.kind === 'sale' || typed !== '')
})
const settlingNow = ref(false)
// A number a person typed off the slip, until a storno or an invoice cites it. The server has the last word.
// An invoice for a sale carries the number it had then, if any: the server says whether one cites it (#1617).
const canCorrectNumber = computed(() => {
  const row = doc.value?.row
  if (!row || !canSettle.value || !(row.fiscal.numberTyped || row.fiscal.numberMissing) || row.fiscal.inDoubt || row.fiscal.numberCited || row.stornoedBy?.length) return false
  return row.kind === 'payment' || row.kind === 'sale'
})
function openCorrection() {
  if (doc.value?.row.fiscal.byHand || doc.value?.row.fiscal.momentTyped) { openByHand(); return }
  settleNumber.value = doc.value?.row.fiscal.receiptNumber ?? ''
  settling.value = 'correct'
}
// What the number collided with, as the server said it: the same request, confirmed, goes through.
const numberQuestion = ref('')
watch([settleNumber, settling], () => { numberQuestion.value = '' })
/**
 * FR-31.8: a refusal stays on the message line until it is closed, and what comes meanwhile waits behind it. The settle's
 * next answer (another refusal, or the settle done) is the one that is true now: the earlier refusal goes, so the
 * answer is said at once and not behind a refusal that no longer holds.
 */
let settleRefusal = ''
function sayOfSettle(say: () => void, refusal = '') {
  if (settleRefusal) withdraw(settleRefusal)
  settleRefusal = refusal
  say()
}
async function settle() {
  settlingNow.value = true
  let asked = false
  try {
    const correcting = settling.value === 'correct'
    const takesBack = settling.value === 'ownTakeBack'
    const own = takesBack || settling.value === 'ownPrinted' || settling.value === 'ownCorrect' || settling.value === 'ownNone' || settling.value === 'ownBecameNone' || settling.value === 'ownBecameReversed'
    const cameOut = CAME_OUT[settling.value ?? '']
    const printed = settling.value !== 'notPrinted' && settling.value !== 'ownNone'
    const said = await httpClient.post(`${props.orgUrl}/cash-register/documents/${props.id}/settle`, {
      printed,
      ...(own ? { ownReceipt: true } : {}),
      ...(cameOut ? { cameOut } : {}),
      ...(takesBack ? { takeBack: takingBack.value } : {}),
      ...(settling.value === 'ownCorrect' ? { corrects: ownCorrects.value } : {}),
      ...(printed && !cameOut && !takesBack && takesNumber.value && settleNumber.value.trim() ? { receiptNumber: settleNumber.value.trim() } : {}),
      ...(numberQuestion.value ? { confirmNumber: true } : {}),
    })
    // The number of the one by hand was typed for LGR's: one slip, taken as "there is none", and nothing stands beside.
    const now = said?.data?.document?.row?.fiscal
    const oneSlip = own && printed && !cameOut && !takesBack && !!now?.byHand && (!now.alsoPrinted || !!now.alsoPrinted.said)
    sayOfSettle(() => showSuccess(t(takesBack ? 'cashRegister.byHand.own.takenBack' : cameOut ? 'cashRegister.receipt.cameOutDone' : oneSlip ? 'cashRegister.byHand.own.oneSlip' : own ? 'cashRegister.byHand.own.done' : correcting ? 'cashRegister.receipt.numberCorrected' : `cashRegister.receipt.${settleWords.value.done}`)))
  } catch (e: any) {
    if (['receipt_number_taken', 'receipt_number_off_device'].includes(e?.response?.data?.code)) {
      asked = true
      numberQuestion.value = receiptRefusalMessage(t, e, t('common.operationFailed'))
    } else {
      const refusal = receiptRefusalMessage(t, e, t('common.operationFailed'))
      sayOfSettle(() => showSnackbar(refusal, 'error', 12000), refusal)
    }
  } finally {
    settlingNow.value = false
    if (!asked) {
      settling.value = null
      void load()
    }
  }
}

// ── #145: STORNO ────────────────────────────────────────────────────────────────────────────
const stornoOpen = ref(false)
const stornoTarget = computed(() => {
  const r = doc.value?.row
  return r
    ? { id: r.id, number: r.number, total: r.total, currency: r.currency, unp: r.fiscal?.unp, sessionId: r.sessionId, origin: r.origin, warehouseId: r.warehouseId }
    : null
})

function onStornoDone(result: { transaction: any; stockError?: string }) {
  if (result.stockError) showSnackbar(t('pos.stockNotMoved', { reason: result.stockError }), 'warning', 10000)
  else showSuccess(t('pos.storno.done', { number: result.transaction?.transactionNumber || '' }))
  void load()
}
</script>

<style scoped>
/* Its words are a sentence, wider than a phone: they wrap. */
.by-hand { height: auto !important; min-height: 28px; max-width: 100%; }
.by-hand :deep(.v-btn__content) { white-space: normal; text-align: start; padding-block: 4px; }
</style>
