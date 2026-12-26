/**
 * The packet filter in the network namespace of the user plane (UPF). Every byte to or from a phone passes here.
 * A phone has up to two buckets: one for payment services and one for everything else. A packet passes when it fits
 * in a bucket. A phone without buckets gets nothing, so a gate that knows nothing lets nothing through.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

export type Bucket = 'pay' | 'net'
export type Service = { ip: string; port: number }

export interface Packets {
  /** Creates the filter, or keeps the one that is already there. */
  setup(services: Service[], phones: string): Promise<void>
  /** Bytes that passed, per phone and bucket, since the phone was added. */
  counters(): Promise<Map<string, number>>
  /** Lets `bytes` more through from now on. Zero closes the bucket. */
  allow(ip: string, bucket: Bucket, bytes: number): Promise<void>
  remove(ip: string): Promise<void>
}

export const counterKey = (ip: string, bucket: Bucket) => `${bucket}_${ip.replaceAll('.', '_')}`

const run = promisify(execFile)
/** Runs one nft script. It is applied as a whole or not at all. */
export async function nft(script: string, ...options: string[]): Promise<string> {
  const { stdout } = await run('nft', [...options, script], { maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/
const checked = (ip: string) => { if (!IPV4.test(ip)) throw new Error(`not an IPv4 address: ${ip}`); return ip }

type Listed = { nftables: { counter?: { name: string; bytes: number }; quota?: { name: string } }[] }

export class NftPackets implements Packets {
  private generation = Date.now()

  async setup(services: Service[], phones: string): Promise<void> {
    const list = services.map((s) => `${checked(s.ip)} . tcp . ${s.port}`).join(', ')
    // "add" keeps what exists, so a gate that restarts keeps the counters and the open connections.
    await nft(`
      add table inet pack
      add set inet pack services { type ipv4_addr . inet_proto . inet_service; }
      flush set inet pack services
      add element inet pack services { ${list} }
      add map inet pack net_quota { type ipv4_addr : quota; }
      add map inet pack pay_quota { type ipv4_addr : quota; }
      add map inet pack net_count { type ipv4_addr : counter; }
      add map inet pack pay_count { type ipv4_addr : counter; }
      add chain inet pack gate { type filter hook forward priority 0; policy accept; }
      flush chain inet pack gate
      add rule inet pack gate ip daddr . meta l4proto . th dport @services quota name ip saddr map @pay_quota counter name ip saddr map @pay_count accept
      add rule inet pack gate ip saddr . meta l4proto . th sport @services quota name ip daddr map @pay_quota counter name ip daddr map @pay_count accept
      add rule inet pack gate quota name ip saddr map @net_quota counter name ip saddr map @net_count accept
      add rule inet pack gate quota name ip daddr map @net_quota counter name ip daddr map @net_count accept
      add rule inet pack gate ip saddr ${phones} drop
      add rule inet pack gate ip daddr ${phones} drop
    `)
  }

  private async list(kind: 'counters' | 'quotas') {
    return (JSON.parse(await nft(`list ${kind} table inet pack`, '-j')) as Listed).nftables
  }

  async counters(): Promise<Map<string, number>> {
    const found = new Map<string, number>()
    for (const { counter } of await this.list('counters')) if (counter) found.set(counter.name, counter.bytes)
    return found
  }

  /** One transaction: the phone moves from its old bucket to a fresh one without a moment in between. */
  async allow(ip: string, bucket: Bucket, bytes: number): Promise<void> {
    const key = counterKey(checked(ip), bucket)
    const old = await this.quotas(key)
    const next = `${key}_${++this.generation}`
    const counted = (await this.counters()).has(key)
    await nft([
      ...(counted ? [] : [`add counter inet pack ${key}`, `add element inet pack ${bucket}_count { ${ip} : "${key}" }`]),
      ...(old.length ? [`delete element inet pack ${bucket}_quota { ${ip} }`] : []),
      ...(bytes > 0 ? [`add quota inet pack ${next} { until ${Math.floor(bytes)} bytes }`, `add element inet pack ${bucket}_quota { ${ip} : "${next}" }`] : []),
      ...old.map((name) => `delete quota inet pack ${name}`),
    ].join('\n'))
  }

  async remove(ip: string): Promise<void> {
    const known = await this.counters()
    for (const bucket of ['pay', 'net'] as const) {
      const key = counterKey(checked(ip), bucket)
      if (!known.has(key)) continue
      await this.allow(ip, bucket, 0)
      await nft(`delete element inet pack ${bucket}_count { ${ip} }\ndelete counter inet pack ${key}`)
    }
  }

  private async quotas(key: string): Promise<string[]> {
    return (await this.list('quotas')).flatMap(({ quota }) => (quota?.name.startsWith(`${key}_`) ? [quota.name] : []))
  }
}
