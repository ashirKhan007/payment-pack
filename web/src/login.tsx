import { useState, type FormEvent } from 'react'
import { api } from './api.ts'

export function Login({ title, onDone }: { title: string; onDone: () => void }) {
  const [msisdn, setMsisdn] = useState('')
  const [pin, setPin] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    try { await api('/api/login', { body: { msisdn, pin } }); onDone() } catch (problem) { setError((problem as Error).message) } finally { setBusy(false) }
  }
  return (
    <form className="login" onSubmit={submit}>
      <h1>{title}</h1>
      <label>Mobile number<input value={msisdn} onChange={(e) => setMsisdn(e.target.value.replace(/\D/g, ''))} inputMode="numeric" autoComplete="username" required /></label>
      <label>PIN<input value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} type="password" inputMode="numeric" autoComplete="current-password" required minLength={4} /></label>
      <p className="problem" role="alert">{error}</p>
      <button className="primary" disabled={busy}>Log in</button>
    </form>
  )
}
