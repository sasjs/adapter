import * as http from 'http'
import { AddressInfo } from 'net'
import { ServerType } from '@sasjs/utils/types'
import SASjs from '../SASjs'

jest.unmock('axios')

describe('SASjs Server grant dispatch', () => {
  it.each(['client_credentials', 'password'])(
    'executeJob rejects explicit %s before any request',
    async (grantType) => {
      const seen: string[] = []
      const server = http.createServer((req, res) => {
        seen.push(req.headers.authorization || '')
        req.resume()
        res.setHeader('content-type', 'application/json')
        res.end('{"result":{"ok":true},"log":""}')
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      )
      try {
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        const sas = new SASjs({
          serverUrl: origin,
          serverType: ServerType.Sasjs
        })
        await expect(
          sas.executeJob({ _program: 'job' }, '/Public', {
            grantType,
            access_token: 'probe-token'
          } as any)
        ).rejects.toThrow(/grant|client_credentials/i)
        expect(seen).toEqual([])
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve()))
        )
      }
    }
  )
  it.each([
    ['no auth', undefined, undefined],
    ['legacy bearer', { access_token: 'legacy' }, 'Bearer legacy'],
    [
      'authorization code',
      { grantType: 'authorization_code', access_token: 'legacy' },
      'Bearer legacy'
    ]
  ])('executeJob preserves %s', async (_name, auth, expectedAuthorization) => {
    const seen: (string | undefined)[] = []
    const server = http.createServer((req, res) => {
      seen.push(req.headers.authorization)
      req.resume()
      res.setHeader('content-type', 'application/json')
      res.end('{"ok":true}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const sas = new SASjs({ serverUrl: origin, serverType: ServerType.Sasjs })
      await sas.executeJob({ _program: 'job' }, '/Public', auth as any)
      expect(seen).toEqual([expectedAuthorization])
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
    }
  })
  it.each(['client_credentials', 'password'])(
    'rejects explicit %s before sending any request',
    async (grantType) => {
      const seen: (string | undefined)[] = []
      const server = http.createServer((req, res) => {
        seen.push(req.headers.authorization)
        req.resume()
        res.setHeader('content-type', 'application/json')
        res.end('{"ok":true}')
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      )
      try {
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        const sas = new SASjs({
          serverUrl: origin,
          serverType: ServerType.Sasjs
        })
        const result = await Promise.allSettled([
          sas.request('job', null, {}, undefined, {
            grantType,
            client: 'id',
            secret: 'secret',
            access_token: 'probe-token'
          } as any)
        ])
        expect({ status: result[0].status, seen }).toEqual({
          status: 'rejected',
          seen: []
        })
        if (result[0].status === 'rejected')
          expect(result[0].reason.message).toMatch(/grant|client_credentials/i)
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve()))
        )
      }
    }
  )

  it.each([
    ['no auth', undefined, undefined],
    ['empty auth', {}, undefined],
    [
      'undefined grant',
      { grantType: undefined, access_token: 'legacy' },
      'Bearer legacy'
    ],
    ['legacy bearer', { access_token: 'legacy' }, 'Bearer legacy'],
    [
      'authorization code',
      { grantType: 'authorization_code', access_token: 'legacy' },
      'Bearer legacy'
    ]
  ])('preserves %s', async (_name, auth, expectedAuthorization) => {
    const seen: (string | undefined)[] = []
    const server = http.createServer((req, res) => {
      seen.push(req.headers.authorization)
      req.resume()
      res.setHeader('content-type', 'application/json')
      res.end('{"ok":true}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const sas = new SASjs({ serverUrl: origin, serverType: ServerType.Sasjs })
      await expect(
        sas.request('job', null, {}, undefined, auth as any)
      ).resolves.toEqual({ ok: true })
      expect(seen).toEqual([expectedAuthorization])
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
    }
  })
})
