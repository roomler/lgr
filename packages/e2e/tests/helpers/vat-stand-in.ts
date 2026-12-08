/**
 * FR-20 B37: the stand-in for the EU VAT service in the stand-in stack (`scripts/node-stack.ts`). Only the
 * cloud is given its address (`VERIFYVAT_URL`) and a made-up key; the server has neither, so an EU number
 * typed at the server goes up to the cloud. The numbers and the company are made up.
 *
 * The stand-in answers `known` with `company`, `failing` with a 500 (a failure of the service's own), and
 * any other number as not found. It counts its calls: `GET /calls` lists each one's number and whether it
 * carried the cloud's key.
 */
export const VAT_STAND_IN = {
  /** Where the journeys read the stand-in's calls (`E2E_NODE_VAT_URL`); empty without the stand-in stack. */
  url: process.env.E2E_NODE_VAT_URL || '',
  known: 'ATU90000001',
  failing: 'ATU90000002',
  unknown: 'ATU90000003',
  company: { name: 'Beispiel Werkzeuge GmbH', street: 'Musterweg 12', city: 'Wien', postalCode: '1010', country: 'AT' },
}

export const NO_VAT_STAND_IN = 'no stand-in for the EU VAT service: only the stand-in stack starts one (E2E_NODE_VAT_URL)'

/** What the stand-in was asked so far: one entry a call, `keyed` when it carried the cloud's key. */
export async function vatCalls(): Promise<Array<{ id: string; keyed: boolean }>> {
  const res = await fetch(`${VAT_STAND_IN.url}/calls`)
  return res.json()
}
