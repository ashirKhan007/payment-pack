/**
 * Merchant-presented payment QR codes in the EMVCo format (EMV QRCPS, merchant-presented mode), the format that
 * payment QR codes in many countries build on. The merchant identifier here is this project's own.
 */
import { Problem } from './http.ts'

const SCHEME = 'lab.payment-pack'

export interface MerchantQr { merchantId: string; name: string; city: string; amountPaisa: number; billId: string }

const field = (id: string, value: string) => {
  if (value.length < 1 || value.length > 99) throw new RangeError(`QR field ${id} must have 1 to 99 characters`)
  return id + String(value.length).padStart(2, '0') + value
}

/** CRC-16/CCITT-FALSE over the whole code including the "6304" that announces the checksum. */
export function crc16(text: string): string {
  let crc = 0xffff
  for (const byte of Buffer.from(text, 'utf8')) {
    crc ^= byte << 8
    for (let bit = 0; bit < 8; bit++) crc = ((crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1)) & 0xffff
  }
  return crc.toString(16).toUpperCase().padStart(4, '0')
}

export function encodeQr(qr: MerchantQr): string {
  const body =
    field('00', '01') +                                             // payload format
    field('01', '12') +                                             // dynamic: made for one bill
    field('26', field('00', SCHEME) + field('01', qr.merchantId)) + // merchant account
    field('52', '5411') +                                           // merchant category: grocery stores
    field('53', '586') +                                            // currency: PKR in ISO 4217
    field('54', (qr.amountPaisa / 100).toFixed(2)) +
    field('58', 'PK') +
    field('59', qr.name.slice(0, 25)) +
    field('60', qr.city.slice(0, 15)) +
    field('62', field('05', qr.billId)) +                           // reference label
    '6304'
  return body + crc16(body)
}

function parseFields(text: string): Map<string, string> {
  const fields = new Map<string, string>()
  for (let at = 0; at < text.length;) {
    const head = /^(\d\d)(\d\d)$/.exec(text.slice(at, at + 4))
    const value = head && text.slice(at + 4, at + 4 + Number(head[2]))
    if (!head || !value || value.length !== Number(head[2]) || fields.has(head[1]!)) throw new Error('malformed')
    fields.set(head[1]!, value)
    at += 4 + value.length
  }
  return fields
}

export function decodeQr(text: string): MerchantQr {
  const bad = (why: string) => new Problem(400, 'INVALID_QR', why)
  if (crc16(text.slice(0, -4)) !== text.slice(-4)) throw bad('This is not a payment QR code, or it is damaged')
  let fields, account, extra
  try {
    fields = parseFields(text)
    account = parseFields(fields.get('26') ?? '')
    extra = parseFields(fields.get('62') ?? '')
  } catch { throw bad('This QR code is malformed') }
  if (account.get('00') !== SCHEME || fields.get('53') !== '586') throw bad('This shop does not accept this wallet')
  const amount = /^(\d{1,8})\.(\d\d)$/.exec(fields.get('54') ?? '')
  const [merchantId, billId] = [account.get('01'), extra.get('05')]
  if (!amount || !merchantId || !billId) throw bad('This QR code has no bill in it')
  return {
    merchantId, billId, amountPaisa: Number(amount[1]) * 100 + Number(amount[2]),
    name: fields.get('59') ?? '', city: fields.get('60') ?? '',
  }
}
