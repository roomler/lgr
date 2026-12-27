<template>
  <v-container>
    <div class="d-flex align-center mb-4 flex-wrap ga-2">
      <h1 class="text-h5">{{ $t('desktops.title') }}</h1>
      <v-spacer />
      <v-text-field
        v-model="search"
        :label="$t('common.search')"
        prepend-inner-icon="mdi-magnify"
        density="compact"
        variant="outlined"
        hide-details
        clearable
        style="max-width: 220px"
      />
      <v-btn v-cap="'desktops.manage'" variant="text" :loading="updatingAll" @click="handleUpdateAll">
        <v-icon start>mdi-update</v-icon>
        {{ $t('desktops.updateAll') }}
      </v-btn>
      <v-btn v-cap="'desktops.manage'" color="primary" @click="openRegister">
        <v-icon start>mdi-plus</v-icon>
        {{ $t('desktops.register') }}
      </v-btn>
    </div>

    <div class="d-flex align-center mb-2 ga-4">
      <v-switch
        v-model="includeRevoked"
        :label="$t('desktops.includeRevoked')"
        density="compact"
        hide-details
        color="primary"
      />
      <v-switch
        v-model="autoRefresh"
        :label="$t('desktops.autoRefresh')"
        density="compact"
        hide-details
        color="primary"
      />
    </div>

    <!--
      #1287, "The turn": the shop's rollout of the version offered. The tills take it one at a time, never on a till
      that sells. Who holds the turn and where it is, the first till, which passed, failed and wait; *Go on without
      it* for a till silent since its install, *Stop*, and *Release again* after a stop or a failure. The shop has one
      turn whatever its version (mend 2, F1): a turn held of a version no longer offered is shown in a card of its own.
      On the cloud the version offered has its card, with *Stop*, before the shop has a rollout of it (#1506, `behind`).
    -->
    <v-card
      v-for="rollout in shownRollouts"
      :key="rollout.version"
      variant="outlined"
      class="mb-4"
      data-testid="desktops-rollout"
      :data-version="rollout.version"
    >
      <v-card-title class="text-subtitle-1 d-flex align-center flex-wrap ga-2">
        {{ $t('desktops.rollout.title', { version: rollout.version }) }}
        <v-chip size="small" variant="tonal" :color="rollout.state === 'stopped' ? 'error' : holding(rollout).length ? 'warning' : 'info'" data-testid="rollout-state">
          {{ rollout.state === 'stopped'
            ? (rollout.stoppedBy === 'back' ? backStopText(t, rollout, tillName) : rollout.stoppedBy === 'failure' ? $t('desktops.rollout.stoppedByFailure', { reason: stopReasonText(rollout.stopReason) }) : $t('desktops.rollout.stopped'))
            : $t(holding(rollout).length ? 'desktops.rollout.holding' : rollout.behind !== undefined ? 'desktops.rollout.onOffer' : onCloud ? 'desktops.rollout.openCloud' : 'desktops.rollout.open') }}
        </v-chip>
      </v-card-title>
      <v-card-text>
        <div v-if="rollout.turn" data-testid="rollout-holder">
          {{ $t('desktops.rollout.holder', { name: tillName(rollout.turn.desktopId) }) }}:
          {{ rollout.turn.back && rollout.turn.step === 'asked' ? $t('desktops.rollout.back.step', { to: rollout.turn.back.to ?? '—' }) : $t(`desktops.rollout.step.${rollout.turn.step}`) }}
        </div>
        <v-alert v-if="rollout.turn?.silent" type="warning" density="compact" variant="tonal" class="my-2" data-testid="rollout-silent">
          {{ $t('desktops.rollout.silent') }}
        </v-alert>
        <!--
          #1488: a till that crash-loops on this version with no way back (its report, kept while it runs the version):
          nothing on it can undo the update, so the page says what a person can.
        -->
        <v-alert v-for="s in rollout.stuck ?? []" :key="s.desktopId" type="error" density="compact" variant="tonal" class="my-2" data-testid="rollout-stuck">
          <div>{{ $t('desktops.rollout.stuck', { name: s.name, version: rollout.version }) }}</div>
          <div v-if="s.reason && te(`desktops.recovery.reason.${s.reason}`)">{{ $t(`desktops.recovery.reason.${s.reason}`) }}</div>
          <div>{{ $t('desktops.rollout.stuckAdvice', { fallback: s.fallback || '—' }) }}</div>
        </v-alert>
        <RolloutBacks :ref="(c) => { backsOf[rollout.version] = c as InstanceType<typeof RolloutBacks> | null }" :rollout="rollout" :name-of="tillName" @done="loadRollout" @release="rolloutAction(rollout, 'release')" />
        <div v-if="rollout.firstTillId" data-testid="rollout-first">{{ $t('desktops.rollout.first', { name: tillName(rollout.firstTillId) }) }}</div>
        <!-- #1507: on the cloud a till installs without a turn, so none is counted however many updated: a 0 says nothing there. -->
        <div v-if="rollout.behind === undefined && (!onCloud || rollout.passed.length)">{{ $t('desktops.rollout.passed', { count: rollout.passed.length }) }}</div>
        <div v-if="rollout.behind !== undefined" data-testid="rollout-behind">{{ $t('desktops.rollout.behind', { count: rollout.behind }) }}</div>
        <div v-if="rollout.failed.length">{{ $t('desktops.rollout.failed', { names: rollout.failed.map(f => tillName(f.desktopId)).join(', ') }) }}</div>
        <div v-if="rollout.waiting.length">{{ $t('desktops.rollout.waiting', { names: rollout.waiting.map(w => tillName(w.desktopId)).join(', ') }) }}</div>
        <!--
          FR-20.128: what each till's shell found after its update: the page, the link to its device, the printer. A till
          whose check came to nothing holds the rollout until that check passes, or *Go on without it*, or *Stop*.
        -->
        <v-alert v-if="holding(rollout).length" type="warning" density="compact" variant="tonal" class="my-2" data-testid="rollout-holds">
          {{ $t('desktops.rollout.holds', { names: holding(rollout).map(c => tillName(c.desktopId)).join(', ') }) }}
        </v-alert>
        <div v-for="c in rollout.checks ?? []" :key="c.desktopId" class="my-1" data-testid="rollout-check" :data-till="c.desktopId">
          <div :class="{ 'text-error': c.outcome === 'back', 'text-warning': c.outcome === 'held' || c.outcome === 'printer_owed' }">
            {{ tillName(c.desktopId) }}: {{ $t(`desktops.rollout.check.outcome.${c.outcome}`) }}
          </div>
          <div class="text-caption">{{ checkLine(c) }}</div>
          <!-- The line above is of all its devices together: with more than one, each by its name. -->
          <template v-if="(c.devices?.length ?? 0) > 1">
            <div v-for="d in c.devices" :key="d.id" class="text-caption ps-4" data-testid="rollout-check-device" :data-device="d.id">
              {{ deviceLabel(d.id) }}: {{ checkLine(d) }}
            </div>
          </template>
        </div>
        <div v-if="rollout.printerAwaited?.length" class="text-warning" data-testid="rollout-printer-awaited">
          {{ $t('desktops.rollout.printerAwaited', { names: rollout.printerAwaited.map(tillName).join(', ') }) }}
        </div>
        <!-- #1672: why no other till with a printer takes the version, and what ends it; then the tills that take it no more. -->
        <div v-for="text in printerHeldTexts(t, rollout.printerHeld, tillName)" :key="text" class="text-warning" data-testid="rollout-printer-held">{{ text }}</div>
        <div v-if="rollout.wentBack?.length" data-testid="rollout-went-back">{{ $t('desktops.rollout.wentBack', { names: rollout.wentBack.map(tillName).join(', ') }) }}</div>
        <div v-if="rollout.noWayBack?.length" class="text-warning" data-testid="rollout-no-way-back">{{ $t('desktops.rollout.noWayBack', { names: rollout.noWayBack.map(tillName).join(', ') }) }}</div>
        <div v-if="rollout.silentRefused?.length" class="text-warning" data-testid="rollout-silent-refused">
          {{ $t('desktops.rollout.silentRefused', { names: rollout.silentRefused.map(tillName).join(', ') }) }}
          <!-- B56 mend 3 (F3): an admin's word releases a till that will not speak again; the server refuses it otherwise. -->
          <div class="d-flex flex-wrap ga-2 mt-1">
            <v-btn
              v-for="id in rollout.silentRefused"
              :key="id"
              v-cap="'desktops.manage'"
              size="small"
              variant="tonal"
              color="warning"
              data-testid="rollout-release-devices"
              @click="releaseDevices(id)"
            >
              {{ $t('desktops.rollout.releaseDevices', { name: tillName(id) }) }}
            </v-btn>
          </div>
        </div>
      </v-card-text>
      <v-card-actions>
        <v-btn v-if="rollout.turn?.silent || holding(rollout).length || waitsForFirst(rollout)" v-cap="'desktops.manage'" variant="text" color="warning" data-testid="rollout-go-on" @click="rolloutAction(rollout, 'go-on')">
          {{ $t('desktops.rollout.goOn') }}
        </v-btn>
        <!--
          #1434 mend 2: "End this till's turn", the Administrator's only, once the turn has had no word for 15 minutes:
          a shell that cannot say whether its installer still runs says nothing, and a till heard from is never silent.
          The dialog says the till may still be installing; the server refuses it otherwise, and audits who and why.
        -->
        <v-btn
          v-if="rollout.turn?.endable && isAdministrator"
          variant="text"
          color="error"
          data-testid="rollout-end-turn"
          @click="openEndTurn(rollout)"
        >
          {{ $t('desktops.rollout.endTurn') }}
        </v-btn>
        <v-btn v-if="rollout.state === 'open'" v-cap="'desktops.manage'" variant="text" color="error" data-testid="rollout-stop" @click="rolloutAction(rollout, 'stop')">
          {{ $t('desktops.rollout.stop') }}
        </v-btn>
        <v-btn v-else v-cap="'desktops.manage'" variant="text" color="primary" data-testid="rollout-release" @click="backsOf[rollout.version]?.release()">
          {{ $t('desktops.rollout.releaseAgain') }}
        </v-btn>
      </v-card-actions>
    </v-card>

    <v-data-table-server
      :headers="headers"
      :items="items"
      :items-length="pagination.total"
      :loading="loading"
      :page="pagination.page + 1"
      :items-per-page="pagination.size"
      @update:options="onUpdateOptions"
      item-value="id"
      density="comfortable"
    >
      <template #item.name="{ item }">
        <div class="d-flex align-center ga-2">
          <v-tooltip :text="presenceLabel(item.presence)" location="top">
            <template #activator="{ props }">
              <v-icon v-bind="props" :color="presenceColor(item.presence)" size="12">mdi-circle</v-icon>
            </template>
          </v-tooltip>
          <span>{{ item.name }}</span>
          <v-chip v-if="item.ephemeral" size="x-small" variant="tonal" color="info">
            {{ $t('desktops.ephemeral') }}
          </v-chip>
          <v-btn icon size="x-small" variant="text" :aria-label="$t('common.copy')" :title="$t('common.copy')" @click="copy(item.id)">
            <v-icon size="small">mdi-content-copy</v-icon>
          </v-btn>
        </div>
      </template>

      <template #item.status="{ item }">
        <v-chip :color="item.status === 'active' ? 'success' : 'error'" size="small" variant="tonal">
          {{ item.status === 'active' ? $t('common.active') : $t('desktops.revoked') }}
        </v-chip>
        <!--
          #1286: whether the till sells now, and whether its page waits for a reload. A till registered to the cloud
          counts as selling while its window is open, its page naming no till: its own chip, never "waits for a reload".
        -->
        <template v-if="tillStates[item.id]">
          <v-tooltip v-if="sellingWhy(tillStates[item.id]).length" location="top" max-width="360">
            <template #activator="{ props }">
              <v-chip v-bind="props" color="warning" size="x-small" variant="tonal" class="mt-1">{{ $t('desktops.till.sells') }}</v-chip>
            </template>
            <div v-for="why in sellingWhy(tillStates[item.id])" :key="why">{{ $t(`desktops.till.why.${why}`) }}</div>
          </v-tooltip>
          <v-tooltip v-if="tillStates[item.id].why.includes('cloud_window_open')" location="top" max-width="360">
            <template #activator="{ props }">
              <v-chip v-bind="props" color="info" size="x-small" variant="tonal" class="mt-1">{{ $t('desktops.till.cloudWindow') }}</v-chip>
            </template>
            {{ $t('desktops.till.cloudWindowHint') }}
          </v-tooltip>
          <v-tooltip v-if="tillStates[item.id].waitingForReload" location="top" max-width="360">
            <template #activator="{ props }">
              <v-chip v-bind="props" color="info" size="x-small" variant="tonal" class="mt-1">{{ $t('desktops.till.waitingForReload') }}</v-chip>
            </template>
            {{ tillStates[item.id].waitingForReload === 'unheard' ? $t('desktops.till.unheard') : $t('desktops.till.otherBuild') }}
          </v-tooltip>
        </template>
      </template>

      <!--
        lgr#999 — what the desktop said about an update that did not start: rolled back, crash
        loop with nothing to roll back to, or installed with no rollback kept. The server keeps it
        only while it still describes the build the desktop runs.
      -->
      <template #item.appVersion="{ item }">
        <div>{{ item.appVersion || '—' }}</div>
        <v-tooltip v-if="item.updateRecovery" location="top" max-width="360">
          <template #activator="{ props }">
            <v-chip v-bind="props" :color="recoveryColor(item.updateRecovery)" size="x-small" variant="tonal" class="mt-1">
              {{ recoveryLabel(item.updateRecovery) }}
            </v-chip>
          </template>
          <div v-for="line in recoveryDetails(item.updateRecovery)" :key="line">{{ line }}</div>
        </v-tooltip>
        <!-- #1526: put off by its last fiscal command: what it waits for, and until when. -->
        <v-chip v-if="busyUntil(item)" color="info" size="x-small" variant="tonal" class="mt-1" :data-testid="`update-busy-${item.id}`">
          {{ $t('desktops.wait.busy', { version: item.updateWait!.version, time: formatDateTime(busyUntil(item)!) }) }}
        </v-chip>
        <!-- #1287: a till that has waited a day for a free moment is marked; after three, listed as a crash loop is. -->
        <v-tooltip v-if="waitDays(item) >= 1" location="top" max-width="360">
          <template #activator="{ props }">
            <v-chip v-bind="props" :color="waitDays(item) >= 3 ? 'error' : 'warning'" size="x-small" variant="tonal" class="mt-1" :data-testid="`update-wait-${item.id}`">
              {{ waitDays(item) >= 3 ? $t('desktops.wait.days', { days: waitDays(item) }) : $t('desktops.wait.day', { time: formatDateTime(item.updateWait!.since!) }) }}
            </v-chip>
          </template>
          <div v-if="waitDays(item) >= 3">{{ $t('desktops.wait.advice') }}</div>
          <div v-else>{{ $t('desktops.wait.day', { time: formatDateTime(item.updateWait!.since!) }) }}</div>
        </v-tooltip>
      </template>

      <template #item.os="{ item }">
        {{ item.os?.platform ? `${item.os.platform} ${item.os.version ?? ''}`.trim() : '—' }}
      </template>

      <template #item.fiscalDevices="{ item }">
        <span v-if="!item.fiscalDeviceIds?.length" class="text-medium-emphasis">—</span>
        <span v-else>{{ item.fiscalDeviceIds.map(deviceLabel).join(', ') }}</span>
        <div v-for="d in item.leavingDeviceIds ?? []" :key="d" class="text-caption" data-testid="desktop-device-leaving">
          {{ $t('desktops.deviceLeaving', { device: deviceLabel(d) }) }}
        </div>
        <div v-for="d in item.twoPcsDeviceIds ?? []" :key="`two-${d}`" class="text-caption text-error" data-testid="desktop-two-pcs">
          {{ $t('desktops.twoPcs', { device: deviceLabel(d) }) }}
        </div>
      </template>

      <template #item.startPath="{ item }">
        <code v-if="item.startPath">{{ item.startPath }}</code>
        <span v-else class="text-medium-emphasis">/</span>
      </template>

      <template #item.lastSeenAt="{ item }">
        {{ item.lastSeenAt ? formatDateTime(item.lastSeenAt) : '—' }}
      </template>

      <!--
        FR-14.21 — skew beyond ±2 min is flagged. It is worth showing because a wrong clock on a
        till breaks fiscal device time sync, which is Bulgarian-time-sensitive.
      -->
      <template #item.clock="{ item }">
        <v-chip v-if="skewFlagged(item.clockSkewMs)" color="warning" size="small" variant="tonal">
          {{ formatSkew(item.clockSkewMs) }}
        </v-chip>
        <span v-else-if="item.clockSkewMs != null" class="text-medium-emphasis">
          {{ formatSkew(item.clockSkewMs) }}
        </span>
        <span v-else class="text-medium-emphasis">—</span>
      </template>

      <template #item.actions="{ item }">
        <v-menu>
          <template #activator="{ props }">
            <v-btn v-cap="'desktops.manage'" icon size="small" variant="text" v-bind="props">
              <v-icon>mdi-dots-vertical</v-icon>
            </v-btn>
          </template>
          <v-list density="compact">
            <v-list-item :disabled="item.status !== 'active'" @click="openAssign(item)">
              <template #prepend><v-icon size="small">mdi-pencil</v-icon></template>
              <v-list-item-title>{{ $t('desktops.renameAssign') }}</v-list-item-title>
            </v-list-item>
            <v-list-item :disabled="item.status !== 'active'" @click="handleUpdate(item)">
              <template #prepend><v-icon size="small">mdi-update</v-icon></template>
              <v-list-item-title>{{ $t('desktops.updateNow') }}</v-list-item-title>
            </v-list-item>
            <v-list-item v-if="offered" :disabled="item.status !== 'active'" @click="makeFirst(item)">
              <template #prepend><v-icon size="small">mdi-update</v-icon></template>
              <v-list-item-title>{{ $t('desktops.rollout.makeFirst') }}</v-list-item-title>
            </v-list-item>
            <v-list-item v-if="isAdministrator && item.wayBackTo" :disabled="item.status !== 'active'" data-testid="desktop-go-back" @click="goBackDialog?.open(item)">
              <template #prepend><v-icon size="small">mdi-undo-variant</v-icon></template>
              <v-list-item-title>{{ $t('desktops.rollout.back.action', { version: item.wayBackTo }) }}</v-list-item-title>
            </v-list-item>
            <v-list-item :disabled="item.status !== 'active'" @click="openRotate(item)">
              <template #prepend><v-icon size="small">mdi-key-change</v-icon></template>
              <v-list-item-title>{{ $t('desktops.rotateKey') }}</v-list-item-title>
            </v-list-item>
            <v-divider />
            <v-list-item
              :disabled="item.status !== 'active'"
              base-color="error"
              @click="openRevoke(item)"
            >
              <template #prepend><v-icon size="small">mdi-close-circle-outline</v-icon></template>
              <v-list-item-title>{{ $t('desktops.revokeAction') }}</v-list-item-title>
            </v-list-item>
          </v-list>
        </v-menu>
      </template>
    </v-data-table-server>

    <!-- ── Register a desktop ─────────────────────────────────────────────────────────────── -->
    <v-dialog v-model="registerOpen" max-width="560" @after-leave="stopPolling">
      <v-card>
        <v-card-title>{{ $t('desktops.register') }}</v-card-title>
        <v-card-text>
          <div v-if="minted">
            <p class="text-body-2 mb-3">{{ $t('desktops.registerHint') }}</p>
            <div class="text-center py-2">
              <div class="text-h3 font-weight-bold" style="letter-spacing: .15em">{{ minted.code }}</div>
              <v-btn variant="text" size="small" class="mt-1" @click="copy(minted.code)">
                <v-icon start size="small">mdi-content-copy</v-icon>
                {{ $t('common.copy') }}
              </v-btn>
            </div>
            <v-progress-linear
              :model-value="countdownPercent"
              :color="countdownSeconds > 60 ? 'primary' : 'warning'"
              height="6"
              rounded
              class="mb-1"
            />
            <div class="text-caption text-medium-emphasis mb-4">
              {{ countdownSeconds > 0
                ? $t('desktops.expiresIn', { time: countdownLabel })
                : $t('desktops.expired') }}
            </div>

            <!--
              FR-20.29: on a master, the code's link carries the master's certificate fingerprint,
              which the desktop pins. A code typed by hand carries none, so the person compares
              these six words with the ones the desktop shows before it trusts this server.
            -->
            <v-alert
              v-if="minted.words?.length"
              type="info"
              variant="tonal"
              density="compact"
              class="mb-4"
            >
              <div class="text-body-2 mb-1">{{ $t('desktops.fingerprintWordsHint') }}</div>
              <div class="text-subtitle-1 font-weight-bold" data-test="fingerprint-words">{{ minted.words.join(' ') }}</div>
            </v-alert>

            <!--
              The deep link, as text. ⚠ No QR code: there is no QR library in this repo and
              FR-14.23's QR is not worth a new frontend dependency in the chunk that only needs
              the code to reach one machine. It is a one-line addition later if asked for.
            -->
            <v-text-field
              :model-value="minted.deepLink"
              :label="$t('desktops.deepLink')"
              readonly
              density="compact"
              variant="outlined"
              append-inner-icon="mdi-content-copy"
              @click:append-inner="copy(minted.deepLink)"
            />
            <p class="text-caption text-medium-emphasis mb-0">{{ $t('desktops.deepLinkHint') }}</p>
          </div>
          <div v-else class="text-center py-6">
            <v-progress-circular indeterminate color="primary" />
          </div>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="registerOpen = false">{{ $t('common.close') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- ── Rename + assign ──────────────────────────────────────────────────────────────── -->
    <v-dialog v-model="assignOpen" max-width="520">
      <v-card>
        <v-card-title>{{ $t('desktops.renameAssign') }}</v-card-title>
        <v-card-text>
          <v-text-field
            v-model="assignForm.name"
            :label="$t('desktops.name')"
            density="compact"
            variant="outlined"
          />
          <v-text-field
            v-model="assignForm.startPath"
            :label="$t('desktops.startPath')"
            :hint="$t('desktops.startPathHint')"
            persistent-hint
            placeholder="/invoicing/cash-sales/new"
            density="compact"
            variant="outlined"
            class="mb-3"
          />
          <v-select
            v-model="assignForm.fiscalDeviceIds"
            :items="fiscalDevices"
            item-title="label"
            item-value="id"
            :label="$t('desktops.fiscalDevices')"
            :hint="$t('desktops.fiscalDevicesHint')"
            persistent-hint
            multiple
            chips
            density="compact"
            variant="outlined"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="assignOpen = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn v-cap="'desktops.manage'" color="primary" :loading="saving" @click="handleAssign">{{ $t('common.save') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- ── Revoke ───────────────────────────────────────────────────────────────────────── -->
    <v-dialog v-model="rotateOpen" max-width="520">
      <v-card>
        <v-card-title>{{ $t('desktops.rotateTitle', { name: rotateTarget?.name }) }}</v-card-title>
        <v-card-text>
          <!--
            ⚠ Same rule as the revoke dialog: say WHAT HAPPENS. Rotating is not a maintenance
            action here - it takes the till off the air until somebody walks over to it.
          -->
          <v-alert type="warning" variant="tonal" density="comfortable" class="mb-0">
            {{ $t('desktops.rotateWarning') }}
          </v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="rotateOpen = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn v-cap="'desktops.manage'" color="warning" :loading="saving" @click="handleRotate">
            {{ $t('desktops.rotateConfirm') }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog v-model="endTurnOpen" max-width="520">
      <v-card data-testid="rollout-end-turn-dialog">
        <v-card-title>{{ $t('desktops.rollout.endTurnTitle', { name: endTurnTarget ? tillName(endTurnTarget.desktopId) : '' }) }}</v-card-title>
        <v-card-text>
          <!-- Says what happens, as the revoke dialog does: the till may still be installing. -->
          <v-alert type="warning" variant="tonal" density="comfortable" class="mb-3">
            {{ $t('desktops.rollout.endTurnWarning') }}
          </v-alert>
          <v-text-field
            v-model="endTurnReason"
            :label="$t('desktops.rollout.endTurnReason')"
            density="compact"
            variant="outlined"
            hide-details
            data-testid="rollout-end-turn-reason"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="endTurnOpen = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn color="error" :disabled="!endTurnReason.trim()" :loading="saving" data-testid="rollout-end-turn-confirm" @click="handleEndTurn">
            {{ $t('desktops.rollout.endTurn') }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <TillGoBackDialog ref="goBackDialog" @done="loadRollout" />

    <v-dialog v-model="revokeOpen" max-width="520">
      <v-card>
        <v-card-title>{{ $t('desktops.revokeTitle', { name: revokeTarget?.name }) }}</v-card-title>
        <v-card-text>
          <!--
            ⚠ The confirmation says WHAT HAPPENS, not "are you sure". Revoking a till stops its
            fiscal bridge, and a dialog that does not say so is how a shop loses its printer
            mid-day (FR-14.23).
          -->
          <v-alert type="warning" variant="tonal" density="comfortable" class="mb-3">
            {{ $t('desktops.revokeWarning') }}
          </v-alert>
          <p v-if="revokeTarget?.ephemeral" class="text-body-2 mb-3">
            {{ $t('desktops.revokeEphemeral') }}
          </p>
          <v-text-field
            v-model="revokeReason"
            :label="$t('desktops.revokeReason')"
            density="compact"
            variant="outlined"
            hide-details
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="revokeOpen = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn v-cap="'desktops.manage'" color="error" :loading="saving" @click="handleRevoke">
            {{ $t('desktops.revokeAction') }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<script setup lang="ts">
import { formatDateTime } from 'ui-shared/format'
import { computed, onUnmounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { usePaginatedTable } from 'ui-shared/composables/usePaginatedTable'
import { useListQueryState } from 'ui-shared/composables/useListQueryState'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { sessionViewer } from 'ui-shared/composables/useStorageIdentity'
import { grantOfViewer } from 'ui-shared/nav/page-registry'
import { useAppStore } from '../../store/app.store'
import TillGoBackDialog from './TillGoBackDialog.vue'
import RolloutBacks from './RolloutBacks.vue'
import { backStopText, printerHeldTexts } from './rollout-back'
import type { CheckResult, Rollout } from './rollout.types'
import { useDesktopStore, type Desktop, type DesktopUpdateRecovery, type MintedCode } from '../../store/desktop.store'

/**
 * The Desktops page (FR-14.23) — presence, assignment and revocation for every registered
 * LGR Desktop of the org.
 *
 * ⚠ Gated SERVER-SIDE. Portal routes have no client-side guard (FR-13 trap 20), so the
 * `admin.settings` check on every endpoint is the whole control; this page simply shows the 403
 * if a non-admin reaches it.
 *
 * ⚠ It uses `v-data-table-server` rather than `ListScaffold`. `ListScaffold` (and with it
 * `useGridColumns`' column picker) lives in the domain UIs — the portal has never used it, and
 * introducing it here for one page would be a bigger change than the page.
 */

const { t, te } = useI18n()
const appStore = useAppStore()
const desktopStore = useDesktopStore()
const { showSnackbar } = useSnackbar()

const search = ref('')
const includeRevoked = ref(false)
const autoRefresh = ref(true)

const filters = computed(() => ({
  ...(search.value ? { search: search.value } : {}),
  ...(includeRevoked.value ? { includeRevoked: 'true' } : {}),
}))

// FR-31.18: the list's place (search, revoked shown, page, size, sort) in the address; declared before
// usePaginatedTable. Auto-refresh is how the page behaves, not which rows it shows, and stays out.
useListQueryState([
  { key: 'q', ref: search },
  { key: 'revoked', ref: includeRevoked, codec: 'bool', default: false },
])

const { items, loading, pagination, fetchItems, onUpdateOptions } = usePaginatedTable({
  url: computed(() => `${appStore.orgUrl()}/desktops`),
  entityKey: 'desktops',
  defaultSize: 25,
  defaultSortBy: 'lastSeenAt',
  filters: filters as any,
  urlSync: true,
})

const headers = computed(() => [
  { title: '', key: 'actions', sortable: false, width: 50 },
  { title: t('desktops.desktop'), key: 'name', sortable: false },
  { title: t('common.status'), key: 'status', sortable: false },
  { title: t('desktops.version'), key: 'appVersion', sortable: false },
  { title: t('desktops.os'), key: 'os', sortable: false },
  { title: t('desktops.fiscalDevices'), key: 'fiscalDevices', sortable: false },
  { title: t('desktops.startPath'), key: 'startPath', sortable: false },
  { title: t('desktops.lastSeen'), key: 'lastSeenAt' },
  { title: t('desktops.clock'), key: 'clock', sortable: false },
])

// ── #1286: whether each till sells, and whether its page waits for a reload ───────────────────
interface TillState { desktopId: string; sells: boolean; why: string[]; waitingForReload: null | 'unheard' | 'other_build' }
const tillStates = ref<Record<string, TillState>>({})
/** The reasons it sells, but a cloud till's open window, which has a chip of its own. */
const sellingWhy = (s: TillState) => s.why.filter(w => w !== 'cloud_window_open')
async function loadTillStates() {
  try {
    const { data } = await httpClient.get(`${appStore.orgUrl()}/desktops/till-states`)
    tillStates.value = Object.fromEntries((data?.tills ?? []).map((s: TillState) => [s.desktopId, s]))
  } catch { /* the rows stand without it; the next refresh asks again */ }
}
watch(items, () => { void loadTillStates(); void loadRollout() })

// ── #1287: the shop's rollout, and how long a till has waited for a free moment ───────────────
const offered = ref<string | null>(null)
/** #1507: on the cloud each till installs by itself; on an org's own server they go one at a time. */
const onCloud = ref(false)
const rollouts = ref<Rollout[]>([])
/**
 * The rollout of the version offered, else the newest; and before it the rollout whose turn is held, when that is of
 * another version (mend 2, F1): the shop has one turn whatever its version, so a turn held is always shown. After them
 * every rollout that keeps a till's printing refused (mend 3, F3) or of a version a till is stuck on (#1488), whatever
 * its version, so the admin sees why.
 */
const shownRollouts = computed(() => {
  const main = rollouts.value.find(r => r.version === offered.value) ?? rollouts.value[0] ?? null
  const held = rollouts.value.find(r => r.turn) ?? null
  const refusing = rollouts.value.filter(r => r.silentRefused?.length || r.stuck?.length || r.backAsks?.some(a => a.state !== 'ended') || r.backNotMade?.length)
  return [held, main, ...refusing].filter((r, i, all): r is Rollout => !!r && all.indexOf(r) === i)
})
/** The first till named has neither passed nor been gone on without, and holds no turn: the others wait for it. */
function waitsForFirst(r: Rollout): boolean {
  return !!r.firstTillId && !r.passed.includes(r.firstTillId) && !r.skipped.includes(r.firstTillId) && r.turn?.desktopId !== r.firstTillId
}
/** FR-20.128: the tills whose check came to nothing, and that nobody went on without; a stop says more than they do. */
const holding = (r: Rollout) => (r.state === 'stopped' ? [] : (r.checks ?? []).filter(c => c.holds))
/** The checks on one line (a device has no page's), each with its reason; a reason this page does not know yet, as it came. */
function checkLine(c: Partial<Record<'page' | 'bridge' | 'printer', CheckResult>>): string {
  return (['page', 'bridge', 'printer'] as const).flatMap(k => {
    const said = c[k]
    if (!said) return []
    const { result, reason } = said
    const key = `desktops.rollout.check.reason.${reason}`
    const why = reason ? ` (${te(key) ? t(key) : reason})` : ''
    return `${t(`desktops.rollout.check.item.${k}`)}: ${t(`desktops.rollout.check.result.${result}`)}${why}`
  }).join(' · ')
}
/** Why a till's failure stopped it, in words where the page has them; a reason it does not know yet, as it came. */
function stopReasonText(reason: string | null): string {
  return reason && te(`desktops.rollout.stopReason.${reason}`) ? t(`desktops.rollout.stopReason.${reason}`) : reason ?? '—'
}
async function loadRollout() {
  try {
    const { data } = await httpClient.get(`${appStore.orgUrl()}/desktops/rollout`)
    offered.value = data?.offered ?? null
    onCloud.value = data?.cloud === true
    rollouts.value = data?.rollouts ?? []
    // The names of the devices a check tells apart; the page reads them otherwise only for its assign dialog.
    if (!fiscalDevices.value.length && rollouts.value.some(r => r.checks?.some(c => (c.devices?.length ?? 0) > 1))) void loadFiscalDevices()
  } catch { /* the rows stand without it; the next refresh asks again */ }
}
function tillName(id: string) {
  return (items.value as Desktop[]).find(d => d.id === id)?.name ?? id
}
/** A refusal in the reader's language where the page has words for its code, else as the server said it. */
function refusalText(data: { code?: string; message?: string } | undefined): string {
  const key = `desktops.rollout.refusal.${data?.code}`
  return data?.code && te(key) ? t(key) : data?.message ?? t('desktops.rollout.refused')
}
async function rolloutAction(r: Rollout, action: 'go-on' | 'stop' | 'release') {
  try {
    const { data } = await httpClient.post(`${appStore.orgUrl()}/desktops/rollout/${encodeURIComponent(r.version)}/${action}`, action === 'release' ? { rev: r.rev } : {})
    // #1494: it was stopped before this *Stop*, by a till's failure say: that stop stands, and the card read below says why.
    if (data?.stopped === false) showSnackbar(t('desktops.rollout.alreadyStopped'), 'info', 6000)
    else showSnackbar(t('desktops.rollout.done'), 'success', 3000)
  } catch (e: any) {
    // A 4xx is the caller's to say: *Go on without it* refused for a holder heard from, or a rollout that moved on.
    if (e?.response?.status < 500) showSnackbar(refusalText(e.response.data), 'error', 6000)
  }
  await loadRollout()
}
/** B56 mend 3 (F3): the till's devices, kept refused after *Go on without it*, print again by the admin's word. */
async function releaseDevices(desktopId: string) {
  try {
    await httpClient.post(`${appStore.orgUrl()}/desktops/rollout/tills/${encodeURIComponent(desktopId)}/release-devices`, {})
    showSnackbar(t('desktops.rollout.done'), 'success', 3000)
  } catch (e: any) {
    if (e?.response?.status < 500) showSnackbar(e.response.data?.message ?? t('desktops.rollout.refused'), 'error', 6000)
  }
  await loadRollout()
}
/** #1434 mend 2: the Administrator (every capability): the only one who ends a till's turn. */
const isAdministrator = computed(() => grantOfViewer(sessionViewer()).all === true)
const endTurnTarget = ref<{ desktopId: string; version: string } | null>(null)
const endTurnReason = ref('')
/** Each card's part that asks before *Release again* ends an ask to go back. */
const backsOf: Record<string, InstanceType<typeof RolloutBacks> | null> = {}
const goBackDialog = ref<InstanceType<typeof TillGoBackDialog> | null>(null)
function openEndTurn(r: Rollout) {
  if (!r.turn) return
  endTurnTarget.value = { desktopId: r.turn.desktopId, version: r.version }
  endTurnReason.value = ''
  endTurnOpen.value = true
}
async function handleEndTurn() {
  if (!endTurnTarget.value || !endTurnReason.value.trim()) return
  saving.value = true
  try {
    await httpClient.post(`${appStore.orgUrl()}/desktops/rollout/tills/${encodeURIComponent(endTurnTarget.value.desktopId)}/end-turn`, { reason: endTurnReason.value.trim() })
    endTurnOpen.value = false
    showSnackbar(t('desktops.rollout.done'), 'success', 3000)
  } catch (e: any) {
    // A 4xx is the server's to say: a word of the turn within 15 minutes, or a turn that moved on.
    if (e?.response?.status < 500) showSnackbar(e.response.data?.message ?? t('desktops.rollout.refused'), 'error', 6000)
  } finally {
    saving.value = false
  }
  await loadRollout()
}
async function makeFirst(item: Desktop) {
  if (!offered.value) return
  await httpClient.post(`${appStore.orgUrl()}/desktops/rollout/${encodeURIComponent(offered.value)}/first`, { desktopId: item.id })
  showSnackbar(t('desktops.rollout.done'), 'success', 3000)
  await loadRollout()
}
const DAY_MS = 24 * 60 * 60 * 1000
/** Whole days a fetched version has waited for a free moment on this till: 1 marks it, 3 lists it with the crash loops. */
function waitDays(item: Desktop): number {
  // #1501: a version whose rollout is stopped waits for *Release again*, not for a free moment: no restart installs it.
  if (rollouts.value.some(r => r.state === 'stopped' && r.version === item.updateWait?.version)) return 0
  const since = item.updateWait?.since ? Date.parse(item.updateWait.since) : NaN
  return Number.isFinite(since) ? Math.floor((Date.now() - since) / DAY_MS) : 0
}

/** #1526: until when the till's last fiscal command puts its install off, while that is still ahead. */
function busyUntil(item: Desktop): string | null {
  const until = item.updateWait?.busyUntil
  return until && Date.parse(until) > Date.now() ? until : null
}

// ── Presence ────────────────────────────────────────────────────────────────────────────────
function presenceColor(p: string) {
  return p === 'online' ? 'success' : p === 'stale' ? 'warning' : 'grey'
}
function presenceLabel(p: string) {
  return t(`desktops.presence.${p}`)
}

/** FR-14.21: anything beyond ±2 min is flagged. */
function skewFlagged(ms?: number) {
  return ms != null && Math.abs(ms) > 2 * 60 * 1000
}
function formatSkew(ms?: number) {
  if (ms == null) return '—'
  const s = Math.round(ms / 1000)
  if (Math.abs(s) < 60) return `${s > 0 ? '+' : ''}${s}s`
  const m = Math.round(s / 60)
  if (Math.abs(m) < 60) return `${m > 0 ? '+' : ''}${m}m`
  return `${m > 0 ? '+' : ''}${(m / 60).toFixed(1)}h`
}

// ── Update recovery (lgr#999) ───────────────────────────────────────────────────────────────
function recoveryColor(r: DesktopUpdateRecovery) {
  return r.kind === 'crash_loop' ? 'error' : r.kind === 'rolled_back' ? 'warning' : 'info'
}
function recoveryLabel(r: DesktopUpdateRecovery) {
  const params = { version: r.version, fallback: r.fallback || '—' }
  if (r.kind === 'rolled_back') return t('desktops.recovery.rolledBack', params)
  if (r.kind === 'crash_loop') {
    return t(r.reason === 'managed' ? 'desktops.recovery.crashLoopManaged' : 'desktops.recovery.crashLoop', params)
  }
  return t('desktops.recovery.noRollbackKept', params)
}
/** The tooltip: why, how many starts failed, what happens to that version now, and when. */
function recoveryDetails(r: DesktopUpdateRecovery) {
  const lines: string[] = []
  // A reason a newer desktop sends and this page does not know yet is left out, not shown raw.
  if (r.reason && te(`desktops.recovery.reason.${r.reason}`)) lines.push(t(`desktops.recovery.reason.${r.reason}`))
  if (r.failedStarts) lines.push(t('desktops.recovery.failedStarts', { count: r.failedStarts }))
  // #1488: nothing on the machine undoes it, so a person does.
  if (r.kind === 'crash_loop') lines.push(t('desktops.recovery.crashLoopAdvice', { fallback: r.fallback || '—' }))
  if (r.kind === 'rolled_back') lines.push(t('desktops.recovery.skipped', { version: r.version }))
  lines.push(t('desktops.recovery.reportedAt', { time: formatDateTime(r.reportedAt) }))
  return lines
}

// ── Fiscal devices, for the assign dialog ───────────────────────────────────────────────────
const fiscalDevices = ref<{ id: string; label: string }[]>([])
async function loadFiscalDevices() {
  try {
    const { data } = await httpClient.get(`${appStore.orgUrl()}/fiscal/device`, {
      params: { isActive: 'true', size: 0 },
    })
    fiscalDevices.value = (data.fiscalDevices || []).map((d: any) => ({
      id: String(d.id ?? d._id),
      label: `${d.name} (${d.deviceNumber})`,
    }))
  } catch {
    // Not fatal: the dialog still opens, just without a picker list.
    fiscalDevices.value = []
  }
}
function deviceLabel(id: string) {
  return fiscalDevices.value.find(d => d.id === id)?.label ?? id.slice(-6)
}

// ── Auto-refresh ────────────────────────────────────────────────────────────────────────────
// ⚠ Paused while any dialog is open. A 10 s refresh that reorders the table under an open row
// menu, or repaints while someone is typing a name, is worse than a stale list.
let refreshTimer: ReturnType<typeof setInterval> | null = null
// ⚠ Declared HERE, above `anyDialogOpen`, and not beside the dialogs they belong to.
// `watch([...], …, { immediate: true })` below evaluates that computed DURING setup, so a
// `const` declared later in the block is still in its temporal dead zone: the watcher threw
// `Cannot access 'registerOpen' before initialization` on every mount, and the 10 s auto-refresh
// it installs never started.
const registerOpen = ref(false)
const assignOpen = ref(false)
const revokeOpen = ref(false)
const rotateOpen = ref(false)
const endTurnOpen = ref(false)

const anyDialogOpen = computed(
  () => registerOpen.value || assignOpen.value || revokeOpen.value || rotateOpen.value || endTurnOpen.value,
)

watch([autoRefresh, anyDialogOpen], ([on, dialog]) => {
  if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null }
  if (on && !dialog) refreshTimer = setInterval(() => { void fetchItems() }, 10_000)
}, { immediate: true })

onUnmounted(() => { if (refreshTimer) clearInterval(refreshTimer) })

// ── Register ────────────────────────────────────────────────────────────────────────────────
const minted = ref<MintedCode | null>(null)
const countdownSeconds = ref(0)
let countdownTimer: ReturnType<typeof setInterval> | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null

const countdownPercent = computed(() => Math.max(0, Math.min(100, (countdownSeconds.value / 600) * 100)))
const countdownLabel = computed(() => {
  const s = countdownSeconds.value
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
})

async function openRegister() {
  minted.value = null
  registerOpen.value = true
  try {
    minted.value = await desktopStore.mintCode()
  } catch {
    registerOpen.value = false
    return
  }
  const expiry = new Date(minted.value.expiresAt).getTime()
  const tick = () => { countdownSeconds.value = Math.max(0, Math.round((expiry - Date.now()) / 1000)) }
  tick()
  countdownTimer = setInterval(tick, 1000)
  // Close by itself once the desktop has used the code (FR-14.23).
  pollTimer = setInterval(async () => {
    if (!minted.value) return
    try {
      const state = await desktopStore.codeState(minted.value.id)
      if (state.state === 'used') {
        showSnackbar(t('desktops.registered', { name: state.usedBy ?? '' }), 'success', 6000)
        registerOpen.value = false
        await fetchItems()
      }
    } catch { /* transient; the countdown keeps running */ }
  }, 3000)
}

function stopPolling() {
  if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null }
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
  minted.value = null
}
onUnmounted(stopPolling)

// ── Row actions ─────────────────────────────────────────────────────────────────────────────
const saving = ref(false)
const updatingAll = ref(false)

const assignTarget = ref<Desktop | null>(null)
const assignForm = reactive({ name: '', startPath: '', fiscalDeviceIds: [] as string[] })

async function openAssign(item: Desktop) {
  assignTarget.value = item
  assignForm.name = item.name
  assignForm.startPath = item.startPath ?? ''
  assignForm.fiscalDeviceIds = [...(item.fiscalDeviceIds ?? [])]
  assignOpen.value = true
  if (!fiscalDevices.value.length) await loadFiscalDevices()
}

async function handleAssign() {
  if (!assignTarget.value) return
  saving.value = true
  try {
    await desktopStore.update(assignTarget.value.id, {
      name: assignForm.name,
      startPath: assignForm.startPath,
      fiscalDeviceIds: assignForm.fiscalDeviceIds,
    })
    assignOpen.value = false
    await fetchItems()
  } finally {
    saving.value = false
  }
}

const revokeTarget = ref<Desktop | null>(null)
const revokeReason = ref('')

function openRevoke(item: Desktop) {
  revokeTarget.value = item
  revokeReason.value = ''
  revokeOpen.value = true
}

async function handleRevoke() {
  if (!revokeTarget.value) return
  saving.value = true
  try {
    await desktopStore.revoke(revokeTarget.value.id, revokeReason.value || undefined)
    revokeOpen.value = false
    await fetchItems()
  } finally {
    saving.value = false
  }
}

const rotateTarget = ref<Desktop | null>(null)

/**
 * ⚠ **Rotation locks the machine out, and the UI used to claim the opposite.**
 *
 * `rotateDesktopKey` bumps `keyEpoch` on the row and hands out no new key. The shell's
 * `enroll::rotate_key` is a stub that returns `rotate_not_supported_by_server`, because the
 * desktop-side route does not exist - and the token check is `(desktop.keyEpoch ?? 1) !==
 * claims.keyEpoch`, so from that moment the till cannot authenticate at all. Its presence socket
 * and its fiscal bridge stop; it has to be re-enrolled by hand with a new code.
 *
 * It was a one-click menu item with no confirmation, and the success toast read "the desktop will
 * re-authenticate". So it now confirms first, and both strings say what actually happens -
 * modelled on the revoke dialog, which states the consequence rather than asking "are you sure".
 */
function openRotate(item: Desktop) {
  rotateTarget.value = item
  rotateOpen.value = true
}

async function handleRotate() {
  if (!rotateTarget.value) return
  saving.value = true
  try {
    const epoch = await desktopStore.rotateKey(rotateTarget.value.id)
    rotateOpen.value = false
    // 'warning', not 'success': the outcome is a till that needs attention.
    showSnackbar(t('desktops.keyRotated', { epoch }), 'warning', 8000)
    await fetchItems()
  } finally {
    saving.value = false
  }
}

async function handleUpdate(item: Desktop) {
  const delivered = await desktopStore.requestUpdate(item.id)
  // ⚠ Not delivered is NOT an error: a till that is switched off checks on its next start.
  showSnackbar(
    delivered ? t('desktops.updateSent') : t('desktops.updateQueued'),
    delivered ? 'success' : 'info',
  )
}

async function handleUpdateAll() {
  updatingAll.value = true
  try {
    const r = await desktopStore.requestUpdateAll()
    showSnackbar(t('desktops.updateAllResult', { delivered: r.delivered, requested: r.requested }), 'info', 8000)
  } finally {
    updatingAll.value = false
  }
}

function copy(text: string) {
  navigator.clipboard.writeText(text)
  showSnackbar(t('common.copied'), 'success', 2000)
}
</script>
