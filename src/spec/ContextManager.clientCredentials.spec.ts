import { ContextManager } from '../ContextManager'
import { RequestClient } from '../request/RequestClient'

describe('context discovery authentication', () => {
  it('lists executable contexts with an access token and no refresh token', async () => {
    const get = jest.fn().mockResolvedValue({ result: { items: [] } })
    const manager = new ContextManager('', { get } as unknown as RequestClient)
    await expect(
      manager.getExecutableContexts(jest.fn(), { access_token: 'opaque' })
    ).resolves.toEqual([])
    expect(get.mock.calls[0][1]).toBe('opaque')
  })
  it('obtains a client token for listing and forwards auth and persistence to executions', async () => {
    const post = jest.fn().mockResolvedValue({
      result: { access_token: 'fresh', expires_in: 3600 }
    })
    const get = jest
      .fn()
      .mockResolvedValue({ result: { items: [{ id: 'c', name: 'ctx' }] } })
    const client = { post, get } as unknown as RequestClient
    const manager = new ContextManager('', client)
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret: 'secret'
    }
    const execute = jest.fn().mockResolvedValue({ log: 'SYSUSERID=service' })
    const callback = jest.fn()
    await (manager.getExecutableContexts as any)(execute, auth, callback)
    expect(get.mock.calls[0][1]).toBe('fresh')
    expect(execute.mock.calls[0][3]).toBe(auth)
    expect(execute.mock.calls[0][11]).toBe(callback)
  })
})
