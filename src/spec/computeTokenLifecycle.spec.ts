import { executeOnComputeApi } from '../api/viya/executeOnComputeApi'
import { SessionManager } from '../SessionManager'
import * as polling from '../api/viya/pollJobState'
import { SASViyaApiClient } from '../SASViyaApiClient'

it('renews between compute table uploads', async () => {
  jest.useFakeTimers().setSystemTime(new Date('2026-01-01'))
  try {
    let minted = 0
    const seen: string[] = []
    const client = {
      post: jest.fn(async (url: string) =>
        url.includes('/oauth/token')
          ? { result: { access_token: `token-${++minted}`, expires_in: 10 } }
          : { result: { id: 'job', links: [] } }
      ),
      uploadFile: jest.fn(
        async (_url: string, _body: string, token: string) => {
          seen.push(token)
          jest.advanceTimersByTime(10000)
          return { result: { id: 'file' } }
        }
      )
    } as any
    const manager = {
      getSession: jest.fn().mockResolvedValue({ id: 's' }),
      clearSession: jest.fn()
    } as any
    await executeOnComputeApi(
      client,
      manager,
      '/Public',
      'job',
      ['run;'],
      'ctx',
      { grantType: 'client_credentials', client: 'id', secret: 'secret' },
      { first: [{ value: ';' }], second: [{ value: 'two' }] },
      false,
      false,
      false
    )
    expect(seen).toEqual(['token-1', 'token-2'])
  } finally {
    jest.useRealTimers()
  }
})

it('renews during compute job discovery before fetching its definition', async () => {
  jest.useFakeTimers().setSystemTime(new Date('2026-01-01'))
  try {
    let minted = 0
    const seen: string[] = []
    const client = {
      post: jest.fn(async () => ({
        result: { access_token: `token-${++minted}`, expires_in: 10 }
      })),
      get: jest.fn(async (url: string, token: string) => {
        seen.push(token)
        jest.advanceTimersByTime(10000)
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
        return { result: { code: 'run;' } }
      })
    } as any
    const api = new SASViyaApiClient(
      'https://example.test',
      '/Public',
      'ctx',
      client
    )
    jest.spyOn(api, 'executeScript').mockResolvedValue({} as any)
    await api.executeComputeJob('folder/job', 'ctx', false, null, {
      grantType: 'client_credentials',
      client: 'id',
      secret: 'secret'
    })
    expect(seen).toEqual(['token-1', 'token-2', 'token-3'])
  } finally {
    jest.useRealTimers()
  }
})

it('renews after debug log pages and again before session deletion', async () => {
  jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'))
  const poll = jest
    .spyOn(polling, 'pollJobState')
    .mockResolvedValue(polling.JobState.Completed)
  try {
    let n = 0
    const observed: Array<[string, string]> = []
    const client = {
      getBaseUrl: () => 'https://example.com',
      post: jest.fn(async (url: string) =>
        url === '/SASLogon/oauth/token'
          ? { result: { access_token: `token${++n}`, expires_in: 600 } }
          : { result: { id: 'job', links: [{ rel: 'state', href: '/state' }] } }
      ),
      get: jest.fn(async (url: string, token: string) => {
        observed.push([url, token])
        if (url.includes('/content?')) {
          jest.advanceTimersByTime(541000)
          return { result: { items: [{ line: 'log' }] } }
        }
        if (url.includes('_webout')) {
          jest.advanceTimersByTime(541000)
          return { result: 'output' }
        }
        return {
          result: {
            id: 'job',
            links: [{ rel: 'log', href: '/log' }],
            logStatistics: { lineCount: 10001 }
          }
        }
      })
    } as any
    const manager = {
      getSession: jest.fn().mockResolvedValue({ id: 's' }),
      clearSession: jest.fn().mockResolvedValue(undefined)
    } as any
    await executeOnComputeApi(
      client,
      manager,
      '/Public',
      'job',
      ['code'],
      'ctx',
      { grantType: 'client_credentials', client: 'id', secret: 'secret' },
      null,
      true,
      true
    )
    expect(
      observed
        .filter(([url]) => url.includes('/content?'))
        .map(([, token]) => token)
    ).toEqual(['token1', 'token2'])
    expect(observed.find(([url]) => url.includes('_webout'))?.[1]).toBe(
      'token3'
    )
    expect(manager.clearSession).toHaveBeenCalledWith('s', 'token4')
  } finally {
    poll.mockRestore()
    jest.useRealTimers()
  }
})

describe('compute token lifetime', () => {
  it('returns a completed script and cleans with its last bearer if cleanup renewal fails', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const poll = jest
      .spyOn(polling, 'pollJobState')
      .mockResolvedValue(polling.JobState.Completed)
    try {
      const client = {
        post: jest.fn(async (url: string) => {
          if (url === '/SASLogon/oauth/token') {
            if (
              client.post.mock.calls.filter(([path]: [string]) => path === url)
                .length > 1
            )
              throw new Error('renewal denied')
            return { result: { access_token: 'first', expires_in: 600 } }
          }
          return { result: { id: 'job', links: [] } }
        }),
        get: jest.fn(async () => {
          jest.advanceTimersByTime(541000)
          return { result: { id: 'job', links: [] } }
        })
      } as any
      const manager = {
        getSession: jest.fn().mockResolvedValue({ id: 'session' }),
        clearSession: jest.fn().mockRejectedValue(new Error('delete denied'))
      } as any
      await expect(
        executeOnComputeApi(
          client,
          manager,
          '/Public',
          'job',
          ['code'],
          'ctx',
          { grantType: 'client_credentials', client: 'id', secret: 'secret' }
        )
      ).resolves.toMatchObject({ job: { id: 'job' } })
      expect(manager.clearSession).toHaveBeenCalledTimes(1)
      expect(manager.clearSession).toHaveBeenCalledWith('session', 'first')
    } finally {
      poll.mockRestore()
      jest.useRealTimers()
    }
  })

  it('cleans the acquired session with its last token when renewal fails', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'))
    try {
      const post = jest
        .fn()
        .mockResolvedValueOnce({
          result: { access_token: 'first', expires_in: 600 }
        })
        .mockRejectedValue(new Error('renewal failed'))
      const manager = {
        getSession: jest.fn(async () => {
          jest.advanceTimersByTime(541000)
          return { id: 'session' }
        }),
        clearSession: jest.fn().mockRejectedValue(new Error('cleanup failed'))
      } as any
      await expect(
        executeOnComputeApi(
          { post } as any,
          manager,
          '/Public',
          'job',
          ['code'],
          'ctx',
          { grantType: 'client_credentials', client: 'id', secret: 'secret' },
          null,
          false,
          false,
          false
        )
      ).rejects.toThrow('OAuth token request failed')
      expect(manager.clearSession).toHaveBeenCalledWith('session', 'first')
    } finally {
      jest.useRealTimers()
    }
  })
  it('renews between context lookup, session creation, and each startup poll', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'))
    try {
      let tokens = 0
      const observed: string[] = []
      const advance = () => jest.advanceTimersByTime(541000)
      const client = {
        get: jest.fn(async (url: string, token: string) => {
          observed.push(token)
          advance()
          return url.includes('/contexts?')
            ? { result: { items: [{ name: 'ctx', id: 'c' }] } }
            : { result: observed.length === 3 ? '' : 'idle', status: 200 }
        }),
        post: jest.fn(async (url: string, _body: unknown, token: string) => {
          if (url === '/SASLogon/oauth/token')
            return { result: { access_token: `t${++tokens}`, expires_in: 600 } }
          if (url.includes('/jobs')) return { result: { id: 'job' } }
          observed.push(token)
          advance()
          return {
            result: {
              id: 's',
              state: 'pending',
              links: [{ rel: 'state', href: '/state' }]
            },
            etag: ''
          }
        })
      } as any
      const manager = new SessionManager('https://example.com', 'ctx', client)
      await executeOnComputeApi(
        client,
        manager,
        '/Public',
        'job',
        ['code'],
        'ctx',
        { grantType: 'client_credentials', client: 'id', secret: 'secret' },
        null,
        false,
        false,
        false
      )
      expect(observed.slice(0, 4)).toEqual(['t1', 't2', 't3', 't4'])
    } finally {
      jest.useRealTimers()
    }
  })
  it('renews after a slow session starts and before the job is submitted', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'))
    try {
      let tokens = 0
      const post = jest.fn(async (url: string, _body?: any, _token?: string) =>
        url === '/SASLogon/oauth/token'
          ? {
              result: {
                access_token: ++tokens === 1 ? 'first' : 'second',
                expires_in: 600
              }
            }
          : { result: { id: 'job' } }
      )
      const client = { post } as any
      const manager = {
        getSession: jest.fn(async () => {
          jest.advanceTimersByTime(541000)
          return { id: 's' }
        })
      } as any
      await executeOnComputeApi(
        client,
        manager,
        '/Public',
        'job',
        ['code'],
        'ctx',
        { grantType: 'client_credentials', client: 'id', secret: 'secret' },
        null,
        false,
        false,
        false
      )
      expect(
        post.mock.calls.find((call) => call[0].includes('/jobs'))?.[2]
      ).toBe('second')
    } finally {
      jest.useRealTimers()
    }
  })
})
