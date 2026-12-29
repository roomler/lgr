import type { IBackupRoom } from 'db/models'
import type { RoomTold } from '../backup/backup-status.service.js'
import { toFree } from '../backup/upload-disk.js'
import { bytes, fmt } from './daily-digest.text.js'

/** #1790: the room for the backups on the shop's own disk, in the digest: how many nights there are, why not more, and what helps. */
export interface RoomStrings {
  noRoom: string
  noRoomPlain: string
  label: string
  short: string
  noneNight: string
  noneUpdate: string
  noneHint: string
  /** Added for an update: what happens then, and the way without a backup. */
  updateHint: string
}

export const ROOM: Record<'en' | 'bg' | 'de' | 'mk', RoomStrings> = {
  en: {
    noRoom: 'no room on the disk: {need} needed, {free} free, and {floor} have to stay free for the database. At least {more} have to be freed',
    noRoomPlain: 'not enough free disk space on the server',
    label: 'Room for backups',
    short: 'the disk has room for about {fits} nights, and {keep} are set; {nights} are kept now. {free} are free, and {floor} have to stay free for the database; a night takes {night}. When there is no room for the next, the oldest goes; the last three nights stay.',
    noneNight: 'THE NIGHTLY BACKUP WAS NOT MADE, the disk has no room for it',
    noneUpdate: 'THE SERVER WAS NOT UPDATED, the disk has no room for the new version and the backup before it',
    noneHint: '{need} needed, {free} free, and {floor} have to stay free for the database. Free at least {more} on the server’s disk, or give it a larger one.',
    updateHint: 'The server is then updated by itself. Without a backup it is updated only by hand: lgr-server update apply with --no-backup.',
  },
  bg: {
    noRoom: 'няма място на диска: нужни са {need}, свободни са {free}, а {floor} трябва да останат свободни за базата данни. Освободете поне {more}',
    noRoomPlain: 'на сървъра няма достатъчно свободно място',
    label: 'Място за архиви',
    short: 'на диска има място за около {fits} нощи, а са зададени {keep}; сега се пазят {nights}. Свободни са {free}, а {floor} трябва да останат свободни за базата данни; една нощ заема {night}. Когато за следващия архив няма място, най-старият се изтрива; последните три нощи остават.',
    noneNight: 'НОЩНИЯТ АРХИВ НЕ Е НАПРАВЕН, на диска няма място за него',
    noneUpdate: 'СЪРВЪРЪТ НЕ Е ОБНОВЕН, на диска няма място за новата версия и за архива преди нея',
    noneHint: 'нужни са {need}, свободни са {free}, а {floor} трябва да останат свободни за базата данни. Освободете поне {more} на диска на сървъра или сложете по-голям.',
    updateHint: 'После сървърът се обновява сам. Без архив се обновява само на ръка: lgr-server update apply с --no-backup.',
  },
  de: {
    noRoom: 'kein Platz auf der Festplatte: nötig {need}, frei {free}, und {floor} müssen für die Datenbank frei bleiben. Mindestens {more} müssen freigegeben werden',
    noRoomPlain: 'auf dem Server ist nicht genug Speicherplatz frei',
    label: 'Platz für Sicherungen',
    short: 'auf der Festplatte ist Platz für etwa {fits} Nächte, eingestellt sind {keep}; jetzt sind es {nights}. Frei sind {free}, und {floor} müssen für die Datenbank frei bleiben; eine Nacht braucht {night}. Ist für die nächste kein Platz, wird die älteste gelöscht; die letzten drei Nächte bleiben.',
    noneNight: 'DIE NÄCHTLICHE SICHERUNG WURDE NICHT ERSTELLT, auf der Festplatte ist kein Platz dafür',
    noneUpdate: 'DER SERVER WURDE NICHT AKTUALISIERT, auf der Festplatte ist kein Platz für die neue Version und die Sicherung davor',
    noneHint: 'nötig {need}, frei {free}, und {floor} müssen für die Datenbank frei bleiben. Geben Sie mindestens {more} auf der Festplatte des Servers frei oder setzen Sie eine größere ein.',
    updateHint: 'Danach aktualisiert sich der Server von selbst. Ohne Sicherung geht es nur von Hand: lgr-server update apply mit --no-backup.',
  },
  mk: {
    noRoom: 'нема место на дискот: потребни се {need}, слободни се {free}, а {floor} мора да останат слободни за базата на податоци. Ослободете барем {more}',
    noRoomPlain: 'на серверот нема доволно слободен простор',
    label: 'Место за бекапи',
    short: 'на дискот има место за околу {fits} ноќи, а поставени се {keep}; сега се чуваат {nights}. Слободни се {free}, а {floor} мора да останат слободни за базата на податоци; една ноќ зафаќа {night}. Кога за следниот бекап нема место, најстариот се брише; последните три ноќи остануваат.',
    noneNight: 'НОЌНИОТ БЕКАП НЕ Е НАПРАВЕН, на дискот нема место за него',
    noneUpdate: 'СЕРВЕРОТ НЕ Е АЖУРИРАН, на дискот нема место за новата верзија и за бекапот пред неа',
    noneHint: 'потребни се {need}, слободни се {free}, а {floor} мора да останат слободни за базата на податоци. Ослободете барем {more} на дискот на серверот или ставете поголем.',
    updateHint: 'Потоа серверот се ажурира сам. Без бекап се ажурира само рачно: lgr-server update apply со --no-backup.',
  },
}

const numbers = (r: Partial<IBackupRoom>) => ({
  need: bytes(r.needBytes ?? 0), free: bytes(r.freeBytes ?? 0), floor: bytes(r.floorBytes ?? 0), night: bytes(r.nightBytes ?? 0),
  more: bytes(toFree({ needBytes: r.needBytes ?? 0, freeBytes: r.freeBytes ?? 0, floorBytes: r.floorBytes ?? 0 })),
  fits: r.fits ?? '?', keep: r.keep ?? '?', nights: r.nights ?? '?',
})

/** What the morning hears of the room on the server's disk. */
export function roomText(r: RoomTold, words: RoomStrings): string {
  if (r.state === 'short') return fmt(words.short, numbers(r))
  const update = r.of === 'update'
  return `${update ? words.noneUpdate : words.noneNight}: ${fmt(words.noneHint, numbers(r))}${update ? ` ${words.updateHint}` : ''}`
}

/** Why a backup failed for want of room. lgrai.app gives no numbers of its own disk. */
export const noRoomText = (r: Partial<IBackupRoom>, words: RoomStrings) =>
  (r.freeBytes === undefined ? words.noRoomPlain : fmt(words.noRoom, numbers(r)))
