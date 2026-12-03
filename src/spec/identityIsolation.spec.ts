import { SASViyaApiClient } from '../SASViyaApiClient'
import { RequestClient } from '../request/RequestClient'

describe('Viya execution identity isolation', () => {
  it.each(['compute', 'jes'])(
    '%s resolves job visibility separately for each token',
    async (mode) => {
      const get = jest.fn(async (url: string, token?: string) => {
        if (url.includes('@item'))
          return { result: { id: 'folder', memberCount: 1 } }
        if (url.includes('/members?'))
          return {
            result: {
              items:
                token === 'a'
                  ? [
                      {
                        name: 'job',
                        links: [{ rel: 'getResource', href: '/job' }]
                      }
                    ]
                  : []
            }
          }
        if (url.endsWith('/job')) return { result: { code: 'private' } }
        throw new Error('unexpected request ' + url)
      })
      const api = new SASViyaApiClient(
        'https://example.com',
        '/Public',
        'ctx',
        { get } as unknown as RequestClient
      )
      jest.spyOn(api, 'executeScript').mockResolvedValue({})
      const execute = (token: string) =>
        mode === 'compute'
          ? api.executeComputeJob('/Public/folder/job', 'ctx', false, null, {
              access_token: token,
              refresh_token: 'opaque'
            })
          : api.executeJob('/Public/folder/job', 'ctx', false, null, {
              access_token: token,
              refresh_token: 'opaque'
            })
      if (mode === 'compute') await execute('a')
      else await execute('a').catch(() => {})
      await expect(execute('b')).rejects.toThrow('Job was not found')
      expect(
        get.mock.calls.some(
          ([url, token]) => url.includes('/members?') && token === 'b'
        )
      ).toBe(true)
    }
  )
})
