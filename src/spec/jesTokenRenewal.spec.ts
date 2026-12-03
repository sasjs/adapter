import { SASViyaApiClient } from '../SASViyaApiClient'
import { RequestClient } from '../request/RequestClient'

describe('JES token renewal', () => {
  it('renews before each discovery, table upload, definition and job submission', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01'))
    try {
      let minted = 0
      const seen: string[] = []
      const step = (token?: string) => {
        seen.push(token || '')
        jest.advanceTimersByTime(10000)
      }
      const requestClient = {
        post: jest.fn(async (url: string, _body: any, token?: string) => {
          if (url.includes('/oauth/token'))
            return {
              result: { access_token: `token-${++minted}`, expires_in: 10 }
            }
          step(token)
          return { result: { id: 'j', links: [] } }
        }),
        get: jest.fn(async (url: string, token?: string) => {
          step(token)
          if (url.includes('@item'))
            return { result: { id: 'folder', memberCount: 1 } }
          if (url.includes('/members?'))
            return {
              result: {
                items: [
                  {
                    name: 'job',
                    links: [{ rel: 'getResource', href: '/definition' }]
                  }
                ]
              }
            }
          if (url.includes('/definition')) return { result: {} }
          return { result: { results: {}, links: [] } }
        }),
        uploadFile: jest.fn(
          async (_url: string, _body: string, token?: string) => {
            step(token)
            return { result: { id: 'file' } }
          }
        )
      } as unknown as RequestClient
      const api = new SASViyaApiClient(
        'https://example.test',
        '/Public',
        'ctx',
        requestClient
      ) as any
      api.pollJobState = jest.fn().mockResolvedValue('completed')
      await api.executeJob(
        'folder/job',
        'ctx',
        false,
        { first: [{ n: 1 }], second: [{ n: 2 }] },
        { grantType: 'client_credentials', client: 'id', secret: 'secret' }
      )
      expect(seen.length).toBeGreaterThanOrEqual(7)
      expect(seen).toEqual(seen.map((_, index) => `token-${index + 1}`))
    } finally {
      jest.useRealTimers()
    }
  })
  it('uses the refreshed token for the job, result and log after polling', async () => {
    const auth = {
      access_token: 'old',
      refresh_token: 'refresh',
      client: 'id',
      secret: 'secret'
    }
    const getTokens = jest
      .spyOn(require('../auth/getTokens'), 'getTokens')
      .mockImplementation(async () => ({ ...auth }))
    const requestClient = {
      post: jest.fn().mockResolvedValue({ result: { id: 'j', links: [] } }),
      get: jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('/definition')) return { result: {} }
        if (url.includes('/jobExecution/jobs/'))
          return {
            result: {
              results: { '_webout.json': '/result' },
              links: [{ rel: 'log', href: '/log' }]
            }
          }
        if (url.includes('/log')) return { result: { items: [] } }
        return { result: '{}' }
      })
    } as unknown as RequestClient
    const client = new SASViyaApiClient(
      'https://example.test',
      '/Public',
      'ctx',
      requestClient
    ) as any
    client.fetchFolderMembers = jest.fn().mockImplementation(async () => {
      return [
        { name: 'job', links: [{ rel: 'getResource', href: '/definition' }] }
      ]
    })
    client.pollJobState = jest.fn().mockImplementation(async () => {
      auth.access_token = 'new'
      return 'completed'
    })
    try {
      await client.executeJob('folder/job', 'ctx', true, null, auth)
      const calls = (requestClient.get as jest.Mock).mock.calls
      expect(calls.slice(1).map((call: any[]) => call[1])).toEqual([
        'new',
        'new',
        'new'
      ])
    } finally {
      getTokens.mockRestore()
    }
  })
})
