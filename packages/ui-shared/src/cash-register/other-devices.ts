/**
 * #1646: another fiscal device a till session printed on (a storno prints on its sale's own device), as the close's preview,
 * its answer and the session's report name it (`api/src/invoicing/lib/other-devices.ts`). `owesZ`: LGR has no Z-report of it
 * since that slip. The session's close prints none there: it is printed from the device's page, unless another session is open
 * on the device, whose own close prints it (`sessionOpen`: a Z from the page now would be a second one), or LGR has the device
 * out of use (`gone`: its day is closed on the device itself).
 */
export interface OtherDevice { name: string; deviceNumber?: string; owesZ: boolean; sessionOpen?: boolean; gone?: boolean }

const wordsOf = (d: OtherDevice) => (d.gone ? 'otherDeviceGone' : d.sessionOpen ? 'otherDeviceSessionOpen' : 'otherDeviceOwesZ')

/** What a screen says of them: one sentence for each that owes a Z, none for the others. */
export function otherDevicesOwing(t: (key: string, params: Record<string, unknown>) => string, devices: OtherDevice[] | undefined): string[] {
  return (devices ?? []).filter(d => d.owesZ)
    .map(d => t(`pos.close.${wordsOf(d)}`, { device: d.deviceNumber ? `${d.name} (${d.deviceNumber})` : d.name }))
}
