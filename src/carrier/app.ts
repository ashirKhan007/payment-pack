import Fastify, { type FastifyInstance } from 'fastify'
import fastifyStatic from '@fastify/static'
import type { Db } from '../shared/db.ts'
import type { ChargingDataRequest } from '../shared/charging.ts'
import { Problem, requireBearer, useProblemDetails } from '../shared/http.ts'
import { createSession, INTERNET, note, PAYMENTS, updateSession } from './charging.ts'
import { cancelPack, orderPack, PACK, reauthorize } from './packs.ts'

export interface CarrierConfig { token: string; webRoot?: string; lab?: boolean }

const chargingBody = {
  type: 'object',
  required: ['nfConsumerIdentification', 'invocationTimeStamp', 'invocationSequenceNumber'],
  properties: {
    subscriberIdentifier: { type: 'string', pattern: '^imsi-[0-9]{5,15}$' },
    invocationTimeStamp: { type: 'string', format: 'date-time' },
    invocationSequenceNumber: { type: 'integer', minimum: 0, maximum: 4294967295 },
    notifyUri: { type: 'string', format: 'uri' },
    multipleUnitUsage: {
      type: 'array', minItems: 1,
      items: {
        type: 'object', required: ['ratingGroup'],
        properties: {
          ratingGroup: { type: 'integer', minimum: 0 },
          requestedUnit: { type: 'object' },
          usedUnitContainer: {
            type: 'array', minItems: 1,
            items: {
              type: 'object', required: ['localSequenceNumber'],
              properties: { localSequenceNumber: { type: 'integer' }, totalVolume: { type: 'integer', minimum: 0, default: 0 } },
            },
          },
        },
      },
    },
  },
}

/** What the 5G network talks to: Nchf_ConvergedCharging over HTTP/2. */
export function chargingApi(db: Db, config: CarrierConfig): FastifyInstance {
  const app = Fastify({ http2: true, logger: { level: 'warn' }, ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } }) as unknown as FastifyInstance
  useProblemDetails(app)
  app.addHook('onRequest', requireBearer(config.token))
  const root = '/nchf-convergedcharging/v3/chargingdata'
  app.post<{ Body: ChargingDataRequest }>(root, { schema: { body: chargingBody } }, async (request, reply) => {
    const { ref, response } = await createSession(db, request.body)
    return reply.code(201).header('location', `${root}/${ref}`).send(response)
  })
  const params = { type: 'object', properties: { ref: { type: 'string', format: 'uuid' } } }
  app.post<{ Body: ChargingDataRequest; Params: { ref: string } }>(`${root}/:ref/update`, { schema: { body: chargingBody, params } },
    (request) => updateSession(db, request.params.ref, request.body))
  app.post<{ Body: ChargingDataRequest; Params: { ref: string } }>(`${root}/:ref/release`, { schema: { body: chargingBody, params } },
    async (request, reply) => {
      await updateSession(db, request.params.ref, request.body, true)
      return reply.code(204).send()
    })
  return app
}

const usageSql = `
  SELECT s.msisdn, s.supi, c.ue_ip AS ip,
    coalesce((SELECT sum(total_bytes) FROM allowance WHERE supi = s.supi AND rating_group = ${INTERNET} AND expires_at > now()), 0)::bigint AS total,
    coalesce((SELECT sum(least(used_bytes, total_bytes)) FROM allowance WHERE supi = s.supi AND rating_group = ${INTERNET} AND expires_at > now()), 0)::bigint AS used,
    (SELECT json_build_object('id', p.id, 'expiresAt', p.expires_at, 'totalBytes', a.total_bytes, 'usedBytes', a.used_bytes)
       FROM pack p JOIN allowance a ON a.pack_id = p.id
      WHERE p.supi = s.supi AND p.status = 'ACTIVE' AND p.expires_at > now()) AS pack
  FROM subscriber s LEFT JOIN charging_session c ON c.supi = s.supi AND c.closed_at IS NULL`

interface UsageRow { msisdn: string; supi: string; ip: string | null; total: number; used: number; pack: object | null }
const present = (row: UsageRow) => ({
  msisdn: row.msisdn, online: row.ip !== null, ip: row.ip, internet: { totalBytes: row.total, usedBytes: row.used }, pack: row.pack,
})

/** What the wallet and the network screen talk to. */
export function carrierApi(db: Db, config: CarrierConfig): FastifyInstance {
  const app = Fastify({ logger: { level: 'warn' } })
  useProblemDetails(app)
  app.get('/healthz', async () => { await db.query('SELECT 1'); return { ok: true } })

  app.register(async (api) => {
    api.addHook('onRequest', requireBearer(config.token))
    const id = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } }
    const body = { type: 'object', required: ['msisdn'], properties: { msisdn: { type: 'string', pattern: '^[0-9]{8,15}$' } } }
    api.get('/v1/pack-offer', async () => PACK)
    api.put<{ Params: { id: string }; Body: { msisdn: string } }>('/v1/packs/:id', { schema: { params: id, body } }, async (request) => {
      const pack = await orderPack(db, request.params.id, request.body.msisdn, config.token)
      if (pack.status === 'CANCELLED') throw new Problem(410, 'PACK_CANCELLED', 'This order was cancelled')
      return { id: pack.id, status: pack.status, expiresAt: pack.expires_at }
    })
    api.post<{ Params: { id: string }; Body: { msisdn: string } }>('/v1/packs/:id/cancel', { schema: { params: id, body } }, async (request, reply) => {
      await cancelPack(db, request.params.id, request.body.msisdn, config.token)
      return reply.code(204).send()
    })
    api.get<{ Params: { msisdn: string } }>('/v1/subscribers/:msisdn', async (request) => {
      const { rows } = await db.query<UsageRow>(`${usageSql} WHERE s.msisdn = $1`, [request.params.msisdn])
      if (!rows[0]) throw new Problem(404, 'USER_UNKNOWN', 'This number is not on our network')
      return present(rows[0])
    })
    if (config.lab) {
      // Lab only: starts a new month with a data allowance of any size.
      api.post<{ Params: { msisdn: string }; Body: { bytes: number } }>('/lab/subscribers/:msisdn/new-month', async (request) => {
        const { rows } = await db.query<{ supi: string }>('SELECT supi FROM subscriber WHERE msisdn = $1', [request.params.msisdn])
        if (!rows[0]) throw new Problem(404, 'USER_UNKNOWN', 'This number is not on our network')
        await startMonth(db, rows[0].supi, request.body.bytes)
        await reauthorize(db, rows[0].supi, config.token)
        return { ok: true }
      })
    }
  })

  // The network screen shows the lab's two made-up numbers, so it needs no login.
  if (config.lab) {
    app.get('/v1/network', async () => {
      const subscribers = await db.query<UsageRow>(`${usageSql} ORDER BY s.supi`)
      const events = await db.query('SELECT e.id, e.at, e.text, s.msisdn FROM event e JOIN subscriber s USING (supi) ORDER BY e.id DESC LIMIT 12')
      return { subscribers: subscribers.rows.map(present), events: events.rows }
    })
  }
  if (config.webRoot) app.register(fastifyStatic, { root: config.webRoot, index: 'network.html' })
  return app
}

export async function startMonth(db: Db, supi: string, bytes: number): Promise<void> {
  await db.query('UPDATE allowance SET expires_at = now() WHERE supi = $1 AND rating_group = $2 AND expires_at > now()', [supi, INTERNET])
  await db.query(`INSERT INTO allowance (supi, rating_group, total_bytes, expires_at) VALUES ($1, $2, $3, now() + interval '30 days')`, [supi, INTERNET, bytes])
  await note(db, supi, `New month: ${(bytes / 1e6).toFixed(0)} MB of internet`)
}
export { PAYMENTS }
