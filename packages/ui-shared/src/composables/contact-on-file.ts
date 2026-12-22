/** The contact a create was refused over (#1502): the one that already holds the ЕИК or VAT number typed. */
export interface ContactOnFile {
  _id: string
  name: string
  /** The number both hold, as compared: no spaces, no BG. */
  number: string
  type: string
  taxId?: string
  taxNumber?: string
  vatNumber?: string
  isActive?: boolean
  addresses?: Array<{ street?: string; city?: string; postalCode?: string; isDefault?: boolean }>
}

/** Read from the refusal of `POST /invoicing/contact`; null for any other failure. */
export function contactOnFileOf(error: unknown): ContactOnFile | null {
  const data = (error as { response?: { data?: { code?: string; number?: string; contact?: Omit<ContactOnFile, 'number'> } } } | null)?.response?.data
  if (data?.code !== 'contact_exists' || !data.contact?._id) return null
  return { ...data.contact, number: data.number ?? '' }
}
