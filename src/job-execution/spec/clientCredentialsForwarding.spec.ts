import { WebJobExecutor } from '../WebJobExecutor'
import { ServerType } from '@sasjs/utils/types'
import { RequestClient } from '../../request/RequestClient'
import { ComputeJobExecutor } from '../ComputeJobExecutor'
import { JesJobExecutor } from '../JesJobExecutor'
import { LoginRequiredError } from '../../types/errors'
import { SASViyaApiClient } from '../../SASViyaApiClient'

const auth = {
  grantType: 'client_credentials' as const,
  client: 'id',
  secret: 'secret'
}
const config = { contextName: 'ctx', debug: false }

describe('request execution auth forwarding', () => {
  it('rejects unsupported web grants before discovery or execution', async () => {
    const post = jest.fn()
    const getJobsInFolder = jest.fn()
    const executor = new WebJobExecutor(
      '',
      ServerType.SasViya,
      '/jobs',
      { post } as any,
      { getJobsInFolder } as any
    )
    await expect(
      executor.execute(
        'job',
        null,
        { serverType: ServerType.SasViya, serverUrl: '' },
        undefined,
        { grantType: 'invalid', access_token: 'opaque' } as any
      )
    ).rejects.toThrow(/grant/i)
    expect(post).not.toHaveBeenCalled()
    expect(getJobsInFolder).not.toHaveBeenCalled()
  })
  it('renews between web folder discovery requests', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01'))
    try {
      let minted = 0
      const observed: string[] = []
      const client = {
        post: jest.fn(async (url: string, _body: any, token: string) =>
          url.includes('/oauth/token')
            ? { result: { access_token: `token-${++minted}`, expires_in: 10 } }
            : (observed.push(token), { result: {} })
        ),
        get: jest.fn(async (url: string, token: string) => {
          observed.push(token)
          jest.advanceTimersByTime(10000)
          return url.includes('@item')
            ? { result: { id: 'folder', memberCount: 0 } }
            : { result: { items: [] } }
        }),
        appendRequest: jest.fn()
      } as any
      const api = new SASViyaApiClient(
        'https://example.test',
        '/Public',
        'ctx',
        client
      )
      const executor = new WebJobExecutor(
        'https://example.test',
        ServerType.SasViya,
        '/jobs',
        client,
        api
      )
      await executor.execute(
        'folder/job',
        null,
        {
          serverType: ServerType.SasViya,
          serverUrl: 'https://example.test',
          debug: false
        },
        undefined,
        { ...auth }
      )
      expect(observed).toEqual(['token-1', 'token-2', 'token-3'])
    } finally {
      jest.useRealTimers()
    }
  })
  it('renews between web discovery and web execution', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01'))
    try {
      let minted = 0
      const post = jest.fn(async (url: string, _body?: any, _token?: string) =>
        url.includes('/oauth/token')
          ? { result: { access_token: `token-${++minted}`, expires_in: 10 } }
          : { result: { ok: true } }
      )
      const getJobsInFolder = jest.fn(
        async (_path?: string, _token?: string) => {
          jest.advanceTimersByTime(10000)
          return []
        }
      )
      const executor = new WebJobExecutor(
        '',
        ServerType.SasViya,
        '/jobs',
        { post, appendRequest: jest.fn() } as any,
        { getJobsInFolder } as any
      )
      await executor.execute(
        'job',
        null,
        { serverType: ServerType.SasViya, serverUrl: '', debug: false },
        undefined,
        { ...auth }
      )
      expect(getJobsInFolder.mock.calls[0][1]).toBe('token-1')
      expect(
        post.mock.calls.filter(([url]) => !url.includes('/oauth/token'))[0][2]
      ).toBe('token-2')
    } finally {
      jest.useRealTimers()
    }
  })
  it('uses an access-token-only web configuration without requiring a refresh token', async () => {
    const post = jest.fn().mockResolvedValue({ result: { ok: true } })
    const getJobsInFolder = jest.fn().mockResolvedValue([])
    const executor = new WebJobExecutor(
      '',
      ServerType.SasViya,
      '/jobs',
      { post, appendRequest: jest.fn() } as any,
      { getJobsInFolder } as any
    )
    await executor.execute(
      'job',
      null,
      { serverType: ServerType.SasViya, serverUrl: '', debug: false },
      undefined,
      { access_token: 'opaque' }
    )
    expect(getJobsInFolder).toHaveBeenCalledWith('', 'opaque')
    expect(post.mock.calls[0][2]).toBe('opaque')
  })
  it('obtains client token before web job discovery and execution', async () => {
    const post = jest
      .fn()
      .mockResolvedValueOnce({
        result: { access_token: 'fresh', expires_in: 3600 }
      })
      .mockResolvedValueOnce({ result: { ok: true } })
    const client = {
      post,
      appendRequest: jest.fn()
    } as unknown as RequestClient
    const getJobsInFolder = jest.fn().mockResolvedValue([])
    const executor = new WebJobExecutor(
      '',
      ServerType.SasViya,
      '/jobs',
      client,
      { getJobsInFolder } as any
    )
    const webAuth = { ...auth }
    await executor.execute(
      'job',
      null,
      { serverType: ServerType.SasViya, serverUrl: '', debug: false },
      undefined,
      webAuth
    )
    expect(getJobsInFolder).toHaveBeenCalledWith(
      '',
      'fresh',
      expect.any(Function)
    )
    expect(post.mock.calls[1][2]).toBe('fresh')
  })

  it('retains auth and persistence callback on compute login retry', async () => {
    const callback = jest.fn()
    const executeComputeJob = jest
      .fn()
      .mockRejectedValueOnce(new LoginRequiredError())
      .mockResolvedValue({ result: {} })
    const executor = new ComputeJobExecutor('', {
      executeComputeJob,
      appendRequest: jest.fn()
    } as any)
    const result = executor.execute(
      'job',
      null,
      { ...config, onTokensRefreshed: callback },
      jest.fn(),
      auth
    )
    await new Promise((r) => setTimeout(r, 0))
    await executor.resendWaitingRequests()
    await result
    expect(executeComputeJob.mock.calls[1][4]).toBe(auth)
    expect(executeComputeJob.mock.calls[1][10]).toBe(callback)
  })

  it('forwards the persistence callback to JES execution', async () => {
    const callback = jest.fn()
    const executeJob = jest.fn().mockResolvedValue({ result: {} })
    const executor = new JesJobExecutor('', {
      executeJob,
      appendRequest: jest.fn()
    } as any)
    await executor.execute(
      'job',
      null,
      { ...config, onTokensRefreshed: callback },
      undefined,
      auth
    )
    expect(executeJob.mock.calls[0][4]).toBe(auth)
    expect(executeJob.mock.calls[0][5]).toBe(callback)
  })
})
