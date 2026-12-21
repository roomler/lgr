import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { GRACE_MAIL_HOUR, graceMailDue, graceMailLocale, lastPaidDay, renderGraceMail } from 'services/biz/licence/grace-mail'

/**
 * FR-20.55 (B38, #1107) — when the grace mail goes, by the licence's dates and the organization's clock, and what it
 * says. The days are the server's banner's (`licence-state.ts`): the mail goes on exactly the days it says "grace".
 */

const PAID = new Date('2026-03-01T23:59:59.999Z')
const due = (now: string, timezone = 'Europe/Sofia') => graceMailDue({ paidThrough: PAID, plan: 'enterprise', now: new Date(now), timezone })

describe('B38: the day the grace mail is due', () => {
  it('none while the licence is paid, none before 09:00 on the org\'s clock', () => {
    expect(due('2026-03-01T08:00:00Z')).toBeNull() // 10:00 Sofia on 1 March: still paid
    expect(due('2026-03-01T23:59:59.998Z')).toBeNull() // paid to the last millisecond
    expect(due('2026-03-02T06:59:59Z')).toBeNull() // 08:59 Sofia on the grace's first day
    expect(GRACE_MAIL_HOUR).toBe(9)
    expect(due('2026-03-02T07:00:00Z')).toEqual({ day: '2026-03-02', daysLeft: 31, restrictedFrom: '2026-04-02' })
  })

  it('the day is the org\'s own: UTC midnight is not a Sofia day boundary', () => {
    // 22:30 UTC on 2 March is 00:30 on the 3rd in Sofia: before its 09:00, so no mail for the 3rd yet.
    expect(due('2026-03-02T22:30:00Z')).toBeNull()
    // The same instant is 22:30 on the 2nd in UTC.
    expect(due('2026-03-02T22:30:00Z', 'UTC')).toEqual({ day: '2026-03-02', daysLeft: 30, restrictedFrom: '2026-04-01' })
  })

  it('the last day says one day; from the day the server restricts, none', () => {
    expect(due('2026-04-01T09:00:00Z')).toEqual({ day: '2026-04-01', daysLeft: 1, restrictedFrom: '2026-04-02' })
    expect(due('2026-04-01T22:00:00Z')).toBeNull() // 01:00 on 2 April in Sofia (summer time): restricted
    expect(due('2026-04-02T09:00:00Z')).toBeNull()
    expect(due('2027-01-01T09:00:00Z')).toBeNull()
  })
})

describe('B38: the language of the mail', () => {
  it('the org\'s, of the four; anything else English', () => {
    expect(graceMailLocale('bg')).toBe('bg')
    expect(graceMailLocale('de-AT')).toBe('de')
    expect(graceMailLocale('MK')).toBe('mk')
    expect(graceMailLocale('fr')).toBe('en')
    expect(graceMailLocale(undefined)).toBe('en')
  })

  const render = (locale: 'en' | 'bg' | 'de' | 'mk', daysLeft: number, orgName = 'Shop') =>
    renderGraceMail({
      locale, orgName, server: 'Main server', paidThrough: PAID, timezone: 'Europe/Sofia', payUrl: 'https://lgrai.app/settings/billing',
      due: { day: '2026-03-12', daysLeft, restrictedFrom: '2026-04-02' },
    })

  it('says the days left, the date it stops, what keeps working, and links to pay', () => {
    const en = render('en', 21)
    expect(en.subject).toBe('LGR: the server licence of Shop ends in 21 days')
    expect(en.html).toContain('21 days of grace remain, today included.')
    expect(en.html).toContain('April 2, 2026')
    expect(en.html).toContain('closing the day, credit notes and payments keep working')
    expect(en.html).toContain('href="https://lgrai.app/settings/billing"')
    expect(en.html).toContain('(Main server)')
    expect(render('en', 1).subject).toBe('LGR: the server licence of Shop ends in 1 day')
    expect(render('en', 1).html).toContain('Today is the last day of grace.')
  })

  it('names the last PAID day in the org\'s zone, never the first day of grace (mend 1)', () => {
    // Paid through 1 March 23:59:59.999 UTC: 2 March 01:59 in Sofia, which is already a day of grace.
    expect(lastPaidDay(PAID, 'Europe/Sofia')).toBe('2026-03-01')
    expect(lastPaidDay(PAID, 'Europe/London')).toBe('2026-03-01')
    // West of UTC the grace starts on 1 March at 19:00: 1 March is a day of grace, the last paid day is 28 February.
    expect(lastPaidDay(PAID, 'America/New_York')).toBe('2026-02-28')
    const words = { en: 'The last paid day of the licence of Shop on its LGR server (Main server) was March 1, 2026.',
      bg: 'Последният платен ден от лиценза на Shop за сървъра LGR (Main server) беше 1 март 2026', de: 'Der letzte bezahlte Tag der Lizenz von Shop für ihren LGR-Server (Main server) war der 1. März 2026.',
      mk: 'Последниот платен ден од лиценцата на Shop за серверот LGR (Main server) беше 1 март 2026' }
    for (const [locale, text] of Object.entries(words)) {
      const html = render(locale as 'en', 21).html
      expect(html).toContain(text)
      expect(html).not.toMatch(/paid through|платен до|bis zum|платена до|2 March|2 март|2\. März/)
    }
  })

  it('#1455: tells the reader who pays that the server takes the renewed licence over its link, in each language', () => {
    const words = {
      en: 'The server receives the renewed licence over its link to lgrai.app: once you have paid, make sure it is online and linked',
      bg: 'Сървърът получава подновения лиценз чрез връзката си с lgrai.app',
      de: 'Der Server erhält die verlängerte Lizenz über seine Verbindung mit lgrai.app',
      mk: 'Серверот ја добива обновената лиценца преку својата врска со lgrai.app',
    }
    for (const [locale, text] of Object.entries(words)) expect(render(locale as 'en', 21).html).toContain(text)
  })

  it('in each language, its own words', () => {
    expect(render('bg', 21).subject).toBe('LGR: лицензът на сървъра на Shop изтича след 21 дни')
    expect(render('bg', 21).html).toContain('2 април 2026')
    expect(render('de', 21).subject).toBe('LGR: Die Serverlizenz von Shop endet in 21 Tagen')
    expect(render('de', 1).subject).toBe('LGR: Die Serverlizenz von Shop endet in 1 Tag')
    expect(render('mk', 21).subject).toBe('LGR: лиценцата на серверот на Shop истекува за 21 дена')
    expect(render('mk', 1).html).toContain('Денес е последниот ден од грејс периодот.')
  })

  it('an org\'s name is text: escaped, and never read as a placeholder', () => {
    const m = render('en', 5, '<b>{date} & $1</b>')
    expect(m.html).toContain('&lt;b&gt;{date} &amp; $1&lt;/b&gt;')
    expect(m.subject).toBe('LGR: the server licence of <b>{date} & $1</b> ends in 5 days')
  })
})

describe('#1455: the server\'s banner, after the org paid on lgrai.app', () => {
  // A server learns a renewed licence only over its link (the uplink's `welcome` and `entitlements` frames) or from a
  // licence file: offline, it cannot know the org paid. So its banner never says "renew" alone: it says the server
  // must receive the licence, and tells whoever renewed already to link it.
  const banner = (locale: string) =>
    JSON.parse(readFileSync(join(import.meta.dir, '..', '..', '..', 'ui-shared', 'src', 'locales', `${locale}.json`), 'utf8')).licence
  const link = { en: 'Renewed already? Link this server to lgrai.app', bg: 'Вече е подновен? Свържете сървъра с lgrai.app', de: 'Bereits verlängert? Verbinden Sie diesen Server mit lgrai.app', mk: 'Веќе е обновена? Поврзете го серверот со lgrai.app' }
  const receives = { en: 'this server receives the new licence over its link to lgrai.app', bg: 'сървърът получава новия лиценз чрез връзката си с lgrai.app', de: 'dieser Server erhält die neue Lizenz über seine Verbindung mit lgrai.app', mk: 'серверот ја добива новата лиценца преку својата врска со lgrai.app' }

  it('in its grace: renewed on lgrai.app AND received by this server; renewed already, link it', () => {
    for (const [locale, text] of Object.entries(link)) {
      const grace: string = banner(locale).grace
      expect(grace).toContain(text)
      expect(grace).toContain('{paid}')
      expect(grace).toContain('{date}')
    }
  })

  it('restricted: the server receives the renewed licence over its link, or as a licence file', () => {
    for (const [locale, text] of Object.entries(receives)) expect(banner(locale).restricted).toContain(text)
  })
})
