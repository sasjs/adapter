jest.unmock('axios')

import { createServer, Server } from 'http'
import { AddressInfo } from 'net'
import { RequestClient } from '../request/RequestClient'
import { SASViyaApiClient } from '../SASViyaApiClient'

describe('Viya per-request token provider', () => {
  let server: Server
  let base: string
  let seen: string[]
  beforeEach(async () => {
    seen = []
    server = createServer((req, res) => {
      seen.push(req.headers.authorization || '')
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ items: [] }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterEach(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    )
  })
  it('resolves a new token for each API call without altering the original client', async () => {
    const api = new SASViyaApiClient(base, '', '', new RequestClient(base))
    let counter = 0
    const authed = (api as any).withAccessTokenProvider(
      () => `token${++counter}`
    )
    await authed.getComputeContexts('stale')
    await authed.getComputeContexts('stale')
    await api.getComputeContexts('original')
    expect(seen).toEqual(['Bearer token1', 'Bearer token2', 'Bearer original'])
  })
  it('rebinds to the new provider without consulting the original', async () => {
    const api = new SASViyaApiClient(base, '', '', new RequestClient(base))
    const first = jest.fn(() => 'first')
    const second = jest.fn(() => 'second')
    const rebound = api
      .withAccessTokenProvider(first)
      .withAccessTokenProvider(second)
    await rebound.getComputeContexts()
    expect(seen).toEqual(['Bearer second'])
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })
  it('propagates provider failures without issuing the API call', async () => {
    const api = new SASViyaApiClient(base, '', '', new RequestClient(base))
    const authed = (api as any).withAccessTokenProvider(() => {
      throw new Error('renewal failed')
    })
    await expect(authed.getComputeContexts()).rejects.toThrow('renewal failed')
    expect(seen).toEqual([])
  })

  it('does not create folders after token renewal fails', async () => {
    const api = new SASViyaApiClient(base, '', '', new RequestClient(base))
    let n = 0
    const authed = api.withAccessTokenProvider(() => {
      if (++n === 1) throw new Error('renewal failed')
      return 'token'
    })
    await expect(
      authed.createFolder('child', '/parent/nested')
    ).rejects.toThrow('renewal failed')
    expect(seen).toHaveLength(0)
  })
})
