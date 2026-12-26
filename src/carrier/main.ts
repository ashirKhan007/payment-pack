import { openDb } from '../shared/db.ts'
import { env } from '../shared/http.ts'
import { carrierApi, chargingApi, startMonth } from './app.ts'

const db = await openDb(env('DATABASE_URL'), new URL('schema.sql', import.meta.url))
const config = { token: env('SERVICE_TOKEN'), lab: env('LAB', '') === '1', ...(process.env.WEB_ROOT && { webRoot: process.env.WEB_ROOT }) }

// SUBSCRIBERS lists the SIM cards of this network as imsi:number pairs.
for (const pair of env('SUBSCRIBERS', '').split(',').filter(Boolean)) {
  const [imsi, msisdn] = pair.split(':')
  const added = await db.query('INSERT INTO subscriber (supi, msisdn) VALUES ($1, $2) ON CONFLICT DO NOTHING', [`imsi-${imsi}`, msisdn])
  if (added.rowCount) await startMonth(db, `imsi-${imsi}`, Number(env('MONTHLY_BYTES', '20000000')))
}

const apps = [carrierApi(db, config), chargingApi(db, config)]
await apps[0]!.listen({ host: '0.0.0.0', port: Number(env('PORT', '8081')) })
await apps[1]!.listen({ host: '0.0.0.0', port: Number(env('CHF_PORT', '7777')) })
console.log('carrier ready')
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => { await Promise.all(apps.map((app) => app.close())); await db.end() })
}
