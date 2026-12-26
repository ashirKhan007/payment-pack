import { openDb, transaction } from '../shared/db.ts'
import { env, every } from '../shared/http.ts'
import { walletApp } from './app.ts'
import { hashPin } from './auth.ts'
import { transfer } from './ledger.ts'
import { CARRIER_ACCOUNT, HttpCarrier, PackOrders } from './pack-orders.ts'

const db = await openDb(env('DATABASE_URL'), new URL('schema.sql', import.meta.url))

await transaction(db, async (tx) => {
  await tx.query(`INSERT INTO account (id, name, kind) VALUES ('opening', 'Opening balances', 'opening'), ($1, 'Payment pack', 'carrier') ON CONFLICT DO NOTHING`, [CARRIER_ACCOUNT])
  if (process.env.LAB !== '1') return
  // Two made-up people with made-up money.
  for (const [id, name, kind, msisdn, balance] of [
    ['ali', 'Ali', 'customer', '920000000001', 5000_00],
    ['bismillah-store', 'Bismillah General Store', 'shop', '920000000002', 0],
  ] as const) {
    const added = await tx.query('INSERT INTO account (id, name, kind) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [id, name, kind])
    if (!added.rowCount) continue
    await tx.query('INSERT INTO login (msisdn, account_id, pin_hash) VALUES ($1, $2, $3)', [msisdn, id, await hashPin(env('LAB_PIN', '1234'))])
    if (balance) await transfer(tx, 'opening', 'opening', id, balance)
  }
})

const carrier = new HttpCarrier(env('CARRIER_URL'), env('SERVICE_TOKEN'))
const orders = new PackOrders(db, carrier)
const stop = every(1000, 'pack orders', () => orders.work())
const app = walletApp({ db, orders, carrier, secureCookie: env('SECURE_COOKIE', '1') === '1', ...(process.env.WEB_ROOT && { webRoot: process.env.WEB_ROOT }) })
await app.listen({ host: '0.0.0.0', port: Number(env('PORT', '8080')) })
console.log('wallet ready')
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, async () => { await app.close(); await stop(); await db.end() })
