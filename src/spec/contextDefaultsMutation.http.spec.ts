import { createServer, Server } from 'http'
import { AddressInfo } from 'net'
import SASjs from '../SASjs'
import { ServerType } from '@sasjs/utils/types'
import { ContextManager } from '../ContextManager'
import { SASViyaApiClient } from '../SASViyaApiClient'
import { RequestClient } from '../request/RequestClient'

let server: Server
let base: string
let requests: string[]

beforeEach(async () => {
  requests = []
  server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    req.resume()
    res.setHeader('Content-Type', 'application/json')
    if (req.method === 'GET') {
      const items = req.url!.includes('filter=')
        ? [{ id: 'context-123', name: 'extra' }]
        : []
      res.end(JSON.stringify({ items }))
    } else {
      res.end(JSON.stringify({ id: 'context-123', name: 'extra' }))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve()))
  )
})

test('a caller-added default before lazy initialization blocks deletion', async () => {
  const client = new SASjs({ serverUrl: base, serverType: ServerType.SasViya })
  const defaults = client.getDefaultComputeContexts()
  expect(Array.isArray(defaults)).toBe(true)
  defaults.push('extra')

  await expect(client.deleteComputeContext('extra')).rejects.toThrow(
    'Deleting default SAS compute contexts is not allowed.'
  )
  expect(requests).toEqual([])
})

test.each([
  ['before', 'create'],
  ['before', 'delete'],
  ['before', 'edit'],
  ['after', 'create'],
  ['after', 'delete'],
  ['after', 'edit']
])('mutation %s initialization guards %s', async (when, operation) => {
  const client = new SASViyaApiClient(base, '', '', new RequestClient(base))
  const defaults = client.getDefaultComputeContexts()
  if (when === 'after') await client.getComputeContexts()
  requests = []
  defaults.push('extra')

  expect(client.getDefaultComputeContexts()).toBe(defaults)
  if (operation === 'create')
    await expect(
      client.createComputeContext('extra', '', '', [])
    ).rejects.toThrow("Compute context 'extra' already exists.")
  if (operation === 'delete')
    await expect(client.deleteComputeContext('extra')).rejects.toThrow(
      'Deleting default SAS compute contexts is not allowed.'
    )
  if (operation === 'edit')
    await expect(client.editComputeContext('extra', {})).rejects.toThrow(
      'Editing default SAS compute contexts is not allowed.'
    )
  expect(requests).toEqual([])
})

test('clients keep independent mutable lists, including after manager initialization', async () => {
  const one = new SASViyaApiClient(base, '', '', new RequestClient(base))
  const two = new SASViyaApiClient(base, '', '', new RequestClient(base))
  const first = one.getDefaultComputeContexts()
  const second = two.getDefaultComputeContexts()
  expect(first).not.toBe(second)
  expect(first).toEqual(second)
  await Promise.all([one.getComputeContexts(), two.getComputeContexts()])
  requests = []
  first.push('extra')
  expect(second).not.toContain('extra')
  await expect(one.deleteComputeContext('extra')).rejects.toThrow(
    'Deleting default SAS compute contexts is not allowed.'
  )
  await two.deleteComputeContext('extra')
  expect(requests.map((request) => request.split(' ')[0])).toEqual([
    'GET',
    'DELETE'
  ])
  requests = []
  first.splice(first.indexOf('extra'), 1)
  await one.deleteComputeContext('extra')
  expect(requests.map((request) => request.split(' ')[0])).toEqual([
    'GET',
    'DELETE'
  ])
})

test('removing an added default permits creation through the real transport', async () => {
  const client = new SASViyaApiClient(base, '', '', new RequestClient(base))
  const defaults = client.getDefaultComputeContexts()
  defaults.push('extra')
  await expect(
    client.createComputeContext('extra', '', '', [])
  ).rejects.toThrow("Compute context 'extra' already exists.")
  expect(requests).toEqual([])
  defaults.splice(defaults.indexOf('extra'), 1)
  await expect(
    client.createComputeContext('extra', '', '', [])
  ).resolves.toMatchObject({ name: 'extra' })
  expect(requests).toEqual([
    'GET /compute/contexts?limit=10000',
    'POST /compute/contexts'
  ])
})

test('concurrent lazy initialization uses one manager and the same live list', async () => {
  const client = new SASViyaApiClient(base, '', '', new RequestClient(base))
  const defaults = client.getDefaultComputeContexts()
  const pending = [
    (client as any).getContextManager(),
    (client as any).getContextManager()
  ]
  defaults.push('extra')
  const [first, second] = await Promise.all(pending)
  expect(first).toBe(second)
  expect(first.getDefaultComputeContexts).toBe(defaults)
  await expect(client.deleteComputeContext('extra')).rejects.toThrow(
    'Deleting default SAS compute contexts is not allowed.'
  )
  expect(requests).toEqual([])
})

test('direct ContextManager instances retain independent live default lists', async () => {
  const first = new ContextManager(base, new RequestClient(base))
  const second = new ContextManager(base, new RequestClient(base))
  expect(first.getDefaultComputeContexts).not.toBe(
    second.getDefaultComputeContexts
  )
  expect(first.getDefaultComputeContexts).toEqual(
    second.getDefaultComputeContexts
  )
  first.getDefaultComputeContexts.push('extra')
  expect(second.getDefaultComputeContexts).not.toContain('extra')
  await expect(first.deleteComputeContext('extra')).rejects.toThrow(
    'Deleting default SAS compute contexts is not allowed.'
  )
  await second.deleteComputeContext('extra')
  expect(requests.map((request) => request.split(' ')[0])).toEqual([
    'GET',
    'DELETE'
  ])
})
