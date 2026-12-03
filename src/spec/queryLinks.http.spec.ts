import * as http from 'http'
import { AddressInfo } from 'net'
import { SASViyaApiClient } from '../SASViyaApiClient'
import { RequestClient } from '../request/RequestClient'

jest.unmock('axios')

describe('JES query-bearing links over HTTP', () => {
  it.each(['relative', 'absolute', 'foreign-result', 'foreign-log'])(
    '%s',
    async (scenario) => {
      const seen: string[] = []
      let foreignHits = 0
      const foreign = http.createServer((_req, res) => {
        foreignHits++
        res.end('{}')
      })
      await new Promise<void>((resolve) =>
        foreign.listen(0, '127.0.0.1', resolve)
      )
      const foreignBase = `http://127.0.0.1:${(foreign.address() as AddressInfo).port}`
      let base = ''
      const server = http.createServer((req, res) => {
        const url = req.url || ''
        seen.push(url)
        req.resume()
        res.setHeader('content-type', 'application/json')
        if (url.startsWith('/folders/folders/@item?'))
          return res.end(JSON.stringify({ id: 'folder', memberCount: 1 }))
        if (url.startsWith('/folders/folders/folder/members?'))
          return res.end(
            JSON.stringify({
              items: [
                {
                  name: 'job',
                  links: [{ rel: 'getResource', href: '/definition' }]
                }
              ]
            })
          )
        if (url === '/definition') return res.end('{}')
        if (url.startsWith('/jobExecution/jobs?'))
          return res.end(
            JSON.stringify({
              id: 'j',
              links: [{ rel: 'state', href: '/state' }]
            })
          )
        if (url.startsWith('/state')) {
          res.setHeader('content-type', 'text/plain')
          return res.end('completed')
        }
        if (url === '/jobExecution/jobs/j') {
          const prefix = scenario === 'absolute' ? base : ''
          return res.end(
            JSON.stringify({
              results: {
                '_webout.json': `${scenario === 'foreign-result' ? foreignBase : prefix}/result/?key=1`
              },
              links: [
                {
                  rel: 'log',
                  href: `${scenario === 'foreign-log' ? foreignBase : prefix}/log/?key=2`
                }
              ]
            })
          )
        }
        if (url === '/result/content?key=1') return res.end('{"ok":true}')
        if (url === '/log/content?key=2')
          return res.end(JSON.stringify({ items: [{ line: 'log' }] }))
        res.writeHead(404)
        res.end('{}')
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      )
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      try {
        const api = new SASViyaApiClient(
          base,
          '/Public',
          'ctx',
          new RequestClient(base)
        )
        const work = api.executeJob('folder/job', 'ctx', true, null, {
          access_token: 'secret'
        })
        if (scenario.startsWith('foreign-')) {
          await expect(work).rejects.toThrow()
          expect(foreignHits).toBe(0)
        } else {
          await expect(work).resolves.toMatchObject({
            result: { ok: true },
            log: 'log'
          })
          expect(seen).toContain('/result/content?key=1')
          expect(seen).toContain('/log/content?key=2')
        }
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve()))
        )
        await new Promise<void>((resolve, reject) =>
          foreign.close((err) => (err ? reject(err) : resolve()))
        )
      }
    }
  )
})
