import { expect, type Page, type Response } from '@playwright/test'

/**
 * „Запази и потвърди" books a movement and returns to the movements list (#1264, owner 2026-12-15; the form stayed on
 * the booked movement until then). The movement is the one its confirm named: its id, read from that answer.
 */
export async function bookedAndBack(page: Page, confirmed: Response): Promise<string> {
  expect(confirmed.status()).toBe(200)
  await page.waitForURL(/\/inventory\/movements(\?|$)/)
  return confirmed.url().match(/movement\/([0-9a-f]{24})\/confirm/)![1]
}
