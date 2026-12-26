import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { openDb, type Db } from '../src/shared/db.ts'
import { counterKey, type Bucket, type Packets } from '../src/gate/nft.ts'

const ADMIN = process.env.TEST_DATABASE_URL ?? 'postgres://dev:dev@localhost:5432/postgres'
export const TOKEN = 'test-token'

/** A new empty database with the real schema, removed afterwards. */
export async function freshDb(service: 'carrier' | 'wallet'): Promise<{ db: Db; drop: () => Promise<void> }> {
  const name = `test_${randomUUID().replaceAll('-', '')}`
  const admin = new pg.Client(ADMIN)
  await admin.connect()
  await admin.query(`CREATE DATABASE ${name}`)
  const url = new URL(ADMIN)
  url.pathname = `/${name}`
  const db = await openDb(url.href, new URL(`../src/${service}/schema.sql`, import.meta.url))
  return { db, drop: async () => { await db.end(); await admin.query(`DROP DATABASE ${name} WITH (FORCE)`); await admin.end() } }
}

export async function until(what: string, check: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** Stands in for nftables: same rules, no kernel. */
export class FakePackets implements Packets {
  passed = new Map<string, number>()
  left = new Map<string, number>()
  async setup() {}
  async counters() { return new Map(this.passed) }
  async allow(ip: string, bucket: Bucket, bytes: number) {
    const key = counterKey(ip, bucket)
    this.left.set(key, bytes)
    if (!this.passed.has(key)) this.passed.set(key, 0)
  }
  async remove(ip: string) {
    for (const bucket of ['net', 'pay'] as const) { this.passed.delete(counterKey(ip, bucket)); this.left.delete(counterKey(ip, bucket)) }
  }
  /** Sends a packet. Returns whether it got through. */
  packet(ip: string, to: 'payment service' | 'internet', bytes: number): boolean {
    for (const bucket of to === 'payment service' ? ['pay', 'net'] as const : ['net'] as const) {
      const key = counterKey(ip, bucket)
      const left = this.left.get(key) ?? 0
      if (left < bytes) { if (left) this.left.set(key, 0); continue }
      this.left.set(key, left - bytes)
      this.passed.set(key, (this.passed.get(key) ?? 0) + bytes)
      return true
    }
    return false
  }
}
