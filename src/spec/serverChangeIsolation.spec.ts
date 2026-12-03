import SASjs from '../SASjs'
import { ServerType } from '@sasjs/utils/types'
import { RequestClient } from '../request/RequestClient'

const isOldServer = (url: string) => {
  try {
    return new URL(url).origin === 'https://old.example'
  } catch {
    return false
  }
}

describe('Viya server reconfiguration', () => {
  it.each([
    ['https://old.example/compute/contexts', true],
    ['https://OLD.example:443/compute/contexts', true],
    ['https://old.example.attacker.test/compute/contexts', false],
    ['https://old.example@attacker.test/compute/contexts', false],
    ['https://old.example:444/compute/contexts', false],
    ['/compute/contexts', false]
  ])('identifies the previous origin for %s', (url, expected) => {
    expect(isOldServer(url)).toBe(expected)
  })
  it.each([false, true])(
    'disposes old warm sessions on server replacement (in flight: %s)',
    async (delayed) => {
      const sasjs = new SASjs({
        serverType: ServerType.SasViya,
        serverUrl: 'https://old.example',
        contextName: 'ctx',
        debug: false
      })
      const client = (sasjs as any).requestClient as RequestClient
      let release!: () => void
      let warmStarted!: () => void
      const started = new Promise<void>((resolve) => {
        warmStarted = resolve
      })
      let count = 0
      const get = jest.spyOn(client, 'get').mockResolvedValue({
        result: { items: [{ name: 'ctx', id: 'c' }] }
      } as any)
      const post = jest.spyOn(client, 'post').mockImplementation(async () => {
        const id = ++count
        if (id === 2) {
          warmStarted()
          if (delayed)
            await new Promise<void>((resolve) => {
              release = resolve
            })
        }
        return {
          result: {
            id: `s${id}`,
            state: 'idle',
            links: [{ rel: 'state', href: '/state' }],
            creationTimeStamp: new Date().toISOString(),
            attributes: { sessionInactiveTimeout: 900 }
          },
          etag: ''
        } as any
      })
      const del = jest.spyOn(client, 'delete').mockResolvedValue({} as any)
      try {
        const manager = (sasjs as any).sasViyaApiClient['sessionManager']
        await manager.getSession('old-token')
        await started
        if (!delayed) await new Promise((resolve) => setTimeout(resolve, 0))
        await sasjs.setSASjsConfig({ serverUrl: 'https://new.example' })
        if (delayed) release()
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(del).toHaveBeenCalledWith('/compute/sessions/s2', 'old-token')
        expect(del).not.toHaveBeenCalledWith(
          '/compute/sessions/s1',
          'old-token'
        )
        expect((client as any).baseUrl).toBe('https://old.example')
      } finally {
        get.mockRestore()
        post.mockRestore()
        del.mockRestore()
      }
    }
  )
  it('does not retarget an in-flight request client when changing servers', async () => {
    const sasjs = new SASjs({
      serverType: ServerType.SasViya,
      serverUrl: 'https://old.example',
      contextName: 'ctx'
    })
    const oldClient = (sasjs as any).requestClient as RequestClient
    await sasjs.setSASjsConfig({ serverUrl: 'https://new.example' })
    expect((sasjs as any).requestClient).not.toBe(oldClient)
  })
  it('creates sessions against the new server and configured context', async () => {
    const sasjs = new SASjs({
      serverType: ServerType.SasViya,
      serverUrl: 'https://old.example',
      contextName: 'old-context'
    })
    await sasjs.setSASjsConfig({
      serverUrl: 'https://new.example',
      contextName: 'new-context'
    })
    const get = jest
      .spyOn(RequestClient.prototype, 'get')
      .mockResolvedValue({ result: { items: [] } } as any)
    try {
      await sasjs
        .executeScript({
          linesOfCode: ['code'],
          fileName: 'job',
          authConfig: { access_token: 'new-bearer', refresh_token: 'opaque' }
        })
        .catch(() => {})
      expect(get).toHaveBeenCalledWith(
        'https://new.example/compute/contexts?limit=10000',
        'new-bearer'
      )
      expect(
        get.mock.calls.some(
          ([url, token]) => isOldServer(url) && token === 'new-bearer'
        )
      ).toBe(false)
    } finally {
      get.mockRestore()
    }
  })
  it('never sends the new server bearer to the previous server context endpoint', async () => {
    const sasjs = new SASjs({
      serverType: ServerType.SasViya,
      serverUrl: 'https://old.example',
      contextName: 'ctx'
    })
    await sasjs.setSASjsConfig({ serverUrl: 'https://new.example' })
    const get = jest
      .spyOn(RequestClient.prototype, 'get')
      .mockResolvedValue({ result: { items: [] } } as any)
    try {
      await sasjs.getComputeContexts('new-bearer')
      expect(get).toHaveBeenCalledWith(
        'https://new.example/compute/contexts?limit=10000',
        'new-bearer'
      )
      expect(
        get.mock.calls.some(
          ([url, token]) => isOldServer(url) && token === 'new-bearer'
        )
      ).toBe(false)
    } finally {
      get.mockRestore()
    }
  })
})
