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
  let requests: { url: string; authorization?: string; latest: string }[]
  let clock = 100000
  let minted = 0
  let debugIframe = false
  const tokenUrl = '/SASLogon/oauth/token'
  const latestBearer = () => `Bearer app-token${minted}`
  // Each request that is not a token request, with the bearer it carried and
  // the bearer the server had most recently issued when it arrived.
  const served = () => requests.filter((request) => request.url !== tokenUrl)
  beforeEach(async () => {
    debugIframe = false
    requests = []
    clock = 100000
    minted = 0
    server = createServer((req, res) => {
      requests.push({
        url: req.url!,
        authorization: req.headers.authorization,
        latest: latestBearer()
      })
      res.setHeader('Content-Type', 'application/json')
      if (req.url === tokenUrl)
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
        if (req.headers.authorization !== latestBearer()) {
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
      const webout = served().find((r) => r.url === '/webout')!
      const job = served().find((r) => r.url.startsWith('/SASJobExecution'))!
      // The webout fetch carries the token issued for it, not the one the job
      // request used (which has expired by then).
      expect(webout.authorization).toBe(webout.latest)
      expect(webout.authorization).not.toBe(job.authorization)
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
      const urls = served().map((request) => request.url)
      expect(urls.some((url) => url.startsWith('/folders/'))).toBe(true)
      expect(urls.some((url) => url.startsWith('/SASJobExecution'))).toBe(true)
      // Every request carries the token issued for it, and no two share one.
      for (const request of served())
        expect(request.authorization).toBe(request.latest)
      expect(new Set(served().map((r) => r.authorization)).size).toBe(
        served().length
      )
    } finally {
      now.mockRestore()
    }
  })
})
