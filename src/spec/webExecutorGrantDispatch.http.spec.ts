import * as http from 'http'
import { AddressInfo } from 'net'
import { ServerType } from '@sasjs/utils/types'
import { WebJobExecutor as SourceWebJobExecutor } from '../job-execution/WebJobExecutor'
import { RequestClient } from '../request/RequestClient'
import { SASViyaApiClient } from '../SASViyaApiClient'
import { Sas9JobExecutor } from '../job-execution/Sas9JobExecutor'
import { WebJobExecutor as MinifiedWebJobExecutor } from '../minified/sas9/WebJobExecutor'
import { SasjsJobExecutor } from '../job-execution/SasjsJobExecutor'
import { ComputeJobExecutor } from '../job-execution/ComputeJobExecutor'
import { JesJobExecutor } from '../job-execution/JesJobExecutor'
import { SASjsApiClient } from '../SASjsApiClient'

// Opt in to exercising the emitted CommonJS deep-import path as consumers do.
const WebJobExecutor: typeof SourceWebJobExecutor = process.env.SASJS_DEEP_BUILD
  ? require(`${process.env.SASJS_DEEP_BUILD}/job-execution/WebJobExecutor`)
      .WebJobExecutor
  : SourceWebJobExecutor

jest.unmock('axios')

describe('deep-import WebJobExecutor explicit grants over HTTP', () => {
  it.each(['compute', 'jes'])(
    'rejects client credentials on %s executor with a non-Viya override',
    async (kind) => {
      const seen: string[] = []
      const server = http.createServer((req, res) => {
        seen.push(`${req.method} ${req.url}`)
        req.resume()
        res.setHeader('content-type', 'application/json')
        res.end('{"access_token":"minted","expires_in":3600}')
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      )
      try {
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        const client = new RequestClient(origin)
        const viya = new SASViyaApiClient(origin, '/Public', 'ctx', client)
        const executor =
          kind === 'compute'
            ? new ComputeJobExecutor(origin, viya)
            : new JesJobExecutor(origin, viya)
        const result = await Promise.allSettled([
          executor.execute(
            'job',
            null,
            {
              serverUrl: origin,
              serverType: ServerType.Sas9,
              contextName: 'ctx'
            },
            undefined,
            { grantType: 'client_credentials', client: 'id', secret: 'secret' }
          )
        ])
        expect({ status: result[0].status, seen }).toEqual({
          status: 'rejected',
          seen: []
        })
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve()))
        )
      }
    }
  )
  it('uses a minted Node Viya client token for discovery and execution', async () => {
    const seen: { url?: string; authorization?: string }[] = []
    const server = http.createServer((req, res) => {
      seen.push({ url: req.url, authorization: req.headers.authorization })
      req.resume()
      res.setHeader('content-type', 'application/json')
      if (req.url === '/SASLogon/oauth/token')
        return res.end('{"access_token":"minted","expires_in":3600}')
      if (req.url?.startsWith('/folders/folders/@item'))
        return res.end('{"id":"folder","memberCount":0}')
      if (req.url?.startsWith('/folders/folders/folder/members'))
        return res.end('{"items":[]}')
      res.end('{"ok":true}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const client = new RequestClient(origin)
      const api = new SASViyaApiClient(origin, '/Public', 'ctx', client)
      const executor = new WebJobExecutor(
        origin,
        ServerType.SasViya,
        '/jobs',
        client,
        api
      )
      await executor.execute(
        'job',
        null,
        {
          serverUrl: origin,
          serverType: ServerType.SasViya,
          appLoc: '/Public'
        },
        undefined,
        {
          grantType: 'client_credentials',
          client: 'id',
          secret: 'secret',
          access_token: 'stale'
        }
      )
      expect(seen.map((r) => r.authorization)).toEqual([
        'Basic aWQ6c2VjcmV0',
        'Bearer minted',
        'Bearer minted',
        'Bearer minted'
      ])
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
    }
  })
  it('rejects unsupported explicit grants across sibling public clients and executors without HTTP', async () => {
    const seen: string[] = []
    const server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`)
      req.resume()
      res.end('{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const client = new RequestClient(origin)
      const viya = new SASViyaApiClient(origin, '/Public', 'ctx', client)
      const sasjs = new SASjsApiClient(client)
      const auth = {
        grantType: 'password',
        access_token: 'must-not-send'
      } as any
      const config = {
        serverUrl: origin,
        serverType: ServerType.SasViya,
        contextName: 'ctx'
      }
      const actions = [
        () =>
          new SasjsJobExecutor(origin, '/jobs', client).execute(
            'job',
            null,
            config,
            undefined,
            auth
          ),
        () =>
          new ComputeJobExecutor(origin, viya).execute(
            'job',
            null,
            config,
            undefined,
            auth
          ),
        () =>
          new JesJobExecutor(origin, viya).execute(
            'job',
            null,
            config,
            undefined,
            auth
          ),
        () => viya.executeJob('job', 'ctx', false, null, auth),
        () => viya.executeComputeJob('job', 'ctx', false, null, auth),
        () => viya.executeScript('job', ['%put test;'], 'ctx', auth),
        () => viya.getContextAccessResults(auth),
        () => sasjs.executeJob({ _program: 'job' }, '/Public', auth),
        () => sasjs.executeScript('%put test;', undefined, auth),
        () => sasjs.deploy({} as any, '/Public', auth)
      ]
      for (const action of actions) {
        const result = await Promise.allSettled([action()])
        expect({ status: result[0].status, seen }).toEqual({
          status: 'rejected',
          seen: []
        })
      }
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
    }
  })
  it.each([
    ['sas9', 'client_credentials'],
    ['sas9', 'password'],
    ['minified', 'client_credentials'],
    ['minified', 'password']
  ])(
    'rejects %s sibling executor explicit %s before HTTP',
    async (kind, grantType) => {
      const seen: string[] = []
      const server = http.createServer((req, res) => {
        seen.push(`${req.method} ${req.url}`)
        req.resume()
        res.setHeader('content-type', 'application/json')
        res.end('{"ok":true}')
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      )
      try {
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        const client = new RequestClient(origin)
        const executor: any =
          kind === 'sas9'
            ? new Sas9JobExecutor(origin, ServerType.Sas9, '/jobs', client)
            : new MinifiedWebJobExecutor(
                origin,
                ServerType.Sas9,
                '/jobs',
                client
              )
        const result = await Promise.allSettled([
          executor.execute(
            'job',
            null,
            {
              serverUrl: origin,
              serverType: ServerType.Sas9,
              username: 'u',
              password: 'p'
            },
            undefined,
            { grantType, access_token: 'must-not-send' }
          )
        ])
        expect({ status: result[0].status, seen }).toEqual({
          status: 'rejected',
          seen: []
        })
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve()))
        )
      }
    }
  )
  it.each([
    [ServerType.Sas9, ServerType.Sas9],
    [ServerType.Sasjs, ServerType.Sasjs],
    [ServerType.Sas9, ServerType.SasViya],
    [ServerType.SasViya, ServerType.Sas9]
  ])(
    'rejects client credentials for constructor %s and request %s',
    async (configured, override) => {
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
        const client = new RequestClient(origin)
        const api = new SASViyaApiClient(origin, '/Public', 'ctx', client)
        const executor = new WebJobExecutor(
          origin,
          configured,
          '/jobs',
          client,
          api
        )
        const result = await Promise.allSettled([
          executor.execute(
            'job',
            null,
            { serverUrl: origin, serverType: override },
            undefined,
            {
              grantType: 'client_credentials',
              client: 'id',
              secret: 'secret',
              access_token: 'must-not-send'
            }
          )
        ])
        expect({ status: result[0].status, seen }).toEqual({
          status: 'rejected',
          seen: []
        })
        if (result[0].status === 'rejected')
          expect(result[0].reason.message).toMatch(/client_credentials/)
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve()))
        )
      }
    }
  )
})
