import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { transaction, type Db } from '../shared/db.ts'
import { Problem } from '../shared/http.ts'

const derive = promisify(scrypt) as (pin: string, salt: Buffer, length: number) => Promise<Buffer>
const sha256 = (text: string) => createHash('sha256').update(text).digest()
const MAX_FAILURES = 5

export async function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(16)
  return `${salt.toString('hex')}:${(await derive(pin, salt, 32)).toString('hex')}`
}

async function pinMatches(pin: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':').map((part) => Buffer.from(part, 'hex'))
  return timingSafeEqual(await derive(pin, salt!, 32), hash!)
}

// Checked for unknown numbers too, so the answer time does not tell which numbers have an account.
const nobody = hashPin(randomBytes(8).toString('hex'))

export async function login(db: Db, msisdn: string, pin: string): Promise<string> {
  const token = await transaction(db, async (tx) => {
    const { rows } = await tx.query<{ account_id: string; pin_hash: string; failures: number; locked: boolean }>(
      'SELECT account_id, pin_hash, failures, coalesce(locked_until > now(), false) AS locked FROM login WHERE msisdn = $1 FOR UPDATE', [msisdn])
    const user = rows[0]
    if (user?.locked) throw new Problem(429, 'LOCKED', 'Too many wrong PINs. Try again in 5 minutes')
    const good = await pinMatches(pin, user?.pin_hash ?? await nobody)
    if (!user) return null
    if (!good) {
      const failures = user.failures + 1
      await tx.query(`UPDATE login SET failures = $2, locked_until = CASE WHEN $3 THEN now() + interval '5 minutes' END WHERE msisdn = $1`,
        [msisdn, failures % MAX_FAILURES, failures >= MAX_FAILURES])
      return null
    }
    const fresh = randomBytes(32).toString('base64url')
    await tx.query('UPDATE login SET failures = 0, locked_until = NULL WHERE msisdn = $1', [msisdn])
    await tx.query('DELETE FROM session WHERE expires_at < now()')
    await tx.query(`INSERT INTO session VALUES ($1, $2, now() + interval '12 hours')`, [sha256(fresh), user.account_id])
    return fresh
  })
  if (!token) throw new Problem(401, 'WRONG_LOGIN', 'Wrong number or PIN')
  return token
}

export interface User { accountId: string; name: string; kind: 'customer' | 'shop'; balance: number; msisdn: string }

export async function whoIs(db: Db, token: string | undefined): Promise<User> {
  const { rows } = await db.query<User>(
    `SELECT a.id AS "accountId", a.name, a.kind, a.balance, l.msisdn FROM session s
     JOIN account a ON a.id = s.account_id JOIN login l ON l.account_id = a.id
     WHERE s.token_hash = $1 AND s.expires_at > now()`, [sha256(token ?? '')])
  if (!rows[0]) throw new Problem(401, 'NOT_LOGGED_IN', 'Please log in')
  return rows[0]
}

export const logout = (db: Db, token: string | undefined) => db.query('DELETE FROM session WHERE token_hash = $1', [sha256(token ?? '')])
