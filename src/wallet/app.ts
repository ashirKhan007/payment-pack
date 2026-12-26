import { randomBytes } from 'node:crypto'
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import fastifyCookie from '@fastify/cookie'
import fastifyStatic from '@fastify/static'
import type { Db } from '../shared/db.ts'
import { decodeQr, encodeQr } from '../shared/emv.ts'
import { Problem, useProblemDetails } from '../shared/http.ts'
import { login, logout, whoIs, type User } from './auth.ts'
import { once, transfer } from './ledger.ts'
import { HttpCarrier, PACK_PRICE, placeOrder, type PackOrders } from './pack-orders.ts'

export interface WalletConfig { db: Db; orders: PackOrders; carrier: HttpCarrier; webRoot?: string; secureCookie?: boolean }

const COOKIE = 'wallet'
const SHOP_CITY = 'Islamabad'
const keyHeader = {
  type: 'object', required: ['idempotency-key'],
  properties: { 'idempotency-key': { type: 'string', minLength: 16, maxLength: 64 } },
}
type Keyed = { Headers: { 'idempotency-key': string } }

export function walletApp({ db, orders, carrier, webRoot, secureCookie = false }: WalletConfig): FastifyInstance {
  const app = Fastify({ logger: { level: 'warn' }, bodyLimit: 16_384 })
  useProblemDetails(app)
  app.register(fastifyCookie)
  app.addHook('onSend', async (_request, reply) => {
    reply.header('x-content-type-options', 'nosniff').header('referrer-policy', 'no-referrer')
    reply.header('content-security-policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'")
  })
  const cookie = { httpOnly: true, sameSite: 'strict', secure: secureCookie, path: '/' } as const
  const me = (request: FastifyRequest) => whoIs(db, request.cookies[COOKIE])
  const only = async (request: FastifyRequest, kind: User['kind']) => {
    const user = await me(request)
    if (user.kind !== kind) throw new Problem(403, 'WRONG_ACCOUNT', `This needs a ${kind} account`)
    return user
  }

  app.get('/healthz', async () => { await db.query('SELECT 1'); return { ok: true } })

  app.post<{ Body: { msisdn: string; pin: string } }>('/api/login', {
    schema: { body: { type: 'object', required: ['msisdn', 'pin'], properties: { msisdn: { type: 'string', pattern: '^[0-9]{8,15}$' }, pin: { type: 'string', pattern: '^[0-9]{4,8}$' } } } },
  }, async (request, reply) => {
    const token = await login(db, request.body.msisdn, request.body.pin)
    reply.setCookie(COOKIE, token, { ...cookie, maxAge: 12 * 3600 })
    return { ok: true }
  })
  app.post('/api/logout', async (request, reply) => {
    await logout(db, request.cookies[COOKIE])
    reply.clearCookie(COOKIE, cookie)
    return { ok: true }
  })

  app.get('/api/me', async (request) => {
    const user = await me(request)
    const history = await db.query(
      `SELECT t.id, t.kind, t.created_at AS at, e.amount, other.name AS with FROM entry e
       JOIN transfer t ON t.id = e.transfer_id JOIN entry o ON o.transfer_id = t.id AND o.account_id <> e.account_id
       JOIN account other ON other.id = o.account_id
       WHERE e.account_id = $1 AND t.kind <> 'opening' ORDER BY t.created_at DESC LIMIT 10`, [user.accountId])
    return { name: user.name, kind: user.kind, msisdn: user.msisdn, balancePaisa: user.balance, history: history.rows }
  })

  // How much data is left is nice to know. The wallet must keep working when the carrier's system does not.
  app.get('/api/data', async (request) => {
    const user = await only(request, 'customer')
    const order = (await db.query('SELECT id, status, reason FROM pack_order WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1', [user.accountId])).rows[0] ?? null
    const usage = await carrier.call('GET', `/v1/subscribers/${user.msisdn}`, undefined, 1500).then((r) => (r.ok ? r.json() : null)).catch(() => null)
    return { pricePaisa: PACK_PRICE, order, usage }
  })
  app.post<Keyed>('/api/pack-orders', { schema: { headers: keyHeader } }, async (request, reply) => {
    const user = await only(request, 'customer')
    const answer = await once(db, user.accountId, request.headers['idempotency-key'], 'pack', (tx) => placeOrder(tx, user))
    orders.work().catch((error) => request.log.error(error))
    return reply.code(answer.status).send(answer.body)
  })

  app.post<{ Body: { amountPaisa: number } } & Keyed>('/api/bills', {
    schema: { headers: keyHeader, body: { type: 'object', required: ['amountPaisa'], properties: { amountPaisa: { type: 'integer', minimum: 100, maximum: 5_000_000 } } } },
  }, async (request, reply) => {
    const shop = await only(request, 'shop')
    const { amountPaisa } = request.body
    const answer = await once(db, shop.accountId, request.headers['idempotency-key'], { amountPaisa }, async (tx) => {
      const id = randomBytes(6).toString('hex').toUpperCase()
      const qr = encodeQr({ merchantId: shop.accountId, name: shop.name, city: SHOP_CITY, amountPaisa, billId: id })
      await tx.query(`INSERT INTO bill (id, shop_id, amount, qr, expires_at) VALUES ($1, $2, $3, $4, now() + interval '10 minutes')`, [id, shop.accountId, amountPaisa, qr])
      return { status: 201, body: { id, qr, amountPaisa } }
    })
    return reply.code(answer.status).send(answer.body)
  })
  app.get<{ Params: { id: string } }>('/api/bills/:id', async (request) => {
    const shop = await only(request, 'shop')
    const { rows } = await db.query(
      `SELECT b.id, b.amount AS "amountPaisa", b.qr, b.paid_at AS "paidAt", b.expires_at < now() AS expired, a.name AS payer
       FROM bill b LEFT JOIN account a ON a.id = b.payer_id WHERE b.id = $1 AND b.shop_id = $2`, [request.params.id, shop.accountId])
    if (!rows[0]) throw new Problem(404, 'BILL_NOT_FOUND', 'Bill not found')
    return rows[0]
  })
  // A payment can arrive late: the phone's network may deliver it minutes after the customer gave up and left.
  // So a cancelled bill must be refused here, not only disappear from the screen.
  app.post<{ Params: { id: string } }>('/api/bills/:id/cancel', async (request) => {
    const shop = await only(request, 'shop')
    const { rowCount } = await db.query(
      'UPDATE bill SET cancelled_at = coalesce(cancelled_at, now()) WHERE id = $1 AND shop_id = $2 AND paid_at IS NULL', [request.params.id, shop.accountId])
    return { cancelled: rowCount === 1 }
  })

  const payment = { headers: keyHeader, body: { type: 'object', required: ['qr'], properties: { qr: { type: 'string', minLength: 20, maxLength: 512 } } } }
  app.post<{ Body: { qr: string } } & Keyed>('/api/payments', { schema: payment }, async (request, reply) => {
    const user = await only(request, 'customer')
    const code = decodeQr(request.body.qr)
    const answer = await once(db, user.accountId, request.headers['idempotency-key'], { qr: request.body.qr }, async (tx) => {
      const { rows } = await tx.query<{ shop_id: string; amount: number; qr: string; transfer_id: string | null; cancelled_at: Date | null; expired: boolean; name: string }>(
        `SELECT b.*, b.expires_at < now() AS expired, a.name FROM bill b JOIN account a ON a.id = b.shop_id WHERE b.id = $1 FOR UPDATE OF b`, [code.billId])
      const bill = rows[0]
      // The amount and shop come from our own record. A code that says something else was changed by someone.
      if (!bill || bill.qr !== request.body.qr) throw new Problem(404, 'BILL_NOT_FOUND', 'This bill does not exist')
      if (bill.transfer_id) throw new Problem(409, 'ALREADY_PAID', 'This bill is already paid')
      if (bill.cancelled_at) throw new Problem(409, 'BILL_CANCELLED', 'The shop cancelled this bill')
      if (bill.expired) throw new Problem(409, 'BILL_EXPIRED', 'This bill has expired. Ask the shop for a new one')
      const id = await transfer(tx, 'payment', user.accountId, bill.shop_id, bill.amount)
      await tx.query('UPDATE bill SET transfer_id = $2, payer_id = $3, paid_at = now() WHERE id = $1', [code.billId, id, user.accountId])
      return { status: 201, body: { id, amountPaisa: bill.amount, shop: bill.name } }
    })
    return reply.code(answer.status).send(answer.body)
  })

  // Settles a payment that got no answer. Either it was made, or from now on it cannot be: its key is used up.
  app.post<{ Body: { qr: string } } & Keyed>('/api/payments/cancel', { schema: payment }, async (request) => {
    const user = await only(request, 'customer')
    const answer = await once(db, user.accountId, request.headers['idempotency-key'], { qr: request.body.qr }, async () => (
      { status: 409, body: { title: 'Conflict', status: 409, detail: 'You cancelled this payment', cause: 'PAYMENT_CANCELLED' } }))
    return { paid: answer.status === 201 }
  })

  if (webRoot) {
    app.register(fastifyStatic, { root: webRoot })
    app.get('/shop', (_request, reply) => reply.sendFile('shop.html'))
  }
  return app
}
