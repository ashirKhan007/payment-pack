/** The charging function: decides how many bytes each phone may still use, and for what. */
import { randomUUID } from 'node:crypto'
import { transaction, type Db, type Tx } from '../shared/db.ts'
import { Problem } from '../shared/http.ts'
import { INTERNET, PAYMENTS, type ChargingDataRequest, type ChargingDataResponse, type MultipleUnitInformation, type MultipleUnitUsage } from '../shared/charging.ts'

/** Each promise is a tenth of the allowance, but not less than this. Smaller promises mean more messages and short pauses. */
const MIN_GRANT = 2_000_000
const MAX_VALIDITY_S = 3600

export const note = (tx: Tx | Db, supi: string, text: string) =>
  tx.query('INSERT INTO event (supi, text) VALUES ($1, $2)', [supi, text])

interface Session { ref: string; supi: string; last_sequence: number; last_response: ChargingDataResponse; closed_at: Date | null }

export async function createSession(db: Db, request: ChargingDataRequest): Promise<{ ref: string; response: ChargingDataResponse }> {
  const supi = request.subscriberIdentifier
  const pdu = request.pDUSessionChargingInformation?.pduSessionInformation
  if (!supi || !pdu) throw new Problem(400, 'MANDATORY_IE_MISSING', 'subscriberIdentifier and pduSessionInformation are required')
  return transaction(db, async (tx) => {
    // The subscriber row is the lock for everything that changes this subscriber's data.
    const found = await tx.query('SELECT 1 FROM subscriber WHERE supi = $1 FOR UPDATE', [supi])
    if (!found.rowCount) throw new Problem(404, 'USER_UNKNOWN', 'Unknown subscriber')
    // A new session for the same connection means the old one was lost, for example when the user plane restarted.
    const stale = await tx.query<{ ref: string }>(
      'UPDATE charging_session SET closed_at = now() WHERE supi = $1 AND pdu_session = $2 AND closed_at IS NULL RETURNING ref',
      [supi, pdu.pduSessionID])
    for (const { ref } of stale.rows) await tx.query('DELETE FROM reservation WHERE session_ref = $1', [ref])
    const ref = randomUUID()
    await tx.query(
      `INSERT INTO charging_session (ref, supi, pdu_session, ue_ip, notify_uri, last_sequence, last_response)
       VALUES ($1, $2, $3, $4, $5, $6, '{}')`,
      [ref, supi, pdu.pduSessionID, pdu.pduAddress?.pduIPv4Address, request.notifyUri, request.invocationSequenceNumber])
    await note(tx, supi, 'Phone connected')
    return { ref, response: await charge(tx, ref, supi, request) }
  })
}

export async function updateSession(db: Db, ref: string, request: ChargingDataRequest, release = false): Promise<ChargingDataResponse> {
  return transaction(db, async (tx) => {
    const owner = await tx.query<{ supi: string }>('SELECT supi FROM charging_session WHERE ref = $1', [ref])
    if (!owner.rows[0]) throw new Problem(404, 'CONTEXT_NOT_FOUND', 'Unknown charging session')
    const { supi } = owner.rows[0]
    await tx.query('SELECT 1 FROM subscriber WHERE supi = $1 FOR UPDATE', [supi])
    const session = (await tx.query<Session>('SELECT * FROM charging_session WHERE ref = $1', [ref])).rows[0]!
    // The sender repeats a request when the answer got lost. Usage must be counted once, so repeat the answer too.
    if (request.invocationSequenceNumber === session.last_sequence) return session.last_response
    if (session.closed_at) throw new Problem(404, 'CONTEXT_NOT_FOUND', 'This charging session is closed')
    if (request.invocationSequenceNumber < session.last_sequence) {
      throw new Problem(400, 'INVALID_MSG_FORMAT', 'invocationSequenceNumber went backwards')
    }
    const response = await charge(tx, ref, supi, request)
    if (release) {
      await tx.query('DELETE FROM reservation WHERE session_ref = $1', [ref])
      await tx.query('UPDATE charging_session SET closed_at = now() WHERE ref = $1', [ref])
      await note(tx, supi, 'Phone disconnected')
    }
    return response
  })
}

async function charge(tx: Tx, ref: string, supi: string, request: ChargingDataRequest): Promise<ChargingDataResponse> {
  const units: MultipleUnitInformation[] = []
  for (const usage of request.multipleUnitUsage ?? []) {
    await settle(tx, ref, supi, usage)
    if (usage.requestedUnit) units.push(await grant(tx, ref, supi, usage.ratingGroup))
  }
  const response: ChargingDataResponse = {
    invocationTimeStamp: new Date().toISOString(),
    invocationSequenceNumber: request.invocationSequenceNumber,
    ...(units.length && { multipleUnitInformation: units }),
  }
  await tx.query('UPDATE charging_session SET last_sequence = $2, last_response = $3 WHERE ref = $1',
    [ref, request.invocationSequenceNumber, response])
  return response
}

/** Moves reported bytes from "promised" to "used" on the allowance they were promised from. */
async function settle(tx: Tx, ref: string, supi: string, usage: MultipleUnitUsage): Promise<void> {
  const bytes = (usage.usedUnitContainer ?? []).reduce((sum, unit) => sum + unit.totalVolume, 0)
  const promised = await tx.query<{ allowance_id: number }>(
    'DELETE FROM reservation WHERE session_ref = $1 AND rating_group = $2 RETURNING allowance_id', [ref, usage.ratingGroup])
  if (!bytes) return
  if (!promised.rows[0]) return void await note(tx, supi, `${bytes} bytes reported without a grant`)
  await tx.query('UPDATE allowance SET used_bytes = used_bytes + $2 WHERE id = $1', [promised.rows[0].allowance_id, bytes])
}

async function grant(tx: Tx, ref: string, supi: string, ratingGroup: number): Promise<MultipleUnitInformation> {
  const { rows } = await tx.query<{ id: number; total_bytes: number; free: number; seconds: number }>(
    `SELECT a.id, a.total_bytes, a.total_bytes - a.used_bytes - coalesce((SELECT sum(bytes) FROM reservation r WHERE r.allowance_id = a.id), 0)::bigint AS free,
            floor(extract(epoch FROM a.expires_at - now()))::bigint AS seconds
     FROM allowance a WHERE a.supi = $1 AND a.rating_group = $2 AND a.expires_at > now() + interval '1 second'
     ORDER BY a.expires_at, a.id`, [supi, ratingGroup])
  const allowance = rows.find((row) => row.free > 0)
  if (!allowance) {
    return { ratingGroup, resultCode: rows.length ? 'QUOTA_LIMIT_REACHED' : 'END_USER_SERVICE_DENIED' }
  }
  const bytes = Math.min(allowance.free, Math.max(MIN_GRANT, Math.floor(allowance.total_bytes / 10)))
  await tx.query('INSERT INTO reservation (session_ref, rating_group, allowance_id, bytes) VALUES ($1, $2, $3, $4)',
    [ref, ratingGroup, allowance.id, bytes])
  const isLast = bytes === allowance.free
  return {
    ratingGroup, resultCode: 'SUCCESS', grantedUnit: { totalVolume: bytes },
    validityTime: Math.min(MAX_VALIDITY_S, allowance.seconds),
    // Ask again while a quarter is left, so that traffic does not pause between two grants.
    ...(isLast ? { finalUnitIndication: { finalUnitAction: 'TERMINATE' as const } } : { volumeQuotaThreshold: Math.floor(bytes / 4) }),
  }
}

export { INTERNET, PAYMENTS }
