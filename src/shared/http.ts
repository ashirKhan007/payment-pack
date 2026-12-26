import { timingSafeEqual } from 'node:crypto'
import { STATUS_CODES } from 'node:http'
import type { FastifyInstance, FastifyRequest } from 'fastify'

/** An error the caller should see, sent as RFC 9457 problem details. */
export class Problem extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, detail: string) {
    super(detail)
    this.status = status
    this.code = code
  }
}

export function useProblemDetails(app: FastifyInstance): void {
  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const status = error instanceof Problem ? error.status : (error.statusCode ?? 500)
    if (status >= 500 && !(error instanceof Problem)) request.log.error(error)
    void reply.code(status).type('application/problem+json').send({
      title: STATUS_CODES[status] ?? 'Error',
      status,
      detail: status >= 500 && !(error instanceof Problem) ? 'Unexpected error' : error.message,
      ...(error instanceof Problem && { cause: error.code }),
    })
  })
}

export function requireBearer(token: string) {
  const expected = Buffer.from(`Bearer ${token}`)
  return async (request: FastifyRequest) => {
    const given = Buffer.from(request.headers.authorization ?? '')
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new Problem(401, 'UNAUTHORIZED', 'A valid service token is required')
    }
  }
}

export function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback
  if (value === undefined) throw new Error(`Set ${name}`)
  return value
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Runs `work` again and again, one run at a time, until stopped. A failed run is reported and the loop goes on. */
export function every(ms: number, name: string, work: () => Promise<void>): () => Promise<void> {
  let stopped = false
  let wake = () => {}
  const loop = (async () => {
    while (!stopped) {
      await work().catch((error: Error) => console.error(`${name}: ${error.message}`))
      if (!stopped) await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, ms) })
    }
  })()
  return async () => { stopped = true; wake(); await loop }
}
