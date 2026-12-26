import { config } from 'config'

/**
 * #1411 (mend 3): SendGrid, faked, so a test reads a one-time code where its owner does: in the mail. The database holds
 * only a code's hash (`Code.tokenHash`, `AuthToken.tokenHash`), and the mail log holds the text without the link, so the
 * mail is the one place a code is.
 *
 * `openMailbox()` sends every mail of the process here (any other `fetch` goes through) until `close()`.
 */
export interface Mailbox {
  /** Every mail sent, as SendGrid's v3 body, oldest first. */
  sent: any[]
  /** The address a mail went to. */
  to(mail: any): string
  /** The HTML of a mail. */
  html(mail: any): string
  /** The newest activation code mailed for this membership (`userId`) or person (`identityId`), or undefined. */
  activationCode(id: unknown): string | undefined
  /** The newest confirmation code (`ABCD-EFGH`, without its dash) mailed to this address, or undefined. */
  confirmationCode(address: string): string | undefined
  close(): void
}

export function openMailbox(): Mailbox {
  const realFetch = globalThis.fetch
  const savedKey = config.email.sendgridApiKey
  ;(config.email as any).sendgridApiKey = 'SG.test'
  const sent: any[] = []
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(url).startsWith('https://api.sendgrid.com/')) {
      sent.push(JSON.parse(init.body))
      return new Response('', { status: 202 })
    }
    return realFetch(url, init)
  }) as any
  const to = (m: any): string => m?.personalizations?.[0]?.to?.[0]?.email ?? ''
  const html = (m: any): string => m?.content?.find?.((c: any) => c.type === 'text/html')?.value ?? JSON.stringify(m ?? {})
  return {
    sent,
    to,
    html,
    activationCode(id) {
      const pattern = new RegExp(`(?:userId|identityId)=${String(id)}(?:&amp;|&)code=([A-Za-z0-9_-]{43})`)
      for (let i = sent.length - 1; i >= 0; i--) {
        const found = html(sent[i]).match(pattern)
        if (found) return found[1]
      }
      return undefined
    },
    confirmationCode(address) {
      for (let i = sent.length - 1; i >= 0; i--) {
        if (to(sent[i]).toLowerCase() !== address.toLowerCase()) continue
        const found = html(sent[i]).match(/\b([A-HJ-NP-Z2-9]{4})-([A-HJ-NP-Z2-9]{4})\b/)
        if (found) return found[1] + found[2]
      }
      return undefined
    },
    close() {
      globalThis.fetch = realFetch
      ;(config.email as any).sendgridApiKey = savedKey
    },
  }
}
