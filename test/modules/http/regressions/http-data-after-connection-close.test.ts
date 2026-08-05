// @vitest-environment node
import net from 'node:net'
import { fetch } from 'undici'
import { HttpRequestInterceptor } from '#/src/interceptors/http'
import { createRawTestServer } from '#/test/helpers'

const interceptor = new HttpRequestInterceptor()

beforeAll(() => {
  interceptor.on('request', () => {})
  /**
   * @note A "response" listener is required for the interceptor to
   * attach its response parser to the passthrough socket.
   */
  interceptor.on('response', () => {})
  interceptor.apply()
})

afterAll(() => {
  interceptor.dispose()
})

it('does not crash on data sent after a "Connection: close" response', async () => {
  await using server = await createRawTestServer(() => {
    return new net.Server((connection) => {
      connection.on('data', () => {
        /**
         * @note A complete response terminated by "Connection: close",
         * followed by stray bytes in the same frame. Parsing the stray
         * bytes makes llhttp throw `HPE_CLOSED_CONNECTION` ("Data after
         * `Connection: close`"), which must not escape the socket
         * listener and crash the process.
         */
        connection.write(
          'HTTP/1.1 200 OK\r\n' +
            'Content-Length: 2\r\n' +
            'Connection: close\r\n' +
            '\r\n' +
            'ok' +
            'stray bytes after close'
        )
        connection.end()
      })
    })
  })

  const response = await fetch(server.http.url('/'))
  await expect(response.text()).resolves.toBe('ok')
})
