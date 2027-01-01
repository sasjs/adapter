import { ServerType } from '@sasjs/utils/types'
import SASjs from '../SASjs'
import { RequestClient } from '../request/RequestClient'

const calls: string[] = []
class RootSubclass extends SASjs {
  protected createRequestClient(): RequestClient {
    calls.push('create')
    return super.createRequestClient()
  }
  protected setupPlatformClients(client: RequestClient, apiBasePath: string) {
    calls.push('setup')
    super.setupPlatformClients(client, apiBasePath)
  }
  public clients() {
    return [this.sasViyaApiClient, this.sas9ApiClient, this.sasJSApiClient]
  }
}

describe('root subclass initialization', () => {
  it('keeps virtual hooks synchronous and cached clients across platform changes', async () => {
    calls.length = 0
    const adapter = new RootSubclass({ serverType: ServerType.Sas9 })
    expect(calls).toEqual(['create', 'setup'])
    const [viya0, sas90, server0] = adapter.clients()
    expect(viya0).toBeNull()
    expect(sas90).not.toBeNull()
    expect(server0).toBeNull()
    await adapter.setSASjsConfig({ serverType: ServerType.SasViya })
    const [viya1, sas91, server1] = adapter.clients()
    expect(viya1).not.toBeNull()
    expect(sas91).toBe(sas90)
    expect(server1).toBeNull()
    await adapter.setSASjsConfig({ serverType: ServerType.Sasjs })
    const [viya2, sas92, server2] = adapter.clients()
    expect(viya2).toBe(viya1)
    expect(sas92).toBe(sas90)
    expect(server2).not.toBeNull()
    expect(calls).toEqual(['create', 'setup', 'setup', 'setup'])
  })
})
