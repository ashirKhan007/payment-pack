/**
 * Buying the pack touches two systems: the wallet takes the money and the carrier switches the pack on.
 * An order always ends as ACTIVE or REFUNDED. Each step is stored before the next begins, so a restart carries on.
 *
 *   PAID -> ACTIVE                    the carrier confirmed
 *   PAID -> CANCELLING -> REFUNDED    it refused, or did not confirm in time; money goes back once the pack is surely off
 */
import { randomUUID } from 'node:crypto'
import { transaction, type Db, type Tx } from '../shared/db.ts'
import { Problem } from '../shared/http.ts'
import { transfer, type Answer } from './ledger.ts'
import type { User } from './auth.ts'

export const PACK_PRICE = 100_00
export const CARRIER_ACCOUNT = 'carrier'

export interface Carrier {
  order(id: string, msisdn: string): Promise<'on' | 'refused' | 'unknown'>
  cancel(id: string, msisdn: string): Promise<boolean>
}
export interface Order { id: string; account_id: string; msisdn: string; amount: number; status: 'PAID' | 'CANCELLING' | 'ACTIVE' | 'REFUNDED'; created_at: Date }

export async function placeOrder(tx: Tx, user: User): Promise<Answer> {
  await tx.query('SELECT 1 FROM account WHERE id = $1 FOR NO KEY UPDATE', [user.accountId])
  const running = await tx.query(`SELECT 1 FROM pack_order WHERE account_id = $1 AND status IN ('PAID', 'CANCELLING')`, [user.accountId])
  if (running.rowCount) throw new Problem(409, 'ORDER_RUNNING', 'Your last order is still being processed')
  const id = randomUUID()
  await transfer(tx, 'pack', user.accountId, CARRIER_ACCOUNT, PACK_PRICE)
  await tx.query(`INSERT INTO pack_order (id, account_id, msisdn, amount, status) VALUES ($1, $2, $3, $4, 'PAID')`,
    [id, user.accountId, user.msisdn, PACK_PRICE])
  return { status: 202, body: { id, status: 'PAID' } }
}

export class PackOrders {
  private readonly db: Db
  private readonly carrier: Carrier
  private readonly giveUpMs: number
  constructor(db: Db, carrier: Carrier, giveUpMs = 20_000) { this.db = db; this.carrier = carrier; this.giveUpMs = giveUpMs }

  /** Moves every unfinished order one step forward. Several wallets may run this at the same time. */
  async work(): Promise<void> {
    // Taking an order pushes its next try into the future, so another wallet leaves it alone for that long.
    const { rows } = await this.db.query<Order>(
      `UPDATE pack_order SET next_try_at = now() + interval '10 seconds' WHERE id IN (
         SELECT id FROM pack_order WHERE status IN ('PAID', 'CANCELLING') AND next_try_at <= now()
         ORDER BY created_at LIMIT 20 FOR UPDATE SKIP LOCKED) RETURNING *`)
    await Promise.all(rows.map((order) => this.step(order)))
  }

  private async step(order: Order): Promise<void> {
    if (order.status === 'PAID') {
      const result = await this.carrier.order(order.id, order.msisdn)
      if (result === 'on') return this.move(order.id, 'PAID', 'ACTIVE')
      const late = Date.now() - order.created_at.getTime() > this.giveUpMs
      if (result === 'unknown' && !late) return this.tryAgainSoon(order.id)
      await this.move(order.id, 'PAID', 'CANCELLING', result === 'refused' ? 'The carrier refused the order' : 'The carrier did not confirm in time')
    }
    if (!(await this.carrier.cancel(order.id, order.msisdn))) return this.tryAgainSoon(order.id)
    await transaction(this.db, async (tx) => {
      const mine = await tx.query(`UPDATE pack_order SET status = 'REFUNDED' WHERE id = $1 AND status = 'CANCELLING'`, [order.id])
      if (mine.rowCount) await transfer(tx, 'refund', CARRIER_ACCOUNT, order.account_id, order.amount)
    })
  }

  private async move(id: string, from: string, to: string, reason?: string): Promise<void> {
    await this.db.query('UPDATE pack_order SET status = $3, reason = $4 WHERE id = $1 AND status = $2', [id, from, to, reason])
  }
  private async tryAgainSoon(id: string): Promise<void> {
    await this.db.query(`UPDATE pack_order SET next_try_at = now() + interval '1 second' WHERE id = $1`, [id])
  }
}

export class HttpCarrier implements Carrier {
  private readonly url: string
  private readonly token: string
  constructor(url: string, token: string) { this.url = url; this.token = token }

  call(method: string, path: string, body?: object, timeoutMs = 8000): Promise<Response> {
    return fetch(this.url + path, {
      method, signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${this.token}`, ...(body && { 'content-type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    })
  }
  async order(id: string, msisdn: string) {
    try {
      const { status } = await this.call('PUT', `/v1/packs/${id}`, { msisdn })
      return status === 200 ? 'on' : [404, 409, 410].includes(status) ? 'refused' : 'unknown'
    } catch { return 'unknown' }
  }
  async cancel(id: string, msisdn: string) {
    try {
      const { status } = await this.call('POST', `/v1/packs/${id}/cancel`, { msisdn })
      // A number the carrier does not know cannot have a pack either.
      return status === 204 || status === 404
    } catch { return false }
  }
}
