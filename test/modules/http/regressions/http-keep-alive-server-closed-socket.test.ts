// @vitest-environment node
import http from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { text } from 'node:stream/consumers'
import { HttpRequestInterceptor } from '#/src/interceptors/http'
import { createRawTestServer } from '#/test/helpers'

const interceptor = new HttpRequestInterceptor()

beforeAll(() => {
  interceptor.apply()
})

beforeEach(() => {
  /**
   * @note Observe both the request and the response without mocking,
   * the way a logging consumer does. A "response" listener makes the
   * interceptor cork the socket reads until the listener settles.
   */
  interceptor.on('request', () => {})
  interceptor.on('response', () => {})
})

afterEach(() => {
  interceptor.removeAllListeners()
})

afterAll(() => {
  interceptor.dispose()
})

type RequestResult = {
  status: number | undefined
  body: string
  reusedSocket: boolean | undefined
  socket: import('node:net').Socket
}

function request(url: URL, agent: http.Agent): Promise<RequestResult> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent }, async (response) => {
      resolve({
        status: response.statusCode,
        body: await text(response),
        reusedSocket: req.reusedSocket,
        socket: req.socket!,
      })
    })
    req.on('error', reject)
  })
}

it('evicts a kept-alive socket the server closed while idle and reconnects for the next request', async () => {
  await using server = await createRawTestServer(() => {
    return http.createServer((request, response) => {
      response.end('ok')
      if (request.url === '/first') {
        // The server drops the idle connection (e.g. an idle timeout).
        setTimeout(() => request.socket.destroy(), 100)
      }
    })
  })

  const agent = new http.Agent({ keepAlive: true })

  try {
    const first = await request(server.http.url('/first'), agent)
    expect(first.body).toBe('ok')

    // Let the server-side close reach the client.
    await sleep(400)

    // The pooled socket must be gone (or destroyed) the way Node.js does it.
    expect(first.socket.destroyed).toBe(true)
    expect(Object.values(agent.freeSockets).flat()).not.toContain(first.socket)

    const second = await request(server.http.url('/second'), agent)
    expect(second.body).toBe('ok')
    expect(second.reusedSocket).toBe(false)
  } finally {
    agent.destroy()
  }
})

it('surfaces a connection reset on a reused kept-alive socket instead of hanging', async () => {
  await using server = await createRawTestServer(() => {
    return http.createServer((request, response) => {
      response.end('ok')
      if (request.url === '/first') {
        // The server resets the connection the moment the next request arrives.
        request.socket.prependListener('data', () => request.socket.destroy())
      }
    })
  })

  const agent = new http.Agent({ keepAlive: true })

  try {
    const first = await request(server.http.url('/first'), agent)
    expect(first.body).toBe('ok')

    await sleep(50)

    // Node.js (without the interceptor) rejects with ECONNRESET here.
    await expect(request(server.http.url('/second'), agent)).rejects.toMatchObject({
      code: expect.stringMatching(/ECONNRESET|EPIPE/),
    })
  } finally {
    agent.destroy()
  }
})

it('recovers when the server sends stray bytes after a kept-alive response', async () => {
  await using server = await createRawTestServer(() => {
    return http.createServer((request, response) => {
      response.end('ok')
      if (request.url === '/first') {
        // Protocol-violating trailing bytes after a complete response.
        setTimeout(() => request.socket.write('\r\n'), 20)
      }
    })
  })

  const agent = new http.Agent({ keepAlive: true })

  try {
    const first = await request(server.http.url('/first'), agent)
    expect(first.body).toBe('ok')

    await sleep(200)

    const second = await request(server.http.url('/second'), agent)
    expect(second.body).toBe('ok')
  } finally {
    agent.destroy()
  }
})
