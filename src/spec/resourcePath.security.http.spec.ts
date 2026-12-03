import * as http from 'http'
import { AddressInfo } from 'net'
import { RequestClient } from '../request/RequestClient'
import { SessionManager } from '../SessionManager'
import { SASViyaApiClient } from '../SASViyaApiClient'
import { ContextManager } from '../ContextManager'

jest.unmock('axios')

describe('resource path safety over HTTP', () => {
  it('stops verbose logging when disabled, including interceptor zero', async () => {
    const server = http.createServer((_req, res) => res.end('{}'))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const info = jest.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const client = new RequestClient(base)
      client.setVerboseMode('bleached')
      await client.get('/first', undefined)
      expect(info).toHaveBeenCalled()
      info.mockClear()
      client.setVerboseMode(false)
      await client.get('/second', undefined)
      expect(info).not.toHaveBeenCalled()
    } finally {
      info.mockRestore()
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
    }
  })

  it('rejects an unsafe folder id from a server before fetching members', async () => {
    const requests: string[] = []
    const server = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`)
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ id: '..', memberCount: 0 }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const viya = new SASViyaApiClient(
        base,
        '/Public',
        'test',
        new RequestClient(base)
      )
      await expect(
        (viya as any).fetchFolderMembers('/Public/app', 'token')
      ).rejects.toThrow()
      expect(requests).toHaveLength(1)
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
    }
  })

  it('rejects dot, separator and encoded traversal before any administrative request', async () => {
    const requests: string[] = []
    const server = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`)
      res.setHeader('Content-Type', 'application/json')
      res.end('{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const request = new RequestClient(base)
      const viya = new SASViyaApiClient(base, '/Public', 'test', request)
      const sessions = new SessionManager(base, 'test', request)
      const contexts = new ContextManager(base, request)
      for (const id of ['.', '..', '../admin', '%2e%2e', 'a/b', 'a\\b']) {
        await expect(viya.deleteClient(id, 'token')).rejects.toThrow()
        await expect(sessions.clearSession(id, 'token')).rejects.toThrow()
        await expect(
          sessions.getVariable(id, 'SYSJOBID', 'token')
        ).rejects.toThrow()
        await expect(
          contexts.getComputeContextById(id, 'token')
        ).rejects.toThrow()
      }
      expect(requests).toEqual([])
      await viya.deleteClient('client+@=é', 'token')
      expect(requests).toEqual(['DELETE /oauth/clients/client%2B%40%3D%C3%A9'])
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
    }
  })
})
