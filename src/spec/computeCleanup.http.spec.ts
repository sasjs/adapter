import * as http from 'http'
import { AddressInfo } from 'net'
import SASjs from '../SASjs'
import { ServerType } from '@sasjs/utils/types'
import { SASViyaApiClient } from '../SASViyaApiClient'
import { RequestClient } from '../request/RequestClient'

jest.unmock('axios')

type Call = { method: string; url: string; authorization?: string }

async function exercise(
  grant: 'client' | 'legacy',
  state: string,
  expectWebout = false,
  deleteStatus = 403
) {
  const calls: Call[] = []
  let next = 0
  const server = http.createServer((req, res) => {
    const url = req.url || ''
    calls.push({
      method: req.method!,
      url,
      authorization: req.headers.authorization
    })
    req.resume()
    res.setHeader('content-type', 'application/json')
    if (url === '/SASLogon/oauth/token')
      return res.end(
        JSON.stringify({ access_token: 'app-token', expires_in: 3600 })
      )
    if (url.startsWith('/compute/contexts?'))
      return res.end(JSON.stringify({ items: [{ id: 'ctx', name: 'ctx' }] }))
    if (req.method === 'POST' && url === '/compute/contexts/ctx/sessions')
      return res.end(
        JSON.stringify({
          id: `s${++next}`,
          state: 'idle',
          links: [{ rel: 'state', href: '/state' }],
          creationTimeStamp: new Date().toISOString(),
          attributes: { sessionInactiveTimeout: 900 }
        })
      )
    if (req.method === 'POST' && /^\/compute\/sessions\/s\d+\/jobs$/.test(url))
      return res.end(
        JSON.stringify({
          id: 'job',
          links: [{ rel: 'state', href: '/job/state' }]
        })
      )
    if (url.startsWith('/job/state')) {
      res.setHeader('content-type', 'text/plain')
      return res.end(state)
    }
    if (/^\/compute\/sessions\/s\d+\/jobs\/job$/.test(url))
      return res.end(JSON.stringify({ id: 'job', links: [] }))
    if (/^\/compute\/sessions\/s\d+\/filerefs\/_webout\/content$/.test(url)) {
      res.setHeader('content-type', 'text/plain')
      return res.end('{"ok":true}')
    }
    if (req.method === 'DELETE') {
      res.statusCode = deleteStatus
      return res.end('{}')
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const sas = new SASjs({
      serverUrl: origin,
      serverType: ServerType.SasViya,
      contextName: 'ctx'
    })
    const authConfig =
      grant === 'client'
        ? {
            grantType: 'client_credentials' as const,
            client: 'id',
            secret: 'secret'
          }
        : { access_token: 'legacy-token' }
    const promise = expectWebout
      ? new SASViyaApiClient(
          origin,
          '/Public',
          'ctx',
          new RequestClient(origin)
        ).executeScript(
          'test',
          ['%put hi;'],
          'ctx',
          authConfig,
          null,
          false,
          true
        )
      : sas.executeScript({
          linesOfCode: ['%put hi;'],
          fileName: 'test',
          authConfig
        })
    const outcome = await promise.then(
      (result) => ({ result, error: undefined }),
      (error) => ({ result: undefined, error })
    )
    const jobPost = calls.find(
      (c) => c.method === 'POST' && /\/sessions\/s\d+\/jobs$/.test(c.url)
    )!
    const sessionPath = jobPost.url.replace(/\/jobs$/, '')
    const deletes = calls.filter(
      (c) => c.method === 'DELETE' && c.url === sessionPath
    )
    return { outcome, calls, deletes, sessionPath }
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    )
  }
}

describe('compute execution cleanup over HTTP', () => {
  it.each(['client', 'legacy'] as const)(
    'returns successful script output when cleanup is denied (%s)',
    async (grant) => {
      const { outcome, calls, deletes } = await exercise(grant, 'completed')
      expect(outcome.error).toBeUndefined()
      expect(outcome.result).toMatchObject({ job: { id: 'job' }, log: '' })
      expect(deletes).toHaveLength(1)
      const bearer = `Bearer ${grant === 'client' ? 'app-token' : 'legacy-token'}`
      expect(deletes[0].authorization).toBe(bearer)
      expect(
        calls
          .filter(
            (c) => c.url.startsWith('/compute/') || c.url.startsWith('/job/')
          )
          .every((c) => c.authorization === bearer)
      ).toBe(true)
    }
  )

  it.each(['client', 'legacy'] as const)(
    'cleans completed script once when deletion succeeds (%s)',
    async (grant) => {
      const { outcome, deletes } = await exercise(
        grant,
        'completed',
        false,
        204
      )
      expect(outcome.error).toBeUndefined()
      expect(outcome.result).toMatchObject({ job: { id: 'job' } })
      expect(deletes).toHaveLength(1)
      expect(deletes[0].authorization).toBe(
        `Bearer ${grant === 'client' ? 'app-token' : 'legacy-token'}`
      )
    }
  )

  it.each(['client', 'legacy'] as const)(
    'preserves webout cleanup failure without a duplicate DELETE (%s)',
    async (grant) => {
      const { outcome, deletes } = await exercise(grant, 'completed', true)
      expect(String(outcome.error)).toContain('Error while clearing session')
      expect(outcome.result).toBeUndefined()
      expect(deletes).toHaveLength(1)
      expect(deletes[0].authorization).toBe(
        `Bearer ${grant === 'client' ? 'app-token' : 'legacy-token'}`
      )
    }
  )

  it.each(['client', 'legacy'] as const)(
    'returns webout when its session is deleted (%s)',
    async (grant) => {
      const { outcome, deletes } = await exercise(grant, 'completed', true, 204)
      expect(outcome.error).toBeUndefined()
      expect(outcome.result).toMatchObject({ result: { ok: true }, log: '' })
      expect(deletes).toHaveLength(1)
    }
  )

  it.each([
    ['client', 'failed'],
    ['legacy', 'failed'],
    ['client', 'error'],
    ['legacy', 'error']
  ] as const)(
    'preserves SAS %s execution state %s despite denied cleanup',
    async (grant, state) => {
      const { outcome, deletes } = await exercise(grant, state)
      expect(String(outcome.error)).toContain('Job execution failed')
      expect(outcome.result).toBeUndefined()
      expect(deletes).toHaveLength(1)
      expect(deletes[0].authorization).toBe(
        `Bearer ${grant === 'client' ? 'app-token' : 'legacy-token'}`
      )
    }
  )
})
