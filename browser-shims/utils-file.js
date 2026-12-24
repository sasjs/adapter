// Browser stand-in for @sasjs/utils/file. The operations are Node-only; the
// callers are behind isNode() guards. Every entry throws if reached.
const unsupported = (operation) => () =>
  Promise.reject(new Error(`${operation} is only available in Node.js.`))

module.exports = {
  createReadStream: unsupported('createReadStream'),
  createWriteStream: unsupported('createWriteStream'),
  isFolder: unsupported('isFolder')
}
