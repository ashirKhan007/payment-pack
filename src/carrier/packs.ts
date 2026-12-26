/** Orders for the payment pack. The caller chooses the id, so asking twice for the same id changes nothing. */
import { transaction, type Db } from '../shared/db.ts'
import { h2post } from '../shared/h2.ts'
import { Problem, sleep } from '../shared/http.ts'
import { note, PAYMENTS } from './charging.ts'

export const PACK = { pricePaisa: 100_00, days: 30, bytes: 50_000_000 }
const CONFIRM_MS = 5000

export interface PackRow { id: string; supi: string; status: 'ACTIVATING' | 'ACTIVE' | 'CANCELLED'; expires_at: Date }

/** Tells the network to ask for new grants now instead of when the current ones run out. */
export async function reauthorize(db: Db, supi: string, token: string): Promise<void> {
  const open = await db.query<{ notify_uri: string | null }>(
    'SELECT notify_uri FROM charging_session WHERE supi = $1 AND closed_at IS NULL', [supi])
  await Promise.all(open.rows.map(async ({ notify_uri }) => {
    if (!notify_uri) return
    // The gate also asks again by itself every minute, so a lost message only causes a delay.
    await h2post(notify_uri, token, { notificationType: 'REAUTHORIZATION' }, 1000)
      .catch((error: Error) => console.error(`could not reach the gate: ${error.message}`))
  }))
}

export async function orderPack(db: Db, id: string, msisdn: string, token: string): Promise<PackRow> {
  const pack = await transaction(db, async (tx) => {
    const subscriber = await tx.query<{ supi: string }>('SELECT supi FROM subscriber WHERE msisdn = $1 FOR UPDATE', [msisdn])
    if (!subscriber.rows[0]) throw new Problem(404, 'USER_UNKNOWN', 'This number is not on our network')
    const { supi } = subscriber.rows[0]
    const known = (await tx.query<PackRow>('SELECT * FROM pack WHERE id = $1', [id])).rows[0]
    if (known) return known
    await tx.query(`UPDATE pack SET status = 'CANCELLED' WHERE supi = $1 AND status <> 'CANCELLED' AND expires_at <= now()`, [supi])
    const live = await tx.query(`SELECT 1 FROM pack WHERE supi = $1 AND status <> 'CANCELLED'`, [supi])
    if (live.rowCount) throw new Problem(409, 'PACK_ALREADY_ACTIVE', 'This number already has a payment pack')
    const created = (await tx.query<PackRow>(
      `INSERT INTO pack (id, supi, status, expires_at) VALUES ($1, $2, 'ACTIVATING', now() + make_interval(days => $3)) RETURNING *`,
      [id, supi, PACK.days])).rows[0]!
    await tx.query(
      `INSERT INTO allowance (supi, rating_group, pack_id, total_bytes, expires_at) VALUES ($1, $2, $3, $4, $5)`,
      [supi, PAYMENTS, id, PACK.bytes, created.expires_at])
    return created
  })
  if (pack.status !== 'ACTIVATING') return pack

  // The pack counts as active once the network has really asked for and received its first grant.
  const deadline = Date.now() + CONFIRM_MS
  await reauthorize(db, pack.supi, token)
  while (Date.now() < deadline) {
    const done = await db.query<PackRow>(
      `UPDATE pack p SET status = 'ACTIVE' WHERE p.id = $1 AND p.status = 'ACTIVATING'
         AND (NOT EXISTS (SELECT 1 FROM charging_session s WHERE s.supi = p.supi AND s.closed_at IS NULL)
              OR EXISTS (SELECT 1 FROM allowance a LEFT JOIN reservation r ON r.allowance_id = a.id
                         WHERE a.pack_id = p.id AND (r.bytes IS NOT NULL OR a.used_bytes > 0)))
       RETURNING *`, [id])
    if (done.rows[0]) {
      await note(db, pack.supi, 'Payment pack switched on')
      return done.rows[0]
    }
    const now = (await db.query<PackRow>('SELECT * FROM pack WHERE id = $1', [id])).rows[0]!
    if (now.status !== 'ACTIVATING') return now
    await sleep(100)
  }
  throw new Problem(503, 'NETWORK_DID_NOT_CONFIRM', 'The network did not switch the pack on in time')
}

/** After this returns, the pack with this id is off and can never be switched on, even if the order arrives later. */
export async function cancelPack(db: Db, id: string, msisdn: string, token: string): Promise<void> {
  const supi = await transaction(db, async (tx) => {
    const subscriber = await tx.query<{ supi: string }>('SELECT supi FROM subscriber WHERE msisdn = $1 FOR UPDATE', [msisdn])
    if (!subscriber.rows[0]) throw new Problem(404, 'USER_UNKNOWN', 'This number is not on our network')
    const { supi } = subscriber.rows[0]
    await tx.query(`INSERT INTO pack (id, supi, status, expires_at) VALUES ($1, $2, 'CANCELLED', now())
                    ON CONFLICT (id) DO UPDATE SET status = 'CANCELLED'`, [id, supi])
    const off = await tx.query('UPDATE allowance SET expires_at = now() WHERE pack_id = $1 AND expires_at > now()', [id])
    if (off.rowCount) await note(tx, supi, 'Payment pack cancelled')
    return off.rowCount ? supi : null
  })
  if (supi) await reauthorize(db, supi, token)
}
