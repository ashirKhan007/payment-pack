import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, test } from 'node:test'
import type { FastifyInstance } from 'fastify'
import { transaction, type Db } from '../src/shared/db.ts'
import { walletApp } from '../src/wallet/app.ts'
import { hashPin } from '../src/wallet/auth.ts'
import { transfer } from '../src/wallet/ledger.ts'
import { HttpCarrier, PackOrders, type Carrier } from '../src/wallet/pack-orders.ts'
import { freshDb, until } from './support.ts'

const ALI = '920000000001', SHOP = '920000000002'
let db: Db, drop: () => Promise<void>, app: FastifyInstance, ali: string, shop: string
let carrier: Carrier & { calls: string[] }
const pinHash = await hashPin('1234')

beforeEach(async () => {
  ({ db, drop } = await freshDb('wallet'))
  await transaction(db, async (tx) => {
    await tx.query(`INSERT INTO account (id, name, kind) VALUES ('opening', 'Opening', 'opening'), ('carrier', 'Carrier', 'carrier'), ('ali', 'Ali', 'customer'), ('store', 'Store', 'shop')`)
    await tx.query(`INSERT INTO login (msisdn, account_id, pin_hash) VALUES ($1, 'ali', $3), ($2, 'store', $3)`, [ALI, SHOP, pinHash])
    await transfer(tx, 'opening', 'opening', 'ali', 1000_00)
  })
  carrier = { calls: [], async order() { this.calls.push('order'); return 'on' }, async cancel() { this.calls.push('cancel'); return true } }
  start(new PackOrders(db, carrier, 300))
  ali = await enter(ALI)
  shop = await enter(SHOP)
})
afterEach(async () => {
  const { rows } = await db.query(`SELECT a.id FROM account a LEFT JOIN entry e ON e.account_id = a.id GROUP BY a.id HAVING a.balance <> coalesce(sum(e.amount), 0)`)
  assert.deepEqual(rows, [], 'every balance must equal its ledger entries')
  await app.close()
  await drop()
})

let orders: PackOrders
function start(next: PackOrders) { orders = next; app = walletApp({ db, orders, carrier: new HttpCarrier('http://127.0.0.1:1', 'x') }) }
const enter = async (msisdn: string, pin = '1234') => (await app.inject({ method: 'POST', url: '/api/login', payload: { msisdn, pin } })).cookies[0]?.value ?? ''
const post = (who: string, url: string, payload?: object, key: string = randomUUID()) =>
  app.inject({ method: 'POST', url, ...(payload && { payload }), cookies: { wallet: who }, headers: { 'idempotency-key': key } })
const balance = async (id: string) => (await db.query<{ balance: number }>('SELECT balance FROM account WHERE id = $1', [id])).rows[0]!.balance
const bill = async (amountPaisa = 250_00) => (await post(shop, '/api/bills', { amountPaisa })).json() as { id: string; qr: string }
const orderStatus = async () => (await db.query('SELECT status FROM pack_order')).rows.map((row) => row.status).join()

test('Ali pays a bill and the shop sees who paid', async () => {
  const { id, qr } = await bill()
  assert.equal((await post(ali, '/api/payments', { qr })).statusCode, 201)
  assert.equal(await balance('ali'), 750_00)
  assert.equal(await balance('store'), 250_00)
  const seen = (await app.inject({ url: `/api/bills/${id}`, cookies: { wallet: shop } })).json()
  assert.equal(seen.payer, 'Ali')
  assert.ok(seen.paidAt)
})

test('tapping Pay ten times at once takes the money once and gives ten equal answers', async () => {
  const { qr } = await bill()
  const key = randomUUID()
  const answers = await Promise.all(Array.from({ length: 10 }, () => post(ali, '/api/payments', { qr }, key)))
  assert.deepEqual([...new Set(answers.map((a) => `${a.statusCode} ${a.body}`))].length, 1)
  assert.equal(answers[0]!.statusCode, 201)
  assert.equal(await balance('ali'), 750_00)
})

test('a paid bill cannot be paid again with a new request', async () => {
  const { qr } = await bill()
  const answers = await Promise.all([post(ali, '/api/payments', { qr }), post(ali, '/api/payments', { qr })])
  assert.deepEqual(answers.map((a) => a.statusCode).sort(), [201, 409])
  assert.equal(await balance('ali'), 750_00)
})

test('twenty different bills at once never overdraw the account', async () => {
  const bills = await Promise.all(Array.from({ length: 20 }, () => bill(100_00)))
  const answers = await Promise.all(bills.map(({ qr }) => post(ali, '/api/payments', { qr })))
  assert.equal(answers.filter((a) => a.statusCode === 201).length, 10)
  assert.equal(answers.filter((a) => a.json().cause === 'INSUFFICIENT_FUNDS').length, 10)
  assert.equal(await balance('ali'), 0)
})

test('a payment that arrives after the shop cancelled the bill takes no money', async () => {
  const { id, qr } = await bill()
  assert.deepEqual((await post(shop, `/api/bills/${id}/cancel`)).json(), { cancelled: true })
  assert.equal((await post(ali, '/api/payments', { qr })).json().cause, 'BILL_CANCELLED')
  assert.equal(await balance('ali'), 1000_00)
})

test('a payment that arrives after Ali gave up takes no money', async () => {
  const { qr } = await bill(), key = randomUUID()
  assert.deepEqual((await post(ali, '/api/payments/cancel', { qr }, key)).json(), { paid: false })
  assert.equal((await post(ali, '/api/payments', { qr }, key)).json().cause, 'PAYMENT_CANCELLED')
  assert.equal(await balance('ali'), 1000_00)
})

test('paying and cancelling at the same moment always agree', async () => {
  for (let i = 0; i < 10; i++) {
    const { id, qr } = await bill(10_00), key = randomUUID(), before = await balance('ali')
    const [paid, gaveUp, voided] = await Promise.all([
      post(ali, '/api/payments', { qr }, key), post(ali, '/api/payments/cancel', { qr }, key), post(shop, `/api/bills/${id}/cancel`)])
    const took = before - (await balance('ali')) === 10_00
    assert.equal(paid.statusCode === 201, took)
    if (took) assert.deepEqual([gaveUp.json().paid, voided.json().cancelled], [true, false])
    else assert.equal(gaveUp.json().paid, false)
  }
})

test('a key cannot be used for a different request', async () => {
  const key = randomUUID()
  assert.equal((await post(ali, '/api/payments', { qr: (await bill()).qr }, key)).statusCode, 201)
  assert.equal((await post(ali, '/api/payments', { qr: (await bill()).qr }, key)).statusCode, 422)
})

test('an expired bill cannot be paid', async () => {
  const { id, qr } = await bill()
  await db.query(`UPDATE bill SET expires_at = now() - interval '1 second' WHERE id = $1`, [id])
  assert.equal((await post(ali, '/api/payments', { qr })).json().cause, 'BILL_EXPIRED')
})

test('tapping Buy twice takes Rs 100 once and switches the pack on', async () => {
  const key = randomUUID()
  await Promise.all([post(ali, '/api/pack-orders', undefined, key), post(ali, '/api/pack-orders', undefined, key)])
  await until('the pack is on', async () => (await orderStatus()) === 'ACTIVE')
  assert.equal(await balance('ali'), 900_00)
  assert.deepEqual(carrier.calls, ['order'])
})

test('when the carrier refuses, the money comes back', async () => {
  carrier.order = async () => 'refused'
  await post(ali, '/api/pack-orders')
  await until('the refund', async () => (await orderStatus()) === 'REFUNDED')
  assert.equal(await balance('ali'), 1000_00)
  assert.deepEqual(carrier.calls, ['cancel'])
})

test('when the carrier never confirms, the order is cancelled first and refunded once', async () => {
  carrier.order = async () => 'unknown'
  let reachable = false
  carrier.cancel = async () => reachable
  await post(ali, '/api/pack-orders')
  const nudge = async () => { await db.query('UPDATE pack_order SET next_try_at = now()'); await Promise.all([orders.work(), orders.work()]) }
  await until('it gives up', async () => { await nudge(); return (await orderStatus()) === 'CANCELLING' })
  assert.equal(await balance('ali'), 900_00, 'no refund while the pack could still be on')
  reachable = true
  await until('the refund', async () => { await nudge(); return (await orderStatus()) === 'REFUNDED' })
  await nudge()
  assert.equal(await balance('ali'), 1000_00)
})

test('an order survives a wallet that stops right after taking the money', async () => {
  carrier.order = () => new Promise(() => {}) // the first wallet never gets an answer
  await post(ali, '/api/pack-orders')
  assert.equal(await orderStatus(), 'PAID')
  carrier.order = async () => 'on'
  await db.query('UPDATE pack_order SET next_try_at = now()')
  await new PackOrders(db, carrier).work()
  assert.equal(await orderStatus(), 'ACTIVE')
  assert.equal(await balance('ali'), 900_00)
})

test('the ledger refuses uneven transfers and changes to old entries', async () => {
  await assert.rejects(transaction(db, async (tx) => {
    const id = randomUUID()
    await tx.query(`INSERT INTO transfer (id, kind) VALUES ($1, 'payment')`, [id])
    await tx.query(`INSERT INTO entry VALUES ($1, 'ali', -500)`, [id])
  }), /does not add up to zero/)
  await assert.rejects(db.query('UPDATE entry SET amount = 1'), /cannot be changed/)
})

test('five wrong PINs lock the account, and nobody can act for someone else', async () => {
  for (let i = 0; i < 5; i++) assert.equal(await enter(ALI, '0000'), '')
  assert.equal(await enter(ALI), '')
  assert.equal((await post('', '/api/payments', { qr: 'x'.repeat(30) })).statusCode, 401)
  assert.equal((await post(ali, '/api/bills', { amountPaisa: 100_00 })).statusCode, 403)
  assert.equal((await post(shop, '/api/pack-orders')).statusCode, 403)
})
