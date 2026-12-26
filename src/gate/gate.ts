/**
 * Does for Open5GS what its session function (SMF) and user plane (UPF) do not do yet for 5G: asks the charging
 * function for data, counts what is used, and stops the traffic when nothing is left (3GPP TS 32.255 and 32.291).
 */
import { readFile, rename, writeFile } from 'node:fs/promises'
import { INTERNET, PAYMENTS, type ChargingDataRequest, type ChargingDataResponse, type MultipleUnitUsage, type TriggerType } from '../shared/charging.ts'
import { h2post, type H2Response } from '../shared/h2.ts'
import type { Connection } from './smf.ts'
import { counterKey, type Bucket, type Packets } from './nft.ts'

const BUCKETS: { bucket: Bucket; ratingGroup: number }[] = [
  { bucket: 'net', ratingGroup: INTERNET },
  { bucket: 'pay', ratingGroup: PAYMENTS },
]
/** With nothing granted, ask again this often in case a notification got lost. */
const RECHECK_MS = 60_000
/** While data flows, report at least this often. */
const REPORT_MS = 2_000

interface Meter {
  /** Counter value up to which usage has been reported. */
  reported: number
  granted: number
  /** Ask for more when this much or less is left. */
  threshold: number
  final: boolean
  renewAt: number
  reportedAt: number
}
interface Phone extends Connection {
  ref: string
  sequence: number
  meters: Record<Bucket, Meter>
  /** A request whose answer never came. It is sent again unchanged until there is one. */
  pending?: { path: 'update' | 'release'; body: ChargingDataRequest; marks: Partial<Record<Bucket, number>> }
}

export interface GateConfig { chf: string; token: string; notifyUri: string; stateFile: string }

export class Gate {
  private phones = new Map<string, Phone>()
  private refresh = false
  private lastSave: Promise<void> = Promise.resolve()
  private readonly packets: Packets
  private readonly config: GateConfig
  private readonly find: () => Promise<Connection[]>

  constructor(packets: Packets, find: () => Promise<Connection[]>, config: GateConfig) {
    this.packets = packets
    this.find = find
    this.config = config
  }

  /** Continues where a previous run stopped. The packet filter kept working in the meantime. */
  async load(): Promise<void> {
    try {
      this.phones = new Map(JSON.parse(await readFile(this.config.stateFile, 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const known = new Set([...this.phones.values()].map((phone) => phone.ip))
    for (const name of (await this.packets.counters()).keys()) {
      const ip = name.replace(/^(pay|net)_/, '').replaceAll('_', '.')
      if (!known.has(ip)) await this.packets.remove(ip)
    }
  }

  /** Phones are served at the same time but share one file, so writes wait for each other. */
  private save(): Promise<void> {
    const written = this.lastSave.then(async () => {
      await writeFile(`${this.config.stateFile}.new`, JSON.stringify([...this.phones]))
      await rename(`${this.config.stateFile}.new`, this.config.stateFile)
    })
    this.lastSave = written.catch(() => {})
    return written
  }

  /** The charging function has news. The next tick asks for new grants. */
  reauthorize(): void { this.refresh = true }

  /** Follows phones that connect, disconnect or come back with another address. */
  async syncConnections(): Promise<void> {
    const now = new Map((await this.find()).map((c) => [`${c.supi}/${c.psi}`, c]))
    for (const [key, phone] of this.phones) {
      if (now.get(key)?.ip !== phone.ip) await this.close(key, phone).catch(report(phone))
    }
    for (const [key, connection] of now) {
      if (!this.phones.has(key)) await this.open(key, connection).catch(report(connection))
    }
  }

  /** Reports usage and renews grants where needed. */
  async tick(): Promise<void> {
    const refresh = this.refresh
    this.refresh = false
    const counters = await this.packets.counters()
    await Promise.all([...this.phones].map(([key, phone]) => this.serve(key, phone, counters, refresh).catch((error: Error) => {
      // The news is not lost when the charging function was away just now.
      if (refresh) this.refresh = true
      report(phone)(error)
    })))
  }

  private async serve(key: string, phone: Phone, counters: Map<string, number>, refresh: boolean): Promise<void> {
    if (phone.pending && !(await this.finish(key, phone))) return
    const usage: MultipleUnitUsage[] = []
    const marks: Partial<Record<Bucket, number>> = {}
    for (const { bucket, ratingGroup } of BUCKETS) {
      const meter = phone.meters[bucket]
      const count = counters.get(counterKey(phone.ip, bucket)) ?? meter.reported
      const used = count - meter.reported
      const trigger = why(meter, used, refresh)
      if (!trigger) continue
      marks[bucket] = count
      usage.push({ ratingGroup, requestedUnit: {}, ...(used > 0 && { usedUnitContainer: [container(used, trigger)] }) })
    }
    if (usage.length) await this.send(key, phone, 'update', usage, marks)
  }

  private async open(key: string, connection: Connection): Promise<void> {
    const body: ChargingDataRequest = {
      ...this.envelope(connection, 0),
      notifyUri: this.config.notifyUri,
      multipleUnitUsage: BUCKETS.map(({ ratingGroup }) => ({ ratingGroup, requestedUnit: {} })),
    }
    const answer = await h2post(`${this.config.chf}/nchf-convergedcharging/v3/chargingdata`, this.config.token, body)
    if (answer.status !== 201) throw new Error(`the charging function answered ${answer.status}`)
    await this.packets.remove(connection.ip)
    const meter = (): Meter => ({ reported: 0, granted: 0, threshold: 0, final: false, renewAt: 0, reportedAt: 0 })
    const phone: Phone = {
      ...connection, sequence: 0, ref: String(answer.headers.location).split('/').at(-1)!, meters: { net: meter(), pay: meter() },
    }
    this.phones.set(key, phone)
    await this.apply(phone, answer.body as ChargingDataResponse, { net: 0, pay: 0 })
    await this.save()
    console.log(`${phone.supi} connected as ${phone.ip}`)
  }

  private async close(key: string, phone: Phone): Promise<void> {
    if (phone.pending && !(await this.finish(key, phone))) return
    for (const { bucket } of BUCKETS) await this.packets.allow(phone.ip, bucket, 0)
    const counters = await this.packets.counters()
    const usage = BUCKETS.flatMap(({ bucket, ratingGroup }) => {
      const used = (counters.get(counterKey(phone.ip, bucket)) ?? 0) - phone.meters[bucket].reported
      return used > 0 ? [{ ratingGroup, usedUnitContainer: [container(used, 'FINAL')] }] : []
    })
    await this.send(key, phone, 'release', usage, {})
  }

  private envelope(connection: Connection, sequence: number): ChargingDataRequest {
    return {
      subscriberIdentifier: connection.supi,
      nfConsumerIdentification: { nodeFunctionality: 'SMF' },
      invocationTimeStamp: new Date().toISOString(),
      invocationSequenceNumber: sequence,
      pDUSessionChargingInformation: {
        pduSessionInformation: { pduSessionID: connection.psi, dnnId: connection.dnn, pduAddress: { pduIPv4Address: connection.ip } },
      },
    }
  }

  private async send(key: string, phone: Phone, path: 'update' | 'release', usage: MultipleUnitUsage[], marks: Partial<Record<Bucket, number>>): Promise<void> {
    phone.sequence += 1
    phone.pending = { path, marks, body: { ...this.envelope(phone, phone.sequence), ...(usage.length && { multipleUnitUsage: usage }) } }
    // Saved before it is sent: after a crash the same request goes out again and is counted once.
    await this.save()
    await this.finish(key, phone)
  }

  /** Sends the pending request. Returns false when the phone is gone afterwards. */
  private async finish(key: string, phone: Phone): Promise<boolean> {
    const { path, body, marks } = phone.pending!
    let answer: H2Response
    try {
      answer = await h2post(`${this.config.chf}/nchf-convergedcharging/v3/chargingdata/${phone.ref}/${path}`, this.config.token, body)
      if (answer.status >= 500) throw new Error(`the charging function answered ${answer.status}`)
    } catch (error) {
      body.retransmissionIndicator = true
      throw error
    }
    delete phone.pending
    if (path === 'release' || answer.status >= 400) {
      // On an error such as an unknown session, start over: the next sync opens a new session.
      if (answer.status >= 400) console.error(`${phone.supi}: session refused with ${answer.status}, starting again`)
      this.phones.delete(key)
      await this.packets.remove(phone.ip)
      await this.save()
      return false
    }
    await this.apply(phone, answer.body as ChargingDataResponse, marks)
    await this.save()
    return true
  }

  private async apply(phone: Phone, response: ChargingDataResponse, marks: Partial<Record<Bucket, number>>): Promise<void> {
    const counters = await this.packets.counters()
    for (const { bucket, ratingGroup } of BUCKETS) {
      const mark = marks[bucket]
      if (mark === undefined) continue
      const unit = response.multipleUnitInformation?.find((u) => u.ratingGroup === ratingGroup)
      const granted = unit?.resultCode === 'SUCCESS' ? (unit.grantedUnit?.totalVolume ?? 0) : 0
      // Traffic went on while the request was on its way, so it already used part of the new grant.
      const since = (counters.get(counterKey(phone.ip, bucket)) ?? mark) - mark
      await this.packets.allow(phone.ip, bucket, Math.max(0, granted - since))
      phone.meters[bucket] = {
        reported: mark, granted, threshold: unit?.volumeQuotaThreshold ?? 0, final: Boolean(unit?.finalUnitIndication),
        renewAt: Date.now() + (granted ? (unit?.validityTime ?? 3600) * 1000 : RECHECK_MS), reportedAt: Date.now(),
      }
    }
  }
}

/** Smallest packet is bigger than this, so less than this left means nothing more fits. */
const CRUMB = 1500

function why(meter: Meter, used: number, refresh: boolean): TriggerType | null {
  if (refresh) return 'FORCED_REAUTHORISATION'
  if (Date.now() >= meter.renewAt) return 'VALIDITY_TIME'
  if (!meter.granted) return null
  const left = meter.granted - used
  if (used > 0 && left <= CRUMB) return 'QUOTA_EXHAUSTED'
  if (!meter.final && left <= meter.threshold) return 'QUOTA_THRESHOLD'
  if (used > 0 && Date.now() - meter.reportedAt >= REPORT_MS) return 'TIME_LIMIT'
  return null
}

let containers = 0
const container = (totalVolume: number, triggerType: TriggerType) => ({
  localSequenceNumber: ++containers, totalVolume, quotaManagementIndicator: 'ONLINE_CHARGING' as const,
  triggers: [{ triggerType, triggerCategory: 'IMMEDIATE_REPORT' as const }], triggerTimestamp: new Date().toISOString(),
})

const report = (phone: { supi: string }) => (error: Error) => console.error(`${phone.supi}: ${error.message}`)
