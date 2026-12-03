import * as http from 'http'
import { AddressInfo } from 'net'
import { ServerType } from '@sasjs/utils/types'
import SASjs from '../SASjs'

jest.unmock('axios')

describe('SAS9 explicit grant dispatch', () => {
  it.each(['client_credentials', 'password'])(
    'executeScript rejects explicit %s before SAS9 login',
    async (grantType) => {
      const seen: string[] = []
      const server = http.createServer((req, res) => {
        seen.push(req.url || '')
        req.resume()
        res.end('{}')
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      )
      try {
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        const sas = new SASjs({
          serverUrl: origin,
          serverType: ServerType.Sas9
        })
        await expect(
          sas.executeScript({
            linesOfCode: ['test'],
            authConfigSas9: { userName: 'user', password: 'pass' },
            authConfig: { grantType, access_token: 'probe' } as any
          })
        ).rejects.toThrow(/grant|client_credentials/i)
        expect(seen).toEqual([])
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve()))
        )
      }
    }
  )
  it.each(['none', 'bearer', 'authorization_code', 'username'])(
    'preserves legacy SAS9 %s dispatch',
    async (mode) => {
      const seen: { method?: string; url?: string; auth?: string }[] = []
      const server = http.createServer((req, res) => {
        seen.push({
          method: req.method,
          url: req.url,
          auth: req.headers.authorization
        })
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
          serverType: ServerType.Sas9
        })
        const config =
          mode === 'username' ? { username: 'user', password: 'pass' } : {}
        const auth =
          mode === 'bearer'
            ? { access_token: 'legacy' }
            : mode === 'authorization_code'
              ? { grantType: 'authorization_code', access_token: 'legacy' }
              : undefined
        await sas.request('job', null, config, undefined, auth as any)
        const post = seen.find((request) => request.method === 'POST')
        expect(post?.auth).toBe(
          mode === 'bearer' || mode === 'authorization_code'
            ? 'Bearer legacy'
            : undefined
        )
        if (mode === 'username') {
          expect(seen.map((request) => request.method)).toEqual(['GET', 'POST'])
          expect(seen[0].url).toContain('_username=user&_password=pass')
        } else expect(seen.map((request) => request.method)).toEqual(['POST'])
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve()))
        )
      }
    }
  )
  it('rejects client credentials when a SAS9 instance is overridden to Viya', async () => {
    const seen: string[] = []
    const server = http.createServer((req, res) => {
      seen.push(req.url || '')
      req.resume()
      res.setHeader('content-type', 'application/json')
      res.end('{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const sas = new SASjs({ serverUrl: origin, serverType: ServerType.Sas9 })
      await expect(
        sas.request(
          'job',
          null,
          { serverType: ServerType.SasViya },
          undefined,
          {
            grantType: 'client_credentials',
            client: 'id',
            secret: 'secret',
            access_token: 'probe'
          }
        )
      ).rejects.toThrow(/client_credentials.*SAS Viya/)
      expect(seen).toEqual([])
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
    }
  })
  it.each(['web', 'username'])(
    'rejects client credentials on %s path before any request',
    async (mode) => {
      const seen: string[] = []
      const server = http.createServer((req, res) => {
        seen.push(`${req.method} ${req.url} ${req.headers.authorization || ''}`)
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
          serverType: ServerType.Sas9
        })
        const config =
          mode === 'username' ? { username: 'user', password: 'pass' } : {}
        await expect(
          sas.request('job', null, config, undefined, {
            grantType: 'client_credentials',
            client: 'id',
            secret: 'secret',
            access_token: 'probe'
          })
        ).rejects.toThrow(/client_credentials/)
        expect(seen).toEqual([])
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve()))
        )
      }
    }
  )
})
