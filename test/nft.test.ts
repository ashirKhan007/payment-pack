/** Runs the real nft program against the real kernel, in a network namespace of its own. Traffic is tested in the lab. */
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { NftPackets, nft } from '../src/gate/nft.ts'

const canRun = (() => { try { execFileSync('unshare', ['-rn', 'nft', 'list', 'ruleset'], { stdio: 'pipe' }); return true } catch { return false } })()

if (process.env.INSIDE_NAMESPACE) {
  const packets = new NftPackets()
  const setup = () => packets.setup([{ ip: '10.96.0.9', port: 8080 }], '10.45.0.0/16')
  await setup()
  await packets.allow('10.45.0.2', 'net', 5000)
  await packets.allow('10.45.0.2', 'net', 9000)
  await packets.allow('10.45.0.2', 'pay', 100)
  await packets.allow('10.45.0.2', 'pay', 0)
  await packets.allow('10.45.0.23', 'net', 1)
  await setup() // a restart keeps everything
  const rules = await nft('list table inet pack')
  assert.equal(rules.match(/quota net_10_45_0_2_\d+ \{/g)?.length, 1)
  assert.match(rules, /\t9000 bytes/)
  assert.doesNotMatch(rules, /quota pay_10_45_0_2_/)
  assert.deepEqual(new Set((await packets.counters()).keys()), new Set(['net_10_45_0_2', 'pay_10_45_0_2', 'net_10_45_0_23']))
  await packets.remove('10.45.0.2')
  assert.deepEqual([...(await packets.counters()).keys()], ['net_10_45_0_23'])
  await assert.rejects(packets.allow('1.2.3.4 } ; flush ruleset', 'net', 1), /not an IPv4 address/)
  console.log('namespace checks passed')
} else {
  test('the packet filter accepts our rules, swaps limits and cleans up', { skip: !canRun && 'needs unshare and nft' }, async () => {
    const { stdout } = await promisify(execFile)('unshare', ['-rn', process.execPath, import.meta.filename], { env: { ...process.env, INSIDE_NAMESPACE: '1', NODE_TEST_CONTEXT: '' } })
    assert.match(stdout, /namespace checks passed/)
  })
}
