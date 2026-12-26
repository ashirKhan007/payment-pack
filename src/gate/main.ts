import Fastify, { type FastifyInstance } from 'fastify'
import { lookup } from 'node:dns/promises'
import type { ChargingNotifyRequest } from '../shared/charging.ts'
import { env, every, requireBearer, sleep, useProblemDetails } from '../shared/http.ts'
import { Gate } from './gate.ts'
import { NftPackets, type Service } from './nft.ts'
import { connections } from './smf.ts'

const token = env('SERVICE_TOKEN')
const port = Number(env('PORT', '7780'))
const smf = env('SMF_URL')

/** PAYMENT_SERVICES lists host:port pairs. These are the only places a payment pack reaches. */
async function services(): Promise<Service[]> {
  return Promise.all(env('PAYMENT_SERVICES').split(',').map(async (entry) => {
    const [host, servicePort] = entry.split(':')
    return { ip: (await lookup(host!, 4)).address, port: Number(servicePort) }
  }))
}
let paid: Service[] | undefined
while (!paid) paid = await services().catch(async (error: Error) => { console.error(error.message); await sleep(1000); return undefined })

const packets = new NftPackets()
await packets.setup(paid, env('PHONE_SUBNET', '10.45.0.0/16'))
const gate = new Gate(packets, () => connections(smf), {
  token, chf: env('CHF_URL'), stateFile: env('STATE_FILE', '/state/gate.json'),
  notifyUri: `http://${env('POD_IP')}:${port}/notify`,
})
await gate.load()

const app = Fastify({ http2: true, logger: { level: 'warn' } }) as unknown as FastifyInstance
useProblemDetails(app)
let wake = () => {}
app.post<{ Body: ChargingNotifyRequest }>('/notify', { onRequest: requireBearer(token) }, async (_request, reply) => {
  gate.reauthorize()
  wake()
  return reply.code(204).send()
})
await app.listen({ host: '0.0.0.0', port })
console.log('gate ready')

// Everything that changes the gate's state runs in this one loop, so two changes never mix.
let syncAt = 0
const stop = every(0, 'gate', async () => {
  const woken = new Promise<void>((resolve) => { wake = resolve })
  try {
    if (Date.now() >= syncAt) { syncAt = Date.now() + 1000; await gate.syncConnections() }
  } finally {
    await gate.tick()
    await Promise.race([woken, sleep(250)])
  }
})
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, async () => { await stop(); await app.close() })
