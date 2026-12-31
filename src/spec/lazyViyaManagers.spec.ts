import { SASViyaApiClient } from '../SASViyaApiClient'
import { RequestClient } from '../request/RequestClient'

describe('lazy Viya manager initialization', () => {
  it('shares one session manager across concurrent first calls', async () => {
    const client = new SASViyaApiClient(
      'http://127.0.0.1',
      '/Public/app',
      'context',
      new RequestClient('http://127.0.0.1')
    )
    const [first, second] = await Promise.all([
      (client as any).getSessionManager(),
      (client as any).getSessionManager()
    ])
    expect(first).toBe(second)
  })

  it('retains the originally configured manager URL if reconfigured before lazy loading', async () => {
    const original = 'http://127.0.0.1:10001'
    const updated = 'http://127.0.0.1:10002'
    const client = new SASViyaApiClient(
      original,
      '/Public/app',
      'context',
      new RequestClient(original)
    )
    client.setConfig(updated, '/Public/other')
    const contextManager = await (client as any).getContextManager()
    const sessionManager = await (client as any).getSessionManager()
    expect(contextManager.serverUrl).toBe(original)
    expect(sessionManager.serverUrl).toBe(original)
  })

  it('does not share mutable default context lists between clients', () => {
    const one = new SASViyaApiClient(
      'http://127.0.0.1',
      '',
      '',
      new RequestClient('http://127.0.0.1')
    )
    const two = new SASViyaApiClient(
      'http://127.0.0.1',
      '',
      '',
      new RequestClient('http://127.0.0.1')
    )
    const defaults = one.getDefaultComputeContexts()
    const secondDefaults = two.getDefaultComputeContexts()
    defaults.push('custom context')
    expect(secondDefaults).not.toContain('custom context')
  })
})
