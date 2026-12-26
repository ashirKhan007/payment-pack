import { createHash, randomUUID } from 'node:crypto'
import { transaction, type Db, type Tx } from '../shared/db.ts'
import { Problem } from '../shared/http.ts'

/** Moves money from one account to another inside the caller's transaction. Amounts are whole paisa. */
export async function transfer(tx: Tx, kind: 'opening' | 'payment' | 'pack' | 'refund', from: string, to: string, amount: number): Promise<string> {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Problem(400, 'INVALID_AMOUNT', 'The amount must be positive')
  if (from === to) throw new Problem(400, 'SAME_ACCOUNT', 'You cannot pay yourself')
  // Always lock in the same order, so two transfers in opposite directions cannot block each other.
  const { rows } = await tx.query<{ id: string; kind: string; balance: number }>(
    'SELECT id, kind, balance FROM account WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE', [[from, to]])
  const payer = rows.find((row) => row.id === from)
  if (!payer || rows.length !== 2) throw new Problem(404, 'ACCOUNT_NOT_FOUND', 'Account not found')
  if (payer.kind !== 'opening' && payer.balance < amount) throw new Problem(409, 'INSUFFICIENT_FUNDS', 'Your balance is too low')
  const id = randomUUID()
  await tx.query('INSERT INTO transfer (id, kind) VALUES ($1, $2)', [id, kind])
  await tx.query('INSERT INTO entry (transfer_id, account_id, amount) VALUES ($1, $2, $3), ($1, $4, $5)', [id, from, -amount, to, amount])
  await tx.query('UPDATE account SET balance = balance + CASE id WHEN $1 THEN -$3::bigint ELSE $3::bigint END WHERE id IN ($1, $2)', [from, to, amount])
  return id
}

export interface Answer { status: number; body: object }

/**
 * Runs a money request once per key. A repeat, even at the same moment, waits for the first and gets its answer.
 * When the work fails nothing is kept, so the same key can be tried again.
 */
export function once(db: Db, accountId: string, key: string, request: unknown, work: (tx: Tx) => Promise<Answer>): Promise<Answer> {
  const hash = createHash('sha256').update(JSON.stringify(request)).digest('hex')
  return transaction(db, async (tx) => {
    const first = await tx.query('INSERT INTO idempotency (account_id, key, request_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [accountId, key, hash])
    if (!first.rowCount) {
      const saved = (await tx.query<Answer & { request_hash: string }>(
        'SELECT request_hash, status, body FROM idempotency WHERE account_id = $1 AND key = $2', [accountId, key])).rows[0]!
      if (saved.request_hash !== hash) throw new Problem(422, 'KEY_REUSED', 'This Idempotency-Key was used for a different request')
      return { status: saved.status, body: saved.body }
    }
    const answer = await work(tx)
    await tx.query('UPDATE idempotency SET status = $3, body = $4 WHERE account_id = $1 AND key = $2', [accountId, key, answer.status, answer.body])
    return answer
  })
}
