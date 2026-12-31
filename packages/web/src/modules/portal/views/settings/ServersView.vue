<template>
  <v-container>
    <div class="d-flex align-center mb-2 flex-wrap ga-2">
      <h1 class="text-h5">{{ $t('servers.title') }}</h1>
      <v-spacer />
      <v-btn v-if="!notHere" v-cap="'servers.manage'" color="primary" data-test="add-server" @click="openAdd">
        <v-icon start>mdi-plus</v-icon>
        {{ $t('servers.add') }}
      </v-btn>
    </div>
    <p class="text-body-2 text-medium-emphasis mb-4">{{ $t('servers.intro') }}</p>

    <!-- A master itself registers nowhere: the page is served by lgrai.app. -->
    <v-alert v-if="notHere" type="info" variant="tonal" data-test="servers-not-here">
      {{ $t('servers.notHere') }}
    </v-alert>

    <template v-else>
      <!-- FR-20.79: a move under way, or one that ended in the last day. -->
      <v-alert
        v-if="move && moveShown"
        :type="move.state === 'done' ? 'success' : move.state === 'aborted' ? 'warning' : 'info'"
        variant="tonal"
        class="mb-3"
        data-test="move-banner"
      >
        <template v-if="move.kind === 'promote'">
          <!-- FR-20.81 (P3-6d): the mirror made the home. -->
          <div v-if="LIVE.includes(move.state)">{{ $t('servers.promote.live', { state: $t(`servers.promote.state.${move.state}`) }) }}</div>
          <div v-else-if="move.state === 'done'">{{ $t('servers.promote.done') }}</div>
          <div v-else>{{ $t('servers.promote.state.aborted') }}<span v-if="move.error"> · {{ move.error }}</span></div>
        </template>
        <template v-else-if="move.kind === 'reseed'">
          <!-- FR-20.71 (P3-7): the server's copy replaced by lgrai.app's; what it held is kept there. -->
          <div v-if="LIVE.includes(move.state)">{{ $t('servers.reseed.live', { name: nodeName(move.to), state: $t(`servers.reseed.state.${move.state}`) }) }}</div>
          <div v-else-if="move.state === 'done'">
            {{ $t('servers.reseed.done', { name: nodeName(move.to) }) }}
            <div v-if="move.replaced" class="text-caption mt-1" data-test="reseed-replaced">
              {{ $t('servers.reseed.kept', { n: move.replaced.documents, only: move.replaced.onlyThere }) }}
              <template v-if="move.replaced.sales">{{ ' ' + $t('servers.reseed.sales', { n: move.replaced.sales, numbers: move.replaced.salesNumbers.join(', ') }) }}</template>
            </div>
          </div>
          <div v-else>{{ $t('servers.reseed.state.aborted') }}<span v-if="move.error"> · {{ move.error }}</span></div>
        </template>
        <template v-else-if="move.kind === 'to_global'">
          <!-- FR-20.80 (P3-6c): back to lgrai.app. -->
          <div v-if="LIVE.includes(move.state)">
            {{ $t('servers.moveBack.live', { state: $t(`servers.moveBack.state.${move.state}`) }) }}<MoveBackWaiting :move="move" />
          </div>
          <div v-else-if="move.state === 'done'">
            {{ $t('servers.moveBack.done') }}
            <div class="text-caption mt-1">{{ $t('servers.moveBack.desktopsNote') }}</div>
          </div>
          <div v-else>{{ $t('servers.moveBack.state.aborted') }}<span v-if="move.error"> · {{ move.error }}</span></div>
        </template>
        <template v-else>
          <div v-if="LIVE.includes(move.state)">{{ $t('servers.move.live', { name: nodeName(move.to), state: $t(`servers.move.state.${move.state}`) }) }}</div>
          <div v-else-if="move.state === 'done'">
            {{ $t('servers.move.done', { name: nodeName(move.to) }) }}
            <div class="text-caption mt-1">{{ $t('servers.move.desktopsNote') }}</div>
          </div>
          <div v-else>{{ $t('servers.move.state.aborted') }}<span v-if="move.errorCode && te(`servers.move.failure.${move.errorCode}`)" data-test="move-failure"> · {{ $t(`servers.move.failure.${move.errorCode}`) }}</span><span v-else-if="move.error"> · {{ move.error }}</span></div>
        </template>
        <template v-if="ABORTABLE.includes(move.state)" #append>
          <v-btn v-cap="'servers.manage'" size="small" variant="text" color="error" :loading="moveBusy" data-test="abort-move" @click="abortMove">{{ $t('servers.move.abort') }}</v-btn>
        </template>
      </v-alert>
      <!-- FR-20.81 (P3-6d): after a promotion, legal numbering waits for the site's last numbers. -->
      <LastNumbersCard ref="lastNumbersCard" />
      <!-- FR-20.84 (P3-6e): what a replaced server did after the cutoff, as it reached lgrai.app, for review. -->
      <FencedExports ref="fencedExports" :node-name="nodeName" />
      <!-- FR-20.72 (P3-4a): the org's address on the internet, through lgrai.app. -->
      <v-card v-if="address" variant="outlined" class="mb-3" data-test="org-address">
        <v-card-title class="text-subtitle-1">{{ $t('servers.address.title') }}</v-card-title>
        <v-card-text>
          <p class="text-body-2 mb-2">{{ $t('servers.address.intro') }}</p>
          <div v-if="address.address" class="d-flex align-center flex-wrap ga-2" data-test="org-address-current">
            <code>{{ address.address.url }}</code>
            <v-chip size="small" variant="tonal" :color="address.address.state === 'active' ? 'success' : address.address.state === 'requested' ? 'info' : undefined">{{ $t(`servers.address.state.${address.address.state}`) }}</v-chip>
            <span v-if="address.address.state === 'refused' && address.address.reason" class="text-body-2 text-medium-emphasis">{{ address.address.reason }}</span>
            <span v-if="address.address.state === 'retired' && address.address.noticeUntil" class="text-body-2 text-medium-emphasis">{{ $t('servers.address.noticeUntil', { when: formatDate(address.address.noticeUntil) }) }}</span>
          </div>
          <div v-if="!address.address || ['refused', 'retired'].includes(address.address.state)" class="d-flex align-center flex-wrap ga-2 mt-2">
            <v-btn v-if="address.request.ok" v-cap="'servers.manage'" size="small" color="primary" variant="tonal" :loading="addressBusy" data-test="org-address-request" @click="requestAddress">{{ $t('servers.address.request', { url: address.request.url }) }}</v-btn>
            <span v-else-if="address.request.reason && address.request.reason !== 'already'" class="text-body-2 text-medium-emphasis" data-test="org-address-why-not">{{ $t(`servers.address.why.${address.request.reason}`, { label: address.request.label }) }}</span>
          </div>
        </v-card-text>
      </v-card>
      <!-- FR-20.69 (P3-3): while one of the org's servers is its home, its files on lgrai.app. -->
      <v-card v-if="mirror && mirror.home !== 'global'" variant="outlined" class="mb-3" data-test="mirror-files">
        <v-card-title class="text-subtitle-1">{{ $t('servers.files.title') }}</v-card-title>
        <v-card-text>
          <p class="text-body-2 mb-2">{{ $t('servers.files.intro', { name: nodeName(mirror.home) }) }}</p>
          <v-switch
            :model-value="mirror.files"
            :label="$t('servers.files.switch')"
            :hint="mirror.files ? '' : $t('servers.files.metadataOnly')"
            :persistent-hint="!mirror.files"
            :loading="mirrorBusy"
            :disabled="mirrorBusy || !manages"
            color="primary"
            density="compact"
            data-test="mirror-files-switch"
            @update:model-value="v => setMirrorFiles(!!v)"
          />
          <div class="text-body-2 mt-2" data-test="mirror-files-status">
            <template v-if="!mirror.referenced">{{ $t('servers.files.none') }}</template>
            <template v-else-if="mirror.complete">{{ $t('servers.files.complete', { count: mirror.referenced }) }}</template>
            <template v-else>{{ $t('servers.files.progress', { held: mirror.held, count: mirror.referenced }) }}</template>
            <span v-if="mirror.arriving"> {{ $t('servers.files.arriving', { count: mirror.arriving }) }}</span>
            <span v-if="mirror.files && mirror.waiting"> {{ $t('servers.files.waiting', { count: mirror.waiting }) }}</span>
          </div>
          <div v-if="mirror.missingOnMaster" class="text-body-2 text-warning mt-1">{{ $t('servers.files.missing', { count: mirror.missingOnMaster }) }}</div>
          <div v-if="mirror.failing" class="text-caption text-medium-emphasis mt-1">{{ $t('servers.files.failing', { count: mirror.failing }) }}</div>
          <!-- FR-20.70, B32: the copy made equal to the server again, by itself or asked for, and the files no record names. -->
          <MirrorCopy :mirror="mirror" :name="nodeName(mirror.home)" :url="`${base()}/mirror`" @read="m => (mirror = m)" />
          <!-- FR-20.65 (P3-2c): documents of the server lgrai.app could not write into its copy. -->
          <div v-if="mirror.deadLetters?.open" class="text-body-2 text-warning mt-3" data-test="mirror-dead-letters">
            {{ $t('servers.deadLetters.intro', { count: mirror.deadLetters.open }) }}
            <ul class="text-caption mt-1 ml-4">
              <li v-for="d in mirror.deadLetters.items" :key="`${d.coll}|${d.id}`">{{ $t(`servers.deadLetters.reason.${d.reason}`, { coll: d.coll, id: d.id }) }}</li>
            </ul>
          </div>
        </v-card-text>
      </v-card>
      <!-- FR-20.153 (B48): the way back and the settle, of the server that writes the organization. -->
      <WayBackCard v-for="n in items.filter(i => i.wayBack)" :key="n.id" :way-back="n.wayBack!" :org-id="appStore.currentOrg?.id ?? ''" :node="{ id: n.id, name: n.name }" class="mb-3" @asked="readNodes" />
      <v-switch
        v-model="includeRevoked"
        :label="$t('servers.includeRevoked')"
        density="compact"
        hide-details
        color="primary"
        class="mb-2"
      />
      <v-data-table
        :headers="headers"
        :items="items"
        :loading="loading"
        item-value="id"
        density="comfortable"
        :no-data-text="$t('servers.none')"
      >
        <template #item.name="{ item }">
          <div class="d-flex align-center ga-2">
            <span>{{ item.name }}</span>
            <v-chip v-if="item.ephemeral" size="x-small" variant="tonal" color="info">{{ $t('servers.ephemeral') }}</v-chip>
            <v-chip v-if="item.cloneAlarm" size="x-small" color="error" variant="flat" data-test="clone-alarm">{{ $t('servers.cloneAlarm') }}</v-chip>
            <!-- FR-20.51 (P3-7): what the server says of this org: its database went back, its numbering is locked. -->
            <v-chip v-if="item.orgState?.wentBack" size="x-small" color="error" variant="tonal" :title="$t('servers.wentBackHint')" data-test="went-back">{{ $t('servers.wentBack') }}</v-chip>
            <!-- FR-20.101 (P3-8): what the server's health and its mirror say needs a person. -->
            <v-chip v-for="a in item.alarms ?? []" :key="a.kind + (a.orgId ?? '')" size="x-small" color="warning" variant="tonal" :data-test="'alarm-' + a.kind">{{ alarmText(a) }}</v-chip>
            <v-chip
              v-if="item.orgState?.numbering"
              size="x-small"
              color="warning"
              variant="tonal"
              :title="te(`servers.lastNumbers.reason.${item.orgState.numbering.reason}`) ? $t(`servers.lastNumbers.reason.${item.orgState.numbering.reason}`) : item.orgState.numbering.reason"
              data-test="numbering-locked"
            >{{ $t('servers.numberingLocked') }}</v-chip>
          </div>
          <div class="text-caption text-medium-emphasis"><code>{{ item.id }}</code></div>
        </template>
        <template #item.linkLevel="{ item }">
          <v-chip size="small" variant="tonal" :color="item.linkLevel === 'full' ? 'primary' : undefined">
            {{ $t(`servers.linkLevel.${item.linkLevel}`) }}
          </v-chip>
        </template>
        <template #item.status="{ item }">
          <v-chip :color="item.status === 'active' ? 'success' : 'error'" size="small" variant="tonal">
            {{ item.status === 'active' ? $t('common.active') : $t('servers.revoked') }}
          </v-chip>
        </template>
        <template #item.os="{ item }">
          {{ item.os?.platform ? `${item.os.platform} ${item.os.version ?? ''}`.trim() : '—' }}
        </template>
        <template #item.version="{ item }">{{ item.health?.appVersion || item.versions?.app || '—' }}</template>
        <template #item.connected="{ item }">
          <div class="d-flex ga-1">
            <v-chip v-for="ch in ['interactive', 'bulk']" :key="ch" size="x-small" variant="tonal" :color="item.connected?.[ch] ? 'success' : undefined">
              {{ ch === 'interactive' ? 'I' : 'B' }} {{ item.connected?.[ch] ? $t('servers.live') : '—' }}
            </v-chip>
          </div>
        </template>
        <template #item.health="{ item }">
          <span v-if="item.health">
            <span v-if="typeof item.health.diskFreeBytes === 'number'">{{ $t('servers.diskFree', { gb: (item.health.diskFreeBytes / 2 ** 30).toFixed(1) }) }}</span>
            <span v-if="item.health.apiOk === false" class="text-error"> · {{ $t('servers.apiDown') }}</span>
            <!-- FR-20.20, #952: an update that installs, waits (the alarm after seven nights kept out) or fails (its next try). -->
            <span v-if="updateLine(item.health.update, t)" :class="updateAlarmed(item.health.update) ? 'text-error' : undefined" data-test="update-line"> · {{ updateLine(item.health.update, t) }}</span>
            <!-- #373: replaced libraries the night restart waits to load, once open tills kept it out seven nights. -->
            <span v-if="item.health.nightRestart?.alarm" class="text-error" data-test="restart-alarm"> · {{ $t(item.os?.platform === 'windows' ? 'servers.restartAlarmWindows' : 'servers.restartAlarm', { n: item.health.nightRestart.blockedNights }) }}</span>
            <span v-if="errorsLine(item.health.errorAnswers, t)" data-test="error-answers"> · {{ errorsLine(item.health.errorAnswers, t) }}</span>
          </span>
          <span v-else class="text-medium-emphasis">—</span>
        </template>
        <template #item.relays="{ item }">
          <template v-if="item.status === 'active'">
            <v-switch
              v-for="kind in RELAY_KINDS"
              :key="kind"
              :model-value="!!item.relays?.[kind]"
              :label="$t(kind === 'mail' ? 'servers.relayMail' : 'servers.relayDocuments')"
              :hint="relayChosen(item, kind) ? '' : $t('servers.relayDefault')"
              :persistent-hint="!relayChosen(item, kind)"
              :loading="relayBusy === item.id + ':' + kind"
              :disabled="!manages"
              density="compact"
              color="primary"
              :data-test="'relay-' + kind"
              @update:model-value="v => setRelay(item, kind, !!v)"
            />
          </template>
        </template>
        <template #item.lastSeenAt="{ item }">
          {{ item.lastSeenAt ? formatDateTime(item.lastSeenAt) : '—' }}
        </template>
        <template #item.actions="{ item }">
          <v-btn
            v-cap="'servers.manage'"
            v-if="item.status === 'active' && item.linkLevel === 'full' && !(move && LIVE.includes(move.state)) && (!mirror || mirror.home === 'global')"
            size="small"
            variant="text"
            color="primary"
            data-test="move-here"
            @click="openMove(item)"
          >
            {{ $t('servers.move.action') }}
          </v-btn>
          <v-btn
            v-cap="'servers.manage'"
            v-if="item.status === 'active' && mirror?.home === item.id && !(move && LIVE.includes(move.state))"
            size="small"
            variant="text"
            color="primary"
            data-test="move-back"
            @click="openMoveBack(item)"
          >
            {{ $t('servers.moveBack.action') }}
          </v-btn>
          <v-btn
            v-cap="'servers.manage'"
            v-if="mirror?.home === item.id && !item.connected?.interactive && !item.connected?.bulk && !(move && LIVE.includes(move.state))"
            size="small"
            variant="text"
            color="error"
            data-test="promote"
            @click="openPromote(item)"
          >
            {{ $t('servers.promote.action') }}
          </v-btn>
          <v-btn
            v-cap="'servers.manage'"
            v-if="item.status === 'active' && mirror?.home === item.id && item.orgState?.wentBack && item.connected?.interactive && item.connected?.bulk && !(move && LIVE.includes(move.state))"
            size="small"
            variant="text"
            color="warning"
            data-test="reseed"
            @click="openReseed(item)"
          >
            {{ $t('servers.reseed.action') }}
          </v-btn>
          <v-btn
            v-cap="'servers.manage'"
            v-if="item.status === 'active'"
            size="small"
            variant="text"
            color="error"
            data-test="remove-server"
            @click="openRemove(item)"
          >
            {{ $t('servers.remove') }}
          </v-btn>
        </template>
      </v-data-table>
      <p class="text-caption text-medium-emphasis mt-2">{{ $t('servers.relayWhat') }}</p>
      <p class="text-caption text-medium-emphasis mt-1">{{ $t('servers.relayDocumentsWhat') }}</p>
    </template>

    <!-- ── Add a server: a code for the master's setup ──────────────────────────────────────── -->
    <v-dialog v-model="addOpen" max-width="520" @after-leave="stopPolling">
      <v-card>
        <v-card-title>{{ $t('servers.add') }}</v-card-title>
        <v-card-text>
          <div v-if="minted">
            <p class="text-body-2 mb-3">{{ $t('servers.addHint') }}</p>
            <div class="text-center py-2">
              <div class="text-h3 font-weight-bold" style="letter-spacing: .15em" data-test="server-code">{{ minted.code }}</div>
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
            <div class="text-caption text-medium-emphasis">
              {{ countdownSeconds > 0 ? $t('servers.expiresIn', { time: countdownLabel }) : $t('servers.expired') }}
            </div>
          </div>
          <div v-else class="text-center py-6">
            <v-progress-circular indeterminate color="primary" />
          </div>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="addOpen = false">{{ $t('common.close') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- ── Promote lgrai.app's copy (FR-20.81): evidence, not a confirmation ───────────────── -->
    <v-dialog v-model="promoteOpen" max-width="620">
      <v-card>
        <v-card-title class="text-wrap">{{ $t('servers.promote.title', { org: appStore.currentOrg?.name ?? '' }) }}</v-card-title>
        <v-card-text>
          <p class="text-body-2 mb-3">{{ $t('servers.promote.intro') }}</p>
          <div v-if="!promotePre" class="text-center py-4"><v-progress-circular indeterminate color="primary" /></div>
          <template v-else>
            <v-list density="compact" class="py-0" data-test="promote-checks">
              <v-list-item v-for="c in promotePre.checks" :key="c.name">
                <template #prepend>
                  <v-icon :color="c.ok ? 'success' : 'error'" size="small">{{ c.ok ? 'mdi-check-circle' : 'mdi-close-circle' }}</v-icon>
                </template>
                <v-list-item-title class="text-body-2 text-wrap">{{ $t(`servers.promote.check.${c.name}`) }}</v-list-item-title>
                <v-list-item-subtitle v-if="!c.ok && c.detail" class="text-wrap">{{ c.detail }}</v-list-item-subtitle>
              </v-list-item>
            </v-list>
            <v-alert type="warning" variant="tonal" density="compact" class="my-3" data-test="promote-loss">
              {{ promotePre.lossFrom ? $t('servers.promote.loss', { when: formatDateTime(promotePre.lossFrom) }) : $t('servers.promote.lossUnknown') }}
              <div v-if="promotePre.files.referenced > promotePre.files.held" class="mt-1">{{ $t('servers.promote.files', { missing: promotePre.files.referenced - promotePre.files.held }) }}</div>
            </v-alert>
            <v-alert v-if="moveTarget?.linkLevel !== 'full'" type="info" variant="tonal" density="compact" class="my-3" data-test="promote-sends-all">{{ $t('servers.promote.sendsAll') }}</v-alert>
            <div class="text-subtitle-2">{{ $t('servers.promote.hardware') }}</div>
            <v-radio-group v-model="promoteHardware" density="compact" hide-details>
              <v-radio value="off" :label="$t('servers.promote.hardwareOff')" data-test="hardware-off" />
              <v-radio value="destroyed" :label="$t('servers.promote.hardwareDestroyed')" data-test="hardware-destroyed" />
            </v-radio-group>
            <p v-if="promoteHardware === 'off' && !promotePre.silentLongEnough" class="text-caption text-error mt-1">
              {{ $t('servers.promote.silence', { since: promotePre.silenceSince ? formatDateTime(promotePre.silenceSince) : '—' }) }}
            </p>
            <v-checkbox v-model="promoteTills" :label="$t('servers.promote.tills')" density="compact" hide-details data-test="tills-disconnected" />
            <v-text-field v-model="promoteSlug" :label="$t('servers.promote.slug', { slug: appStore.currentOrg?.slug ?? '' })" density="compact" class="mt-2" data-test="promote-slug" />
          </template>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="promoteOpen = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn color="error" :disabled="!canPromote" :loading="moveBusy" data-test="start-promote" @click="startPromote">{{ $t('servers.promote.start') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- ── Re-seed a server from lgrai.app's copy (FR-20.71): its database went back ───────── -->
    <v-dialog v-model="reseedOpen" max-width="620">
      <v-card>
        <v-card-title class="text-wrap">{{ $t('servers.reseed.title', { name: moveTarget?.name ?? '' }) }}</v-card-title>
        <v-card-text>
          <p class="text-body-2 mb-3">{{ $t('servers.reseed.intro') }}</p>
          <div v-if="!reseedPre" class="text-center py-4"><v-progress-circular indeterminate color="primary" /></div>
          <template v-else>
            <v-list density="compact" class="py-0" data-test="reseed-checks">
              <v-list-item v-for="c in reseedPre.checks" :key="c.name">
                <template #prepend>
                  <v-icon :color="c.ok ? 'success' : 'error'" size="small">{{ c.ok ? 'mdi-check-circle' : 'mdi-close-circle' }}</v-icon>
                </template>
                <v-list-item-title class="text-body-2 text-wrap">{{ $t(`servers.reseed.check.${c.name}`) }}</v-list-item-title>
                <v-list-item-subtitle v-if="!c.ok && c.detail" class="text-wrap">{{ c.detail }}</v-list-item-subtitle>
              </v-list-item>
            </v-list>
            <v-alert type="warning" variant="tonal" density="compact" class="my-3" data-test="reseed-warning">
              {{ $t('servers.reseed.warn') }}
              <div v-if="reseedPre.lastPageAt" class="mt-1">{{ $t('servers.reseed.asOf', { when: formatDateTime(reseedPre.lastPageAt) }) }}</div>
              <div v-if="reseedPre.files.referenced > reseedPre.files.held" class="mt-1">{{ $t('servers.reseed.files', { missing: reseedPre.files.referenced - reseedPre.files.held }) }}</div>
            </v-alert>
            <v-text-field v-model="reseedSlug" :label="$t('servers.promote.slug', { slug: appStore.currentOrg?.slug ?? '' })" density="compact" data-test="reseed-slug" />
          </template>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="reseedOpen = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn color="warning" :disabled="!canReseed" :loading="moveBusy" data-test="start-reseed" @click="startReseed">{{ $t('servers.reseed.start') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- ── Move the org here (FR-20.79): every check at once, then the move ───────────────── -->
    <v-dialog v-model="moveOpen" max-width="620">
      <v-card>
        <v-card-title class="text-wrap">{{ moveBack ? $t('servers.moveBack.title', { org: appStore.currentOrg?.name ?? '' }) : $t('servers.move.title', { org: appStore.currentOrg?.name ?? '', name: moveTarget?.name }) }}</v-card-title>
        <v-card-text>
          <p class="text-body-2 mb-3">{{ moveBack ? $t('servers.moveBack.intro') : $t('servers.move.intro') }}</p>
          <div v-if="!preflight" class="text-center py-4">
            <v-progress-circular indeterminate color="primary" />
            <div class="text-caption mt-2">{{ $t('servers.move.checking') }}</div>
          </div>
          <template v-else>
            <div class="text-subtitle-2 mb-1">{{ $t('servers.move.checksTitle') }}</div>
            <v-list density="compact" class="py-0" data-test="move-checks">
              <v-list-item v-for="c in shownChecks" :key="c.name" :data-test="'check-' + c.name">
                <template #prepend>
                  <v-icon :color="c.ok ? 'success' : 'error'" size="small">{{ c.ok ? 'mdi-check-circle' : 'mdi-close-circle' }}</v-icon>
                </template>
                <v-list-item-title class="text-body-2 text-wrap">{{ $t(`servers.${moveBack ? 'moveBack' : 'move'}.check.${c.name}`) }}</v-list-item-title>
                <v-list-item-subtitle v-if="!c.ok && c.detail" class="text-wrap">{{ c.detail }}</v-list-item-subtitle>
              </v-list-item>
            </v-list>
            <!-- A move back: files the server cannot send stop it, unless the admin leaves them behind. -->
            <template v-if="moveBack">
              <p v-if="mirror && !mirror.files" class="text-caption text-medium-emphasis mt-2">{{ $t('servers.moveBack.filesNote') }}</p>
              <v-checkbox
                v-if="filesBlocking"
                v-model="allowMissingFiles"
                :label="$t('servers.moveBack.allowMissingFiles')"
                density="compact"
                hide-details
                data-test="allow-missing-files"
              />
            </template>
            <template v-if="preflight.missingCredentials?.length">
              <div class="text-subtitle-2 mt-3">{{ $t('servers.move.missingTitle') }}</div>
              <p class="text-caption text-medium-emphasis mb-1">{{ $t('servers.move.missingHint') }}</p>
              <v-checkbox
                v-for="p in preflight.missingCredentials"
                :key="p.identityId"
                v-model="allowMissing"
                :value="p.identityId"
                :label="p.email ? `${p.name} (${p.email})` : p.name"
                density="compact"
                hide-details
                data-test="allow-missing"
              />
            </template>
          </template>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="moveOpen = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn color="primary" :disabled="!canStart" :loading="moveBusy" data-test="start-move" @click="startMove">{{ moveBack ? $t('servers.moveBack.start') : $t('servers.move.start') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- ── Take this org off a server ──────────────────────────────────────────────────────── -->
    <v-dialog v-model="removeOpen" max-width="520">
      <v-card>
        <v-card-title>{{ $t('servers.removeTitle', { name: removeTarget?.name }) }}</v-card-title>
        <v-card-text>
          <p class="text-body-2 mb-3">{{ $t('servers.removeHint') }}</p>
          <v-text-field
            v-model="removeReason"
            :label="$t('servers.removeReason')"
            density="compact"
            variant="outlined"
            maxlength="200"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="removeOpen = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn color="error" :loading="saving" data-test="confirm-remove" @click="handleRemove">{{ $t('servers.remove') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<script setup lang="ts">
import { formatDate, formatDateTime, formatNumber } from 'ui-shared/format'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useNodeAlarms } from 'ui-shared/composables/useNodeAlarms'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { useAccess } from 'ui-shared/access/useAccess'
import { announceHomeChanged } from 'ui-shared/composables/useHomeChanged'
import { useAppStore } from '../../store/app.store'
import FencedExports from './FencedExports.vue'
import LastNumbersCard from './LastNumbersCard.vue'
import MoveBackWaiting from './MoveBackWaiting.vue'
import MirrorCopy from './MirrorCopy.vue'
import WayBackCard from './WayBackCard.vue'
import type { MirrorFiles, ServerRow } from './servers.types'
import { updateAlarmed, updateLine } from './update-line'
import { errorsLine } from './server-lines'

/**
 * The Servers page (FR-20.2, plan step P2-1): the shop servers (masters) registered for this org,
 * a code to register another, and taking the org off one.
 *
 * ⚠ Gated SERVER-SIDE (`admin.settings`), like the Desktops page: portal routes have no client
 * guard. On a master every `/nodes` route is 404, and the page says servers are managed on
 * lgrai.app instead of showing an error.
 *
 * A plain `v-data-table`: an org has a handful of servers, never a page of them.
 *
 * FR-20.79 (P3-6a): "Move here" on a server linked at Full runs the move's preflight (every check
 * at once, the people without a local password the admin may let through), starts it, and the
 * banner follows it to the end. The server decides everything; the page only shows it.
 */

const { t, te } = useI18n()
// FR-27.7: what changes a server (relays, mirrored files, moves, codes) takes `servers.manage`; `servers.view` reads.
const { can } = useAccess()
const manages = computed(() => can('servers.manage'))
const { alarmText } = useNodeAlarms()
const appStore = useAppStore()
const { showSnackbar } = useSnackbar()

const base = () => `${appStore.orgUrl()}/nodes`
const items = ref<ServerRow[]>([])
const loading = ref(false)
const includeRevoked = ref(false)
const notHere = ref(false)

const headers = computed(() => [
  { title: t('servers.name'), key: 'name' },
  { title: t('servers.linkLevelLabel'), key: 'linkLevel' },
  { title: t('servers.status'), key: 'status' },
  { title: t('servers.os'), key: 'os', sortable: false },
  { title: t('servers.version'), key: 'version', sortable: false },
  { title: t('servers.connected'), key: 'connected', sortable: false },
  { title: t('servers.health'), key: 'health', sortable: false },
  { title: t('servers.lastSeen'), key: 'lastSeenAt' },
  { title: t('servers.relays'), key: 'relays', sortable: false },
  { title: '', key: 'actions', sortable: false, align: 'end' as const },
])

/**
 * FR-20.59 (P2-6, P2-6b): whether lgrai.app sends this org's mail, and reads its documents, on the
 * server's behalf. The page says what leaves the building before either is turned on (FR-20.90).
 */
const RELAY_KINDS = ['mail', 'documents'] as const
/** Whether this org's admin chose the relay; else it follows the link level. */
const relayChosen = (item: ServerRow, kind: (typeof RELAY_KINDS)[number]) =>
  !!(kind === 'mail' ? item.relays?.mailChosen : item.relays?.documentsChosen)
const relayBusy = ref<string | null>(null)
async function setRelay(item: any, kind: (typeof RELAY_KINDS)[number], on: boolean) {
  relayBusy.value = `${item.id}:${kind}`
  try {
    const { data } = await httpClient.put(`${base()}/${item.id}/relays`, { [kind]: on })
    Object.assign(item, { relays: data.node?.relays })
  } finally {
    relayBusy.value = null
  }
}

/**
 * FR-20.69 (P3-3): the org's files on lgrai.app's mirror while one of its servers is its home, and
 * the org's choice to keep them there too or its records only.
 */
const mirror = ref<MirrorFiles | null>(null)
const mirrorBusy = ref(false)
async function loadMirror() {
  try {
    mirror.value = (await httpClient.get(`${base()}/mirror`)).data.mirror
  } catch {
    mirror.value = null
  }
}
async function setMirrorFiles(on: boolean) {
  mirrorBusy.value = true
  try {
    mirror.value = (await httpClient.put(`${base()}/mirror`, { files: on })).data.mirror
    showSnackbar(t('servers.files.saved'), 'success')
  } finally {
    mirrorBusy.value = false
  }
}

// ── FR-20.72 (P3-4a): the org's address ──────────────────────────────────────────────────────
const address = ref<any | null>(null)
const addressBusy = ref(false)
async function loadAddress() {
  try {
    address.value = (await httpClient.get(`${appStore.orgUrl()}/address`)).data
  } catch {
    address.value = null
  }
}
async function requestAddress() {
  addressBusy.value = true
  try {
    address.value = (await httpClient.post(`${appStore.orgUrl()}/address`)).data
    showSnackbar(t('servers.address.requested'), 'success')
  } finally {
    addressBusy.value = false
  }
}

async function readNodes() {
  const { data } = await httpClient.get(base(), { params: { size: 100, ...(includeRevoked.value ? { includeRevoked: 'true' } : {}) } })
  items.value = data.nodes ?? []
}

async function load() {
  void loadMove()
  void loadMirror()
  void loadAddress()
  void fencedExports.value?.load()
  loading.value = true
  try {
    await readNodes()
  } catch (e: any) {
    if (e?.response?.status === 404) notHere.value = true
  } finally {
    loading.value = false
  }
}
onMounted(load)
// FR-20.153: while an ask stands, or a way back is made, the page follows what the server says of it.
const askTimer = setInterval(() => {
  if (items.value.some(n => n.wayBack?.asked || n.wayBack?.goingBack)) readNodes().catch(() => { /* read again at the next look */ })
}, 10_000)
onUnmounted(() => clearInterval(askTimer))
watch(includeRevoked, load)

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    showSnackbar(t('common.copied'), 'success')
  } catch { /* the code stays on screen */ }
}

// ── Add ─────────────────────────────────────────────────────────────────────────────────────
const addOpen = ref(false)
const minted = ref<{ id: string; code: string; expiresAt: string } | null>(null)
const countdownSeconds = ref(0)
let countdownTimer: ReturnType<typeof setInterval> | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null
const countdownPercent = computed(() => Math.max(0, Math.min(100, (countdownSeconds.value / 600) * 100)))
const countdownLabel = computed(() => `${Math.floor(countdownSeconds.value / 60)}:${String(countdownSeconds.value % 60).padStart(2, '0')}`)

async function openAdd() {
  minted.value = null
  addOpen.value = true
  try {
    minted.value = (await httpClient.post(`${base()}/enrollment-codes`, {})).data
  } catch {
    addOpen.value = false
    return
  }
  const expiry = new Date(minted.value!.expiresAt).getTime()
  const tick = () => { countdownSeconds.value = Math.max(0, Math.round((expiry - Date.now()) / 1000)) }
  tick()
  countdownTimer = setInterval(tick, 1000)
  // Closes by itself once the server's setup has used the code.
  pollTimer = setInterval(async () => {
    if (!minted.value) return
    try {
      const { data } = await httpClient.get(`${base()}/enrollment-codes/${minted.value.id}`)
      if (data.state === 'used') {
        showSnackbar(t('servers.registered', { name: data.usedBy ?? '' }), 'success', 6000)
        addOpen.value = false
        await load()
      }
    } catch { /* transient: the countdown keeps running */ }
  }, 3000)
}

function stopPolling() {
  if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null }
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
  minted.value = null
}
onUnmounted(() => {
  stopPolling()
  if (moveTimer) { clearInterval(moveTimer); moveTimer = null }
})

// ── Move here (FR-20.79) ────────────────────────────────────────────────────────────────────
interface MoveRow {
  id: string
  kind?: string
  state: string
  to: string
  endedAt?: string | null
  error?: string | null; errorCode?: string | null // #1387: errorCode, the server's refusal by code (servers.move.failure.<code>)
  waiting?: { on: string } | null
  /** A re-seed (P3-7): what the server held before, and what of it lgrai.app's copy lacked. */
  replaced?: { documents: number; onlyThere: number; sales: number; salesNumbers: string[] } | null
}
interface Preflight { ok: boolean; checks: Array<{ name: string; ok: boolean; detail?: string }>; missingCredentials?: Array<{ identityId: string; name: string; email?: string }> }

const LIVE = ['freezing', 'copying', 'verifying', 'flipped']
const ABORTABLE = ['freezing', 'copying', 'verifying']
const moveBase = () => `${appStore.orgUrl()}/moves`
const move = ref<MoveRow | null>(null)
const moveOpen = ref(false)
const moveTarget = ref<ServerRow | null>(null)
const preflight = ref<Preflight | null>(null)
const allowMissing = ref<string[]>([])
/** FR-20.80 (P3-6c): the dialog is a move back to lgrai.app, and files may be left behind. */
const moveBack = ref(false)
const allowMissingFiles = ref(false)
const moveBusy = ref(false)
let moveTimer: ReturnType<typeof setInterval> | null = null

const nodeName = (id: string) => items.value.find(i => i.id === id)?.name ?? id
/** A live move, or one that ended within a day. */
const moveShown = computed(() => !!move.value && (LIVE.includes(move.value.state) || (!!move.value.endedAt && Date.now() - new Date(move.value.endedAt).getTime() < 24 * 3600_000)))
/** The credentials check is the admin's to settle here: every person listed, ticked. */
const shownChecks = computed(() => (preflight.value?.checks ?? []).map(c => (
  c.name === 'credentials' ? { ...c, ok: credentialsSettled.value }
    : c.name === 'files' && moveBack.value ? { ...c, ok: c.ok || allowMissingFiles.value }
      : c
)))
/** A move back that files the server cannot send stand in the way of. */
const filesBlocking = computed(() => !!preflight.value?.checks.find(c => c.name === 'files' && !c.ok))
const credentialsSettled = computed(() => (preflight.value?.missingCredentials ?? []).every(p => allowMissing.value.includes(p.identityId)))
const canStart = computed(() => !!preflight.value && shownChecks.value.every(c => c.ok))

let wasLive: boolean | null = null
async function loadMove() {
  try {
    const { data } = await httpClient.get(`${moveBase()}/current`)
    move.value = data.move
  } catch { move.value = null }
  const live = !!move.value && LIVE.includes(move.value.state)
  // A move starting or ending changes where the org is written: the banner above looks again now.
  if (wasLive !== null && live !== wasLive) announceHomeChanged()
  wasLive = live
  if (live && !moveTimer) moveTimer = setInterval(loadMove, 3000)
  if (!live && moveTimer) {
    clearInterval(moveTimer)
    moveTimer = null
    if (move.value?.state === 'done') {
      showSnackbar(
        move.value.kind === 'promote' ? t('servers.promote.done')
          : move.value.kind === 'to_global' ? t('servers.moveBack.done')
            : move.value.kind === 'reseed' ? t('servers.reseed.done', { name: nodeName(move.value.to) })
              : t('servers.move.done', { name: nodeName(move.value.to) }),
        'success',
        6000,
      )
      // Where the org lives changed: the files card, the actions and the numbering follow.
      void loadMirror()
      void lastNumbersCard.value?.reload()
    }
  }
}

// ── Promote lgrai.app's copy (FR-20.81) ────────────────────────────────────────────────────
interface PromotePre {
  ok: boolean
  checks: Array<{ name: string; ok: boolean; detail?: string }>
  lossFrom: string | null
  silenceSince: string | null
  silentLongEnough: boolean
  files: { referenced: number; held: number }
}
const promoteOpen = ref(false)
const promotePre = ref<PromotePre | null>(null)
const promoteHardware = ref<'off' | 'destroyed' | null>(null)
const promoteTills = ref(false)
const promoteSlug = ref('')
const canPromote = computed(() =>
  !!promotePre.value?.ok && !!promoteHardware.value && promoteTills.value && promoteSlug.value === appStore.currentOrg?.slug
  && (promoteHardware.value === 'destroyed' || promotePre.value.silentLongEnough))

async function openPromote(item: ServerRow) {
  moveTarget.value = item
  promotePre.value = null
  promoteHardware.value = null
  promoteTills.value = false
  promoteSlug.value = ''
  promoteOpen.value = true
  try {
    promotePre.value = (await httpClient.post(`${moveBase()}/promote/preflight`, {})).data
  } catch {
    promoteOpen.value = false
  }
}

async function startPromote() {
  moveBusy.value = true
  try {
    const { data } = await httpClient.post(`${moveBase()}/promote`, { hardware: promoteHardware.value, tillsDisconnected: promoteTills.value, slug: promoteSlug.value })
    move.value = data.move
    promoteOpen.value = false
    showSnackbar(t('servers.promote.started'), 'warning')
    await loadMove()
  } catch (e: any) {
    if (e?.response?.data?.checks) promotePre.value = { ...(promotePre.value as PromotePre), checks: e.response.data.checks, ok: false }
    else showSnackbar(e?.response?.data?.message ?? t('common.operationFailed'), 'error')
  } finally {
    moveBusy.value = false
  }
}

// ── Re-seed a server from lgrai.app's copy (FR-20.71, P3-7) ─────────────────────────────────
interface ReseedPre {
  ok: boolean
  checks: Array<{ name: string; ok: boolean; detail?: string }>
  lastPageAt: string | null
  files: { referenced: number; held: number }
}
const reseedOpen = ref(false)
const reseedPre = ref<ReseedPre | null>(null)
const reseedSlug = ref('')
const canReseed = computed(() => !!reseedPre.value?.ok && reseedSlug.value === appStore.currentOrg?.slug)

async function openReseed(item: ServerRow) {
  moveTarget.value = item
  reseedPre.value = null
  reseedSlug.value = ''
  reseedOpen.value = true
  try {
    reseedPre.value = (await httpClient.post(`${moveBase()}/reseed/preflight`, {})).data
  } catch {
    reseedOpen.value = false
  }
}

async function startReseed() {
  moveBusy.value = true
  try {
    const { data } = await httpClient.post(`${moveBase()}/reseed`, { slug: reseedSlug.value })
    move.value = data.move
    reseedOpen.value = false
    showSnackbar(t('servers.reseed.started'), 'warning')
    await loadMove()
  } catch (e: any) {
    if (e?.response?.data?.checks) reseedPre.value = { ...(reseedPre.value as ReseedPre), checks: e.response.data.checks, ok: false }
    else showSnackbar(e?.response?.data?.message ?? t('common.operationFailed'), 'error')
  } finally {
    moveBusy.value = false
  }
}

// ── The site's last numbers, after a promotion (FR-20.81): LastNumbersCard loads itself ──────
const lastNumbersCard = ref<InstanceType<typeof LastNumbersCard> | null>(null)

const fencedExports = ref<InstanceType<typeof FencedExports> | null>(null)

async function openMoveBack(item: ServerRow) {
  moveTarget.value = item
  moveBack.value = true
  preflight.value = null
  allowMissing.value = []
  allowMissingFiles.value = false
  moveOpen.value = true
  try {
    preflight.value = (await httpClient.post(`${moveBase()}/preflight`, { to: 'global' })).data
  } catch {
    moveOpen.value = false
  }
}

async function openMove(item: ServerRow) {
  moveTarget.value = item
  moveBack.value = false
  preflight.value = null
  allowMissing.value = []
  moveOpen.value = true
  try {
    preflight.value = (await httpClient.post(`${moveBase()}/preflight`, { nodeId: item.id })).data
  } catch {
    moveOpen.value = false
  }
}

async function startMove() {
  if (!moveTarget.value) return
  moveBusy.value = true
  try {
    const { data } = await httpClient.post(`${moveBase()}/`, moveBack.value
      ? { to: 'global', allowMissingFiles: allowMissingFiles.value }
      : { nodeId: moveTarget.value.id, allowMissing: allowMissing.value })
    move.value = data.move
    moveOpen.value = false
    showSnackbar(t('servers.move.started'), 'success')
    await loadMove()
  } catch (e: any) {
    // The checks changed under the dialog: show them as the server sees them now.
    if (e?.response?.data?.checks) preflight.value = { ok: false, checks: e.response.data.checks, missingCredentials: e.response.data.missingCredentials ?? [] }
  } finally {
    moveBusy.value = false
  }
}

async function abortMove() {
  if (!move.value) return
  moveBusy.value = true
  try {
    await httpClient.post(`${moveBase()}/${move.value.id}/abort`, {})
    showSnackbar(t('servers.move.aborted'), 'success')
    await loadMove()
  } catch { /* the shared client shows the error */ } finally {
    moveBusy.value = false
  }
}

// ── Remove ──────────────────────────────────────────────────────────────────────────────────
const removeOpen = ref(false)
const removeTarget = ref<ServerRow | null>(null)
const removeReason = ref('')
const saving = ref(false)

function openRemove(item: ServerRow) {
  removeTarget.value = item
  removeReason.value = ''
  removeOpen.value = true
}

async function handleRemove() {
  if (!removeTarget.value) return
  saving.value = true
  try {
    await httpClient.post(`${base()}/${removeTarget.value.id}/revoke`, removeReason.value ? { reason: removeReason.value } : {})
    showSnackbar(t('servers.removed', { name: removeTarget.value.name }), 'success')
    removeOpen.value = false
    await load()
  } catch { /* the shared client shows the error */ } finally {
    saving.value = false
  }
}
</script>
