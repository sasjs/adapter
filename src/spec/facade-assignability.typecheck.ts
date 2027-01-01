import SASjs from '../SASjs'
import type Root from '../SASjs'
import SASjsSas9 from '../entries/sas9'
import SASjsViya from '../entries/viya'
import SASjsServer from '../entries/server'
import type { HttpRequestConfig } from '../types'

const serializerFunction: HttpRequestConfig = {
  paramsSerializer: (params, options) => `${params.value}-${options.indexes}`
}
const serializerOptions: HttpRequestConfig = {
  paramsSerializer: {
    indexes: true,
    encode: (value, fallback) => fallback(value),
    serialize: (params, options) => `${params.value}-${options.indexes}`
  }
}

// These assignments must not rely on casts: a type-only root import must work
// for dynamically selected platform facades without importing the root at runtime.
const sas9: Root = new SASjsSas9()
const viya: Root = new SASjsViya()
const server: Root = new SASjsServer()
const sas9Constructor: typeof SASjs = SASjsSas9
const viyaConstructor: typeof SASjs = SASjsViya
const serverConstructor: typeof SASjs = SASjsServer
async function preserveReturnTypes(adapter: Root, viyaClient: SASjsViya) {
  const contexts = await adapter.getComputeContexts('token')
  const names: string[] = contexts.map((c) => c.name)
  const viyaContexts = await viyaClient.getComputeContexts('token')
  const viyaNames: string[] = viyaContexts.map((c) => c.name)
  const defaults: string[] = adapter.getDefaultComputeContexts()
  const content: string = await adapter.getFileContent('/Public', 'x')
  const authCode: string | null = await adapter.getAuthCode('client')
  return { names, viyaNames, defaults, content, authCode }
}
export {
  sas9,
  viya,
  server,
  sas9Constructor,
  viyaConstructor,
  serverConstructor,
  preserveReturnTypes
}
