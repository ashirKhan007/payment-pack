/** Carrier and gate together over real HTTP/2, with a stand-in for the packet filter. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import Fastify, { type FastifyInstance } from 'fastify'
import { carrierApi, chargingApi, startMonth } from '../src/carrier/app.ts'
import { cancelPack, orderPack } from '../src/carrier/packs.ts'
import { Gate } from '../src/gate/gate.ts'
import type { Connection } from '../src/gate/smf.ts'
import type { Db } from '../src/shared/db.ts'
import { every } from '../src/shared/http.ts'
import { FakePackets, freshDb, TOKEN, until } from './support.ts'

const ALI = { supi: 'imsi-999700000000001', psi: 1, dnn: 'internet', ip: '10.45.0.2' }
const MSISDN = '920000000001'
const config = { token: TOKEN, lab: true }

let db: Db, drop: () => Promise<void>, chf: FastifyInstance, notify: FastifyInstance
let packets: FakePackets, phones: Connection[], gate: Gate, stop: () => Promise<void>
let settings: ConstructorParameters<typeof Gate>[2]
let chfPort: number

const port = (app: FastifyInstance) => (app.server.address() as { port: number }).port
const startGate = async () => {
  gate = new Gate(packets, async () => phones, settings)
  await gate.load()
  stop = every(20, 'gate', async () => { await gate.syncConnections(); await gate.tick() })
}
const usage = async () => (await carrierApi(db, config).inject({ url: `/v1/subscribers/${MSISDN}`, headers: { authorization: `Bearer ${TOKEN}` } })).json()
const useInternet = async (total: number) => {
  for (let sent = 0; sent < total;) {
    if (packets.packet(ALI.ip, 'internet', 10_000)) sent += 10_000
    else await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

beforeEach(async () => {
  ({ db, drop } = await freshDb('carrier'))
  await db.query('INSERT INTO subscriber VALUES ($1, $2)', [ALI.supi, MSISDN])
  await startMonth(db, ALI.supi, 5_000_000)
  chf = chargingApi(db, config)
  await chf.listen({ port: 0 })
  chfPort = port(chf)
  notify = Fastify({ http2: true }) as unknown as FastifyInstance
  notify.post('/notify', async (_r, reply) => { gate.reauthorize(); return reply.code(204).send() })
  await notify.listen({ port: 0 })
  packets = new FakePackets()
  phones = [ALI]
  settings = {
    token: TOKEN, chf: `http://localhost:${chfPort}`, notifyUri: `http://localhost:${port(notify)}/notify`,
    stateFile: join(await mkdtemp(join(tmpdir(), 'gate-')), 'gate.json'),
  }
  await startGate()
  await until('the phone is online', () => packets.packet(ALI.ip, 'internet', 100))
})
afterEach(async () => { await stop(); await chf.close(); await notify.close(); await drop() })

const finishInternet = async () => {
  await useInternet(4_900_000)
  await until('internet stops', async () => !packets.packet(ALI.ip, 'internet', 10_000) && (await usage()).internet.usedBytes >= 4_980_000)
}

test('internet stops when the monthly data is used up, and so do payments', async () => {
  await finishInternet()
  assert.ok((await usage()).internet.usedBytes <= 5_000_000)
  assert.equal(packets.packet(ALI.ip, 'payment service', 1500), false)
})

test('the pack opens payments only, on the live connection', async () => {
  await finishInternet()
  const pack = await orderPack(db, randomUUID(), MSISDN, TOKEN)
  assert.equal(pack.status, 'ACTIVE')
  assert.equal(packets.packet(ALI.ip, 'payment service', 1500), true)
  assert.equal(packets.packet(ALI.ip, 'internet', 10_000), false)
})

test('with the pack, payments do not use up normal data', async () => {
  await orderPack(db, randomUUID(), MSISDN, TOKEN)
  const before = packets.passed.get('net_10_45_0_2')
  assert.equal(packets.packet(ALI.ip, 'payment service', 1500), true)
  assert.equal(packets.passed.get('net_10_45_0_2'), before)
})

test('the same order twice is one pack, a second order is refused', async () => {
  const id = randomUUID()
  await Promise.all([orderPack(db, id, MSISDN, TOKEN), orderPack(db, id, MSISDN, TOKEN)])
  assert.equal((await db.query('SELECT 1 FROM pack')).rowCount, 1)
  await assert.rejects(orderPack(db, randomUUID(), MSISDN, TOKEN), { code: 'PACK_ALREADY_ACTIVE' })
})

test('a cancelled order stays off, even when the order arrives after the cancellation', async () => {
  const id = randomUUID()
  await cancelPack(db, id, MSISDN, TOKEN)
  assert.equal((await orderPack(db, id, MSISDN, TOKEN)).status, 'CANCELLED')
  assert.equal((await usage()).pack, null)
})

test('a pack is not called active when the network does not confirm it', async () => {
  await stop()
  await assert.rejects(orderPack(db, randomUUID(), MSISDN, TOKEN), { code: 'NETWORK_DID_NOT_CONFIRM' })
  assert.equal((await usage()).pack, null)
})

test('data use and the pack follow a phone that comes back with a new address', async () => {
  await orderPack(db, randomUUID(), MSISDN, TOKEN)
  await finishInternet()
  phones = [{ ...ALI, ip: '10.45.0.9' }]
  await until('payments work on the new address', () => packets.packet('10.45.0.9', 'payment service', 1500))
  assert.equal(packets.packet('10.45.0.9', 'internet', 10_000), false)
  assert.equal(packets.packet(ALI.ip, 'payment service', 1500), false)
})

test('a gate restart loses no usage and does not interrupt the phone', async () => {
  await useInternet(1_000_000)
  await stop()
  assert.equal(packets.packet(ALI.ip, 'internet', 10_000), true)
  await startGate()
  await useInternet(500_000)
  await until('all usage is reported', async () => (await usage()).internet.usedBytes === packets.passed.get('net_10_45_0_2'), 8000)
})

test('usage is counted once when the charging function dies and comes back', async () => {
  await useInternet(1_000_000)
  await chf.close()
  while (packets.packet(ALI.ip, 'internet', 10_000)) { /* use up what was granted */ }
  await new Promise((resolve) => setTimeout(resolve, 200))
  chf = chargingApi(db, config)
  await chf.listen({ port: chfPort })
  await until('internet is back', () => packets.packet(ALI.ip, 'internet', 10_000))
  await until('all usage is reported', async () => (await usage()).internet.usedBytes === packets.passed.get('net_10_45_0_2'), 8000)
})

test('many phones at once are all served without errors', async (t) => {
  const errors = t.mock.method(console, 'error', () => {})
  const more = Array.from({ length: 30 }, (_, i) => ({ ...ALI, supi: `imsi-9997000000001${10 + i}`, ip: `10.45.1.${i + 1}` }))
  for (const [i, { supi }] of more.entries()) {
    await db.query('INSERT INTO subscriber VALUES ($1, $2)', [supi, `9200000001${10 + i}`])
    await startMonth(db, supi, 5_000_000)
  }
  phones = [ALI, ...more]
  await until('all phones are online', () => more.every(({ ip }) => packets.packet(ip, 'internet', 100)))
  for (const { ip } of more) packets.packet(ip, 'internet', 1_900_000)
  gate.reauthorize()
  const counted = async () => (await db.query<{ n: number }>('SELECT count(*) AS n FROM allowance WHERE used_bytes >= 1900100')).rows[0]!.n
  await until('all usage is counted', async () => (await counted()) === 30)
  assert.deepEqual(errors.mock.calls.map((call) => call.arguments), [])
})

test('an answer that got lost is given again without charging twice', async () => {
  await stop()
  const { ref } = (await db.query<{ ref: string }>('SELECT ref FROM charging_session WHERE closed_at IS NULL')).rows[0]!
  const url = `/nchf-convergedcharging/v3/chargingdata/${ref}/update`
  const payload = {
    nfConsumerIdentification: { nodeFunctionality: 'SMF' }, invocationTimeStamp: new Date().toISOString(), invocationSequenceNumber: 1000,
    multipleUnitUsage: [{ ratingGroup: 1, requestedUnit: {}, usedUnitContainer: [{ localSequenceNumber: 1, totalVolume: 1234 }] }],
  }
  const before = (await usage()).internet.usedBytes
  const answers = await Promise.all([1, 2, 3].map(() => chf.inject({ method: 'POST', url, payload, headers: { authorization: `Bearer ${TOKEN}` } })))
  assert.deepEqual(answers.map((a) => a.statusCode), [200, 200, 200])
  assert.equal(new Set(answers.map((a) => a.body)).size, 1)
  assert.equal((await usage()).internet.usedBytes, before + 1234)
})

test('nobody can talk to the charging function without the service token', async () => {
  const answer = await chf.inject({ method: 'POST', url: '/nchf-convergedcharging/v3/chargingdata', payload: {} })
  assert.equal(answer.statusCode, 401)
  assert.match(String(answer.headers['content-type']), /^application\/problem\+json/)
})
