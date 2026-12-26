/** Checks every charging message we send and answer against the schema that 3GPP publishes for TS 32.291. */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ajv, type ValidateFunction } from 'ajv'
import formats from 'ajv-formats'
import { parseDocument } from 'yaml'
import type { FastifyInstance } from 'fastify'
import { chargingApi, startMonth } from '../src/carrier/app.ts'
import { Gate } from '../src/gate/gate.ts'
import { FakePackets, freshDb, TOKEN } from './support.ts'

const COMMIT = '117674b61cd9ae4f68f5b5f91ec63686b8930cab' // 3GPP Release 18
const MAIN = 'TS32291_Nchf_ConvergedCharging.yaml'
const CACHE = new URL(`../.cache/3gpp-${COMMIT}/`, import.meta.url)

async function specification(file: string): Promise<object> {
  await mkdir(CACHE, { recursive: true })
  const text = await readFile(new URL(file, CACHE), 'utf8').catch(async () => {
    const response = await fetch(`https://raw.githubusercontent.com/jdegre/5GC_APIs/${COMMIT}/${file}`)
    if (!response.ok) throw new Error(`${file}: ${response.status}`)
    const body = await response.text()
    await writeFile(new URL(file, CACHE), body)
    return body
  })
  const document = parseDocument(text)
  // Some other published files have typing mistakes that a strict reader refuses. The one we test against has none.
  if (file === MAIN) assert.deepEqual(document.errors, [])
  return document.toJS({ maxAliasCount: -1 })
}

async function validators() {
  const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: true })
  ;(formats as unknown as (a: Ajv) => void)(ajv)
  const todo = [MAIN], seen = new Set(todo)
  for (let file; (file = todo.pop());) {
    const document = await specification(file)
    ajv.addSchema({ $id: `https://3gpp/${file}`, ...document })
    for (const [, next] of JSON.stringify(document).matchAll(/"\$ref":"(TS\w+\.yaml)#/g)) {
      if (!seen.has(next!)) { seen.add(next!); todo.push(next!) }
    }
  }
  return (name: string) => ajv.compile({ $ref: `https://3gpp/${MAIN}#/components/schemas/${name}` })
}

let db: Awaited<ReturnType<typeof freshDb>>, chf: FastifyInstance
let request: ValidateFunction, response: ValidateFunction
const seen: { url: string; body: unknown; answer: unknown }[] = []

before(async () => {
  const schema = await validators()
  request = schema('ChargingDataRequest')
  response = schema('ChargingDataResponse')
  db = await freshDb('carrier')
  chf = chargingApi(db.db, { token: TOKEN })
  chf.addHook('onSend', async (req, _reply, payload) => { seen.push({ url: req.url, body: req.body, answer: payload ? JSON.parse(String(payload)) : null }); return payload })
  await chf.listen({ port: 0 })
})
after(async () => { await chf?.close(); await db?.drop() })

test('the schema check itself catches a wrong message', () => {
  assert.equal(request({ invocationTimeStamp: 'yesterday', invocationSequenceNumber: -1 }), false)
})

test('a whole session, from connecting to leaving, follows TS 32.291', async () => {
  const supi = 'imsi-999700000000001'
  await db.db.query('INSERT INTO subscriber VALUES ($1, $2)', [supi, '920000000001'])
  await startMonth(db.db, supi, 3_000_000)
  const packets = new FakePackets()
  let phones = [{ supi, psi: 1, dnn: 'internet', ip: '10.45.0.2' }]
  const gate = new Gate(packets, async () => phones, {
    token: TOKEN, chf: `http://localhost:${(chf.server.address() as { port: number }).port}`, notifyUri: 'http://gate.test/notify',
    stateFile: join(await mkdtemp(join(tmpdir(), 'gate-')), 'gate.json'),
  })
  await gate.syncConnections()
  for (let i = 0; i < 400; i++) { packets.packet('10.45.0.2', 'internet', 10_000); if (i % 20 === 0) await gate.tick() }
  gate.reauthorize()
  await gate.tick()
  phones = []
  await gate.syncConnections()

  assert.ok(seen.some((m) => m.url.endsWith('/chargingdata')) && seen.some((m) => m.url.endsWith('/update')) && seen.some((m) => m.url.endsWith('/release')))
  assert.match(JSON.stringify(seen), /finalUnitIndication/)
  assert.match(JSON.stringify(seen), /QUOTA_LIMIT_REACHED/)
  for (const message of seen) {
    assert.ok(request(message.body), `${message.url}: ${JSON.stringify(request.errors)}`)
    if (message.answer) assert.ok(response(message.answer), `answer to ${message.url}: ${JSON.stringify(response.errors)}`)
  }
})
