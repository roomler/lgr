<template>
  <v-container>
    <h1 class="text-h5 mb-2">{{ $t('serverStatus.title') }}</h1>
    <p class="text-body-2 text-medium-emphasis mb-4">{{ $t('serverStatus.intro') }}</p>

    <v-alert v-if="elsewhere" type="info" variant="tonal" data-test="server-elsewhere">
      {{ $t('serverStatus.elsewhere') }}
      <router-link to="/settings/servers">{{ $t('servers.title') }}</router-link>
    </v-alert>
    <v-progress-linear v-else-if="loading && !s" indeterminate />

    <template v-if="s">
      <v-alert v-if="!s.supervisor || !s.supervisor.fresh" type="warning" variant="tonal" class="mb-3" data-test="server-stale">
        {{ s.supervisor?.writtenAt ? $t('serverStatus.stale', { when: when(s.supervisor.writtenAt) }) : $t('serverStatus.noSupervisor') }}
      </v-alert>

      <!-- B42: the old copy the organization left on this server when it moved away, and its removal asked for here. -->
      <v-alert v-if="oldCopyGone" type="info" variant="tonal" class="mb-3" data-test="old-copy-gone">{{ $t('serverStatus.oldCopy.gone') }}</v-alert>
      <v-card v-else-if="oldCopySaid" variant="outlined" class="mb-3" data-test="server-old-copy">
        <v-card-title class="text-subtitle-1">{{ $t('serverStatus.oldCopy.title') }}</v-card-title>
        <v-card-text>
          <template v-if="oldCopySaid.open">
            <p class="text-body-2 mb-1" data-test="old-copy-open">{{ oldCopySaid.open.line }}</p>
            <p v-if="oldCopySaid.open.tried" class="text-caption text-medium-emphasis mb-2">{{ oldCopySaid.open.tried }}</p>
          </template>
          <template v-else-if="oldCopySaid.state === 'removable'">
            <p class="text-body-2 mb-2">{{ $t('serverStatus.oldCopy.intro') }}</p>
            <p class="text-body-2 mb-2">{{ $t('serverStatus.oldCopy.goes') }}</p>
            <p class="text-body-2 mb-2">{{ $t('serverStatus.oldCopy.stays') }}</p>
            <p class="text-body-2 mb-2">{{ $t('serverStatus.oldCopy.asksFirst') }}</p>
            <p class="text-body-2 mb-2">{{ $t('serverStatus.oldCopy.after') }}</p>
            <v-btn v-cap="'servers.manage'" size="small" color="error" variant="tonal" prepend-icon="mdi-delete-outline" data-test="old-copy-ask" @click="askOldCopy">{{ $t('serverStatus.oldCopy.action') }}</v-btn>
          </template>
          <p v-else-if="oldCopySaid.state === 'moving'" class="text-body-2 mb-2">{{ $t('serverStatus.oldCopy.moving') }}</p>
          <template v-else-if="oldCopySaid.state === 'fenced'">
            <p class="text-body-2 mb-2">{{ $t('serverStatus.oldCopy.fenced') }}</p>
            <p v-for="line in oldCopySaid.sent" :key="line" class="text-body-2 mb-2" data-test="old-copy-sent">{{ line }}</p>
            <LeftOutList v-if="oldCopySaid.leftOutUrl" :url="oldCopySaid.leftOutUrl" class="mb-2" />
          </template>
          <p v-else-if="oldCopySaid.state === 'nothing_here'" class="text-body-2 mb-2">{{ $t('serverStatus.oldCopy.nothingHere') }}</p>
          <template v-if="oldCopySaid.last">
            <div class="text-subtitle-2 mt-3">{{ $t('serverStatus.oldCopy.lastTitle') }}</div>
            <p class="text-body-2 mb-1" data-test="old-copy-last">{{ oldCopySaid.last.line }}</p>
            <p v-if="oldCopySaid.last.tried" class="text-caption text-medium-emphasis mb-2" data-test="old-copy-last-tried">{{ oldCopySaid.last.tried }}</p>
            <template v-if="oldCopySaid.last.removed">
              <p class="text-body-2 mb-1">{{ oldCopySaid.last.removed }}</p>
              <v-table v-if="oldCopySaid.last.rows.length" density="compact" data-test="old-copy-documents">
                <tbody>
                  <tr v-for="d in oldCopySaid.last.rows" :key="d.name"><td>{{ d.name }}</td><td class="text-right">{{ d.count }}</td></tr>
                </tbody>
              </v-table>
            </template>
          </template>
        </v-card-text>
      </v-card>

      <v-row dense>
        <!-- The server itself (FR-20.98). -->
        <v-col cols="12" md="6">
          <v-card variant="outlined" data-test="server-machine">
            <v-card-title class="text-subtitle-1">{{ $t('serverStatus.machine') }}</v-card-title>
            <v-card-text>
              <dl class="kv">
                <dt>{{ $t('serverStatus.version') }}</dt><dd>{{ s.supervisor?.version ?? '—' }}</dd>
                <dt>{{ $t('serverStatus.supto') }}</dt><dd data-test="server-supto">{{ s.supervisor?.update?.supto ?? '—' }}</dd>
                <dt>{{ $t('serverStatus.uptime') }}</dt><dd>{{ s.supervisor?.uptimeSecs != null ? duration(s.supervisor.uptimeSecs) : '—' }}</dd>
                <dt>{{ $t('serverStatus.processes') }}</dt>
                <dd><v-chip v-for="c in s.supervisor?.children ?? []" :key="c.name" size="x-small" :color="c.state === 'running' ? 'success' : 'error'" variant="tonal" class="mr-1">{{ c.name }}: {{ c.state }}</v-chip></dd>
                <dt>{{ $t('serverStatus.disk') }}</dt><dd>{{ diskText }}</dd>
                <!-- FR-20 P1-2: mongod's version beside what its data is compatible with, and from the second day of a lag, why.
                     On the operator's own database the row says so. No row while the supervisor says nothing of it
                     (it was not read yet, or the supervisor is older than the routine).
                     ⚠ What the supervisor says in its own words is English: it stands in an element of its own
                     (`lang="en"`), never inside a translated sentence. -->
                <template v-if="databaseText">
                  <dt>{{ $t('serverStatus.database') }}</dt><dd data-test="server-database">{{ databaseText }}</dd>
                </template>
                <template v-if="databaseBehind">
                  <dt></dt>
                  <dd class="text-warning" data-test="server-database-behind">
                    {{ databaseBehind.text }}
                    <div v-if="databaseBehind.said" class="text-caption text-medium-emphasis" lang="en" data-test="server-database-said">{{ databaseBehind.said }}</div>
                  </dd>
                </template>
                <dt>{{ $t('serverStatus.oplog') }}</dt><dd data-test="server-oplog">{{ s.supervisor?.oplogWindowSecs != null ? duration(s.supervisor.oplogWindowSecs) : $t('serverStatus.oplogNotFull') }}</dd>
                <!-- FR-20.15: whether the history keeps its thirty days, and why not (none from a supervisor before it).
                     Red whenever something is wrong, except while it is being checked after a start.
                     ⚠ The database's own error is English: an element of its own (`lang="en"`), never in the sentence. -->
                <template v-if="retention">
                  <dt>{{ $t('serverStatus.oplogRetention') }}</dt>
                  <dd :class="retention.alarm ? 'text-error' : undefined" data-test="server-oplog-retention">
                    <span data-test="server-oplog-retention-text">{{ retention.text }}</span>
                    <div v-if="retention.error" class="text-caption text-medium-emphasis" lang="en" data-test="server-oplog-retention-error">{{ retention.error }}</div>
                  </dd>
                </template>
                <dt>{{ $t('serverStatus.update') }}</dt><dd :class="updateAlarmed(s.supervisor?.update) || s.supervisor?.update?.suptoWaiting ? 'text-error' : undefined">{{ updateText }}</dd>
                <!-- FR-20 P1-2: a version the server refused to switch to, with or without an offer from lgrai.app. -->
                <template v-if="refused">
                  <dt></dt>
                  <dd class="text-warning" data-test="server-update-refused">
                    {{ $t('serverStatus.updateRefused', { version: refused.version, when: refused.at ? when(refused.at) : '—', running: s.supervisor?.version ?? '—' }) }}
                    <div v-if="refused.reason" class="text-caption text-medium-emphasis" lang="en" data-test="server-update-refused-reason">{{ refused.reason }}</div>
                  </dd>
                </template>
                <!-- #1062: installed by a package that restarted nothing: it runs, and is watched, from the next start. -->
                <template v-if="s.supervisor?.waitsForRestart">
                  <dt></dt>
                  <dd class="text-warning" data-test="server-update-waits-restart">{{ $t('serverStatus.updateWaitsRestart', { version: s.supervisor.waitsForRestart, running: s.supervisor.homeVersion ?? s.supervisor.version ?? '—' }) }}</dd>
                </template>
                <!-- #356/#380: another machine at this server's LAN address; #373: the night restart open tills keep out. -->
                <template v-if="s.supervisor?.addressCheck">
                  <dt>{{ $t('serverStatus.address') }}</dt><dd :class="addressIsWrong(s.supervisor.addressCheck) ? 'text-error' : undefined" data-test="server-address">{{ addressText }}</dd>
                </template>
                <template v-if="s.supervisor?.nightRestart">
                  <dt>{{ $t('serverStatus.restart') }}</dt><dd :class="s.supervisor.nightRestart.alarm ? 'text-error' : undefined" data-test="server-restart">{{ restartText }}</dd>
                </template>
              </dl>
            </v-card-text>
          </v-card>
        </v-col>

        <!-- The link to lgrai.app, and this org's copy there. -->
        <v-col cols="12" md="6">
          <v-card variant="outlined" data-test="server-link">
            <v-card-title class="text-subtitle-1">{{ $t('serverStatus.link') }}</v-card-title>
            <v-card-text>
              <dl class="kv">
                <dt>{{ $t('serverStatus.linkLevel') }}</dt><dd>{{ linkText }}</dd>
                <dt>{{ $t('serverStatus.sockets') }}</dt>
                <dd>
                  <v-chip size="x-small" :color="s.supervisor?.uplink?.interactive === 'connected' ? 'success' : undefined" variant="tonal" class="mr-1">{{ $t('serverStatus.socketControl') }}: {{ s.supervisor?.uplink?.interactive ?? '—' }}</v-chip>
                  <v-chip size="x-small" :color="s.supervisor?.uplink?.bulk === 'connected' ? 'success' : undefined" variant="tonal">{{ $t('serverStatus.socketMirror') }}: {{ s.supervisor?.uplink?.bulk ?? '—' }}</v-chip>
                  <!-- #1850: the company's proxy refuses the server. The error itself stays with the server's administrator. -->
                  <div v-if="proxyCause" class="text-warning mt-1" data-test="server-proxy-cause">{{ proxyCause }}</div>
                </dd>
                <dt>{{ $t('serverStatus.pacing') }}</dt><dd>{{ pacingText }}</dd>
                <dt>{{ $t('serverStatus.journal') }}</dt><dd>{{ s.org.journalHead }}</dd>
                <dt>{{ $t('serverStatus.mirror') }}</dt><dd data-test="server-mirror">{{ mirrorText }}</dd>
                <dt>{{ $t('serverStatus.outbox') }}</dt><dd>{{ s.org.outboxQueued }}</dd>
              </dl>
            </v-card-text>
          </v-card>
        </v-col>

        <!-- The org on this server. -->
        <v-col cols="12" md="6">
          <v-card variant="outlined" data-test="server-org">
            <v-card-title class="text-subtitle-1">{{ $t('serverStatus.org') }}</v-card-title>
            <v-card-text>
              <dl class="kv">
                <dt>{{ $t('serverStatus.home') }}</dt><dd>{{ s.org.home?.here ? $t('serverStatus.homeHere', { state: s.org.home.state }) : $t('serverStatus.homeElsewhere') }}</dd>
                <dt>{{ $t('serverStatus.numbering') }}</dt><dd>{{ s.org.home?.numberingLocked ? $t('servers.numberingLocked') : $t('serverStatus.numberingOpen') }}</dd>
                <dt>{{ $t('serverStatus.backup') }}</dt><dd>{{ s.org.lastBackupAt ? when(s.org.lastBackupAt) : $t('servers.alarm.backup_none') }}</dd>
                <template v-if="backupRoom">
                  <dt>{{ $t('serverStatus.backupRoom') }}</dt>
                  <dd :class="backupRoom.none ? 'text-error' : 'text-warning'" data-test="server-backup-room">
                    {{ backupRoom.title }}
                    <div class="text-caption text-medium-emphasis">{{ backupRoom.hint }}</div>
                  </dd>
                </template>
                <dt>{{ $t('serverStatus.licence') }}</dt><dd>{{ licenceText }}</dd>
                <dt>{{ $t('serverStatus.desktops') }}</dt><dd>{{ $t('serverStatus.desktopsText', { online: s.org.desktops.online, active: s.org.desktops.active }) }}</dd>
              </dl>
              <div class="text-subtitle-2 mt-3">{{ $t('serverStatus.fiscal') }}</div>
              <div v-if="!s.org.fiscalDevices.length" class="text-body-2 text-medium-emphasis">—</div>
              <div v-for="d in s.org.fiscalDevices" :key="d.deviceNumber" class="text-body-2">
                {{ d.name }} · {{ d.manufacturer }} {{ d.deviceNumber }} · {{ d.connectionType }} · <v-chip size="x-small" variant="tonal" :color="d.status === 'online' ? 'success' : undefined">{{ d.status }}</v-chip>
              </div>
            </v-card-text>
          </v-card>
        </v-col>

        <!-- FR-20.51 (#549): legal numbering on this server. Locked, the last numbers are recorded here;
             open, a person can lock it by hand after a revert the server cannot see. -->
        <v-col cols="12" md="6">
          <LastNumbersCard ref="numberingCard" on-server @changed="numberingChanged" />
        </v-col>

        <!-- FR-20.50: the trader's Прил. 32, ready to copy. -->
        <v-col cols="12" md="6">
          <v-card variant="outlined" data-test="server-pril32">
            <v-card-title class="text-subtitle-1 d-flex align-center">
              {{ $t('serverStatus.pril32') }}
              <v-spacer />
              <v-btn size="small" variant="text" prepend-icon="mdi-content-copy" data-test="pril32-copy" @click="copyPril32">{{ $t('serverStatus.copy') }}</v-btn>
            </v-card-title>
            <v-card-text>
              <p class="text-caption text-medium-emphasis mb-2">{{ $t('serverStatus.pril32Intro') }}</p>
              <dl class="kv">
                <template v-for="row in pril32Rows" :key="row.label">
                  <dt>{{ row.label }}</dt><dd>{{ row.value }}</dd>
                </template>
              </dl>
              <!-- FR-20.47 (P3-8e): where an inspector reaches this server (Н-18 чл. 52и(1)). -->
              <v-alert v-if="inspectionAlert" :type="inspectionAlert.type" variant="tonal" density="compact" class="mt-3" data-test="inspection-alert">
                {{ inspectionAlert.text }}
              </v-alert>
              <div class="mt-2">
                <v-btn v-cap="'servers.manage'" size="small" variant="tonal" prepend-icon="mdi-shield-search" data-test="inspection-edit" @click="openInspection">{{ $t('serverStatus.inspection.edit') }}</v-btn>
              </div>
            </v-card-text>
          </v-card>
        </v-col>

        <!-- FR-20.71 (P3-7g): what a re-seed kept here, and its issued sales brought into the books. -->
        <v-col v-for="run in kept" :key="run.moveId" cols="12">
          <v-card variant="outlined" data-test="server-kept">
            <v-card-title class="text-subtitle-1">{{ $t('serverStatus.kept.title', { when: run.at ? when(run.at) : '—' }) }}</v-card-title>
            <v-card-text>
              <p v-if="run.kept" class="text-body-2 mb-1">{{ $t('serverStatus.kept.summary', { documents: run.kept.documents, onlyThere: run.kept.onlyThere, sales: run.kept.sales }) }}</p>
              <p v-if="run.kept?.salesNumbers?.length" class="text-caption text-medium-emphasis mb-2">{{ $t('serverStatus.kept.salesNumbers', { numbers: run.kept.salesNumbers.join(', ') }) }}</p>
              <p v-if="!run.done" class="text-body-2">{{ $t('serverStatus.kept.notDone') }}</p>
              <template v-else-if="!run.import">
                <v-btn v-cap="'servers.manage'" size="small" color="primary" variant="tonal" prepend-icon="mdi-book-arrow-down" data-test="kept-import" @click="askKept(run)">{{ $t('serverStatus.kept.action') }}</v-btn>
              </template>
              <template v-else>
                <p class="text-body-2 mb-1" data-test="kept-state">
                  {{ run.import.state === 'done' ? $t('serverStatus.kept.done', { when: when(run.import.doneAt) }) : run.import.state === 'running' ? $t('serverStatus.kept.running') : $t('serverStatus.kept.requested') }}
                </p>
                <v-alert v-if="run.import.error" type="warning" variant="tonal" density="compact" class="mb-2">{{ $t('serverStatus.kept.error', { error: run.import.error }) }}</v-alert>
                <p v-if="run.import.tally" class="text-body-2 mb-1">{{ keptCounts(run.import.tally, $t) }}</p>
                <p v-if="run.import.keptOnly && Object.keys(run.import.keptOnly).length" class="text-caption text-medium-emphasis mb-2">
                  {{ $t('serverStatus.kept.keptOnly', { list: Object.entries(run.import.keptOnly).map(([k, n]) => `${k} ${n}`).join(', ') }) }}
                </p>
                <v-table v-if="run.left.length" density="compact" data-test="kept-left">
                  <thead><tr><th>{{ $t('serverStatus.kept.leftTitle') }}</th><th>{{ $t('serverStatus.kept.reasonHeader') }}</th></tr></thead>
                  <tbody>
                    <tr v-for="l in run.left" :key="`${l.coll}|${l.docKey}`">
                      <td>{{ l.number || `${l.coll} ${l.docKey}` }}</td>
                      <td>{{ keptReason(l) }}</td>
                    </tr>
                  </tbody>
                </v-table>
              </template>
            </v-card-text>
          </v-card>
        </v-col>

        <!-- B41: the issued sales lgrai.app's copy kept, asked for from lgrai.app and brought into this server's books. -->
        <v-col v-if="keptRead" cols="12">
          <v-card variant="outlined" data-test="server-kept-cloud">
            <v-card-title class="text-subtitle-1">{{ $t('serverStatus.kept.cloud.title') }}</v-card-title>
            <v-card-text>
              <p class="text-body-2 mb-2">{{ $t('serverStatus.kept.cloud.intro') }}</p>
              <v-btn v-cap="'servers.manage'" size="small" color="primary" variant="tonal" prepend-icon="mdi-download" class="mb-2" data-test="kept-cloud-ask" @click="askKeptCloud">{{ $t('serverStatus.kept.cloud.action') }}</v-btn>
              <p v-if="!keptCloudRuns.length" class="text-body-2 text-medium-emphasis">{{ $t('serverStatus.kept.cloud.none') }}</p>
              <div v-for="run in keptCloudRuns" :key="run.runId" class="mt-2" data-test="kept-cloud-run">
                <p class="text-body-2 mb-1">{{ run.said.state }}</p>
                <v-alert v-if="run.said.error" type="warning" variant="tonal" density="compact" class="mb-2">{{ run.said.error }}</v-alert>
                <p v-if="run.tally" class="text-body-2 mb-1">{{ keptCounts(run.tally, $t) }}</p>
                <v-table v-if="run.rows.length" density="compact" data-test="kept-cloud-left">
                  <thead><tr><th>{{ $t('serverStatus.kept.leftTitle') }}</th><th>{{ $t('serverStatus.kept.reasonHeader') }}</th></tr></thead>
                  <tbody>
                    <tr v-for="l in run.rows" :key="`${l.coll}|${l.docKey}`">
                      <td>{{ l.number || `${l.coll} ${l.docKey}` }}</td>
                      <td>
                        {{ l.said.words }}
                        <div v-if="l.said.caption" class="text-caption text-medium-emphasis">{{ l.said.caption }}</div>
                      </td>
                    </tr>
                  </tbody>
                </v-table>
              </div>
            </v-card-text>
          </v-card>
        </v-col>
      </v-row>
    </template>

    <v-dialog v-model="keptDialog" max-width="600">
      <v-card data-test="kept-dialog">
        <v-card-title>{{ $t('serverStatus.kept.action') }}</v-card-title>
        <v-card-text>
          <p class="text-body-2 mb-2">{{ $t('serverStatus.kept.intro') }}</p>
          <ul class="text-body-2 ml-4 mb-2">
            <li>{{ $t('serverStatus.kept.ruleIn') }}</li>
            <li>{{ $t('serverStatus.kept.ruleLeft') }}</li>
            <li>{{ $t('serverStatus.kept.ruleNever') }}</li>
          </ul>
          <v-alert v-if="keptError" type="error" variant="tonal" density="compact">{{ keptError }}</v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="keptDialog = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn v-cap="'servers.manage'" color="primary" variant="flat" :loading="askingKept" data-test="kept-confirm" @click="confirmKept">{{ $t('serverStatus.kept.confirm') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog v-model="keptCloudDialog" max-width="600">
      <v-card data-test="kept-cloud-dialog">
        <v-card-title>{{ $t('serverStatus.kept.cloud.action') }}</v-card-title>
        <v-card-text>
          <p class="text-body-2 mb-2">{{ $t('serverStatus.kept.cloud.dialogIntro') }}</p>
          <ul class="text-body-2 ml-4 mb-2">
            <li>{{ $t('serverStatus.kept.cloud.ruleIn') }}</li>
            <li>{{ $t('serverStatus.kept.cloud.ruleLeft') }}</li>
            <li>{{ $t('serverStatus.kept.cloud.ruleNever') }}</li>
          </ul>
          <v-alert v-if="keptCloudError" type="error" variant="tonal" density="compact">{{ keptCloudError }}</v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="keptCloudDialog = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn v-cap="'servers.manage'" color="primary" variant="flat" :loading="askingKeptCloud" data-test="kept-cloud-confirm" @click="confirmKeptCloud">{{ $t('serverStatus.kept.confirm') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog v-model="oldCopyDialog" max-width="600">
      <v-card data-test="old-copy-dialog">
        <v-card-title>{{ $t('serverStatus.oldCopy.action') }}</v-card-title>
        <v-card-text>
          <p class="text-body-2 mb-2">{{ $t('serverStatus.oldCopy.goes') }}</p>
          <p class="text-body-2 mb-2">{{ $t('serverStatus.oldCopy.stays') }}</p>
          <p class="text-body-2 mb-3">{{ $t('serverStatus.oldCopy.after') }}</p>
          <v-text-field v-model="oldCopyTyped" :label="$t('serverStatus.oldCopy.nameLabel', { name: oldCopy?.name ?? '' })" density="compact" autocomplete="off" spellcheck="false" data-test="old-copy-name" />
          <v-alert v-if="oldCopyError" type="error" variant="tonal" density="compact">{{ oldCopyError }}</v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="oldCopyDialog = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn v-cap="'servers.manage'" color="error" variant="flat" :disabled="!oldCopyReady" :loading="askingOldCopy" data-test="old-copy-confirm" @click="confirmOldCopy">{{ $t('serverStatus.oldCopy.confirm') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog v-model="inspectionDialog" max-width="560">
      <v-card data-test="inspection-dialog">
        <v-card-title>{{ $t('serverStatus.inspection.title') }}</v-card-title>
        <v-card-text>
          <p class="text-body-2 mb-3">{{ $t('serverStatus.inspection.intro') }}</p>
          <v-radio-group v-model="form.premises" :label="$t('serverStatus.inspection.premises')" data-test="inspection-premises">
            <v-radio value="shop" :label="$t('serverStatus.inspection.shop')" />
            <v-radio value="offsite" :label="$t('serverStatus.inspection.offsite')" />
          </v-radio-group>
          <template v-if="form.premises === 'offsite'">
            <v-radio-group v-model="form.path" :label="$t('serverStatus.inspection.path')" data-test="inspection-path">
              <v-radio value="tunnel" :disabled="!!tunnelBlocked" :label="tunnelLabel" />
              <v-radio value="overlay" :label="$t('serverStatus.inspection.overlay')" />
              <v-radio value="vpn" :label="$t('serverStatus.inspection.vpn')" />
            </v-radio-group>
            <v-text-field
              v-if="form.path === 'overlay' || form.path === 'vpn'"
              v-model="form.detail"
              :label="$t('serverStatus.inspection.detail')"
              :hint="$t('serverStatus.inspection.detailHint')"
              persistent-hint
              maxlength="200"
              data-test="inspection-detail"
            />
          </template>
          <v-alert v-if="inspectionError" type="error" variant="tonal" density="compact" class="mt-3">{{ inspectionError }}</v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="inspectionDialog = false">{{ $t('common.cancel') }}</v-btn>
          <v-btn v-cap="'servers.manage'" color="primary" variant="flat" :loading="savingInspection" :disabled="!formReady" data-test="inspection-save" @click="saveInspection">{{ $t('common.save') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<script setup lang="ts">
import { formatDateTime, formatNumber } from 'ui-shared/format'
import { computed, onMounted, onBeforeUnmount, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { useNodeAlarms } from 'ui-shared/composables/useNodeAlarms'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { useAppStore } from '../../store/app.store'
import LastNumbersCard from './LastNumbersCard.vue'
import LeftOutList from './LeftOutList.vue'
import { roomLine } from '../admin/backup-room-line'
import { returnFailedLine, updateAlarmed, updateLine } from './update-line'
import { addressIsWrong, addressLine, restartLine } from './server-lines'
import { keptCloudLeft, keptCloudRefusal, keptCloudRun, keptCounts, type KeptCloudRun } from './kept-cloud'
import { oldCopyDocuments, oldCopyLastTry, oldCopyLine, oldCopyNameMatches, oldCopyRefusal, oldCopySent, oldCopyShown, type OldCopy } from './old-copy-card'

/**
 * A master's own status page (FR-20.98, FR-20.50, plan step P3-8b): on the server, for the org's
 * admins, offline above all. What the supervisor last wrote of itself, what this database says of
 * the org, and the Прил. 32 fields ready to copy. Refreshed every 30 s, as the supervisor writes.
 * On lgrai.app the route answers 404 and the page says where its servers are shown.
 */

const { t, te } = useI18n()
const { duration } = useNodeAlarms()
const { showSnackbar } = useSnackbar()
const appStore = useAppStore()
const s = ref<any | null>(null)
const loading = ref(false)
const elsewhere = ref(false)

const when = (v: string) => formatDateTime(v)
const gb = (b: number) => (b / 2 ** 30).toFixed(1)
/**
 * FR-20.15: whether the history keeps its thirty days, and why not, as the supervisor last held it
 * (`oplog_retention.rs`).
 * - Red whenever something is wrong: not kept, a reason, or an error. `checking` (the database has
 *   not answered since the start) is not.
 * - ⚠ Never a reach the measured window contradicts. Kept, with less than thirty days measured, the
 *   line says how far the history reaches so far, not "at least". Given up, it names no reach at
 *   all: a quiet master's capped history can still reach back further.
 * - A give-up that did not take (still kept, with the disk's reason and an error) says that the
 *   history may still grow. The database's own words are only the detail below the line.
 */
const retention = computed(() => {
  const r = s.value?.supervisor?.oplogRetention
  if (!r) return null
  if (r.reason === 'checking') return { text: t('serverStatus.oplogRetentionChecking'), alarm: false, error: null }
  const error: string | null = r.error || null
  if (r.kept == null) return { text: t('serverStatus.oplogRetentionUnreadable'), alarm: true, error }
  const days = Math.round((r.wantHours ?? 720) / 24)
  const reach: number | null = s.value?.supervisor?.oplogWindowSecs ?? null
  const parts = [
    !r.kept
      ? t('serverStatus.oplogRetentionNotKept', { days })
      : reach != null && reach < days * 86400
        ? t('serverStatus.oplogRetentionReached', { days, reached: duration(reach) })
        : t('serverStatus.oplogRetentionKept', { days }),
  ]
  const givingUpFailed = r.kept === true && error != null && (r.reason === 'disk_low' || r.reason === 'disk_unknown')
  // Not only under the floor: once given up it stays so until the margin, with more than the floor free.
  if (r.reason === 'disk_low' && r.freeBytes != null && r.floorBytes != null) {
    parts.push(t('serverStatus.oplogRetentionDiskLow', { free: gb(r.freeBytes), floor: gb(r.floorBytes), resume: gb(r.resumeBytes ?? 2 * r.floorBytes), days }))
  }
  if (r.reason === 'disk_unknown') parts.push(r.kept && !givingUpFailed ? t('serverStatus.oplogRetentionDiskUnknownKept', { days }) : t('serverStatus.oplogRetentionDiskUnknown'))
  if (givingUpFailed) parts.push(t('serverStatus.oplogRetentionGiveUpFailed'))
  if (r.reason === 'command_failed') parts.push(t('serverStatus.oplogRetentionCommandFailed'))
  return { text: parts.join(' · '), alarm: r.kept !== true || r.reason != null || error != null, error }
})

/** #1790: room on the disk for fewer nights than are set, or for none. */
const backupRoom = computed(() => (s.value?.org?.backupRoom ? roomLine(s.value.org.backupRoom, t) : null))

const diskText = computed(() => {
  const d = s.value?.supervisor?.disk
  if (!d || d.freeBytes == null) return '—'
  return d.totalBytes ? t('serverStatus.diskText', { free: gb(d.freeBytes), total: gb(d.totalBytes), pct: Math.round((d.freeBytes / d.totalBytes) * 100) }) : `${gb(d.freeBytes)} GB`
})
// FR-20 P1-2: the database's version beside what its data is compatible with (the supervisor's routine).
const databaseText = computed(() => {
  const d = s.value?.supervisor?.database
  // The operator's own database: the supervisor runs none, and reads nothing of it.
  if (d?.state === 'external') return t('serverStatus.databaseExternal')
  if (!d?.version) return ''
  return d.compatibility ? t('serverStatus.databaseVersions', { version: d.version, compatibility: d.compatibility }) : d.version
})
/**
 * From the second day a lag lasts: that the data is still compatible with the release before, and
 * why. `said` is the supervisor's own sentence, which is English: why it waits, or what the raise
 * answered. A waiting version has several reasons (an update being watched, an update state that
 * cannot be read, a start that has not run for five minutes), and the supervisor names them in free
 * text, so the translated sentence says only that the version is not raised yet.
 */
const databaseBehind = computed(() => {
  const d = s.value?.supervisor?.database
  if (!d?.behindSince || !['waiting', 'manual', 'failing'].includes(d.state)) return null
  if (Date.now() - new Date(d.behindSince).getTime() < 24 * 3600 * 1000) return null
  const why = t(d.state === 'failing' ? 'serverStatus.databaseBehindFailing' : d.state === 'manual' ? 'serverStatus.databaseBehindManual' : 'serverStatus.databaseBehindWaiting')
  const said: string | null = d.state === 'failing' ? d.error : d.state === 'waiting' ? d.reason : null
  return { text: t('serverStatus.databaseBehind', { compatibility: d.compatibility, binaries: d.binaries, since: when(d.behindSince), why }), said: said || null }
})
/**
 * A version the server refused to switch to (its database would not open this server's data), as
 * the supervisor recorded it. Left to the update line when that says the same of the same version:
 * an update lgrai.app offers reads `failing` there, with the same reason.
 */
const refused = computed(() => {
  const sup = s.value?.supervisor
  const r = sup?.updateRefused
  if (!r?.version) return null
  if (sup.update?.state === 'failing' && sup.update?.available === r.version) return null
  return r as { version: string; at: string | null; reason: string | null }
})
const updateText = computed(() => {
  const u = s.value?.supervisor?.update
  if (!u) return '—'
  if (u.state === 'deferred' && u.suptoWaiting) return [returnFailedLine(u, t), t('serverStatus.updateSuptoWaits', { version: u.available, supto: u.suptoWaiting })].filter(Boolean).join(' · ')
  // FR-20.20, #952: installing, waiting (and its alarm), or failing (and its next try).
  const line = updateLine(u, t)
  if (line) return line
  if (u.state === 'not-versioned') return t('serverStatus.updateNotVersioned')
  return t('serverStatus.updateUpToDate', { running: u.running ?? '—' })
})
const addressText = computed(() => addressLine(s.value?.supervisor?.addressCheck, t))
const restartText = computed(() => restartLine(s.value?.supervisor?.nightRestart, t))
// #1850: a cause that only a newer server knows is not said.
const proxyCause = computed(() => {
  const cause = s.value?.supervisor?.uplink?.proxyCause
  return cause && te(`serverStatus.proxyCause.${cause}`) ? t(`serverStatus.proxyCause.${cause}`) : ''
})
const pacingText = computed(() => {
  const p = s.value?.supervisor?.uplink?.pacing
  if (!p) return '—'
  return t('serverStatus.pacingText', { rate: Math.round((p.rateBytesPerSec ?? 0) / 1024), delay: p.delayMs ?? '—' })
})
const linkText = computed(() => {
  const level = s.value?.supervisor?.linkLevel
  if (!level) return t('serverStatus.notRegistered')
  return te(`servers.linkLevel.${level}`) ? t(`servers.linkLevel.${level}`) : level
})
const licenceText = computed(() => {
  const l = s.value?.org?.licence
  if (!l) return t('serverStatus.noLicence')
  if (l.error) return t('serverStatus.licenceUnreadable')
  return t('serverStatus.licenceText', { plan: l.plan ?? '—', through: l.paidThrough ?? '—' })
})
const mirrorText = computed(() => {
  // #1681: the server has not journaled all documents: nothing is sent, whatever lgrai.app last said.
  if (s.value?.org?.unseededSince) return t('serverStatus.mirrorWaits', { when: when(s.value.org.unseededSince) })
  const m = s.value?.org?.mirror
  if (!m) return t('serverStatus.mirrorUnknown')
  return m.behind ? t('serverStatus.mirrorBehind', { n: m.behind, when: m.lastPageAt ? when(m.lastPageAt) : '—' }) : t('serverStatus.mirrorCurrent', { when: m.lastPageAt ? when(m.lastPageAt) : '—' })
})
const pril32Rows = computed(() => {
  const p = s.value?.pril32
  if (!p) return []
  return [
    { label: t('serverStatus.p32.internet'), value: t('serverStatus.p32.internetValue', { mirror: p.mirror ?? 'lgrai.app' }) },
    { label: t('serverStatus.p32.installation'), value: t('serverStatus.p32.installationValue', { host: p.host, desktops: p.desktops }) },
    { label: t('serverStatus.p32.location'), value: t('serverStatus.p32.locationValue', { host: p.host, lan: p.lanUrl ?? '—', mirror: p.mirror ?? 'lgrai.app' }) },
    { label: t('serverStatus.p32.database'), value: t('serverStatus.p32.databaseValue', { db: p.database, address: p.databaseAddress ?? '—' }) },
    { label: t('serverStatus.p32.protocol'), value: t('serverStatus.p32.protocolValue') },
    { label: t('serverStatus.p32.supto'), value: p.supto ?? '—' },
    { label: t('serverStatus.p32.topology'), value: t('serverStatus.p32.topologyValue', { desktops: p.desktops, mirror: p.mirror ?? 'lgrai.app', link: linkText.value, version: p.version ?? '?' }) },
    { label: t('serverStatus.p32.inspection'), value: inspectionText.value },
  ]
})

// FR-20.47 (P3-8e): where an inspector reaches this server, as the trader declares it in Прил. 32.
const inspection = computed(() => s.value?.pril32?.inspection ?? null)
const inspectionText = computed(() => {
  const i = inspection.value
  if (!i?.declared) return t('serverStatus.inspection.undeclaredShort')
  if (i.premises === 'shop') return t('serverStatus.inspection.shopValue')
  if (i.path === 'tunnel') return t('serverStatus.inspection.tunnelValue', { address: i.address ?? '—' })
  if (i.path === 'overlay') return t('serverStatus.inspection.overlayValue', { detail: i.detail ?? '—' })
  if (i.path === 'vpn') return t('serverStatus.inspection.vpnValue', { detail: i.detail ?? '—' })
  return t('serverStatus.inspection.pathMissingShort')
})
const inspectionAlert = computed(() => {
  const problem = inspection.value?.problem
  if (!problem) return null
  if (problem === 'undeclared') return { type: 'info' as const, text: t('serverStatus.inspection.undeclared') }
  return { type: 'warning' as const, text: t(`serverStatus.inspection.problem.${problem}`) }
})
const tunnelBlocked = computed(() => inspection.value?.tunnel?.problem ?? 'link_not_full')
const tunnelLabel = computed(() => (tunnelBlocked.value
  ? `${t('serverStatus.inspection.tunnel')} (${t(`serverStatus.inspection.problem.${tunnelBlocked.value}`)})`
  : t('serverStatus.inspection.tunnelAt', { address: inspection.value?.tunnel?.address ?? '' })))
const inspectionDialog = ref(false)
const savingInspection = ref(false)
const inspectionError = ref('')
const form = reactive<{ premises: string | null; path: string | null; detail: string }>({ premises: null, path: null, detail: '' })
const formReady = computed(() => form.premises === 'shop'
  || (form.premises === 'offsite' && (form.path === 'tunnel' || ((form.path === 'overlay' || form.path === 'vpn') && form.detail.trim().length > 0))))
function openInspection() {
  const i = inspection.value
  form.premises = i?.premises ?? null
  form.path = i?.path ?? null
  form.detail = i?.detail ?? ''
  inspectionError.value = ''
  inspectionDialog.value = true
}
async function saveInspection() {
  const orgId = appStore.currentOrg?.id
  if (!orgId) return
  savingInspection.value = true
  inspectionError.value = ''
  try {
    await httpClient.put(`/org/${orgId}/server/inspection`, {
      premises: form.premises,
      path: form.premises === 'offsite' ? form.path : null,
      detail: form.premises === 'offsite' && form.path !== 'tunnel' ? form.detail.trim() : null,
    })
    inspectionDialog.value = false
    showSnackbar(t('serverStatus.inspection.saved'), 'success')
    await load()
  } catch (e: any) {
    const code = e?.response?.data?.code
    inspectionError.value = code && te(`serverStatus.inspection.problem.${code}`) ? t(`serverStatus.inspection.problem.${code}`) : (e?.response?.data?.message ?? t('serverStatus.inspection.failed'))
  } finally {
    savingInspection.value = false
  }
}

async function copyPril32() {
  const text = pril32Rows.value.map(r => `${r.label}: ${r.value}`).join('\n')
  try {
    await navigator.clipboard.writeText(text)
    showSnackbar(t('serverStatus.copied'), 'success')
  } catch {
    showSnackbar(t('serverStatus.copyFailed'), 'error')
  }
}

// FR-20.71 (P3-7g): what a re-seed kept on this server, and the import of its issued sales.
const kept = ref<any[]>([])
const keptDialog = ref(false)
const askingKept = ref(false)
const keptError = ref('')
const keptRun = ref<any | null>(null)
function keptReason(l: any) {
  return l.reason && te(`serverStatus.kept.reason.${l.reason}`) ? t(`serverStatus.kept.reason.${l.reason}`) : (l.detail ?? l.reason ?? '—')
}
function askKept(run: any) {
  keptRun.value = run
  keptError.value = ''
  keptDialog.value = true
}
async function confirmKept() {
  const orgId = appStore.currentOrg?.id
  if (!orgId || !keptRun.value) return
  askingKept.value = true
  try {
    await httpClient.post(`/org/${orgId}/server/kept/${keptRun.value.moveId}/import`)
    keptDialog.value = false
    showSnackbar(t('serverStatus.kept.requested'), 'success')
    await load()
  } catch (e: any) {
    keptError.value = e?.response?.data?.message ?? t('serverStatus.kept.failed')
  } finally {
    askingKept.value = false
  }
}

// B41: the issued sales lgrai.app's copy kept, asked for from lgrai.app and brought into this server's books. The card
// shows whenever the listing was read, which happens on a server's page only; what it says of a run is kept-cloud.ts's.
const keptRead = ref(false)
const keptCloud = ref<KeptCloudRun[]>([])
const keptCloudDialog = ref(false)
const askingKeptCloud = ref(false)
const keptCloudError = ref('')
const keptCloudRuns = computed(() =>
  keptCloud.value.map(run => ({
    ...run,
    said: keptCloudRun(run, t, when),
    rows: (run.left ?? []).map(l => ({ ...l, said: keptCloudLeft(l, t, te) })),
  })),
)
function askKeptCloud() {
  keptCloudError.value = ''
  keptCloudDialog.value = true
}
async function confirmKeptCloud() {
  const orgId = appStore.currentOrg?.id
  if (!orgId) return
  askingKeptCloud.value = true
  try {
    await httpClient.post(`/org/${orgId}/server/kept/from-cloud`)
    keptCloudDialog.value = false
    showSnackbar(t('serverStatus.kept.requested'), 'success')
    await load()
  } catch (e) {
    const body = (e as { response?: { data?: Parameters<typeof keptCloudRefusal>[0] } } | null)?.response?.data
    keptCloudError.value = keptCloudRefusal(body, t)
  } finally {
    askingKeptCloud.value = false
  }
}

// B42: the old copy the organization left on this server when it moved away, and its removal asked for here. What the
// card says is old-copy-card.ts's. The removal takes the organization's memberships here with the copy, so once this
// page's request was accepted, a read refused with 403 says that in the card's place and the card stops reading.
const oldCopy = ref<OldCopy | null>(null)
const oldCopyAsked = ref(false)
const oldCopyGone = ref(false)
const oldCopyDialog = ref(false)
const oldCopyTyped = ref('')
const oldCopyError = ref('')
const askingOldCopy = ref(false)
const oldCopySaid = computed(() => {
  const copy = oldCopy.value
  if (!copy || !oldCopyShown(copy)) return null
  const { open, last } = copy
  return {
    state: copy.state,
    sent: oldCopySent(copy.sent, t, formatNumber),
    leftOutUrl: copy.sent?.leftOut ? `/org/${appStore.currentOrg?.id}/server/old-copy/left-out` : null,
    open: open ? { line: oldCopyLine(open, t, when), tried: oldCopyLastTry(open.reportTry, t, when) } : null,
    last: last
      ? {
          line: oldCopyLine(last, t, when),
          // A removal lgrai.app has not heard of yet is a finished request here: its last try to tell lgrai.app shows with it.
          tried: last.phase === 'removed' && !last.heardAt ? oldCopyLastTry(last.reportTry, t, when) : null,
          removed: last.phase === 'removed' ? oldCopyDocuments(last.documents, t) : null,
          rows: last.documents ?? [],
        }
      : null,
  }
})
const oldCopyReady = computed(() => oldCopyNameMatches(oldCopyTyped.value, oldCopy.value?.name))
/** A read refused after this page's request was accepted: the removal took this administrator's membership here. */
function oldCopyRefused(e: unknown) {
  const status = (e as { response?: { status?: number } } | null)?.response?.status
  if (oldCopyAsked.value && status === 403) oldCopyGone.value = true
}
/** The old copy, read with its own catch: a read that fails before a request was accepted shows no card. */
async function readOldCopy(orgId: string) {
  if (oldCopyGone.value) return
  try {
    oldCopy.value = (await httpClient.get(`/org/${orgId}/server/old-copy`)).data?.oldCopy ?? null
  } catch (e) {
    oldCopyRefused(e)
    if (!oldCopyAsked.value) oldCopy.value = null
  }
}
function askOldCopy() {
  oldCopyTyped.value = ''
  oldCopyError.value = ''
  oldCopyDialog.value = true
}
async function confirmOldCopy() {
  const orgId = appStore.currentOrg?.id
  if (!orgId || !oldCopyReady.value) return
  askingOldCopy.value = true
  try {
    await httpClient.post(`/org/${orgId}/server/old-copy`, { name: oldCopyTyped.value.trim() })
    oldCopyAsked.value = true
    oldCopyDialog.value = false
    showSnackbar(t('serverStatus.oldCopy.asked'), 'success')
    await load()
  } catch (e) {
    const body = (e as { response?: { data?: Parameters<typeof oldCopyRefusal>[0] } } | null)?.response?.data
    oldCopyError.value = oldCopyRefusal(body, t)
  } finally {
    askingOldCopy.value = false
  }
}

// #549: the numbering card, reloaded when the server's word on numbering changes. Never every 30 s:
// a locked card asks each fiscal device for its last document.
const numberingCard = ref<InstanceType<typeof LastNumbersCard> | null>(null)
let numberingLocked: boolean | null = null
/** The card changed it itself, and has reloaded: the status follows without asking it again. */
function numberingChanged() {
  numberingLocked = null
  void load()
}

async function load() {
  const orgId = appStore.currentOrg?.id
  if (!orgId) return
  loading.value = true
  try {
    s.value = (await httpClient.get(`/org/${orgId}/server/status`)).data.status
    const locked = !!s.value?.org?.home?.numberingLocked
    if (numberingLocked !== null && locked !== numberingLocked) void numberingCard.value?.reload()
    numberingLocked = locked
    const listing = (await httpClient.get(`/org/${orgId}/server/kept`).catch(() => ({ data: null }))).data
    kept.value = listing?.kept ?? []
    keptCloud.value = listing?.cloud ?? []
    keptRead.value = !!listing
    await readOldCopy(orgId)
  } catch (e: any) {
    if (e?.response?.status === 404) elsewhere.value = true
    else oldCopyRefused(e)
  } finally {
    loading.value = false
  }
}

let timer: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  void load()
  timer = setInterval(() => { if (!elsewhere.value) void load() }, 30_000)
})
onBeforeUnmount(() => { if (timer) clearInterval(timer) })
</script>

<style scoped>
.kv { display: grid; grid-template-columns: minmax(8rem, max-content) 1fr; gap: 0.25rem 1rem; }
.kv dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.kv dd { margin: 0; }
</style>
