// The browser implementation of the platform module.
//
// The browser ESM build copies this file over esm-browser/platform/index.mjs,
// so browser consumers never resolve the Node-only packages (form-data,
// tough-cookie, fs, https, http, zlib, util, @sasjs/utils/file).
// The forms below use the platform primitives (FormData, Blob) or throw from
// paths that only run in Node.

export const createFormData = () => new FormData()

export const createNodeFormData = () => {
  throw new Error(
    "The Node form-data implementation is only available in Node.js. Use the browser build in a browser, or import '@sasjs/adapter' in Node."
  )
}

export const isNodeFormData = () => false

export const getFormDataContentType = () => 'multipart/form-data'

export const createCookieJar = () => ({
  removeAllCookiesSync() {},
  removeAllCookies() {}
})

export const createHttpsAgent = () => {
  throw new Error('HTTPS agents are only available in Node.js.')
}

export const nodeHttpRequest = () => {
  throw new Error('Node HTTP transport is only available in Node.js.')
}

export const inspect = (value) =>
  typeof value === 'string' ? value : JSON.stringify(value, null, 2)

const unsupportedFileSystem = (operation) => () => {
  throw new Error(
    `${operation} is only available in Node.js. Use the browser build in a browser.`
  )
}

export const createReadStream = unsupportedFileSystem('createReadStream')

export const createWriteStream = unsupportedFileSystem('createWriteStream')

export const isFolder = unsupportedFileSystem('isFolder')

export const joinPath = (...parts) =>
  parts.filter((part) => part !== '').join('/')
