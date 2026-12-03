import { executeOnComputeApi } from '../api/viya/executeOnComputeApi'
import * as polling from '../api/viya/pollJobState'

describe('compute error log credentials', () => {
  it('renews after polling fails and between log pages', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const pollingError = Object.assign(new Error('poll failed'), {
      response: { data: 'err=5113,' }
    })
    const poll = jest
      .spyOn(polling, 'pollJobState')
      .mockImplementation(async () => {
        jest.advanceTimersByTime(541000)
        throw pollingError
      })
    try {
      let n = 0
      const logTokens: string[] = []
      const client = {
        getBaseUrl: () => 'https://example.com',
        post: jest.fn(async (url: string) =>
          url === '/SASLogon/oauth/token'
            ? { result: { access_token: `token${++n}`, expires_in: 600 } }
            : {
                result: { id: 'job', links: [{ rel: 'up', href: '/session' }] }
              }
        ),
        get: jest.fn(async (_url: string, token: string) => {
          logTokens.push(token)
          jest.advanceTimersByTime(541000)
          return {
            result: { items: logTokens.length === 1 ? [{ line: 'first' }] : [] }
          }
        })
      } as any
      const manager = {
        getSession: jest.fn().mockResolvedValue({ id: 's' }),
        clearSession: jest.fn().mockResolvedValue(undefined)
      } as any
      const error = await executeOnComputeApi(
        client,
        manager,
        '/Public',
        'job',
        ['code'],
        'ctx',
        {
          grantType: 'client_credentials',
          client: 'id',
          secret: 'secret'
        }
      ).catch((err) => err)
      expect(error.log).toBe('first')
      expect(logTokens).toEqual(['token2', 'token3'])
    } finally {
      poll.mockRestore()
      jest.useRealTimers()
    }
  })
})
