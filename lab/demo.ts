/**
 * Plays the whole story in two real browsers and fails if any step goes differently.
 * In the lab each browser is online only through its phone's 5G connection.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, renameSync } from 'node:fs'
import { chromium, type Page } from 'playwright-core'

const env = (name: string, fallback = '') => process.env[name] ?? fallback
const WALLET = env('WALLET_URL', 'http://localhost:8080')
const CARRIER = env('CARRIER_URL', 'http://localhost:8081')
const FILM = env('FILM_URL')
const OUT = env('OUT', 'out')
const ALI = '920000000001', SHOP = '920000000002'
const VIEW = { width: 390, height: 780 }
mkdirSync(OUT, { recursive: true })
const camera = `${OUT}/camera.y4m`

const say = (text: string) => console.log(`${new Date().toISOString().slice(11, 19)}  ${text}`)
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, env('FAST') ? 0 : ms))

const browser = await chromium.launch({
  executablePath: env('CHROME', '/usr/bin/google-chrome'),
  args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${camera}`,
    `--unsafely-treat-insecure-origin-as-secure=${WALLET}`],
})
const phone = async (proxy: string) => {
  const context = await browser.newContext({
    viewport: VIEW, permissions: ['camera'], ...(proxy && { proxy: { server: proxy } }), ...(env('VIDEO') && { recordVideo: { dir: OUT, size: VIEW } }),
  })
  const page = await context.newPage()
  page.setDefaultTimeout(20_000)
  return page
}
const login = async (page: Page, number: string) => {
  await page.getByLabel('Mobile number').fill(number)
  await page.getByLabel('PIN').fill('1234')
  await page.getByRole('button', { name: 'Log in' }).click()
}
const newMonth = async (bytes: number) => {
  const answer = await fetch(`${CARRIER}/lab/subscribers/${ALI}/new-month`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env('SERVICE_TOKEN', 'local')}` }, body: JSON.stringify({ bytes }),
  })
  if (!answer.ok) throw new Error(`new month: ${answer.status}`)
}
const internetLeft = async () => {
  const network = (await (await fetch(`${CARRIER}/v1/network`)).json()) as { subscribers: { msisdn: string; internet: { totalBytes: number; usedBytes: number } }[] }
  const { internet } = network.subscribers.find((s) => s.msisdn === ALI)!
  return internet.totalBytes - internet.usedBytes
}
/** Ali watches a film until the month's data is gone. */
const useUpData = async (page: Page) => {
  if (!FILM) return page.context().setOffline(true)
  const film = await page.context().newPage()
  await film.goto(FILM, { waitUntil: 'commit' })
  await page.bringToFront()
  for (let i = 0; (await internetLeft()) > 10_000; i++) {
    if (i > 120) throw new Error(`data did not run out, ${await internetLeft()} bytes left`)
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  await film.close()
}
const showBill = async (shop: Page, rupees: string) => {
  await shop.getByLabel('Bill amount in rupees').fill(rupees)
  await pause(800)
  await shop.getByRole('button', { name: 'Show QR code' }).click()
  const picture = `${OUT}/qr.png`
  await shop.locator('#qr').screenshot({ path: picture })
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', picture, '-vf', 'scale=420:420:flags=neighbor,pad=640:720:(ow-iw)/2:(oh-ih)/2:color=0x8a8f8d,format=yuv420p', '-frames:v', '1', camera])
}
const scan = async (ali: Page, name: string) => {
  await ali.getByRole('button', { name: 'Scan and pay' }).click()
  await ali.getByText('Bismillah General Store').waitFor()
  await pause(1200)
  await ali.getByRole('button', { name: 'Pay Rs 250' }).click()
  await ali.getByRole('heading', { name }).waitFor()
}

try {
  const [shop, ali] = [await phone(env('SHOP_PROXY')), await phone(env('ALI_PROXY'))]
  await newMonth(12_000_000)
  await Promise.all([shop.goto(`${WALLET}/shop`), ali.goto(WALLET)])
  await Promise.all([login(shop, SHOP), login(ali, ALI)])
  await ali.getByText('Assalam o alaikum, Ali').waitFor()
  await ali.evaluate(async () => { await navigator.serviceWorker.ready })
  await ali.screenshot({ path: `${OUT}/1-home.png` })
  await pause(1500)

  say('Month 1. Ali has no pack and the data runs out')
  await useUpData(ali)
  await ali.getByText('No internet. Showing your last update.').waitFor()
  await showBill(shop, '250')
  await shop.screenshot({ path: `${OUT}/2-shop-qr.png` })
  await scan(ali, 'No internet')
  say('Ali cannot pay: no internet')
  await pause(2500)
  await ali.screenshot({ path: `${OUT}/3-no-internet.png` })
  if (await shop.getByText('Received').isVisible()) throw new Error('the shop was paid although Ali was offline')
  await shop.getByRole('button', { name: 'Cancel' }).click()
  await ali.getByRole('button', { name: 'Close' }).click()

  say('Month 2. Ali buys the pack')
  await ali.context().setOffline(false)
  await newMonth(12_000_000)
  await ali.getByText('No internet. Showing your last update.').waitFor({ state: 'hidden' })
  // The first payment left the phone and may arrive only now. It must not take money: both sides have given up on it.
  await ali.getByText('Rs 250 to Bismillah General Store was not paid. No money was taken.').waitFor()
  await ali.getByText('Rs 5,000', { exact: true }).waitFor()
  await pause(2500)
  await ali.getByRole('button', { name: 'Buy for Rs 100' }).click()
  await ali.getByText('Payment pack is on').waitFor()
  await pause(2000)

  say('The data runs out again')
  await useUpData(ali)
  if (!FILM) await ali.context().setOffline(false)
  else await ali.getByText('Finished').waitFor()
  await pause(1500)
  await ali.screenshot({ path: `${OUT}/4-data-finished-pack-on.png` })
  await showBill(shop, '250')
  await scan(ali, 'Payment done')
  await shop.getByText('from Ali').waitFor()
  say('Ali paid, and the shop sees it')
  await pause(3000)
  await Promise.all([ali.screenshot({ path: `${OUT}/5-paid.png` }), shop.screenshot({ path: `${OUT}/6-received.png` })])
  await ali.getByRole('button', { name: 'Close' }).click()
  await ali.getByText('Rs 4,650', { exact: true }).waitFor()
  say('5,000 minus one pack and one bill: Rs 4,650')
  await pause(2500)

  const network = await (await browser.newContext({ viewport: { width: 1100, height: 820 } })).newPage()
  await network.goto(`${CARRIER}/network.html`)
  await network.getByText('Shopkeeper').first().waitFor()
  await network.screenshot({ path: `${OUT}/7-network.png` })

  if (env('VIDEO')) {
    const videos = [shop.video()!, ali.video()!]
    await Promise.all([shop.context().close(), ali.context().close()])
    renameSync(await videos[0]!.path(), `${OUT}/shop.webm`)
    renameSync(await videos[1]!.path(), `${OUT}/ali.webm`)
  }
  say('Story finished as expected')
} catch (error) {
  let n = 0
  for (const context of browser.contexts()) for (const page of context.pages()) await page.screenshot({ path: `${OUT}/failed-${++n}.png` }).catch(() => {})
  throw error
} finally { await browser.close() }
