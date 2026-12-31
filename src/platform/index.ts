import * as http from 'http'
import * as https from 'https'
import * as util from 'util'
import * as path from 'path'
import * as zlib from 'zlib'
import { Readable } from 'stream'
import { getProxyForUrl } from 'proxy-from-env'
import { HttpProxyAgent } from 'http-proxy-agent'
import { HttpsProxyAgent } from 'https-proxy-agent'
import NodeFormData from 'form-data'
import * as tough from 'tough-cookie'
import {
  createReadStream as createFileReadStream,
  createWriteStream as createFileWriteStream,
  isFolder as isFolderPath
} from '@sasjs/utils/file'
import { isNode } from '../utils/isNode'
import {
  CookieJar,
  HttpError,
  HttpRequestConfig,
  HttpResponse
} from '../types/RequestClient'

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
export type { CookieJar }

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

// agent-base attaches the returned socket asynchronously. A cancellation in
// that handoff window can otherwise emit an error before the request owns it.
class CancellableHttpsProxyAgent extends HttpsProxyAgent<string> {
  constructor(
    proxyUrl: string,
    private readonly cancellation: AbortController,
    proxyAuthorization?: string
  ) {
    super(proxyUrl, {
      signal: cancellation.signal,
      headers: proxyAuthorization
        ? { 'Proxy-Authorization': proxyAuthorization }
        : undefined
    })
  }

  async connect(...args: Parameters<HttpsProxyAgent<string>['connect']>) {
    const [req] = args
    const socket = await super.connect(...args)
    const ignoreError = () => {}
    const onSocket = () => {
      socket.removeListener('error', ignoreError)
      socket.removeListener('close', onClose)
    }
    const onClose = () => {
      req.removeListener('socket', onSocket)
      socket.removeListener('error', ignoreError)
    }
    socket.on('error', ignoreError)
    socket.once('close', onClose)
    req.once('socket', onSocket)
    if (this.cancellation.signal.aborted || req.destroyed) {
      socket.destroy()
      throw this.cancellation.signal.reason || new Error('Request canceled')
    }
    return socket
  }
}

const normaliseResponseHeaders = (
  raw: http.IncomingHttpHeaders
): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v)
  }
  return out
}

const decompressBuffer = (
  buf: Buffer,
  encoding: string | undefined
): Buffer => {
  if (!encoding) return buf
  const enc = encoding.toLowerCase()
  const options = {
    flush: zlib.constants.Z_SYNC_FLUSH,
    finishFlush: zlib.constants.Z_SYNC_FLUSH
  }
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf, options)
  if (enc === 'deflate') {
    // A zlib wrapper has a DEFLATE CMF and a header divisible by 31.
    // Select the decoder up front: retrying raw after a checksum failure
    // would hide corruption in an otherwise valid wrapped stream.
    const wrapped =
      buf.length >= 2 &&
      (buf[0] & 0x0f) === 8 &&
      buf[0] >> 4 <= 7 &&
      ((buf[0] << 8) | buf[1]) % 31 === 0
    return wrapped || buf.length === 0
      ? zlib.inflateSync(buf, options)
      : zlib.inflateRawSync(buf, options)
  }
  if (enc === 'br') return zlib.brotliDecompressSync(buf)
  return buf
}

const hasHeaderCaseInsensitive = (
  headers: Record<string, string | number>,
  name: string
) => Object.keys(headers).some((k) => k.toLowerCase() === name.toLowerCase())

const deleteHeaderCaseInsensitive = (
  headers: Record<string, string | number>,
  name: string
) => {
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === name.toLowerCase()) delete headers[k]
  }
}

export const nodeHttpRequest = async (
  targetUrl: string,
  config: HttpRequestConfig,
  httpsAgent?: https.Agent,
  redirectsRemaining = config.maxRedirects === undefined
    ? 21
    : config.maxRedirects
): Promise<HttpResponse> => {
  let formEnded = false
  let forwardingForm = true
  // Retain queued parts before URL, cookie and proxy processing can fail.
  const form = isNodeFormData(config.data) ? config.data : undefined
  const rawStream =
    !form && config.data instanceof Readable ? config.data : undefined
  const internals = form as any
  const parts: any[] = form
    ? [internals._currentStream, ...internals._streams].filter(Boolean)
    : []
  // CombinedStream can reset the queue before reporting an error.
  const partEndListeners = new Map<any, Set<Function>>()
  const lazyListeners = new Map<any, Map<string, Function[]>>()
  for (const part of parts) {
    if (part?.source && typeof part.listeners === 'function') {
      partEndListeners.set(part, new Set(part.listeners('end')))
    }
  }
  const sources = Array.from(
    new Set(
      parts
        .map((part) => part && (part.source || part))
        .filter((part) => part && typeof part.destroy === 'function')
    )
  ) as any[]
  let formStopped = false
  // Guard callbacks held by CombinedStream without changing serialization.
  let lazyDeliveryDepth = 0
  let deferStop = false
  if (form) {
    for (let i = 0; i < internals._streams.length; i++) {
      const lazy = internals._streams[i]
      if (typeof lazy !== 'function') continue
      internals._streams[i] = function (callback: (part: any) => void) {
        return lazy.call(this, (part: any) => {
          if (part && typeof part.destroy === 'function') {
            if (formStopped) {
              // A pending open can fail after destroy.
              part.once?.('error', () => {})
              part.destroy()
              return
            }
            const events = ['data', 'error', 'end']
            const before = new Map<string, Set<Function>>()
            if (typeof part.listeners === 'function') {
              for (const event of events)
                before.set(event, new Set(part.listeners(event)))
            }
            sources.push(part)
            lazyDeliveryDepth++
            try {
              callback(part)
            } finally {
              if (typeof part.listeners === 'function' && !part.closed) {
                lazyListeners.set(
                  part,
                  new Map(
                    events.map((event) => [
                      event,
                      part
                        .listeners(event)
                        .filter(
                          (listener: Function) =>
                            !before.get(event)?.has(listener)
                        )
                    ])
                  )
                )
              }
              lazyDeliveryDepth--
              if (deferStop && lazyDeliveryDepth === 0) stopForm()
            }
            return
          } else if (formStopped) {
            return
          }
          callback(part)
        })
      }
    }
  }
  const stopForm = () => {
    if (formStopped || formEnded) return
    if (rawStream) {
      formStopped = true
      forwardingForm = false
      rawStream.pause()
      // An fs stream may still be opening when canceled.
      if (!rawStream.closed) {
        const ignoreLateError = () => {}
        rawStream.once('close', () =>
          rawStream.removeListener('error', ignoreLateError)
        )
        rawStream.once('error', ignoreLateError)
        rawStream.destroy()
      }
      return
    }
    if (!form) return
    if (lazyDeliveryDepth) {
      deferStop = true
      return
    }
    deferStop = false
    formStopped = true
    forwardingForm = false
    form.pause()
    for (const part of parts) {
      if (Array.isArray(part?._bufferedEvents)) part._bufferedEvents.length = 0
      // DelayedStream intercepts source.emit and forwards to the form. Once
      // canceled, discard late events, including asynchronous open errors.
      if (part?.source && typeof part._handleEmit === 'function') {
        part._handleEmit = () => {}
        // Detach the legacy pipe without destroying the response request.
        part.emit('close')
        for (const listener of part.listeners('end')) {
          if (!partEndListeners.get(part)?.has(listener))
            part.removeListener('end', listener)
        }
      }
    }
    for (const source of sources) {
      const listeners = lazyListeners.get(source)
      if (listeners) {
        source.unpipe?.(form)
        for (const event of ['data', 'error', 'end']) {
          for (const listener of listeners.get(event) || []) {
            source.removeListener(event, listener)
          }
        }
        source.once('error', () => {})
      }
      source.destroy()
    }
    internals._reset()
    if (Array.isArray(internals._valuesToMeasure))
      internals._valuesToMeasure.length = 0
    parts.length = 0
    sources.length = 0
    partEndListeners.clear()
    lazyListeners.clear()
  }
  try {
    const parsedUrl = new URL(targetUrl)
    const isHttps = parsedUrl.protocol === 'https:'
    const transport = isHttps ? https : http

    const headers: Record<string, string | number> = {
      ...(config.headers || {})
    }
    if (parsedUrl.username || parsedUrl.password) {
      const decodeCredential = (value: string) => {
        try {
          return decodeURIComponent(value)
        } catch {
          return value
        }
      }
      const auth = `${decodeCredential(parsedUrl.username)}:${decodeCredential(parsedUrl.password)}`
      deleteHeaderCaseInsensitive(headers, 'authorization')
      headers.Authorization = `Basic ${Buffer.from(auth).toString('base64')}`
    }

    let bodyData = config.data
    if (isNodeFormData(bodyData)) {
      const formHeaders = bodyData.getHeaders()
      for (const [k, v] of Object.entries(formHeaders)) {
        if (k.toLowerCase() === 'content-type') {
          deleteHeaderCaseInsensitive(headers, k)
          headers[k] = v
        } else if (!hasHeaderCaseInsensitive(headers, k)) {
          headers[k] = v
        }
      }
    } else if (
      typeof FormData !== 'undefined' &&
      bodyData instanceof FormData
    ) {
      const nodeForm = new NodeFormData()
      for (const [name, value] of bodyData.entries()) {
        if (typeof value === 'string') {
          nodeForm.append(name, value)
        } else {
          const buf = Buffer.from(await value.arrayBuffer())
          nodeForm.append(name, buf, {
            filename: (value as File).name || 'blob',
            contentType: value.type || 'application/octet-stream'
          })
        }
      }
      const formHeaders = nodeForm.getHeaders()
      for (const [k, v] of Object.entries(formHeaders)) {
        deleteHeaderCaseInsensitive(headers, k)
        headers[k] = v
      }
      bodyData = nodeForm
    } else if (typeof Blob !== 'undefined' && bodyData instanceof Blob) {
      bodyData = Buffer.from(await bodyData.arrayBuffer())
    } else if (bodyData instanceof ArrayBuffer) {
      bodyData = Buffer.from(bodyData)
    } else if (ArrayBuffer.isView(bodyData) && !Buffer.isBuffer(bodyData)) {
      bodyData = Buffer.from(
        bodyData.buffer,
        bodyData.byteOffset,
        bodyData.byteLength
      )
    }

    if (
      isNodeFormData(bodyData) &&
      !['GET', 'HEAD'].includes((config.method || 'GET').toUpperCase()) &&
      !(bodyData as any)._streams.some(
        (part: any, index: number) =>
          index % 3 === 1 && typeof part === 'function'
      ) &&
      !hasHeaderCaseInsensitive(headers, 'content-length') &&
      !hasHeaderCaseInsensitive(headers, 'transfer-encoding')
    ) {
      if (bodyData.hasKnownLength()) {
        headers['Content-Length'] = bodyData.getLengthSync()
      } else if (
        // Only measure filesystem streams. form-data's HTTP-request retriever
        // waits for a response indefinitely and resumes the source as a side effect.
        (bodyData as any)._valuesToMeasure.every(
          (value: any) =>
            Object.prototype.hasOwnProperty.call(value, 'fd') && value.path
        )
      ) {
        const measuringForm = bodyData
        const length = await new Promise<number | undefined>(
          (resolve, reject) => {
            let done = false
            let timer: ReturnType<typeof setTimeout> | undefined
            const finish = (error?: any, value?: number) => {
              if (done) return
              done = true
              if (timer) clearTimeout(timer)
              config.signal?.removeEventListener?.('abort', abort)
              measuringForm.removeListener('error', onError)
              if (error) reject(error)
              else
                resolve(
                  Number.isSafeInteger(value) && value! >= 0 ? value : undefined
                )
            }
            const abort = () =>
              finish(new HttpError('canceled', 'ERR_CANCELED', config))
            const onError = (error: any) => finish(error)
            measuringForm.on('error', onError)
            config.signal?.addEventListener?.('abort', abort)
            if (config.signal?.aborted) return abort()
            // Stat is normally fast, but a stuck filesystem must not stall an
            // otherwise unbounded request forever. Fall back to chunked upload.
            const measurementLimit = 1000
            if (
              typeof config.timeout === 'number' &&
              config.timeout > 0 &&
              config.timeout <= measurementLimit
            ) {
              timer = setTimeout(
                () =>
                  finish(
                    new HttpError(
                      `timeout of ${config.timeout}ms exceeded`,
                      'ECONNABORTED',
                      config
                    )
                  ),
                config.timeout
              )
            } else {
              timer = setTimeout(() => finish(), measurementLimit)
            }
            measuringForm.getLength((error, value) => {
              // Unavailable metadata does not prevent a chunked upload.
              if (error) finish()
              else finish(undefined, value)
            })
          }
        )
        if (length !== undefined) headers['Content-Length'] = length
      }
    }

    if (config.cookieJar?.getCookieStringSync) {
      const cookieStr = config.cookieJar.getCookieStringSync(targetUrl)
      if (cookieStr && !hasHeaderCaseInsensitive(headers, 'cookie')) {
        headers['Cookie'] = cookieStr
      }
    }

    const method = (config.method || 'GET').toUpperCase()
    const streamingBody =
      isNodeFormData(bodyData) || bodyData instanceof Readable
    // Capture the emitted form, not getBuffer(): that method silently omits
    // lazy parts even when hasKnownLength() reports true.
    let replayableForm: Buffer | undefined

    return await new Promise<HttpResponse>((resolve, reject) => {
      // Capture streamed form bytes only while redirects are enabled. There is no
      // size cap: callers explicitly accept the memory cost of redirect replay.
      const formChunks: Buffer[] = []
      let replayPending: (() => void) | undefined
      let replayTimer: ReturnType<typeof setTimeout> | undefined
      let removeFormListeners: (() => void) | undefined
      let removeFormErrorListener: (() => void) | undefined
      let settled = false
      let req: http.ClientRequest | undefined
      let connectTimer: ReturnType<typeof setTimeout> | undefined
      let proxyCancellation: AbortController | undefined
      let proxyConnectStatus: number | undefined

      const clearConnectTimer = () => {
        if (connectTimer !== undefined) clearTimeout(connectTimer)
        connectTimer = undefined
      }

      const finishReject = (err: Error) => {
        if (settled) return
        settled = true
        proxyCancellation?.abort(err)
        stopForm()
        cleanup()
        reject(err)
      }

      const onAbort = () => {
        const err = new HttpError('canceled', 'ERR_CANCELED', config)
        proxyCancellation?.abort(err)
        req?.destroy(err)
        finishReject(err)
      }

      const cleanup = () => {
        clearConnectTimer()
        if (replayTimer !== undefined) clearTimeout(replayTimer)
        replayTimer = undefined
        removeFormListeners?.()
        removeFormListeners = undefined
        removeFormErrorListener?.()
        removeFormErrorListener = undefined
        if (!deferStop) {
          parts.length = 0
          sources.length = 0
          partEndListeners.clear()
          lazyListeners.clear()
        }
        formChunks.length = 0
        replayPending = undefined
        config.signal?.removeEventListener?.('abort', onAbort)
      }

      if (config.signal?.aborted) {
        return finishReject(new HttpError('canceled', 'ERR_CANCELED', config))
      }

      // Resolve the destination on every hop, rather than mutating global agents
      // or carrying proxy credentials across redirects.
      const proxyUrl = getProxyForUrl(targetUrl)
      const proxyAuthorizationKey = Object.keys(headers).find(
        (name) => name.toLowerCase() === 'proxy-authorization'
      )
      const proxyAuthorization = proxyAuthorizationKey
        ? String(headers[proxyAuthorizationKey])
        : undefined
      // Proxy credentials belong to the proxy hop, not a direct request or a
      // tunneled origin request. Forward-proxy agents send them on the hop.
      if (!proxyUrl || isHttps) {
        deleteHeaderCaseInsensitive(headers, 'proxy-authorization')
      }
      proxyCancellation =
        proxyUrl && isHttps ? new AbortController() : undefined
      const proxyAgent = proxyUrl
        ? isHttps
          ? new CancellableHttpsProxyAgent(
              proxyUrl,
              proxyCancellation!,
              proxyAuthorization
            )
          : new HttpProxyAgent(proxyUrl)
        : undefined

      const reqOptions: https.RequestOptions = {
        ...(proxyAgent && isHttps ? httpsAgent?.options : {}),
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname.replace(/^\[|\]$/g, ''),
        port: parsedUrl.port || undefined,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method,
        headers,
        agent: proxyAgent || (isHttps ? httpsAgent : undefined)
      }

      // http-proxy-agent 7 resolves leading // as a URL authority. Give it
      // absolute-form explicitly so the destination remains the original host.
      if (proxyAgent && !isHttps) {
        reqOptions.path = `${parsedUrl.origin}${parsedUrl.pathname}${parsedUrl.search}`
      }

      const onTimeout = () => {
        const err = new HttpError(
          `timeout of ${config.timeout}ms exceeded`,
          'ECONNABORTED',
          config
        )
        proxyCancellation?.abort(err)
        req?.destroy(err)
        finishReject(err)
      }

      // Node's request timeout starts only after a socket is assigned. Bound
      // CONNECT separately, but keep socket-idle semantics after handoff.
      if (
        proxyCancellation &&
        typeof config.timeout === 'number' &&
        config.timeout > 0
      ) {
        connectTimer = setTimeout(onTimeout, config.timeout)
      }

      config.signal?.addEventListener?.('abort', onAbort)
      try {
        req = transport.request(reqOptions, (res) => {
          if (
            (!proxyAgent || !isHttps || proxyConnectStatus === 200) &&
            config.cookieJar?.setCookieSync &&
            res.headers['set-cookie']
          ) {
            const setCookies = Array.isArray(res.headers['set-cookie'])
              ? res.headers['set-cookie']
              : [res.headers['set-cookie']]
            for (const c of setCookies) {
              try {
                config.cookieJar.setCookieSync(c, targetUrl)
              } catch {
                // ignore invalid cookie attributes
              }
            }
          }

          const status = res.statusCode ?? 0
          const location = res.headers.location
          if (
            location &&
            [301, 302, 303, 307, 308].includes(status) &&
            redirectsRemaining <= 0 &&
            config.maxRedirects !== 0
          ) {
            res.resume()
            if (streamingBody && !req?.writableFinished) {
              bodyData.pause()
              req?.destroy()
            }
            finishReject(
              new HttpError(
                'Maximum number of redirects exceeded',
                'ERR_FR_TOO_MANY_REDIRECTS',
                config
              )
            )
            return
          }
          if (
            location &&
            [301, 302, 303, 307, 308].includes(status) &&
            redirectsRemaining > 0
          ) {
            res.resume()
            let nextUrl: URL
            try {
              nextUrl = new URL(location, parsedUrl)
            } catch {
              if (streamingBody && !req?.writableFinished) {
                bodyData.pause()
                req?.destroy()
              }
              finishReject(
                new HttpError('Invalid redirect URL', 'ERR_INVALID_URL', config)
              )
              return
            }
            // Redirect locations are server-controlled; they must not replace the
            // credentials selected by the caller for this request.
            nextUrl.username = ''
            nextUrl.password = ''
            const crossOrigin = nextUrl.origin !== parsedUrl.origin
            const nextMethod =
              ((status === 301 || status === 302) && method === 'POST') ||
              (status === 303 && method !== 'GET' && method !== 'HEAD')
                ? 'GET'
                : method
            // Do not carry jar-generated cookies over to another path. Explicit
            // caller headers remain intact; the jar is queried again on each hop.
            const nextHeaders = { ...(config.headers || {}) }
            if (!crossOrigin && (parsedUrl.username || parsedUrl.password)) {
              deleteHeaderCaseInsensitive(nextHeaders, 'authorization')
              nextHeaders.Authorization = headers.Authorization
            }
            if (nextMethod !== method && nextMethod === 'GET') {
              for (const name of Object.keys(nextHeaders)) {
                if (name.toLowerCase().startsWith('content-'))
                  delete nextHeaders[name]
              }
              deleteHeaderCaseInsensitive(nextHeaders, 'transfer-encoding')
            }
            if (crossOrigin) {
              // A server may choose a custom CSRF header name. Strip known
              // credential headers and configured XSRF names; arbitrary custom
              // names cannot be identified reliably without an explicit policy.
              for (const name of Object.keys(nextHeaders)) {
                const lower = name.toLowerCase()
                if (
                  [
                    'authorization',
                    'proxy-authorization',
                    'cookie',
                    'cookie2',
                    'x-api-key'
                  ].includes(lower) ||
                  lower.includes('csrf') ||
                  lower.includes('xsrf') ||
                  (config.xsrfHeaderName &&
                    lower === config.xsrfHeaderName.toLowerCase())
                )
                  delete nextHeaders[name]
              }
            }
            const preservesBody = nextMethod !== 'GET' && nextMethod !== 'HEAD'
            if (streamingBody && !req?.writableFinished) {
              forwardingForm = false
              if (!preservesBody || replayableForm) stopForm()
              req?.destroy()
            }
            if (preservesBody && isNodeFormData(bodyData)) {
              // Preserve the generated boundary when replaying the buffer.
              deleteHeaderCaseInsensitive(nextHeaders, 'content-type')
              nextHeaders['content-type'] =
                bodyData.getHeaders()['content-type']
            }
            const follow = () => {
              if (settled) return
              if (preservesBody && streamingBody && !replayableForm) {
                replayableForm = Buffer.concat(formChunks)
              }
              const nextConfig: HttpRequestConfig = {
                ...config,
                cookieJar: crossOrigin ? undefined : config.cookieJar,
                method: nextMethod,
                headers: nextHeaders,
                data: preservesBody ? replayableForm || bodyData : undefined
              }
              cleanup()
              settled = true
              nodeHttpRequest(
                nextUrl.href,
                nextConfig,
                httpsAgent,
                redirectsRemaining - 1
              ).then(resolve, reject)
            }
            if (
              preservesBody &&
              streamingBody &&
              !replayableForm &&
              !formEnded
            ) {
              // The first socket is closed, but the caller can still cancel and
              // the idle timer bounds a source that stops producing data.
              replayPending = follow
              if (typeof config.timeout === 'number' && config.timeout > 0) {
                replayTimer = setTimeout(onTimeout, config.timeout)
              }
              bodyData.resume()
            } else {
              follow()
            }
            return
          }

          const interruptedForm = streamingBody && !req?.writableFinished
          const interruptedSocket = interruptedForm ? req?.socket : undefined
          if (interruptedSocket) {
            // The request cannot safely share a keep-alive connection when the
            // server answered before the declared request body was sent.
            interruptedSocket.emit('agentRemove')
          }
          if (interruptedForm) {
            forwardingForm = false
            stopForm()
            req?.end()
          }
          res.on('close', () => {
            interruptedSocket?.destroy()
          })
          const chunks: Buffer[] = []
          res.on('data', (chunk) =>
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
          )
          res.on('error', (err: any) => {
            finishReject(
              new HttpError(
                err?.message || 'Network Error',
                err?.code || 'ERR_NETWORK',
                config,
                {
                  responseURL: targetUrl,
                  _header: (req as any)?._header,
                  res: { rawHeaders: res.rawHeaders }
                }
              )
            )
          })
          res.on('end', () => {
            if (settled) return

            let rawBuf: Buffer = Buffer.concat(chunks)
            try {
              rawBuf = decompressBuffer(
                rawBuf,
                res.headers['content-encoding'] as string | undefined
              )
            } catch (err: any) {
              finishReject(
                new HttpError(err.message, err.code, config, {
                  responseURL: targetUrl,
                  _header: (req as any)?._header,
                  res: { rawHeaders: res.rawHeaders }
                })
              )
              return
            }
            settled = true
            cleanup()

            const headersObj = normaliseResponseHeaders(res.headers)
            let data: any
            if (config.responseType === 'arraybuffer') {
              data = rawBuf.buffer.slice(
                rawBuf.byteOffset,
                rawBuf.byteOffset + rawBuf.byteLength
              )
            } else if (config.responseType === 'blob') {
              data = new Blob([new Uint8Array(rawBuf)], {
                type: headersObj['content-type'] || ''
              })
            } else {
              const decoded = rawBuf.toString('utf8')
              const text =
                decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded
              if (config.responseType === 'text') {
                data = text
              } else if (text === '') {
                data = ''
              } else {
                try {
                  data = JSON.parse(text)
                } catch {
                  data = text
                }
              }
            }

            resolve({
              data,
              status,
              statusText: res.statusMessage,
              headers: headersObj,
              config,
              request: {
                responseURL: targetUrl,
                _header: (req as any)?._header,
                res: { rawHeaders: res.rawHeaders }
              }
            })
          })
        })
      } catch (err) {
        stopForm()
        cleanup()
        throw err
      }

      if (proxyAgent && isHttps) {
        req.once('proxyConnect', (response: { statusCode: number }) => {
          proxyConnectStatus = response.statusCode
        })
      }
      req.once('socket', clearConnectTimer)

      if (typeof config.timeout === 'number' && config.timeout > 0) {
        req.setTimeout(config.timeout, onTimeout)
      }

      req.on('error', (err: any) => {
        if (err instanceof HttpError) return finishReject(err)
        finishReject(
          new HttpError(
            err?.message || 'Network Error',
            err?.code || 'ERR_NETWORK',
            config,
            { _header: (req as any)?._header }
          )
        )
      })

      if (
        bodyData === undefined ||
        bodyData === null ||
        method === 'GET' ||
        method === 'HEAD'
      ) {
        stopForm()
        req.end()
      } else if (streamingBody) {
        if (rawStream?.destroyed || rawStream?.readableEnded) {
          const error = new HttpError(
            'Stream closed before ending',
            'ERR_STREAM_PREMATURE_CLOSE',
            config
          )
          req.destroy(error)
          finishReject(error)
          return
        }
        {
          const form = bodyData
          const onFormData = (chunk: Buffer | string) => {
            if (settled || (!forwardingForm && !replayPending)) return
            let bytes: Buffer
            try {
              if (
                rawStream &&
                typeof chunk !== 'string' &&
                !(chunk instanceof Uint8Array)
              ) {
                throw Object.assign(
                  new TypeError('Stream chunks must be strings or Uint8Arrays'),
                  { code: 'ERR_INVALID_ARG_TYPE' }
                )
              }
              bytes = Buffer.from(chunk)
            } catch (err: any) {
              const wrapped = new HttpError(err.message, err.code, config)
              req?.destroy(wrapped)
              finishReject(wrapped)
              return
            }
            if (!replayableForm && redirectsRemaining > 0)
              formChunks.push(bytes)
            if (replayTimer !== undefined && config.timeout) {
              clearTimeout(replayTimer)
              replayTimer = setTimeout(onTimeout, config.timeout)
            }
            if (forwardingForm && req && !req.write(bytes)) form.pause()
          }
          const onFormEnd = () => {
            formEnded = true
            if (forwardingForm) req?.end()
            replayPending?.()
          }
          const onStreamClose = () => {
            if (formEnded || formStopped || settled) return
            const error = new HttpError(
              'Stream closed before ending',
              'ERR_STREAM_PREMATURE_CLOSE',
              config
            )
            req?.destroy(error)
            finishReject(error)
          }
          form.on('data', onFormData)
          form.on('end', onFormEnd)
          if (rawStream) rawStream.once('close', onStreamClose)
          const onDrain = () => {
            if (forwardingForm && !settled) form.resume()
          }
          req.on('drain', onDrain)
          removeFormListeners = () => {
            form.removeListener('data', onFormData)
            form.removeListener('end', onFormEnd)
            rawStream?.removeListener('close', onStreamClose)
            req?.removeListener('drain', onDrain)
          }
        }
        const onFormError = (err: any) => {
          if (settled) return
          const wrapped = new HttpError(
            err?.message || 'Multipart stream error',
            err?.code || 'ERR_NETWORK',
            config,
            { _header: (req as any)?._header }
          )
          req?.destroy(wrapped)
          finishReject(wrapped)
        }
        bodyData.on('error', onFormError)
        removeFormErrorListener = () =>
          bodyData.removeListener('error', onFormError)
        bodyData.resume()
      } else if (Buffer.isBuffer(bodyData) || typeof bodyData === 'string') {
        req.end(bodyData)
      } else {
        req.end(String(bodyData))
      }
    })
  } catch (err) {
    stopForm()
    throw err
  }
}
