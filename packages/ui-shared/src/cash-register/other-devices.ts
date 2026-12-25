/**
 * #1646: another fiscal device a till session printed on (a storno prints on its sale's own device), as the close's preview,
 * its answer and the session's report name it (`api/src/invoicing/lib/other-devices.ts`). `owesZ`: LGR has no Z-report of it
 * since that slip. The session's close prints none there: it is printed from the device's page.
 */
export interface OtherDevice { name: string; deviceNumber?: string; owesZ: boolean }

/** What a screen says of them: one sentence for each that owes a Z, none for the others. */
export function otherDevicesOwing(t: (key: string, params: Record<string, unknown>) => string, devices: OtherDevice[] | undefined): string[] {
  return (devices ?? []).filter(d => d.owesZ)
    .map(d => t('pos.close.otherDeviceOwesZ', { device: d.deviceNumber ? `${d.name} (${d.deviceNumber})` : d.name }))
}
