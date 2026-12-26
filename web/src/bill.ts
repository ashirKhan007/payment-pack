/** Reads a payment QR for the confirm screen. The server checks the code again and uses its own amount. */
export interface Bill { qr: string; name: string; city: string; amountPaisa: number }

export function decodeQrForDisplay(qr: string): Bill | null {
  const fields = new Map<string, string>()
  for (let at = 0; at < qr.length;) {
    const size = Number(qr.slice(at + 2, at + 4))
    if (!/^\d{4}$/.test(qr.slice(at, at + 4)) || !size) return null
    fields.set(qr.slice(at, at + 2), qr.slice(at + 4, at + 4 + size))
    at += 4 + size
  }
  const amount = Math.round(Number(fields.get('54')) * 100)
  if (fields.get('00') !== '01' || !(amount > 0)) return null
  return { qr, amountPaisa: amount, name: fields.get('59') ?? '', city: fields.get('60') ?? '' }
}
