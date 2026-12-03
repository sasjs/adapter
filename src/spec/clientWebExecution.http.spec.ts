jest.unmock('axios')

import { createServer, Server } from 'http'
import { AddressInfo } from 'net'
import { ServerType } from '@sasjs/utils/types'
import { RequestClient } from '../request/RequestClient'
import { SASViyaApiClient } from '../SASViyaApiClient'
import { WebJobExecutor } from '../job-execution/WebJobExecutor'

describe('Viya web client credentials', () => {
  let server: Server
  let base: string
  let requests: { url: string; authorization?: string }[]
  let clock = 100000
  let minted = 0
  let debugIframe = false
  beforeEach(async () => {
    debugIframe = false
    requests = []
    clock = 100000
    minted = 0
    server = createServer((req, res) => {
      requests.push({ url: req.url!, authorization: req.headers.authorization })
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/SASLogon/oauth/token')
        res.end(
          JSON.stringify({
            access_token: `app-token${++minted}`,
            expires_in: 1
          })
        )
      else if (req.url!.startsWith('/folders/folders/@item')) {
        clock += 1001
        res.end(JSON.stringify({ id: 'folder', memberCount: 1 }))
      } else if (req.url!.startsWith('/folders/folders/folder/members')) {
        clock += 1001
        res.end(
          JSON.stringify({
            items: [
              {
                name: 'service',
                contentType: 'jobDefinition',
                uri: '/jobDefinitions/1'
              }
            ]
          })
        )
      } else if (debugIframe && req.url!.startsWith('/SASJobExecution')) {
        clock += 1001
        res.setHeader('Content-Type', 'text/html')
        res.end(
          '<iframe style="width: 99%; height: 500px" src="/webout"></iframe>'
        )
      } else if (debugIframe && req.url === '/webout') {
        if (req.headers.authorization !== 'Bearer app-token4') {
          res.statusCode = 401
          return res.end('{}')
        }
        res.end(JSON.stringify({ ok: true }))
      } else res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterEach(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    )
  })
  it('renews the application bearer before fetching debug iframe webout', async () => {
    debugIframe = true
    const now = jest.spyOn(Date, 'now').mockImplementation(() => clock)
    try {
      const requestClient = new RequestClient(base)
      const api = new SASViyaApiClient(base, '', '', requestClient)
      const executor = new WebJobExecutor(
        base,
        ServerType.SasViya,
        '/SASJobExecution',
        requestClient,
        api
      )
      await expect(
        executor.execute(
          '/Public/service',
          null,
          { serverUrl: base, serverType: ServerType.SasViya, debug: true },
          undefined,
          { grantType: 'client_credentials', client: 'app', secret: 'secret' }
        )
      ).resolves.toEqual({ ok: true })
      expect(requests.find((r) => r.url === '/webout')?.authorization).toBe(
        'Bearer app-token4'
      )
    } finally {
      now.mockRestore()
    }
  })
  it('sends the application bearer to both lookup and execution', async () => {
    const now = jest.spyOn(Date, 'now').mockImplementation(() => clock)
    try {
      const requestClient = new RequestClient(base)
      const api = new SASViyaApiClient(base, '', '', requestClient)
      const executor = new WebJobExecutor(
        base,
        ServerType.SasViya,
        '/SASJobExecution',
        requestClient,
        api
      )
      const result = await executor.execute(
        '/Public/service',
        null,
        { serverUrl: base, serverType: ServerType.SasViya },
        undefined,
        {
          grantType: 'client_credentials',
          client: 'app',
          secret: 'secret'
        } as any
      )
      expect(result).toEqual({ ok: true })
      expect(
        requests
          .filter((request) => request.url !== '/SASLogon/oauth/token')
          .map((request) => request.authorization)
      ).toEqual(['Bearer app-token1', 'Bearer app-token2', 'Bearer app-token3'])
    } finally {
      now.mockRestore()
    }
  })
})
