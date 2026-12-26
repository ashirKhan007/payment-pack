import { useCallback, useEffect, useRef, useState } from 'react'

export class ApiError extends Error {
  readonly status: number
  readonly cause: string
  constructor(status: number, cause: string, message: string) { super(message); this.status = status; this.cause = cause }
}
/** No answer came. For a payment this does not say whether the money moved, so the same request must be sent again. */
export class NoInternet extends Error { constructor() { super('No internet') } }

export async function api<T>(path: string, options: { body?: object; key?: string; method?: string; timeoutMs?: number } = {}): Promise<T> {
  let response: Response, body
  try {
    response = await fetch(path, {
      method: options.method ?? (options.body || options.key ? 'POST' : 'GET'),
      headers: { ...(options.body && { 'content-type': 'application/json' }), ...(options.key && { 'idempotency-key': options.key }) },
      ...(options.body && { body: JSON.stringify(options.body) }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    })
    body = await response.json()
  } catch { throw new NoInternet() }
  if (!response.ok) throw new ApiError(response.status, body.cause, body.detail)
  return body as T
}

/** Works on plain http too, where crypto.randomUUID does not exist. */
export const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')

/** Loads something again and again. Keeps the last good answer and says when it is out of date. */
export function usePolling<T>(path: string | null, ms: number) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const latest = useRef(0)
  const load = useCallback(async () => {
    if (!path) return
    const turn = ++latest.current
    try {
      const fresh = await api<T>(path, { timeoutMs: 3000 })
      if (turn === latest.current) { setData(fresh); setError(null) }
    } catch (problem) { if (turn === latest.current) setError(problem as Error) }
  }, [path])
  useEffect(() => {
    if (!path) return
    let timer: ReturnType<typeof setTimeout>, stopped = false
    const loop = async () => { await load(); if (!stopped) timer = setTimeout(loop, ms) }
    void loop()
    return () => { stopped = true; latest.current++; clearTimeout(timer) }
  }, [path, ms, load])
  return { data, error, reload: load }
}

export const rupees = (paisa: number) => `Rs ${(Math.abs(paisa) / 100).toLocaleString('en-PK', { minimumFractionDigits: paisa % 100 ? 2 : 0 })}`
export const megabytes = (bytes: number) => `${(Math.max(0, bytes) / 1e6).toFixed(bytes < 10e6 && bytes > 0 ? 1 : 0)} MB`
export interface Usage { online: boolean; ip: string | null; msisdn: string; internet: { totalBytes: number; usedBytes: number }; pack: { expiresAt: string; totalBytes: number; usedBytes: number } | null }
/** So little is left that the next few packets will not fit. */
export const isFinished = (usage: Usage) => usage.internet.totalBytes - usage.internet.usedBytes < 10_000
