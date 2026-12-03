import * as http from 'http'
import { AddressInfo } from 'net'
import { RequestClient } from '../request/RequestClient'
import { SessionManager } from '../SessionManager'

jest.unmock('axios')

describe('session DELETE errors over HTTP', () => {
  it.each([
    [new Error('network down'), 'network down'],
    ['network down', 'network down'],
    [{ response: { status: 503 } }, '503'],
    [undefined, 'unknown']
  ])(
    'handles DELETE failures without a complete response: %p',
    async (failure, expected) => {
      const client = new RequestClient('http://127.0.0.1')
      jest.spyOn(client, 'delete').mockRejectedValue(failure)
      const manager = new SessionManager('http://127.0.0.1', 'ctx', client)
      const error = await manager.clearSession('missing').catch((e) => e)
      expect(String(error)).toContain('Error while deleting session')
      expect(String(error)).toContain(expected)
      expect(String(error)).not.toContain('TypeError')
    }
  )
  it('reports the original 404 without a secondary TypeError', async () => {
    const seen: string[] = []
    const server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`)
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{"message":"gone"}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const manager = new SessionManager(
        origin,
        'ctx',
        new RequestClient(origin)
      )
      const error = await manager
        .clearSession('missing', 'token')
        .catch((e) => e)
      expect(String(error)).toMatch(/Error while deleting session/)
      expect(String(error)).toMatch(/not found/i)
      expect(String(error)).not.toMatch(/TypeError/)
      expect(seen).toEqual(['DELETE /compute/sessions/missing'])
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
    }
  })
})
