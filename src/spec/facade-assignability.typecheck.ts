import SASjs from '../SASjs'
import type Root from '../SASjs'
import SASjsSas9 from '../entries/sas9'
import SASjsViya from '../entries/viya'
import SASjsServer from '../entries/server'

// These assignments must not rely on casts: a type-only root import must work
// for dynamically selected platform facades without importing the root at runtime.
const sas9: Root = new SASjsSas9()
const viya: Root = new SASjsViya()
const server: Root = new SASjsServer()
const sas9Constructor: typeof SASjs = SASjsSas9
const viyaConstructor: typeof SASjs = SASjsViya
const serverConstructor: typeof SASjs = SASjsServer
export {
  sas9,
  viya,
  server,
  sas9Constructor,
  viyaConstructor,
  serverConstructor
}
