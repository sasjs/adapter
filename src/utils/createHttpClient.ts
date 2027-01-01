import type * as https from 'https'
import { isNodeFormData, nodeHttpRequest } from '../platform'
import {
  HttpError,
  HttpRequestConfig,
  HttpResponse
} from '../types/RequestClient'
import { isNode } from '../utils/isNode'
import {
  isMockTarget,
  MockReadiness,
  resolveRequestUrl,
  waitForMockReadiness
} from '../request/mockReadiness'

type RequestInterceptor = (
  config: HttpRequestConfig
) => HttpRequestConfig | Promise<HttpRequestConfig>

interface ResponseInterceptorEntry {
  onFulfilled?: (response: HttpResponse) => HttpResponse | Promise<HttpResponse>
  onRejected?: (error: any) => any
}

const getHeaderCI = (
  headers: Record<string, string | number>,
  name: string
): string | number | undefined => {
  const key = Object.keys(headers).find(
    (k) => k.toLowerCase() === name.toLowerCase()
  )
  return key ? headers[key] : undefined
}

const setHeaderCI = (
  headers: Record<string, string | number>,
  name: string,
  value: string | number
) => {
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === name.toLowerCase()) delete headers[k]
  }
  headers[name] = value
}

const deleteHeaderCI = (
  headers: Record<string, string | number>,
  name: string
) => {
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === name.toLowerCase()) delete headers[k]
  }
}

export const mergeHeadersCI = (
  base: Record<string, string | number> = {},
  override: Record<string, string | number> = {}
): Record<string, string | number> => {
  const result: Record<string, string | number> = {}
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && v !== null) setHeaderCI(result, k, v)
  }
  for (const [k, v] of Object.entries(override)) {
    if (v !== undefined && v !== null) setHeaderCI(result, k, v)
  }
  return result
}

const readBrowserXsrfCookie = (cookieName: string): string | undefined => {
  if (typeof document === 'undefined' || !cookieName) return undefined
  const pair = document.cookie
    .split(';')
    .map((part) => part.replace(/^\s+/, ''))
    .find((part) => part.slice(0, part.indexOf('=')) === cookieName)
  if (!pair) return undefined
  let value = pair.slice(pair.indexOf('=') + 1)
  try {
    value = decodeURIComponent(value)
  } catch {
    // Keep malformed encoding verbatim, matching Axios behaviour.
  }
  return value
}

// Axios' default form serialization: top-level flat arrays use [] while
// nested arrays use numeric indices. Null and undefined fields are omitted.
const serializeFormObject = (data: any): string => {
  const params = new URLSearchParams()
  const stack: any[] = []
  const isVisitable = (value: any): boolean => {
    if (Array.isArray(value)) return true
    if (!value || Object.prototype.toString.call(value) !== '[object Object]') {
      return false
    }
    const prototype = Object.getPrototypeOf(value)
    return prototype === null || prototype === Object.prototype
  }
  const append = (key: string, value: any) => {
    if (value instanceof Date) value = value.toISOString()
    params.append(key, String(value))
  }
  const renderKey = (path: string[], key: string): string =>
    [...path, key]
      .map((part, index) => {
        const name = part.endsWith('[]') ? part.slice(0, -2) : part
        return index ? `[${name}]` : name
      })
      .join('')

  const visit = (value: any, path: string[]) => {
    if (stack.includes(value)) {
      throw new Error(`Circular reference detected in ${path.join('.')}`)
    }
    if (path.length > 100) throw new Error('Object is too deeply nested')
    stack.push(value)
    for (const [rawKey, item] of Object.entries(value)) {
      if (item === null || item === undefined) continue
      const key = rawKey.trim()
      if (typeof Buffer !== 'undefined' && Buffer.isBuffer(item)) {
        // Axios' Node URL-encoded visitor uses the leaf key for buffers.
        append(key, item.toString('base64'))
      } else if (
        !path.length &&
        key.endsWith('{}') &&
        typeof item === 'object'
      ) {
        append(key, JSON.stringify(item))
      } else if (
        !path.length &&
        Array.isArray(item) &&
        (!item.some(isVisitable) || key.endsWith('[]'))
      ) {
        const arrayKey = key.endsWith('[]') ? key : `${key}[]`
        for (const element of item) {
          if (element !== null && element !== undefined)
            append(arrayKey, element)
        }
      } else if (isVisitable(item)) {
        visit(item, [...path, rawKey])
      } else {
        append(renderKey(path, key), item)
      }
    }
    stack.pop()
  }
  visit(data, [])
  return params.toString()
}

// Match the Node transport's Readable check without bundling Node streams.
const isNodeReadable = (value: any): boolean =>
  isNode() &&
  typeof process.getBuiltinModule === 'function' &&
  value instanceof process.getBuiltinModule('stream').Readable

const snapshotPayloadBeforeWait = (
  data: any,
  headers: Record<string, string | number>,
  config: HttpRequestConfig
) => {
  if (config.transformRequest?.length) {
    let transformed = data
    for (const fn of config.transformRequest) {
      transformed = fn.call(config, transformed, headers)
    }
    return transformed
  }

  if (data === undefined || data === null) return data
  if (typeof data === 'string') {
    const contentType = String(getHeaderCI(headers, 'content-type') || '')
    if (contentType.includes('application/json')) {
      try {
        JSON.parse(data)
        return data.trim()
      } catch {
        return JSON.stringify(data)
      }
    }
    return data
  }
  if (isNodeFormData(data) || isNodeReadable(data)) return data
  if (typeof FormData !== 'undefined' && data instanceof FormData) {
    if (typeof data.entries !== 'function') return data
    const snapshot = new FormData()
    for (const [name, value] of data.entries()) {
      snapshot.append(name, value)
    }
    return snapshot
  }
  if (
    typeof URLSearchParams !== 'undefined' &&
    data instanceof URLSearchParams
  ) {
    if (!getHeaderCI(headers, 'content-type')) {
      setHeaderCI(
        headers,
        'Content-Type',
        'application/x-www-form-urlencoded;charset=utf-8'
      )
    }
    return data.toString()
  }
  if (data instanceof ArrayBuffer) return data.slice(0)
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return data
  }
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) return data
  if (ArrayBuffer.isView(data)) return data

  const contentType = String(getHeaderCI(headers, 'content-type') || '')
  if (contentType.includes('application/x-www-form-urlencoded')) {
    return serializeFormObject(data)
  }
  if (!contentType) setHeaderCI(headers, 'Content-Type', 'application/json')
  return JSON.stringify(data)
}

const hasValidResponseMime = (contentType: string): boolean =>
  /^[\t ]*[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+[\t ]*(?:;|$)/i.test(
    contentType
  )

// MIME parameters can contain quoted semicolons and escaped quotes. Scan whole
// parameters rather than matching a charset-looking substring inside a value.
const responseCharset = (contentType: string): string => {
  if (!hasValidResponseMime(contentType)) return ''
  const parameters =
    /;\s*([^\s=;]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\s]*))\s*/g
  let match: RegExpExecArray | null
  while ((match = parameters.exec(contentType))) {
    if (match[1].toLowerCase() === 'charset') {
      return (match[2] ?? match[3] ?? '').replace(/\\(.)/g, '$1')
    }
  }
  return ''
}

const fetchTransportRequest = async (
  targetUrl: string,
  config: HttpRequestConfig
): Promise<HttpResponse> => {
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(config.headers || {})) {
    if (v !== undefined && v !== null) headers[k] = String(v)
  }

  let body: BodyInit | undefined
  const method = (config.method || 'GET').toUpperCase()
  // Axios' XHR adapter omits Content-Type when request data is undefined.
  // Sending it on a bodyless cross-origin GET causes a needless preflight.
  if (config.data === undefined) deleteHeaderCI(headers, 'content-type')
  if (
    method !== 'GET' &&
    method !== 'HEAD' &&
    config.data !== undefined &&
    config.data !== null
  ) {
    if (typeof FormData !== 'undefined' && config.data instanceof FormData) {
      // Let fetch supply the multipart boundary.
      for (const k of Object.keys(headers)) {
        if (k.toLowerCase() === 'content-type') delete headers[k]
      }
      body = config.data
    } else if (
      typeof config.data === 'string' ||
      config.data instanceof ArrayBuffer ||
      ArrayBuffer.isView(config.data) ||
      (typeof Blob !== 'undefined' && config.data instanceof Blob) ||
      (typeof URLSearchParams !== 'undefined' &&
        config.data instanceof URLSearchParams)
    ) {
      body = config.data as BodyInit
    } else {
      body = JSON.stringify(config.data)
    }
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined
  const controller = new AbortController()
  const onCallerAbort = () => controller.abort()
  if (config.signal) {
    if (config.signal.aborted) {
      throw new HttpError('canceled', 'ERR_CANCELED', config)
    }
    config.signal.addEventListener?.('abort', onCallerAbort)
  }

  let timedOut = false
  if (typeof config.timeout === 'number' && config.timeout > 0) {
    timeoutId = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, config.timeout)
  }

  let res: Response
  let data: any
  try {
    res = await fetch(targetUrl, {
      ...(config.fetchOptions || {}),
      method,
      headers,
      body,
      credentials: config.withCredentials ? 'include' : 'same-origin',
      redirect:
        config.fetchOptions?.redirect ??
        (config.maxRedirects === 0 ? 'manual' : 'follow'),
      signal: controller.signal
    })
    if (config.responseType === 'arraybuffer') {
      data = await res.arrayBuffer()
    } else if (config.responseType === 'blob') {
      data = await res.blob()
    } else if (typeof res.arrayBuffer !== 'function') {
      // Tolerate response-like test doubles that implement only text().
      const text = await res.text()
      if (config.responseType === 'text' || text === '') data = text
      else {
        try {
          data = JSON.parse(text)
        } catch {
          data = text
        }
      }
    } else {
      const bytes = new Uint8Array(await res.arrayBuffer())
      const contentType = res.headers.get('content-type') || ''
      let charset = responseCharset(contentType)
      if (charset) {
        try {
          new TextDecoder(charset)
        } catch {
          charset = ''
        }
      }
      if (
        !charset &&
        config.responseType !== 'text' &&
        (!hasValidResponseMime(contentType) ||
          /(?:\/xml|\+xml)(?:\s*;|\s*$)/i.test(contentType))
      ) {
        // XHR's default responseType detects an XML declaration; explicit text
        // responses instead use UTF-8 when no charset was declared.
        if (
          bytes[0] === 0x3c &&
          bytes[1] === 0 &&
          bytes[2] === 0x3f &&
          bytes[3] === 0
        )
          charset = 'utf-16le'
        else if (
          bytes[0] === 0 &&
          bytes[1] === 0x3c &&
          bytes[2] === 0 &&
          bytes[3] === 0x3f
        )
          charset = 'utf-16be'
        else {
          const prefix = Array.from(bytes.subarray(0, 1024), (b) =>
            String.fromCharCode(b)
          ).join('')
          charset =
            /^<\?xml\s[^?]*\bencoding\s*=\s*["']([^"']+)["']/.exec(
              prefix
            )?.[1] || ''
        }
      }
      if (!charset) charset = 'utf-8'
      // XHR gives a Unicode BOM precedence over the response charset.
      if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        charset = 'utf-8'
      } else if (bytes[0] === 0xff && bytes[1] === 0xfe) {
        charset = 'utf-16le'
      } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
        charset = 'utf-16be'
      }
      let decoder: TextDecoder
      try {
        decoder = new TextDecoder(charset)
      } catch {
        decoder = new TextDecoder('utf-8')
      }
      const text = decoder.decode(bytes)
      if (config.responseType === 'text' || text === '') {
        data = text
      } else {
        try {
          data = JSON.parse(text)
        } catch {
          data = text
        }
      }
    }
  } catch (err: any) {
    if (timedOut) {
      throw new HttpError(
        `timeout of ${config.timeout}ms exceeded`,
        'ECONNABORTED',
        config
      )
    }
    if (err?.name === 'AbortError' || controller.signal.aborted) {
      throw new HttpError('canceled', 'ERR_CANCELED', config)
    }
    throw new HttpError(
      err?.message || 'Network Error',
      err?.code || 'ERR_NETWORK',
      config
    )
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId)
    config.signal?.removeEventListener?.('abort', onCallerAbort)
  }

  const resHeaders: Record<string, string> = {}
  const rawHeaders: string[] = []
  res.headers.forEach((value, key) => {
    resHeaders[key.toLowerCase()] = value
    rawHeaders.push(key, value)
  })

  return {
    data,
    status: res.status,
    statusText: res.statusText,
    headers: resHeaders,
    config,
    request: {
      responseURL: res.url || targetUrl,
      res: { rawHeaders }
    }
  }
}

export class HttpTransport {
  public defaults: HttpRequestConfig
  public interceptors: {
    request: {
      use: (fn: RequestInterceptor) => number
      eject: (id: number) => void
    }
    response: {
      use: (
        onFulfilled?: ResponseInterceptorEntry['onFulfilled'],
        onRejected?: ResponseInterceptorEntry['onRejected']
      ) => number
      eject: (id: number) => void
    }
  }

  private requestInterceptors = new Map<number, RequestInterceptor>()
  private responseInterceptors = new Map<number, ResponseInterceptorEntry>()
  private nextInterceptorId = 1
  private mockReadiness?: MockReadiness

  constructor(
    baseURL: string,
    private httpsAgent?: https.Agent,
    mockReadiness?: MockReadiness
  ) {
    this.mockReadiness = mockReadiness
    this.defaults = {
      baseURL,
      headers: {},
      xsrfCookieName: 'XSRF-TOKEN',
      xsrfHeaderName: 'X-XSRF-TOKEN',
      validateStatus: (status) => status >= 200 && status < 300
    }
    this.interceptors = {
      request: {
        use: (fn) => {
          const id = this.nextInterceptorId++
          this.requestInterceptors.set(id, fn)
          return id
        },
        eject: (id) => {
          this.requestInterceptors.delete(id)
        }
      },
      response: {
        use: (onFulfilled, onRejected) => {
          const id = this.nextInterceptorId++
          this.responseInterceptors.set(id, { onFulfilled, onRejected })
          return id
        },
        eject: (id) => {
          this.responseInterceptors.delete(id)
        }
      }
    }
  }

  public setMockReadiness(ready?: MockReadiness) {
    this.mockReadiness = ready
  }

  public async request<T = any>(
    inputConfig: HttpRequestConfig
  ): Promise<HttpResponse<T>> {
    const mergedHeaders = mergeHeadersCI(
      this.defaults.headers || {},
      inputConfig.headers || {}
    )

    let config: HttpRequestConfig = {
      ...this.defaults,
      ...inputConfig,
      headers: mergedHeaders
    }

    const dispatch = async (): Promise<HttpResponse<T>> => {
      for (const interceptor of this.requestInterceptors.values()) {
        config = await interceptor(config)
      }

      // Freeze payload and XSRF token synchronously before any readiness wait.
      const headers = { ...(config.headers || {}) }
      config.headers = headers

      const xsrfHeaderName = config.xsrfHeaderName || 'X-XSRF-TOKEN'
      const xsrfCookieName = config.xsrfCookieName || 'XSRF-TOKEN'
      const capturedXsrfCookie =
        typeof document !== 'undefined' &&
        config.withXSRFToken !== false &&
        !getHeaderCI(headers, xsrfHeaderName)
          ? readBrowserXsrfCookie(xsrfCookieName)
          : undefined
      const initialOrigin =
        typeof document !== 'undefined'
          ? (() => {
              try {
                return new URL(
                  resolveRequestUrl({ ...config, params: null }),
                  document.baseURI
                ).origin
              } catch {
                return undefined
              }
            })()
          : undefined

      if (
        config.transformRequest?.length ||
        isMockTarget(this.mockReadiness, config) ||
        (typeof URLSearchParams !== 'undefined' &&
          config.data instanceof URLSearchParams) ||
        (typeof config.data === 'string' &&
          String(getHeaderCI(headers, 'content-type') || '').includes(
            'application/json'
          ))
      ) {
        config.data = snapshotPayloadBeforeWait(config.data, headers, config)
      } else if (
        config.data !== undefined &&
        config.data !== null &&
        typeof config.data === 'object' &&
        !isNodeFormData(config.data) &&
        !(typeof FormData !== 'undefined' && config.data instanceof FormData) &&
        !(
          typeof URLSearchParams !== 'undefined' &&
          config.data instanceof URLSearchParams
        ) &&
        !(config.data instanceof ArrayBuffer) &&
        !(typeof Blob !== 'undefined' && config.data instanceof Blob) &&
        !(typeof Buffer !== 'undefined' && Buffer.isBuffer(config.data)) &&
        !ArrayBuffer.isView(config.data)
      ) {
        config.data = snapshotPayloadBeforeWait(config.data, headers, config)
      }

      const mockTarget = isMockTarget(this.mockReadiness, config)

      if (mockTarget) {
        await waitForMockReadiness(this.mockReadiness, config)
        if (config.signal?.aborted) {
          throw new HttpError('canceled', 'ERR_CANCELED', config)
        }
      }

      const targetUrl = resolveRequestUrl(config)

      if (capturedXsrfCookie !== undefined && typeof document !== 'undefined') {
        const resolvedOrigin = (() => {
          try {
            return new URL(targetUrl, document.baseURI).origin
          } catch {
            return undefined
          }
        })()
        const targetChanged =
          resolvedOrigin !== undefined &&
          initialOrigin !== undefined &&
          resolvedOrigin !== initialOrigin &&
          resolvedOrigin !== location.origin
        const policyConfig = { ...config, url: targetUrl }
        const decision =
          typeof config.withXSRFToken === 'function'
            ? config.withXSRFToken(policyConfig)
            : config.withXSRFToken
        config.headers = policyConfig.headers
        const currentHeaders = config.headers || {}
        if (
          !targetChanged &&
          (decision === true ||
            (decision == null && resolvedOrigin === location.origin)) &&
          !getHeaderCI(currentHeaders, xsrfHeaderName) &&
          config.headers === headers
        ) {
          setHeaderCI(currentHeaders, xsrfHeaderName, capturedXsrfCookie)
        }
      }
      const resolvedDispatchUrl =
        typeof document !== 'undefined'
          ? new URL(targetUrl, document.baseURI).href
          : targetUrl
      let response: HttpResponse<T>

      // A custom adapter owns settlement, just as it did under Axios.
      if (typeof config.adapter === 'function') return config.adapter(config)

      if (isNode() && config.adapter !== 'fetch') {
        response = await nodeHttpRequest(
          resolvedDispatchUrl,
          config,
          this.httpsAgent
        )
      } else {
        response = await fetchTransportRequest(resolvedDispatchUrl, config)
      }

      const validateStatus = config.validateStatus
      if (validateStatus && !validateStatus(response.status)) {
        throw new HttpError(
          `Request failed with status code ${response.status}`,
          response.status >= 400 && response.status < 500
            ? 'ERR_BAD_REQUEST'
            : 'ERR_BAD_RESPONSE',
          config,
          response.request,
          response
        )
      }

      return response
    }

    let result: Promise<HttpResponse> = dispatch()
    for (const {
      onFulfilled,
      onRejected
    } of this.responseInterceptors.values()) {
      result = result.then(onFulfilled, onRejected)
    }
    return result as Promise<HttpResponse<T>>
  }

  public get<T = any>(url: string, config: HttpRequestConfig = {}) {
    return this.request<T>({ ...config, method: 'GET', url })
  }

  public delete<T = any>(url: string, config: HttpRequestConfig = {}) {
    return this.request<T>({ ...config, method: 'DELETE', url })
  }

  public post<T = any>(
    url: string,
    data?: any,
    config: HttpRequestConfig = {}
  ) {
    return this.request<T>({ ...config, method: 'POST', url, data })
  }

  public put<T = any>(url: string, data?: any, config: HttpRequestConfig = {}) {
    return this.request<T>({ ...config, method: 'PUT', url, data })
  }

  public patch<T = any>(
    url: string,
    data?: any,
    config: HttpRequestConfig = {}
  ) {
    return this.request<T>({ ...config, method: 'PATCH', url, data })
  }
}

export const createHttpClient = (
  baseURL: string,
  httpsAgent?: https.Agent,
  mockReadiness?: MockReadiness
) => new HttpTransport(baseURL, httpsAgent, mockReadiness)

export { deleteHeaderCI, getHeaderCI, setHeaderCI }
