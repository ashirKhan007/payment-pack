/**
 * Lets a normal browser use the internet connection of a simulated phone. It is a small SOCKS5 server that runs in the
 * phone's network namespace and opens every connection from the phone's 5G address.
 * Usage: node lab/socks.ts PORT ADDRESS_OF_THE_PHONE
 */
import net from 'node:net'

const [port, localAddress] = process.argv.slice(2)

net.createServer((browser) => {
  browser.on('error', () => {})
  browser.once('data', () => {
    browser.write(Buffer.from([5, 0]))
    browser.once('data', (request: Buffer) => {
      if (request[1] !== 1 || request[3] !== 1) return browser.end(Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0]))
      const target = net.connect({ localAddress: localAddress!, host: [...request.subarray(4, 8)].join('.'), port: request.readUInt16BE(8) })
      target.once('connect', () => { browser.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); browser.pipe(target).pipe(browser) })
      target.on('error', (error) => { console.log(`${localAddress}: ${error.message}`); browser.destroy() })
      target.on('close', () => browser.destroy())
      browser.on('close', () => target.destroy())
    })
  })
}).listen(Number(port), () => console.log(`phone ${localAddress} on port ${port}`))
