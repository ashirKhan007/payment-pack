import { createRoot } from 'react-dom/client'
import { isFinished, megabytes, usePolling, type Usage } from './api.ts'
import './style.css'

interface Network { subscribers: Usage[]; events: { id: number; at: string; text: string; msisdn: string }[] }
const NAMES: Record<string, string> = { '920000000001': 'Ali', '920000000002': 'Shopkeeper' }

function Lane({ name, open, detail }: { name: string; open: boolean; detail: string }) {
  return (
    <div className={`lane ${open ? 'open' : 'closed'}`}>
      <span>{name}</span>
      <i aria-hidden />
      <b>{open ? detail : 'Stopped'}</b>
    </div>
  )
}
function Screen() {
  const { data, error } = usePolling<Network>('/v1/network', 700)
  return (
    <main className="network">
      <h1>Inside the 5G network</h1>
      {error && <p className="problem">{error.message}</p>}
      <div className="phones">
        {data?.subscribers.map((phone) => {
          const left = isFinished(phone) ? 0 : phone.internet.totalBytes - phone.internet.usedBytes
          const packLeft = phone.pack ? phone.pack.totalBytes - phone.pack.usedBytes : 0
          return (
            <section key={phone.msisdn}>
              <h2>{NAMES[phone.msisdn] ?? phone.msisdn}</h2>
              <p className="quiet">{phone.online ? `Connected as ${phone.ip}` : 'Not connected'}</p>
              <Lane name="Internet" open={phone.online && left > 0} detail={`${megabytes(left)} of ${megabytes(phone.internet.totalBytes)} left`} />
              <Lane name="Payments" open={phone.online && (packLeft > 0 || left > 0)} detail={packLeft > 0 ? `Pack on, ${megabytes(packLeft)} left` : 'Uses normal internet'} />
            </section>
          )
        })}
      </div>
      <h2>What the network did</h2>
      <ol>{data?.events.map((e) => <li key={e.id}><time>{new Date(e.at).toLocaleTimeString('en-GB')}</time><span>{NAMES[e.msisdn] ?? e.msisdn}</span>{e.text}</li>)}</ol>
    </main>
  )
}
createRoot(document.getElementById('root')!).render(<Screen />)
