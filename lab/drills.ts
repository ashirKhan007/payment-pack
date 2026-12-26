/** Breaks the running lab on purpose and checks what Ali's phone can do afterwards. Run it after lab/demo.ts. */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { promisify } from 'node:util'

const run = promisify(execFile)
const kubectl = async (...args: string[]) => (await run('kubectl', args, { maxBuffer: 1e8 })).stdout.trim()
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const ALI = '920000000001'
const TOKEN = process.env.SERVICE_TOKEN!

interface Phone { msisdn: string; online: boolean; ip: string; internet: { totalBytes: number; usedBytes: number }; pack: { totalBytes: number; usedBytes: number } | null }

let forward: ChildProcess = spawn('true')
async function connectCarrier() {
  forward.kill()
  forward = spawn('kubectl', ['port-forward', 'service/carrier', '9081:8081'], { stdio: 'ignore' })
  await waitFor('the carrier answers', async () => (await fetch('http://localhost:9081/healthz')).ok)
}
/** Ali's last known address, for when the carrier cannot be asked. */
let address = ''
const ali = async (): Promise<Phone> => {
  const network = (await (await fetch('http://localhost:9081/v1/network')).json()) as { subscribers: Phone[] }
  const phone = network.subscribers.find((s) => s.msisdn === ALI)!
  address = phone.ip ?? address
  return phone
}
const newMonth = async (bytes: number) => {
  await fetch(`http://localhost:9081/lab/subscribers/${ALI}/new-month`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ bytes }) })
}
async function waitFor(what: string, check: () => Promise<boolean>, seconds = 90): Promise<number> {
  const start = Date.now()
  while (!(await check().catch(() => false))) {
    if (Date.now() - start > seconds * 1000) throw new Error(`timed out: ${what}`)
    await sleep(250)
  }
  return (Date.now() - start) / 1000
}

const service = async (name: string) => kubectl('get', 'service', name, '-o', 'jsonpath={.spec.clusterIP}')
const WALLET = `http://${await service('wallet')}:8080/healthz`, FILM = `http://${await service('film')}`
/** Uses Ali's 5G connection, never the pod's own network. Returns the bytes received, or null without an answer. */
async function fromAli(url: string, seconds = 4, ...options: string[]): Promise<number | null> {
  const { stdout } = await run('kubectl', ['exec', 'deployment/ueransim-gnb-ues', '--', 'curl', '-s', '-o', '/dev/null', '--noproxy', '*',
    '--interface', address, '--max-time', String(seconds), '-w', '%{http_code} %{size_download}', ...options, url]).catch((error: { stdout: string }) => ({ stdout: error.stdout }))
  const [code, size] = (stdout ?? '').split(' ')
  return code === '200' || code === '206' ? Number(size) : null
}
const canPay = async () => (await fromAli(WALLET)) !== null
/** The last few bytes of a month can still carry a tiny page, so this asks for 50 kB. */
const hasInternet = async () => (await fromAli(`${FILM}/film`, 4, '--range', '0-49999')) === 50_000

const results: string[] = []
function expect(what: string, actual: boolean, wanted = true) {
  const good = actual === wanted
  console.log(`${good ? 'ok   ' : 'WRONG'} ${what}: ${actual ? 'yes' : 'no'}`)
  if (!good) process.exitCode = 1
}
const record = (drill: string, result: string) => { results.push(`| ${drill} | ${result} |`); console.log(`== ${drill}: ${result}`) }

await connectCarrier()
expect('Ali has the pack from the demo', (await ali()).pack !== null)
expect('Ali can pay', await canPay())
expect('Ali has internet', await hasInternet(), false)

{ // How exact is the limit?
  await newMonth(10_000_000)
  await waitFor('internet is back', hasInternet)
  const received = (await fromAli(`${FILM}/film`, 40)) ?? 0
  await sleep(3000)
  const { usedBytes, totalBytes } = (await ali()).internet
  expect('a 60 MB film stays within the 10 MB of the month', received > 0 && received <= totalBytes)
  record('60 MB film with 10 MB left', `stopped after ${(received / 1e6).toFixed(2)} MB, ${(usedBytes / 1e6).toFixed(2)} MB counted`)
}
{ // The gate process dies. Its rules stay in the kernel, and its state is on disk.
  await kubectl('exec', 'deployment/open5gs-upf', '-c', 'gate', '--', 'sh', '-c', 'kill 1')
  let failed = 0
  for (let i = 0; i < 15; i++) { if (!(await canPay())) failed++ }
  await waitFor('the gate is ready again', async () => (await kubectl('get', 'pods', '-o', 'json').then((json) =>
    (JSON.parse(json) as { items: { status: { containerStatuses?: { name: string; ready: boolean; restartCount: number }[] } }[] }).items
      .flatMap((pod) => pod.status.containerStatuses ?? []).some((c) => c.name === 'gate' && c.ready && c.restartCount > 0))))
  expect('internet is still stopped after the gate restarted', await hasInternet(), false)
  expect('payments all worked while the gate restarted', failed === 0)
  record('Gate killed', `${15 - failed} of 15 payment checks worked, internet stayed stopped`)
}
{ // The charging function is away for a while.
  await newMonth(10_000_000)
  await waitFor('internet is back', hasInternet)
  const before = (await ali()).internet.usedBytes
  await kubectl('scale', 'deployment/carrier', '--replicas=0')
  await kubectl('wait', 'pod', '-l', 'app=carrier', '--for=delete', '--timeout=60s')
  const during = (await fromAli(`${FILM}/film`, 8)) ?? 0
  const pays = await canPay()
  await kubectl('scale', 'deployment/carrier', '--replicas=1')
  await kubectl('wait', 'deployment/carrier', '--for=condition=Available', '--timeout=90s')
  await connectCarrier()
  await waitFor('usage arrives after the outage', async () => (await ali()).internet.usedBytes >= before + during)
  expect('payments worked while charging was down', pays)
  expect('no more was used than had been granted', during <= 2_000_000)
  record('Charging function down', `payments worked, internet stopped after the ${(during / 1e6).toFixed(2)} MB already granted, and that use was counted afterwards`)
}
{ // Ali's phone restarts and comes back, usually with another address.
  await newMonth(1_000_000)
  await waitFor('internet is back', hasInternet)
  await fromAli(`${FILM}/film`, 10)
  const old = (await ali()).ip
  await kubectl('rollout', 'restart', 'deployment/ueransim-gnb-ues')
  await kubectl('rollout', 'status', 'deployment/ueransim-gnb-ues', '--timeout=2m')
  const seconds = await waitFor('Ali can pay again', async () => (await ali()).online && (await canPay()), 120)
  const { ip } = await ali()
  expect('the used-up data did not come back with the new connection', await hasInternet(), false)
  record('Phone restarted', `pack still on, data still used up (address ${old} became ${ip}; payments ${seconds.toFixed(0)}s after the new phone was ready)`)
}
forward.kill()
const table = ['| What we broke | What happened |', '|---|---|', ...results].join('\n')
console.log(`\n${table}`)
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`)
process.exit()
