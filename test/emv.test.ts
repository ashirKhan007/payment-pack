import assert from 'node:assert/strict'
import { test } from 'node:test'
import { crc16, decodeQr, encodeQr } from '../src/shared/emv.ts'

const bill = { merchantId: 'bismillah-store', name: 'Bismillah General Store', city: 'Islamabad', amountPaisa: 250_05, billId: '0A1B2C3D4E5F' }

test('the checksum matches the published CRC-16/CCITT-FALSE check value', () => {
  assert.equal(crc16('123456789'), '29B1')
})
test('a code survives writing and reading', () => {
  assert.deepEqual(decodeQr(encodeQr(bill)), bill)
})
test('a code starts with the payload format and ends with the checksum field', () => {
  assert.match(encodeQr(bill), /^000201010212.*5303586.*5802PK.*6304[0-9A-F]{4}$/)
})
test('a changed amount is noticed', () => {
  assert.throws(() => decodeQr(encodeQr(bill).replace('250.05', '150.05')), { code: 'INVALID_QR' })
})
test('other text is not a payment code', () => {
  for (const text of ['', 'https://example.com', '0002', '6304FFFF']) assert.throws(() => decodeQr(text), { code: 'INVALID_QR' })
})
