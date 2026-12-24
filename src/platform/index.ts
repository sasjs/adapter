import type { AxiosInstance } from 'axios'
import * as https from 'https'
import * as util from 'util'
import * as path from 'path'
import NodeFormData from 'form-data'
import { wrapper as cookieJarWrapper } from 'axios-cookiejar-support'
import * as tough from 'tough-cookie'
import {
  createReadStream as createFileReadStream,
  createWriteStream as createFileWriteStream,
  isFolder as isFolderPath
} from '@sasjs/utils/file'
import { isNode } from '../utils/isNode'

/**
 * The Node implementation of the platform pieces a browser cannot carry.
 *
 * The browser ESM build replaces this module with
 * browser-shims/platform.browser.mjs, and the UMD build aliases the Node-only
 * packages it imports in webpack.config.js. Everything else in `src` imports
 * the platform contract through this file, so the Node-only packages stay out
 * of the browser build instead of being bundled and polyfilled.
 */
export type { default as NodeFormData } from 'form-data'

export const createFormData = (): NodeFormData | FormData =>
  isNode() ? new NodeFormData() : new FormData()

export const createNodeFormData = (): NodeFormData => {
  if (!isNode()) {
    throw new Error(
      'The Node form-data implementation is only available in Node.js.'
    )
  }

  return new NodeFormData()
}

export const isNodeFormData = (value: unknown): value is NodeFormData =>
  value instanceof NodeFormData

export const getFormDataContentType = (
  formData: FormData | NodeFormData
): string =>
  formData instanceof NodeFormData && typeof FormData === 'undefined'
    ? `multipart/form-data; boundary=${formData.getHeaders()['content-type']}`
    : 'multipart/form-data'

export interface CookieJar {
  removeAllCookiesSync(): void
  removeAllCookies(): Promise<void> | void
}

export const attachCookieJar = (client: AxiosInstance): boolean => {
  if (typeof cookieJarWrapper !== 'function') return false

  ;(cookieJarWrapper as (client: AxiosInstance) => AxiosInstance)(client)

  return true
}

export const createCookieJar = (): CookieJar => new tough.CookieJar()

export type HttpsAgentOptions = https.AgentOptions

export const createHttpsAgent = (options: https.AgentOptions) =>
  new https.Agent(options)

export const inspect = (value: unknown, colors: boolean): string =>
  util.inspect(value, { colors })

export const createReadStream = (filePath: string) =>
  createFileReadStream(filePath)

export const createWriteStream = (filePath: string) =>
  createFileWriteStream(filePath)

export const isFolder = (folderPath: string) => isFolderPath(folderPath)

export const joinPath = (...parts: string[]) => path.join(...parts)
