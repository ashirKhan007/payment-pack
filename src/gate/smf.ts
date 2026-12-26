/** Reads from Open5GS which phone has which address. */
export interface Connection { supi: string; psi: number; dnn: string; ip: string }

interface PduInfo {
  items: { supi: string; pdu?: { psi: number; dnn: string; ipv4?: string }[] }[]
  pager?: { page: number; page_size: number; count: number }
}

export async function connections(baseUrl: string): Promise<Connection[]> {
  const found: Connection[] = []
  for (let page = 0; ; page++) {
    const response = await fetch(`${baseUrl}/pdu-info?page=${page}`, { signal: AbortSignal.timeout(3000) })
    if (!response.ok) throw new Error(`the SMF answered ${response.status}`)
    const { items, pager } = (await response.json()) as PduInfo
    for (const { supi, pdu = [] } of items) {
      for (const { psi, dnn, ipv4 } of pdu) if (ipv4) found.push({ supi, psi, dnn, ip: ipv4 })
    }
    if (!items.length || !pager || items.length < pager.page_size) return found
  }
}
