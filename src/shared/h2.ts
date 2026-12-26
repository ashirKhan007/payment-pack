import http2 from 'node:http2'

export interface H2Response { status: number; headers: http2.IncomingHttpHeaders; body: unknown }

/** One JSON request over HTTP/2 without TLS, which is what 5G network functions speak (3GPP TS 29.500) in a lab. */
export function h2post(url: string, token: string, body: unknown, timeoutMs = 3000): Promise<H2Response> {
  const { origin, pathname } = new URL(url)
  return new Promise((resolve, reject) => {
    const session = http2.connect(origin)
    const fail = (error: Error) => { clearTimeout(timer); session.destroy(); reject(error) }
    const timer = setTimeout(() => fail(new Error(`no answer from ${origin} in ${timeoutMs} ms`)), timeoutMs)
    session.on('error', fail)
    const stream = session.request({
      ':method': 'POST', ':path': pathname, 'content-type': 'application/json', authorization: `Bearer ${token}`,
    })
    let headers: http2.IncomingHttpHeaders = {}
    let text = ''
    stream.setEncoding('utf8')
    stream.on('response', (received) => { headers = received })
    stream.on('data', (chunk: string) => { text += chunk })
    stream.on('error', fail)
    stream.on('end', () => {
      clearTimeout(timer)
      session.close()
      try {
        resolve({ status: Number(headers[':status']), headers, body: text ? JSON.parse(text) : undefined })
      } catch (error) { reject(error as Error) }
    })
    stream.end(JSON.stringify(body))
  })
}
