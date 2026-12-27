import { randomUUID } from 'node:crypto'
import { config, nodeRole } from 'config'
import { EmailLog, Outbox, RelayReceipt } from 'db/models'
import { fetchWithTimeout } from './outbound-fetch.js'

/** FR-20.53: SendGrid gets 60 s — an email may carry up to 20 MB of attachments. */
const sendgridFetch = (url: string, init: RequestInit) => fetchWithTimeout(url, init, { timeoutMs: 60_000 })

export interface EmailAttachment {
  filename: string
  /**
   * Raw bytes, or an already-base64 string.
   *
   * `Uint8Array` is listed explicitly because that is what actually arrives: `mdToPdf`
   * returns puppeteer's `page.pdf()` output, which is a Uint8Array under Bun — NOT a Buffer,
   * whatever its type declaration says. See `toBase64`.
   */
  content: Buffer | Uint8Array | string
  /** MIME type; defaults to application/octet-stream. */
  type?: string
}

/** One of the documents a mail carries. */
export interface EmailEntity {
  entityType: string
  entityId: string
  /** The document's own file among the mail's attachments. */
  attachmentName?: string
}

export interface SendEmailOptions {
  to: string
  subject: string
  html: string
  creatorId?: string
  orgId?: string
  /** FR-10.1 — mapped to SendGrid v3 `attachments`. */
  attachments?: EmailAttachment[]
  /** Ties the log row back to the document that triggered the send. */
  entityType?: string
  entityId?: string
  /**
   * Several documents in ONE mail (`biz/doc-email`): each gets an `EmailLog` row of its own, naming it and its file
   * (`attachmentName`), with the mail's recipient, subject, status and outbox id. So the 60-second resend guard and a
   * document's history read one document's rows, whatever else travelled with it. A failed and a queued mail log
   * the same way. On a master the outbox payload carries the list, and the worker updates every invoice in it once
   * the mail has gone. Given, it replaces `entityType` / `entityId`; absent, nothing changes.
   */
  entities?: EmailEntity[]
  /** Where a reply goes (SendGrid `reply_to`). Global sets it to the org's address for a relayed mail. */
  replyTo?: string
  /**
   * FR-20.86: on a master, the outbox id of this mail. Deterministic where the work has one
   * (`digest:<orgId>:<date>:<userId>`), so queueing the same work twice keeps one mail.
   * #1684: on lgrai.app, which sends by itself, the same id keeps one mail too (`sendOnce`; needs `orgId`). A scheduled
   * job that may run its work a second time gives one. A mail that failed is tried again under it, on both.
   */
  outboxId?: string
  /** False: no EmailLog row. Global relaying a master's mail keeps a receipt instead. */
  log?: boolean
  /**
   * #1411 (mend 3): the body the EmailLog row keeps instead of `html`, for a mail that carries a one-time credential (an
   * activation, reset or invitation link): its text with the link withheld (`withoutLink`). A one-time code is never
   * stored readable, and an org's EmailLog rows are in its backup bundle, which its administrator downloads.
   */
  logBody?: string
}

/**
 * #1411 (mend 3): `html` with every copy of `link` (as written, and HTML-escaped) replaced by a note that it was withheld:
 * what a mail carrying a one-time credential leaves in the mail log (`SendEmailOptions.logBody`).
 */
export function withoutLink(html: string, link: string): string {
  const escaped = link.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
  let out = html
  for (const form of new Set([link, escaped, link.replace(/&/g, '&amp;')])) if (form) out = out.split(form).join('[one-time link withheld]')
  return out
}

/**
 * FR-10.2 — the outcome, spelled out.
 *
 * This function used to return `void` and swallow BOTH failure modes: a missing API key
 * logged a warning and returned, and a non-2xx from SendGrid did the same. A caller could
 * not tell "sent" from "silently dropped", which is fine for a fire-and-forget activation
 * mail and completely wrong for "did my invoice reach the customer?".
 *
 * The two existing auth callers ignore the result and keep working unchanged.
 */
export type SendEmailResult =
  | {
    ok: true
    queued?: true
    /** #1684: not sent now. An earlier try with this `outboxId` was cut while the provider had it: it may have gone. */
    uncertain?: true
  }
  | {
    ok: false
    reason: 'not_configured' | 'provider_error'
    detail?: string
    /** The HTTP status the provider answered with. Absent on a network error or the timeout: the mail may have gone. */
    httpStatus?: number
  }

/** SendGrid rejects messages over 30 MB encoded; stay well under it. */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

/**
 * Bytes → base64, for ANY binary shape the renderers hand over.
 *
 * ⚠ The obvious `content.toString('base64')` is a trap. It is correct for a Buffer and
 * silently wrong for a plain `Uint8Array`, which does not override `toString` — the argument
 * is ignored and you get `Array.prototype.toString`, i.e. the bytes as a comma-separated list
 * of decimals ("37,80,68,70,…"). SendGrid answers
 *   400 "The attachment content must be base64 encoded."
 * and the invoice never arrives.
 *
 * This bites here and not in Print because the export endpoints stream the same bytes
 * straight into the HTTP response and never encode them. `mdToPdf` is typed as returning a
 * Buffer but returns puppeteer's Uint8Array under Bun.
 */
function toBase64(content: Buffer | Uint8Array | string): string {
  if (typeof content === 'string') return content
  if (Buffer.isBuffer(content)) return content.toString('base64')
  // Uint8Array and any other ArrayBuffer view — copy through Buffer, which does honour the
  // encoding argument. `byteOffset`/`byteLength` matter for a view into a larger buffer.
  return Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString('base64')
}

async function logEmail(
  opts: SendEmailOptions,
  status: 'queued' | 'sent' | 'failed',
  error?: string,
  outboxId?: string,
): Promise<void> {
  if (opts.log === false) return
  try {
    if (opts.entities?.length) {
      // One row per document the mail carries, each naming its own file. `create`, as the one-row path below:
      // the same save hooks run for each.
      await EmailLog.create(opts.entities.map(e => ({
        creatorId: opts.creatorId || undefined,
        orgId: opts.orgId || undefined,
        from: config.email.fromEmail,
        to: opts.to,
        subject: opts.subject,
        body: opts.logBody ?? opts.html,
        status,
        error,
        entityType: e.entityType,
        entityId: e.entityId,
        attachmentNames: e.attachmentName ? [e.attachmentName] : [],
        outboxId,
      })) as any)
      return
    }
    await EmailLog.create({
      creatorId: opts.creatorId || undefined,
      orgId: opts.orgId || undefined,
      from: config.email.fromEmail,
      to: opts.to,
      subject: opts.subject,
      // Attachment CONTENT is never logged — only its name. #1411 (mend 3): nor a one-time link (`logBody`).
      body: opts.logBody ?? opts.html,
      status,
      error,
      entityType: opts.entityType,
      entityId: opts.entityId,
      attachmentNames: opts.attachments?.map(a => a.filename),
      outboxId,
    } as any)
  } catch (e) {
    // A logging failure must not turn a delivered mail into a reported failure.
    console.warn('EmailLog write failed', e)
  }
}

/**
 * FR-20.59, FR-20.86 (plan step P2-6) — a master holds no mail key: its mail is queued in the
 * outbox, and global sends it on the master's behalf (`relay/outbox-worker.ts`). The answer says
 * `queued`, never sent: the EmailLog row stays `queued` until global has sent it.
 */
async function queueMail(opts: SendEmailOptions): Promise<SendEmailResult> {
  if (!opts.orgId) return { ok: false, reason: 'not_configured', detail: "A server sends mail for one of its organizations, and none was named" }
  const attachments = (opts.attachments || []).map(a => ({ filename: a.filename, type: a.type || 'application/octet-stream', content: toBase64(a.content) }))
  const bytes = attachments.reduce((n, a) => n + Math.floor((a.content.length * 3) / 4), 0)
  if (Buffer.byteLength(opts.html ?? '', 'utf8') > config.relay.maxHtmlBytes) {
    const detail = "The message body is over 1 MB, the most a server's mail carries"
    await logEmail(opts, 'failed', detail)
    return { ok: false, reason: 'provider_error', detail }
  }
  if (bytes > config.relay.maxAttachmentBytes) {
    const detail = `Attachments exceed ${Math.round(config.relay.maxAttachmentBytes / 1024 / 1024)} MB, the most a server's mail carries`
    await logEmail(opts, 'failed', detail)
    return { ok: false, reason: 'provider_error', detail }
  }
  const id = opts.outboxId ?? `mail:${opts.orgId}:${randomUUID()}`
  const payload = {
    to: opts.to, subject: opts.subject, html: opts.html, attachments, entityType: opts.entityType, entityId: opts.entityId,
    // Every document the mail carries: the worker settles each one's send history when the mail has gone.
    ...(opts.entities?.length ? { entities: opts.entities } : {}),
  }
  try {
    await Outbox.create({
      _id: id,
      orgId: opts.orgId,
      kind: 'mail',
      payload,
      state: 'queued',
      nextAt: new Date(),
    })
  } catch (e: any) {
    // The same work queued already (a deterministic id): one mail, not two.
    if (e?.code !== 11000) throw e
    await queueAgainIfFailed(id, opts, payload)
    return { ok: true, queued: true }
  }
  await logEmail(opts, 'queued', undefined, id)
  return { ok: true, queued: true }
}

/**
 * #1684: the same work comes again, and its mail had failed for good (lgrai.app refused it): the item is queued once more
 * as the work gives it now, to the recipient of now. One that waits, is being sent or has gone is not touched. Under the
 * same id, so lgrai.app's receipt still holds back a copy it may have sent.
 */
async function queueAgainIfFailed(id: string, opts: SendEmailOptions, payload: Record<string, unknown>): Promise<void> {
  const again = await Outbox.updateOne(
    { _id: id, kind: 'mail', state: 'failed' },
    { $set: { payload, state: 'queued', nextAt: new Date(), attempts: 0 }, $unset: { doneAt: 1, lastError: 1, leaseUntil: 1 } },
  )
  if (!again.modifiedCount) return
  // Its log row says what the item does: one mail, one row.
  await EmailLog.updateMany({ outboxId: id }, { $set: { status: 'queued', to: opts.to, subject: opts.subject, body: opts.logBody ?? opts.html }, $unset: { error: 1 } })
}

/**
 * Can this node mail at all: a master always can (it queues for lgrai.app), any other node with its provider key.
 * For a caller that would otherwise do real work (render ten PDFs) before `sendEmail` says `not_configured`.
 */
export function mailConfigured(): boolean {
  return nodeRole() === 'master' || !!config.email.sendgridApiKey
}

/** The connection was never made, so no mail can have gone. */
const NEVER_REACHED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ConnectionRefused', 'FailedToOpenSocket'])

/** What a mail with an id finds when its turn comes: send it (and say how it went), or an earlier try's outcome. */
type Turn = { answer: SendEmailResult } | { answer?: undefined; sent: () => Promise<void>; notSent: () => Promise<void> }

/**
 * #1684: a mail with an id leaves lgrai.app once. A master's outbox and the relay's receipt do this for a master's mail;
 * lgrai.app sends its own directly, so it keeps the same receipt (`RelayReceipt`, node `global`): written before the
 * send, `sent` after it, and gone when the mail certainly did not leave, so the next try sends it. One still `sending`
 * belongs to a send that was cut or never answered: it may have gone, and is not sent again (`uncertain`).
 */
async function sendOnce(opts: SendEmailOptions): Promise<Turn> {
  if (!opts.outboxId || !opts.orgId) return { sent: async () => {}, notSent: async () => {} }
  const _id = `global:${opts.outboxId}`
  try {
    await RelayReceipt.create({ _id, nodeId: 'global', orgId: opts.orgId, kind: 'mail', state: 'sending', at: new Date() })
  } catch (e: any) {
    if (e?.code !== 11000) throw e
    const had: any = await RelayReceipt.findById(_id, { state: 1 }).lean()
    return { answer: had?.state === 'sent' ? { ok: true } : { ok: true, uncertain: true } }
  }
  // A receipt that could not be written stays `sending`, which sends nothing again: the outcome of this send is not lost for it.
  const kept = (e: unknown) => { console.warn('RelayReceipt write failed', e) }
  return {
    sent: async () => { await RelayReceipt.updateOne({ _id }, { $set: { state: 'sent' } }).exec().catch(kept) },
    notSent: async () => { await RelayReceipt.deleteOne({ _id, state: 'sending' }).exec().catch(kept) },
  }
}

export async function sendEmail(opts: SendEmailOptions): Promise<SendEmailResult> {
  if (nodeRole() === 'master') return queueMail(opts)
  const apiKey = config.email.sendgridApiKey
  if (!apiKey) {
    console.warn('SENDGRID_API_KEY not configured — skipping email send')
    return { ok: false, reason: 'not_configured' }
  }

  const attachments = (opts.attachments || []).map(a => ({
    content: toBase64(a.content),
    filename: a.filename,
    type: a.type || 'application/octet-stream',
    disposition: 'attachment',
  }))

  const oversized = attachments.reduce((n, a) => n + a.content.length, 0)
  if (oversized > MAX_ATTACHMENT_BYTES) {
    const detail = `Attachments exceed ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB`
    await logEmail(opts, 'failed', detail)
    return { ok: false, reason: 'provider_error', detail }
  }

  const turn = await sendOnce(opts)
  if (turn.answer) return turn.answer

  let response: Response
  try {
    response = await sendgridFetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: opts.to }] }],
        from: { email: config.email.fromEmail },
        ...(opts.replyTo ? { reply_to: { email: opts.replyTo } } : {}),
        subject: opts.subject,
        content: [{ type: 'text/html', value: opts.html }],
        ...(attachments.length ? { attachments } : {}),
      }),
    })
  } catch (e: any) {
    // Network-level failure — DNS, TLS, timeout.
    if (NEVER_REACHED.has(e?.code)) await turn.notSent()
    const detail = e?.message || 'Network error contacting the mail provider'
    await logEmail(opts, 'failed', detail)
    return { ok: false, reason: 'provider_error', detail }
  }

  if (!response.ok) {
    await turn.notSent()
    const body = await response.text()
    const detail = `SendGrid ${response.status}: ${body.slice(0, 500)}`
    console.warn(detail)
    await logEmail(opts, 'failed', detail)
    return { ok: false, reason: 'provider_error', detail, httpStatus: response.status }
  }

  await turn.sent()
  await logEmail(opts, 'sent')
  return { ok: true }
}
