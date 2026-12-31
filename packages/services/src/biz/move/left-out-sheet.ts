/**
 * The files that did not fit a replaced server's export (FR-20.84, #1690), as the Excel sheet a person downloads, on lgrai.app and on
 * that server: what each is, where it lies on the server, what lgrai.app has of it, and how it is brought over.
 *
 * Made as LGR's other lists are (`reporting/excel/report.excel`), in the words the page sends (`labels`, JSON), English where one is
 * missing. ⚠ Never a CSV: which sign parts its columns is a setting of each PC, and a name that begins with `=` runs there. A cell of a
 * sheet is text.
 */
import { generateReportExcel } from 'reporting/excel/report.excel'
import { orgDayName } from '../org-day.js'
import type { Here, LeftOutFile } from './fenced-files.js'

type Listed = LeftOutFile & { here?: Here }

/** How a file is brought over. ⚠ Only a document of Files takes its file back from an upload. */
export function wayOf(f: Pick<Listed, 'coll' | 'here'>): 'upload' | 'compare' | 'disk' | 'nothing' {
  if (f.here === 'this') return 'nothing'
  if (f.coll !== 'docfiles') return 'disk'
  return f.here === 'another' ? 'compare' : 'upload'
}

const ENGLISH = {
  title: 'Files that did not fit', name: 'File', kind: 'Kind', size: 'Size (bytes)', path: 'Where it lies on the server', here: 'On lgrai.app', how: 'How to bring it over',
}

/** The page's words, never trusted beyond being words. */
function wordsOf(raw: unknown): (key: string) => string {
  let sent: Record<string, unknown> = {}
  try {
    const parsed: unknown = typeof raw === 'string' && raw.length <= 20_000 ? JSON.parse(raw) : null
    if (parsed && typeof parsed === 'object') sent = parsed as Record<string, unknown>
  } catch { /* not JSON: the English words */ }
  return (key) => {
    const word = Object.hasOwn(sent, key) ? sent[key] : undefined
    return typeof word === 'string' && word ? word.slice(0, 400) : (ENGLISH as Record<string, string>)[key] ?? key
  }
}

/** Where a stored path lies on the server whose folder of files is `root`, written as that server writes its paths. */
export const placeOn = (root: string | undefined, path: string): string => (root ? [root, ...path.split('/')].join(root.includes('\\') ? '\\' : '/') : path)

export async function leftOutSheet(list: { files: readonly Listed[]; root?: string }, about: { orgId: string; orgName: string; labels: unknown }): Promise<Response> {
  const say = wordsOf(about.labels)
  const onGlobal = list.files.some(f => f.here)
  const bytes = await generateReportExcel({
    title: say('title'),
    orgName: about.orgName,
    columns: [
      { key: 'name', header: say('name'), width: 40 }, { key: 'kind', header: say('kind'), width: 24 }, { key: 'size', header: say('size'), type: 'int', width: 16 }, { key: 'path', header: say('path'), width: 90 },
      ...(onGlobal ? [{ key: 'here', header: say('here'), width: 20 }] : []), { key: 'how', header: say('how'), width: 90 },
    ],
    rows: list.files.map(f => ({ name: f.name ?? '', kind: say(`kind.${f.coll}`), size: f.size, path: placeOn(list.root, f.path), here: say(`here.${f.here}`), how: say(`how.${wayOf(f)}`) })),
  })
  return new Response(new Uint8Array(bytes), { headers: {
    'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'content-disposition': `attachment; filename="lgr-files-${await orgDayName(about.orgId)}.xlsx"`,
  } })
}
