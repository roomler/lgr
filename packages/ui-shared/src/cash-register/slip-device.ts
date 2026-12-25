/** The device whose slip a person holds, by its name and its number: a shop can have two, and a number of the other one would stand on this one's. */
export function slipDevice(fiscal: { deviceName?: string; deviceNumber?: string } | undefined): string {
  const { deviceName, deviceNumber } = fiscal ?? {}
  return deviceName && deviceNumber ? `${deviceName} (${deviceNumber})` : deviceNumber || deviceName || ''
}
