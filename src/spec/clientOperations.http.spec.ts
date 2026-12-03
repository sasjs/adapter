jest.unmock('axios')
import { createServer, Server } from 'http'
import { AddressInfo } from 'net'
import SASjs from '../SASjs'
import { ServerType } from '@sasjs/utils/types'

let server: Server
let base: string
let requests: { method: string; url: string; authorization?: string }[]
let forced = false

beforeEach(async () => {
  requests = []
  forced = false
  server = createServer((req, res) => {
    requests.push({
      method: req.method!,
      url: req.url!,
      authorization: req.headers.authorization
    })
    req.resume()
    res.setHeader('Content-Type', 'application/json')
    if (req.url!.startsWith('/folders/folders/@item')) {
      if (forced && req.url!.includes('app')) {
        res.statusCode = 404
        return res.end('{}')
      }
      if (forced)
        return res.end(
          JSON.stringify({
            id: '11111111-1111-1111-1111-111111111111',
            name: 'Public',
            type: 'folder'
          })
        )
      return res.end(JSON.stringify({ id: 'parent', memberCount: 0 }))
    }
    if (req.method === 'POST' && req.url!.startsWith('/folders/folders?')) {
      res.statusCode = 201
      if (forced)
        return res.end(
          JSON.stringify({
            id: '22222222-2222-2222-2222-222222222222',
            name: 'app',
            type: 'folder',
            parentFolderUri:
              '/folders/folders/11111111-1111-1111-1111-111111111111'
          })
        )
      return res.end(JSON.stringify({ id: 'child' }))
    }
    if (
      req.method === 'POST' &&
      req.url!.startsWith('/jobDefinitions/definitions?')
    ) {
      res.statusCode = 201
      return res.end('{}')
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve()))
  )
})

const makeSas = () =>
  new SASjs({
    serverUrl: base,
    serverType: ServerType.SasViya,
    appLoc: '/Public',
    contextName: 'first'
  }) as any

test('forced service pack uses the provider for recycle and creation requests', async () => {
  forced = true
  const sas = makeSas()
  let token = 0
  await sas.deployServicePack(
    { members: [{ type: 'service', name: 'one', code: 'run;' }] },
    '/Public/app',
    undefined,
    () => `t${++token}`,
    true
  )
  expect(requests.map((r) => r.url.split('?')[0])).toEqual([
    '/folders/folders/@item',
    '/folders/folders/@item',
    '/folders/folders',
    '/jobDefinitions/definitions'
  ])
  expect(requests.map((r) => r.authorization)).toEqual(
    requests.map((_, i) => `Bearer t${i + 1}`)
  )
})

test('folder and service pack use the provider on real requests', async () => {
  const sas = makeSas()
  let token = 0
  const provider = () => `t${++token}`
  sas.sasViyaApiClient = sas.sasViyaApiClient.withAccessTokenProvider(provider)
  await sas.createFolder('child', '/Public')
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
  expect(requests.map((r) => `${r.method} ${r.url.split('?')[0]}`)).toEqual([
    'GET /folders/folders/@item',
    'POST /folders/folders',
    'GET /folders/folders/@item',
    'POST /jobDefinitions/definitions',
    'GET /folders/folders/@item',
    'POST /jobDefinitions/definitions'
  ])
  expect(requests.map((r) => r.authorization)).toEqual(
    requests.map((_, i) => `Bearer t${i + 1}`)
  )
})
