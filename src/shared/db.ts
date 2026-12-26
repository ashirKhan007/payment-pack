import { readFileSync } from 'node:fs'
import pg from 'pg'

pg.types.setTypeParser(pg.types.builtins.INT8, (text) => {
  const value = Number(text)
  if (!Number.isSafeInteger(value)) throw new RangeError(`bigint out of range: ${text}`)
  return value
})

export type Tx = pg.PoolClient
export type Db = pg.Pool

export async function openDb(url: string, schemaFile: URL): Promise<Db> {
  const db = new pg.Pool({ connectionString: url, max: 10 })
  // An idle connection that drops must not take the process down; the next query opens a new one.
  db.on('error', (error) => console.error('database connection lost:', error.message))
  await transaction(db, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(7001)')
    await tx.query(readFileSync(schemaFile, 'utf8'))
  })
  return db
}

export async function transaction<T>(db: Db, work: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await db.connect()
  let broken: Error | undefined
  try {
    await tx.query('BEGIN')
    const result = await work(tx)
    await tx.query('COMMIT')
    return result
  } catch (error) {
    await tx.query('ROLLBACK').catch((e: Error) => { broken = e })
    throw error
  } finally {
    tx.release(broken)
  }
}
