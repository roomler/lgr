import { describe, expect, it } from 'bun:test'
import { PassThrough } from 'node:stream'
import ExcelJS from 'exceljs'
import { readFirstSheet } from 'reporting/excel/read-sheet.excel'
import { captureRejection } from '../helpers/capture-rejection'

/**
 * The first sheet of an .xlsx as plain values (`reporting/excel/read-sheet.excel.ts`), what the Products import reads
 * (#1225). ⚠ exceljs's streaming reader cuts a part's XML into 16 KB pieces and decodes each on its own, so a Cyrillic
 * letter cut there came out as two U+FFFD: an UNCHANGED Export of 25,000 articles previewed six changes and three new
 * categories with broken names. These sheets carry enough Cyrillic to be cut many times: every cell must come back as
 * it was written, in the Export's way of writing (inline strings) and in Excel's (shared strings).
 */

const ROWS = 3000
const UNITS = ['бр.', 'кг', 'м', 'к-т']
const CATEGORIES = ['Болтове', 'Гайки', 'Шайби', 'Анкери', 'Винтове за дърво', 'Лепила', 'Отвертки']

function rowOf(i: number): (string | number)[] {
  return [
    `S${String(i).padStart(6, '0')}`,
    `Болт DIN 933 М${6 + (i % 20)}Х${10 + (i % 150)} поцинкован „${i}“`,
    `К-${i}`,
    CATEGORIES[i % CATEGORIES.length],
    UNITS[i % UNITS.length],
    i % 50,
    Math.round(i * 1.37) / 100,
  ]
}

/** The sheet as exceljs's streaming writer writes it: the Export's writer (`base.excel.ts`), with or without shared strings. */
async function sheetBytes(useSharedStrings: boolean): Promise<Uint8Array> {
  const out = new PassThrough()
  const chunks: Buffer[] = []
  out.on('data', (c: Buffer) => chunks.push(c))
  const writer = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: out, useSharedStrings, useStyles: false })
  const sheet = writer.addWorksheet('Артикули')
  sheet.addRow(['Артикули']).commit()
  sheet.addRow(['SKU', 'Наименование', 'Код', 'Категория', 'Мяр.', 'Наличност', 'Цена']).commit()
  for (let i = 0; i < ROWS; i++) sheet.addRow(rowOf(i)).commit()
  sheet.commit()
  await writer.commit()
  return new Uint8Array(Buffer.concat(chunks))
}

describe('readFirstSheet', () => {
  for (const [how, shared] of [['inline strings, as the Export writes', false], ['shared strings, as Excel writes', true]] as const) {
    it(`reads every Cyrillic cell as it was written (${how})`, async () => {
      const read = await readFirstSheet(await sheetBytes(shared), { maxRows: ROWS + 10 })
      expect(read.more).toBe(0)
      expect(read.rows).toHaveLength(ROWS + 2)
      expect(read.rows[0]).toEqual({ number: 1, cells: ['Артикули'] })
      expect(read.rows[1].cells[1]).toBe('Наименование')
      const wrong = read.rows.slice(2).filter((r, i) => JSON.stringify(r.cells) !== JSON.stringify(rowOf(i)))
      expect(wrong.slice(0, 3)).toEqual([])
      expect(read.rows.at(-1)!.number).toBe(ROWS + 2)
    }, 60000)
  }

  it('keeps the first rows and counts the rest beyond the limit', async () => {
    const read = await readFirstSheet(await sheetBytes(false), { maxRows: 100 })
    expect(read.rows).toHaveLength(100)
    expect(read.more).toBe(ROWS + 2 - 100)
  }, 60000)

  it('refuses what is no zip', async () => {
    const error = await captureRejection(readFirstSheet(new TextEncoder().encode('SKU;Name\n1;a'), { maxRows: 10 }))
    expect(String(error)).toContain('Not an .xlsx workbook')
  })
})
