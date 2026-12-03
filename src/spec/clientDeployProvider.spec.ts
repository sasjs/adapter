import SASjs from '../SASjs'
import { ServerType } from '@sasjs/utils/types'

test('service pack resolves the token provider for each member', async () => {
  const sas = new SASjs({
    serverUrl: 'http://127.0.0.1',
    serverType: ServerType.SasViya,
    appLoc: '/Public'
  }) as any
  const used: string[] = []
  const provider = jest.fn(async () => `token${used.length + 1}`)
  sas.sasViyaApiClient.withAccessTokenProvider = jest.fn((getToken) => ({
    createJobDefinition: async () => {
      used.push(await getToken())
      return { status: 201 }
    }
  }))
  await sas.deployServicePack(
    {
      members: [
        { type: 'service', name: 'one', code: 'run;' },
        { type: 'service', name: 'two', code: 'run;' }
      ]
    },
    undefined,
    undefined,
    provider
  )
  expect(used).toEqual(['token1', 'token2'])
})
