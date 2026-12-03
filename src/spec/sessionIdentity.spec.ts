import { SessionManager } from '../SessionManager'
import { RequestClient } from '../request/RequestClient'
import { SASViyaApiClient } from '../SASViyaApiClient'

describe('compute context replacement', () => {
  it('executes concurrent scripts in their explicit contexts', async () => {
    const client = {
      get: jest.fn(async () => ({
        result: {
          items: [
            { name: 'old', id: 'old-id' },
            { name: 'new', id: 'new-id' }
          ]
        }
      })),
      post: jest.fn(async (url: string) =>
        url.includes('/contexts/')
          ? {
              result: {
                id: url.includes('new-id') ? 'new-session' : 'old-session',
                state: 'idle',
                links: [{ rel: 'state', href: '/state' }]
              },
              etag: ''
            }
          : { result: { id: 'job', links: [] }, etag: '' }
      ),
      delete: jest.fn(async () => ({}))
    } as any
    const api = new SASViyaApiClient(
      'https://example.com',
      '/Public',
      'old',
      client
    )
    await Promise.all([
      api.executeScript(
        'job',
        [''],
        'old',
        undefined,
        null,
        false,
        false,
        false
      ),
      api.executeScript(
        'job',
        [''],
        'new',
        undefined,
        null,
        false,
        false,
        false
      )
    ])
    const sessions = client.post.mock.calls
      .map((args: any[]) => args[0])
      .filter((url: string) => url.includes('/contexts/'))
    expect(sessions).toContain(
      'https://example.com/compute/contexts/new-id/sessions'
    )
    expect(sessions).toContain(
      'https://example.com/compute/contexts/old-id/sessions'
    )
  })
  it.each([false, true])(
    'disposes a warm session when context changes (in flight: %s)',
    async (delayed) => {
      let release!: () => void
      let warmStarted!: () => void
      const started = new Promise<void>((resolve) => {
        warmStarted = resolve
      })
      let count = 0
      const client = {
        get: jest.fn(async () => ({
          result: { items: [{ name: 'old', id: 'c' }] }
        })),
        post: jest.fn(async () => {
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
          }
        }),
        delete: jest.fn(async () => ({}))
      } as any
      const api = new SASViyaApiClient(
        'https://example.com',
        '/Public',
        'old',
        client
      )
      const manager = (api as any).sessionManager as SessionManager
      await manager.getSession('old-token')
      await started
      if (!delayed) await new Promise((resolve) => setTimeout(resolve, 0))
      api.setConfig('https://example.com', '/Public', 'new')
      if (delayed) release()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(client.delete).toHaveBeenCalledWith(
        '/compute/sessions/s2',
        'old-token'
      )
      expect(client.delete).not.toHaveBeenCalledWith(
        '/compute/sessions/s1',
        'old-token'
      )
    }
  )
})

describe('compute sessions are scoped to the caller', () => {
  it('cleans a warm session that finishes after the identity changes away and back', async () => {
    let release!: (value: any) => void
    let count = 0
    const client = {
      get: jest.fn(async () => ({
        result: { items: [{ name: 'ctx', id: 'c' }] }
      })),
      post: jest.fn((_url: string, _body: unknown, token: string) => {
        const session = {
          result: {
            id: `${token}-${++count}`,
            state: 'idle',
            links: [{ rel: 'state', href: '/state' }],
            creationTimeStamp: new Date().toISOString(),
            attributes: { sessionInactiveTimeout: 900 }
          },
          etag: ''
        }
        return count === 2
          ? new Promise((resolve) => {
              release = () => resolve(session)
            })
          : Promise.resolve(session)
      }),
      delete: jest.fn(async () => ({}))
    } as unknown as RequestClient
    const manager = new SessionManager('https://example.com', 'ctx', client)
    await manager.getSession('alice')
    while (!release) await new Promise((resolve) => setTimeout(resolve, 1))
    await manager.getSession('bob')
    await manager.getSession('alice')
    release(undefined)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(client.delete).toHaveBeenCalledWith(
      '/compute/sessions/alice-2',
      'alice'
    )
  })
  it('cleans up a session if its token provider fails during startup', async () => {
    const client = {
      get: jest.fn(async () => ({
        result: { items: [{ name: 'ctx', id: 'c' }] }
      })),
      post: jest.fn(async () => ({
        result: {
          id: 's',
          state: 'pending',
          links: [{ rel: 'state', href: '/state' }]
        },
        etag: ''
      })),
      delete: jest.fn(async () => ({}))
    } as unknown as RequestClient
    const manager = new SessionManager('https://example.com', 'ctx', client)
    const provider = jest
      .fn()
      .mockResolvedValueOnce('alice')
      .mockResolvedValueOnce('alice')
      .mockRejectedValue(new Error('expired'))
    await expect(manager.getSession('alice', provider)).rejects.toThrow(
      'expired'
    )
    expect(client.delete).toHaveBeenCalledWith('/compute/sessions/s', 'alice')
  })
  it('reuses a prewarmed session for the same explicit token', async () => {
    let id = 0
    const client = {
      get: jest.fn(async () => ({
        result: { items: [{ name: 'ctx', id: 'context' }] }
      })),
      post: jest.fn(async () => ({
        result: {
          id: `${++id}`,
          state: 'idle',
          links: [{ rel: 'state', href: '/state' }],
          creationTimeStamp: new Date().toISOString(),
          attributes: { sessionInactiveTimeout: 900 }
        },
        etag: ''
      })),
      delete: jest.fn(async () => ({}))
    } as unknown as RequestClient
    const manager = new SessionManager('https://example.com', 'ctx', client)
    const first = await manager.getSession('alice')
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect((manager as any).sessions.length).toBe(1)
    const warm = (manager as any).sessions[0].id
    const second = await manager.getSession('alice')
    expect(second.id).toBe(warm)
    expect(second.id).not.toBe(first.id)
  })
  it('does not reuse a cookie-authenticated session after the identity changes', async () => {
    let identity = 'alice'
    let id = 0
    const client = {
      get: jest.fn(async () => ({
        result: { items: [{ name: 'ctx', id: 'context' }] }
      })),
      post: jest.fn(async () => ({
        result: {
          id: `${identity}-${++id}`,
          state: 'idle',
          links: [{ rel: 'state', href: '/state' }],
          creationTimeStamp: new Date().toISOString(),
          attributes: { sessionInactiveTimeout: 900 }
        },
        etag: ''
      }))
    } as unknown as RequestClient
    const manager = new SessionManager('https://example.com', 'ctx', client)
    expect((await manager.getSession()).id).toMatch(/^alice-/)
    identity = 'bob'
    expect((await manager.getSession()).id).toMatch(/^bob-/)
  })
  it('never gives an explicit token a session created for a different token', async () => {
    let id = 0
    const client = {
      get: jest.fn(async () => ({
        result: { items: [{ name: 'ctx', id: 'context' }] }
      })),
      post: jest.fn(async (_url: string, _body: unknown, token: string) => ({
        result: {
          id: `${token}-${++id}`,
          state: 'idle',
          links: [{ rel: 'state', href: '/state' }],
          creationTimeStamp: new Date().toISOString(),
          attributes: { sessionInactiveTimeout: 900 }
        },
        etag: ''
      }))
    } as unknown as RequestClient
    const manager = new SessionManager('https://example.com', 'ctx', client)
    const a = await manager.getSession('alice')
    const b = await manager.getSession('bob')
    expect(a.id).toMatch(/^alice-/)
    expect(b.id).toMatch(/^bob-/)
  })
  it('deletes an unused warm session when the bearer changes', async () => {
    let id = 0
    const deleted: string[][] = []
    const client = {
      get: jest.fn(async () => ({
        result: { items: [{ name: 'ctx', id: 'c' }] }
      })),
      post: jest.fn(async (_url: string, _body: unknown, token: string) => ({
        result: {
          id: `${token}-${++id}`,
          state: 'idle',
          links: [{ rel: 'state', href: '/state' }],
          creationTimeStamp: new Date().toISOString(),
          attributes: { sessionInactiveTimeout: 900 }
        },
        etag: ''
      })),
      delete: jest.fn(async (url: string, token: string) => {
        deleted.push([url, token])
        return {}
      })
    } as unknown as RequestClient
    const manager = new SessionManager('https://example.com', 'ctx', client)
    await manager.getSession('alice')
    await new Promise((resolve) => setTimeout(resolve, 150))
    const warm = (manager as any).sessions[0].id
    await manager.getSession('bob')
    expect(deleted).toContainEqual([`/compute/sessions/${warm}`, 'alice'])
  })
})
