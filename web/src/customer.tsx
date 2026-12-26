import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { decodeQrForDisplay, type Bill } from './bill.ts'
import { api, ApiError, isFinished, megabytes, newKey, NoInternet, rupees, usePolling, type Usage } from './api.ts'
import { Login } from './login.tsx'
import { Scanner } from './scanner.tsx'
import './style.css'

interface Me { name: string; kind: string; balancePaisa: number; history: { id: string; kind: string; amount: number; with: string; at: string }[] }
interface Data { pricePaisa: number; order: { id: string; status: 'PAID' | 'CANCELLING' | 'ACTIVE' | 'REFUNDED'; reason: string | null } | null; usage: Usage | null }

/** A payment without an answer. It is kept on the phone until the server has said what became of it. */
interface OpenPayment { key: string; bill: Bill }
const openPayment = {
  get: (): OpenPayment | null => JSON.parse(localStorage.getItem('open-payment') ?? 'null'),
  set: (value: OpenPayment | null) => (value ? localStorage.setItem('open-payment', JSON.stringify(value)) : localStorage.removeItem('open-payment')),
}

function App() {
  const me = usePolling<Me>('/api/me', 4000)
  const data = usePolling<Data>(me.data ? '/api/data' : null, 2000)
  const [bill, setBill] = useState<Bill | 'scanning' | null>(null)
  const [news, setNews] = useState('')
  const offline = me.error instanceof NoInternet

  // Back online: ask what became of the payment Ali walked away from. If it was not made, this also rules it out.
  const settle = me.data && !me.error && !bill
  useEffect(() => {
    const open = settle ? openPayment.get() : null
    if (!open) return
    void api<{ paid: boolean }>('/api/payments/cancel', { key: open.key, body: { qr: open.bill.qr } }).then(async ({ paid }) => {
      openPayment.set(null)
      setNews(`${rupees(open.bill.amountPaisa)} to ${open.bill.name} was ${paid ? 'paid' : 'not paid. No money was taken'}.`)
      await me.reload()
    }).catch(() => {})
  }, [settle, me.data])

  if (me.error instanceof ApiError && me.error.status === 401) return <Login title="Wallet" onDone={() => void me.reload()} />
  if (!me.data) return <p className="waiting">{offline ? 'No internet' : 'Opening your wallet'}</p>
  if (bill === 'scanning') return <Scanner onClose={() => setBill(null)} onCode={(text) => setBill(decodeQrForDisplay(text))} />
  if (bill) return <Pay bill={bill} onClose={() => { setBill(null); void me.reload() }} />
  return (
    <main className="app">
      {offline && <p className="offline" role="status">No internet. Showing your last update.</p>}
      {news && !offline && <button className="news" onClick={() => setNews('')}>{news}</button>}
      <header>
        <p>Assalam o alaikum, {me.data.name}</p>
        <strong className="balance">{rupees(me.data.balancePaisa)}</strong>
      </header>
      <button className="primary scan" onClick={() => { setNews(''); setBill('scanning') }}>Scan and pay</button>
      {data.data && <DataCard data={data.data} reload={async () => { await Promise.all([data.reload(), me.reload()]) }} />}
      <section>
        <h2>Recent</h2>
        {me.data.history.length === 0 && <p className="quiet">Your payments will show here.</p>}
        <ul className="history">
          {me.data.history.map((row) => (
            <li key={row.id}>
              <span>{row.kind === 'refund' ? `Refund from ${row.with}` : row.with}</span>
              <b className={row.amount > 0 ? 'in' : ''}>{row.amount > 0 ? '+' : '−'}{rupees(row.amount)}</b>
            </li>
          ))}
        </ul>
      </section>
    </main>
  )
}

function DataCard({ data, reload }: { data: Data; reload: () => Promise<void> }) {
  const [key, setKey] = useState<string | null>(null)
  const [problem, setProblem] = useState('')
  const { usage, order } = data
  const left = usage && !isFinished(usage) ? usage.internet.totalBytes - usage.internet.usedBytes : 0
  const running = order?.status === 'PAID' || order?.status === 'CANCELLING'
  const buy = async () => {
    // The same key is used until there is an answer, so tapping again can never pay twice.
    const use = key ?? newKey()
    setKey(use); setProblem('')
    try { await api('/api/pack-orders', { key: use }); setKey(null) } catch (error) {
      setProblem((error as Error).message)
      if (error instanceof ApiError) setKey(null)
    }
    await reload()
  }
  return (
    <section className="data">
      {usage ? (
        <>
          <div className="row"><span>Internet</span><b>{left > 0 ? `${megabytes(left)} left` : 'Finished'}</b></div>
          <meter className={left > 0 ? '' : 'empty'} min={0} max={usage.internet.totalBytes || 1} value={left} aria-label="Internet left" />
        </>
      ) : <p className="quiet">Your data balance is not available right now.</p>}
      {usage?.pack ? (
        <p className="pack on"><b>Payment pack is on</b>Payments work until {new Date(usage.pack.expiresAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}, even with no data left.</p>
      ) : (
        <div className="pack">
          <p><b>Payment pack</b>Keep paying when your data runs out. 30 days, payments only.</p>
          <button onClick={buy} disabled={running}>{running ? (order.status === 'PAID' ? 'Switching on' : 'Returning your money') : `Buy for ${rupees(data.pricePaisa)}`}</button>
        </div>
      )}
      {!usage?.pack && order?.status === 'REFUNDED' && <p className="problem">The pack could not be switched on. Your money is back.</p>}
      {problem && <p className="problem" role="alert">{problem}</p>}
    </section>
  )
}

function Pay({ bill, onClose }: { bill: Bill; onClose: () => void }) {
  const key = useRef(newKey())
  const [state, setState] = useState<'ready' | 'sending' | 'done' | 'offline' | 'failed'>('ready')
  const [message, setMessage] = useState('')
  const pay = async () => {
    setState('sending')
    openPayment.set({ key: key.current, bill })
    try {
      await api('/api/payments', { key: key.current, body: { qr: bill.qr } })
      openPayment.set(null)
      setState('done')
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) openPayment.set(null)
      setMessage((error as Error).message)
      setState(error instanceof NoInternet ? 'offline' : 'failed')
    }
  }
  if (state === 'done') return (
    <main className="result good"><Mark ok /><h1>Payment done</h1><p>{rupees(bill.amountPaisa)} to {bill.name}</p><button onClick={onClose}>Close</button></main>
  )
  if (state === 'offline') return (
    <main className="result bad"><Mark /><h1>No internet</h1><p>{rupees(bill.amountPaisa)} to {bill.name} is not confirmed. You can try again, it will never charge you twice.</p>
      <button onClick={pay}>Try again</button><button className="plain" onClick={onClose}>Close</button></main>
  )
  if (state === 'failed') return <main className="result bad"><Mark /><h1>Not paid</h1><p>{message}</p><button onClick={onClose}>Close</button></main>
  return (
    <main className="confirm">
      <p>Pay</p><h1>{rupees(bill.amountPaisa)}</h1><p>to <b>{bill.name}</b>, {bill.city}</p>
      <button className="primary" onClick={pay} disabled={state === 'sending'}>{state === 'sending' ? 'Paying' : `Pay ${rupees(bill.amountPaisa)}`}</button>
      <button className="plain" onClick={onClose} disabled={state === 'sending'}>Cancel</button>
    </main>
  )
}

export const Mark = ({ ok = false }) => (
  <svg className="mark" viewBox="0 0 48 48" aria-hidden><circle cx="24" cy="24" r="22" /><path d={ok ? 'M14 25l7 7 14-15' : 'M16 16l16 16M32 16L16 32'} /></svg>
)

function Root() {
  useEffect(() => { void navigator.serviceWorker?.register('/sw.js') }, [])
  return <App />
}
createRoot(document.getElementById('root')!).render(<Root />)
