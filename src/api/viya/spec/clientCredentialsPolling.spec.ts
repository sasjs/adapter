import { doPoll, JobState, pollJobState } from '../pollJobState'
import { generateToken } from '../../../auth/spec/mockResponses'
import { ServerType } from '@sasjs/utils/types'
import { RequestClient } from '../../../request/RequestClient'

describe('client credentials polling', () => {
  it('renews between streamed log pages', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'))
    try {
      let n = 0
      const pages: string[] = []
      const client = {
        post: jest.fn(async () => ({
          result: { access_token: `t${++n}`, expires_in: 600 }
        })),
        get: jest.fn(async (url: string, token: string) => {
          if (url.includes('/state')) return { result: 'completed' }
          if (url === '/job') {
            jest.advanceTimersByTime(541000)
            return { result: { logStatistics: { lineCount: 10001 } } }
          }
          pages.push(token)
          jest.advanceTimersByTime(541000)
          return { result: { items: [{ line: 'log' }] } }
        }),
        getBaseUrl: () => ''
      } as any
      const stream = {
        path: 'log',
        write: (_content: string, callback: (error?: Error) => void) =>
          callback()
      } as any
      const job = {
        id: 'job',
        links: [
          { rel: 'state', href: '/state' },
          { rel: 'self', href: '/job' },
          { rel: 'log', href: '/log' }
        ]
      } as any
      await doPoll(
        client,
        job,
        JobState.Running,
        false,
        0,
        { maxPollCount: 1, pollInterval: 0 },
        { grantType: 'client_credentials', client: 'id', secret: 'secret' },
        true,
        stream
      )
      expect(pages).toEqual(['t2', 't3'])
    } finally {
      jest.useRealTimers()
    }
  })
  it('persists a refresh on the initial poll even when the job is already complete', async () => {
    const refresh = jest
      .spyOn(
        require('../../../auth/refreshTokensForViya'),
        'refreshTokensForViya'
      )
      .mockResolvedValue({ access_token: 'new', refresh_token: 'rotated' })
    try {
      const callback = jest.fn()
      const client = {
        get: jest.fn().mockResolvedValue({ result: 'completed' })
      } as unknown as RequestClient
      const auth = {
        access_token: generateToken(1),
        refresh_token: 'opaque-refresh',
        client: 'id',
        secret: 'secret'
      }
      const job = {
        id: 'job',
        links: [{ rel: 'state', href: '/state' }]
      } as any
      await pollJobState(
        client,
        job,
        false,
        auth,
        undefined,
        undefined,
        callback,
        ServerType.SasViya
      )
      expect(callback).toHaveBeenCalledWith({
        access_token: 'new',
        refresh_token: 'rotated'
      })
    } finally {
      refresh.mockRestore()
    }
  })
  it('uses the scoped client token while streaming logs', async () => {
    const post = jest.fn().mockResolvedValue({
      result: { access_token: 'scoped', expires_in: 3600 }
    })
    const get = jest
      .fn()
      .mockImplementation(async (url: string) =>
        url.includes('/state')
          ? { result: 'completed' }
          : { result: { logStatistics: { lineCount: 0 } } }
      )
    const client = {
      post,
      get,
      getBaseUrl: () => ''
    } as unknown as RequestClient
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret: 'secret'
    }
    const job = {
      id: 'job',
      links: [
        { rel: 'state', href: '/state' },
        { rel: 'self', href: '/job' },
        { rel: 'log', href: '/log' }
      ]
    } as any
    const saveLog = jest
      .spyOn(require('../saveLog'), 'saveLog')
      .mockResolvedValue(undefined)
    try {
      await doPoll(
        client,
        job,
        JobState.Running,
        false,
        0,
        { maxPollCount: 1, pollInterval: 0 },
        auth,
        true
      )
      expect(get.mock.calls.find((call) => call[0] === '/job')?.[1]).toBe(
        'scoped'
      )
      expect(saveLog.mock.calls[0][5]).toBe('scoped')
    } finally {
      saveLog.mockRestore()
    }
  })

  it('reacquires an opaque token when it expires during polling', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'))
    try {
      const post = jest
        .fn()
        .mockResolvedValueOnce({
          result: { access_token: 'first', expires_in: 600 }
        })
        .mockResolvedValueOnce({
          result: { access_token: 'second', expires_in: 600 }
        })
      const get = jest.fn().mockImplementation(async () => {
        if (get.mock.calls.length === 1) {
          jest.advanceTimersByTime(541000)
          return { result: 'running' }
        }
        return { result: 'completed' }
      })
      const client = {
        post,
        get,
        getBaseUrl: () => ''
      } as unknown as RequestClient
      const auth = {
        grantType: 'client_credentials' as const,
        client: 'id',
        secret: 'secret'
      }
      const job = {
        id: 'job',
        links: [
          { rel: 'state', href: '/state' },
          { rel: 'self', href: '/job' }
        ]
      } as any
      const polling = doPoll(
        client,
        job,
        JobState.Running,
        false,
        0,
        { maxPollCount: 2, pollInterval: 1 },
        auth
      )
      await jest.runAllTimersAsync()
      await polling
      expect(get.mock.calls.map((call) => call[1])).toEqual(['first', 'second'])
    } finally {
      jest.useRealTimers()
    }
  })

  it('renews before checking a compute session at the tenth poll', async () => {
    const post = jest.fn().mockResolvedValue({
      result: { access_token: 'fresh', expires_in: 3600 }
    })
    const get = jest.fn().mockResolvedValue({ result: 'completed' })
    const client = {
      post,
      get,
      getBaseUrl: () => ''
    } as unknown as RequestClient
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret: 'secret'
    }
    const getSessionState = jest
      .fn()
      .mockResolvedValue({ result: 'running', responseStatus: 200 })
    const job = {
      id: 'job',
      links: [
        { rel: 'state', href: '/state' },
        { rel: 'self', href: '/job' }
      ]
    } as any
    const session = {
      session: { id: 's', stateUrl: '/session', etag: 'e' },
      sessionManager: { getSessionState }
    } as any
    await doPoll(
      client,
      job,
      JobState.Running,
      false,
      10,
      { maxPollCount: 10, pollInterval: 0 },
      auth,
      false,
      undefined,
      session
    )
    expect(getSessionState).toHaveBeenCalledWith('/session', 'e', 'fresh')
    expect(get.mock.calls[0][1]).toBe('fresh')
  })
})
