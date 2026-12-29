import type { IBackupRoom } from 'db/models'
import type { RoomTold } from '../backup/backup-status.service.js'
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
}

export const ROOM: Record<'en' | 'bg' | 'de' | 'mk', RoomStrings> = {
  en: {
    noRoom: 'no room on the disk: {need} needed, {free} free, of which {floor} stay for the database',
    noRoomPlain: 'not enough free disk space on the server',
    label: 'Room for backups',
    short: 'the disk has room for about {fits} nights, and {keep} are set; {nights} are kept now. {free} are free, of which {floor} stay for the database, and a night takes {night}. When there is no room for the next, the oldest goes; the last three nights stay.',
    noneNight: 'THE NIGHTLY BACKUP WAS NOT MADE, the disk has no room for it',
    noneUpdate: 'THE SERVER WAS NOT UPDATED, the disk has no room for the backup before an update',
    noneHint: '{need} needed, {free} free, of which {floor} stay for the database. Free some space on the server’s disk, or give it a larger one.',
  },
  bg: {
    noRoom: 'няма място на диска: нужни са {need}, свободни са {free}, от които {floor} остават за базата данни',
    noRoomPlain: 'на сървъра няма достатъчно свободно място',
    label: 'Място за архиви',
    short: 'на диска има място за около {fits} нощи, а са зададени {keep}; сега се пазят {nights}. Свободни са {free}, от които {floor} остават за базата данни, а една нощ заема {night}. Когато за следващия архив няма място, най-старият се изтрива; последните три нощи остават.',
    noneNight: 'НОЩНИЯТ АРХИВ НЕ Е НАПРАВЕН, на диска няма място за него',
    noneUpdate: 'СЪРВЪРЪТ НЕ Е ОБНОВЕН, на диска няма място за архива преди обновяване',
    noneHint: 'нужни са {need}, свободни са {free}, от които {floor} остават за базата данни. Освободете място на диска на сървъра или сложете по-голям.',
  },
  de: {
    noRoom: 'kein Platz auf der Festplatte: nötig {need}, frei {free}, davon bleiben {floor} für die Datenbank',
    noRoomPlain: 'auf dem Server ist nicht genug Speicherplatz frei',
    label: 'Platz für Sicherungen',
    short: 'auf der Festplatte ist Platz für etwa {fits} Nächte, eingestellt sind {keep}; jetzt sind es {nights}. Frei sind {free}, davon bleiben {floor} für die Datenbank, und eine Nacht braucht {night}. Ist für die nächste kein Platz, wird die älteste gelöscht; die letzten drei Nächte bleiben.',
    noneNight: 'DIE NÄCHTLICHE SICHERUNG WURDE NICHT ERSTELLT, auf der Festplatte ist kein Platz dafür',
    noneUpdate: 'DER SERVER WURDE NICHT AKTUALISIERT, auf der Festplatte ist kein Platz für die Sicherung davor',
    noneHint: 'nötig {need}, frei {free}, davon bleiben {floor} für die Datenbank. Schaffen Sie Platz auf der Festplatte des Servers oder setzen Sie eine größere ein.',
  },
  mk: {
    noRoom: 'нема место на дискот: потребни се {need}, слободни се {free}, од кои {floor} остануваат за базата на податоци',
    noRoomPlain: 'на серверот нема доволно слободен простор',
    label: 'Место за бекапи',
    short: 'на дискот има место за околу {fits} ноќи, а поставени се {keep}; сега се чуваат {nights}. Слободни се {free}, од кои {floor} остануваат за базата на податоци, а една ноќ зафаќа {night}. Кога за следниот бекап нема место, најстариот се брише; последните три ноќи остануваат.',
    noneNight: 'НОЌНИОТ БЕКАП НЕ Е НАПРАВЕН, на дискот нема место за него',
    noneUpdate: 'СЕРВЕРОТ НЕ Е АЖУРИРАН, на дискот нема место за бекапот пред ажурирање',
    noneHint: 'потребни се {need}, слободни се {free}, од кои {floor} остануваат за базата на податоци. Ослободете простор на дискот на серверот или ставете поголем.',
  },
}

const numbers = (r: Partial<IBackupRoom>) => ({
  need: bytes(r.needBytes ?? 0), free: bytes(r.freeBytes ?? 0), floor: bytes(r.floorBytes ?? 0), night: bytes(r.nightBytes ?? 0),
  fits: r.fits ?? '?', keep: r.keep ?? '?', nights: r.nights ?? '?',
})

/** What the morning hears of the room on the server's disk. */
export function roomText(r: RoomTold, words: RoomStrings): string {
  if (r.state === 'short') return fmt(words.short, numbers(r))
  return `${r.of === 'update' ? words.noneUpdate : words.noneNight}: ${fmt(words.noneHint, numbers(r))}`
}

/** Why a backup failed for want of room. lgrai.app gives no numbers of its own disk. */
export const noRoomText = (r: Partial<IBackupRoom>, words: RoomStrings) =>
  (r.freeBytes === undefined ? words.noRoomPlain : fmt(words.noRoom, numbers(r)))
