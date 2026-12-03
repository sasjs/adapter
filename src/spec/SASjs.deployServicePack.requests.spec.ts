import { Logger, LogLevel } from '@sasjs/utils/logger'
import { ServerType } from '@sasjs/utils/types'
import SASjs from '../SASjs'
import { SASViyaApiClient } from '../SASViyaApiClient'
import { RequestClient } from '../request/RequestClient'

// The deploy is request-bound: one lookup for the folder plus one write per
// member. This pins the lookup count against a real SASViyaApiClient, so a
// change that starts resolving folders by path again cannot pass.
describe('SASjs.deployServicePack request count', () => {
  const appLoc = '/Public/app'
  let sasjs: SASjs
  let requestClient: RequestClient
  let gets: string[]
  let counter: number

  const tree = () => ({
    members: [
      {
        name: 'services',
        type: 'folder',
        members: [
          {
            name: 'web',
            type: 'folder',
            members: [
              { name: 'main.js', type: 'file', code: 'a' },
              { name: 'index.html', type: 'file', code: 'b' }
            ]
          },
          { name: 'app.html', type: 'file', code: 'c' },
          { name: 'getdata', type: 'service', code: 'data _null_;run;' }
        ]
      },
      {
        name: 'jobs',
        type: 'folder',
        members: [
          { name: 'nightly', type: 'service', code: 'data _null_;run;' }
        ]
      }
    ]
  })

  beforeEach(async () => {
    ;(process as any).logger = new Logger(LogLevel.Off)
    gets = []
    counter = 0

    sasjs = new SASjs({
      serverUrl: 'https://test.com',
      serverType: ServerType.SasViya,
      contextName: 'test context'
    })

    requestClient = new (<jest.Mock<RequestClient>>RequestClient)()
    ;(sasjs as any).requestClient = requestClient
    ;(sasjs as any).sasViyaApiClient = new SASViyaApiClient(
      'https://test.com',
      appLoc,
      'test context',
      requestClient
    )

    jest.spyOn(requestClient, 'get').mockImplementation((url: string) => {
      gets.push(url)

      // the type catalogue, fetched once by the first file upload
      if (url.includes('/types/types'))
        return Promise.resolve({ result: { items: [] } } as any)

      return Promise.resolve({
        result: { id: `folder${++counter}`, memberCount: 0 }
      } as any)
    })

    jest.spyOn(requestClient, 'post').mockImplementation((url: string) => {
      if (
        new URL(url, 'https://test.com').pathname.startsWith('/folders/folders')
      )
        return Promise.resolve({
          result: { id: `created${++counter}`, links: [] },
          status: 201
        } as any)

      return Promise.resolve({
        result: { id: 'written', links: [] },
        status: 201
      } as any)
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('looks up a folder once per top-level folder, not once per member', async () => {
    await sasjs.deployServicePack(tree(), undefined, undefined, 'token', false)

    const lookups = gets.filter((url) => url.includes('@item'))

    // services and jobs are written into appLoc, which neither of them inherits a
    // URI for - every member below them is handed its parent's URI instead
    expect(lookups).toHaveLength(2)
    expect(lookups.every((url) => url.endsWith(`@item?path=${appLoc}`))).toBe(
      true
    )
  })

  it('uses a token provider for each underlying HTTP operation', async () => {
    let serial = 0
    const provider = jest.fn(async () => `token-${++serial}`)
    const observed: string[] = []
    jest
      .spyOn(requestClient, 'get')
      .mockImplementation(async (url: string, token?: string) => {
        observed.push(token || '')
        return {
          result: url.includes('/types/types')
            ? { items: [] }
            : { id: 'parent', memberCount: 0 }
        } as any
      })
    jest
      .spyOn(requestClient, 'post')
      .mockImplementation(async (url: string, _body: any, token?: string) => {
        observed.push(token || '')
        return {
          result: {
            id: new URL(url, 'https://test.com').pathname.startsWith(
              '/folders/folders'
            )
              ? 'folder'
              : 'file',
            links: []
          },
          status: 201
        } as any
      })
    await sasjs.deployServicePack(tree(), undefined, undefined, provider, false)
    expect(observed.length).toBeGreaterThan(3)
    expect(observed).toEqual(observed.map((_, index) => `token-${index + 1}`))
  })

  it('propagates provider failures without attempting a write', async () => {
    const provider = jest
      .fn()
      .mockRejectedValue(new Error('token service unavailable'))
    const post = jest.spyOn(requestClient, 'post')
    await expect(
      sasjs.deployServicePack(tree(), undefined, undefined, provider)
    ).rejects.toThrow('Access token provider failed')
    expect(post).not.toHaveBeenCalled()
  })

  it('does not disclose a bearer embedded in a provider failure', async () => {
    const provider = jest
      .fn()
      .mockRejectedValue(new Error('failed with private-bearer'))
    const error = await sasjs
      .deployServicePack(tree(), undefined, undefined, provider)
      .catch((e) => e)
    expect(error.message).not.toContain('private-bearer')
  })

  it('sends every override deployment request to the override origin', async () => {
    const get = jest.spyOn(RequestClient.prototype, 'get')
    const post = jest.spyOn(RequestClient.prototype, 'post')
    get.mockImplementation(
      async (url: string) =>
        ({
          result: url.includes('/types/types')
            ? { items: [] }
            : { id: 'parent', memberCount: 0 }
        }) as any
    )
    post.mockImplementation(
      async () => ({ status: 201, result: { id: 'created', links: [] } }) as any
    )
    await sasjs.deployServicePack(
      tree(),
      appLoc,
      'https://other.example',
      () => 'token'
    )
    for (const call of [...get.mock.calls, ...post.mock.calls]) {
      expect(new URL(call[0], 'https://test.com').origin).toBe(
        'https://other.example'
      )
    }
  })

  it.each([undefined, null, '', '  ', 123])(
    'rejects an invalid provider token %p before any request',
    async (token) => {
      const get = jest.spyOn(requestClient, 'get')
      await expect(
        sasjs.deployServicePack(
          tree(),
          undefined,
          undefined,
          (() => token) as any
        )
      ).rejects.toThrow(/token/i)
      expect(get).not.toHaveBeenCalled()
    }
  )

  it.each(['get', 'post', 'put', 'patch', 'delete'])(
    'refuses cross-origin %s URLs before invoking the token provider',
    async (method) => {
      const provider = jest.fn(() => 'token')
      const wrapped = (sasjs as any).sasViyaApiClient.withAccessTokenProvider(
        provider
      )
      await expect(
        wrapped.requestClient[method]('https://evil.example/path', {})
      ).rejects.toThrow(/origin/i)
      expect(provider).not.toHaveBeenCalled()
    }
  )
})
