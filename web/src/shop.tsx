import qrcode from 'qrcode-generator'
import { useMemo, useState, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { api, ApiError, newKey, rupees, usePolling } from './api.ts'
import { Login } from './login.tsx'
import './style.css'

interface Me { name: string; balancePaisa: number }
interface Bill { id: string; qr: string; amountPaisa: number; paidAt?: string; payer?: string; expired?: boolean }

function Shop() {
  const me = usePolling<Me>('/api/me', 5000)
  const [bill, setBill] = useState<Bill | null>(null)
  const [amount, setAmount] = useState('')
  const [problem, setProblem] = useState('')
  const live = usePolling<Bill>(bill ? `/api/bills/${bill.id}` : null, 700)
  const paid = live.data?.id === bill?.id && live.data?.paidAt ? live.data : null

  if (me.error instanceof ApiError && me.error.status === 401) return <Login title="Shop till" onDone={() => void me.reload()} />
  if (!me.data) return <p className="waiting">{me.error ? 'No internet' : 'Opening the till'}</p>
  const create = async (event: FormEvent) => {
    event.preventDefault()
    try { setBill(await api<Bill>('/api/bills', { key: newKey(), body: { amountPaisa: Math.round(Number(amount) * 100) } })); setProblem('') } catch (error) { setProblem((error as Error).message) }
  }
  const cancel = async () => {
    // If the customer paid in this very moment, the bill stays and shows the payment.
    try { if ((await api<{ cancelled: boolean }>(`/api/bills/${bill!.id}/cancel`, { method: 'POST' })).cancelled) next(); else void live.reload() } catch (error) { setProblem((error as Error).message) }
  }
  const next = () => { setBill(null); setAmount(''); setProblem(''); void me.reload() }
  return (
    <main className="app shop">
      <header><p>{me.data.name}</p></header>
      {!bill && (
        <form onSubmit={create} className="till">
          <label>Bill amount in rupees<input value={amount} onChange={(e) => setAmount(e.target.value)} type="number" min="1" max="50000" step="0.01" required autoFocus /></label>
          <button className="primary">Show QR code</button>
          <p className="problem" role="alert">{problem}</p>
        </form>
      )}
      {bill && !paid && <section className="code"><h1>{rupees(bill.amountPaisa)}</h1><Qr text={bill.qr} /><p>{live.data?.expired ? 'This code has expired.' : 'Waiting for the customer to pay'}</p><p className="problem" role="alert">{problem}</p><button className="plain" onClick={cancel}>Cancel</button></section>}
      {paid && <section className="received"><p>Received</p><h1>{rupees(paid.amountPaisa)}</h1><p>from {paid.payer}</p><button onClick={next}>Next customer</button></section>}
    </main>
  )
}

function Qr({ text }: { text: string }) {
  const { size, path } = useMemo(() => {
    const code = qrcode(0, 'M')
    code.addData(text)
    code.make()
    const size = code.getModuleCount()
    let path = ''
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (code.isDark(y, x)) path += `M${x + 4} ${y + 4}h1v1h-1z`
    return { size: size + 8, path }
  }, [text])
  return <svg id="qr" className="qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label="Payment QR code" shapeRendering="crispEdges"><rect width={size} height={size} fill="#fff" /><path d={path} /></svg>
}
createRoot(document.getElementById('root')!).render(<Shop />)
