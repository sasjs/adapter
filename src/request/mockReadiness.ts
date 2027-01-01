import {
  HttpError,
  HttpRequestConfig,
  HttpParamsSerializerOptions
} from '../types/RequestClient'
import { MockReadinessError } from '../types/errors/MockReadinessError'

export interface MockReadiness {
  promise: Promise<unknown>
  scope: URL
}

const stripTrailingSlashes = (value: string): string => {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--
  return end === value.length ? value : value.slice(0, end)
}

const stripLeadingSlashes = (value: string): string => {
  let start = 0
  while (start < value.length && value.charCodeAt(start) === 47) start++
  return start === 0 ? value : value.slice(start)
}

export const combineUrls = (baseURL?: string, url?: string): string => {
  if (!url) return baseURL || ''
  if (/^([a-z][a-z\d+\-.]*:)?\/\//i.test(url)) return url
  if (!baseURL) return url
  return `${stripTrailingSlashes(baseURL)}/${stripLeadingSlashes(url)}`
}

type SerializerOptions = HttpParamsSerializerOptions

// Match the former Axios default query format without a Node-only dependency.
const serializeParams = (
  params: Record<string, any>,
  options?: SerializerOptions
): string => {
  if (Object.prototype.toString.call(params) === '[object URLSearchParams]')
    return params.toString()

  const pairs: string[] = []
  const ancestors = new Set<object>()
  const encodeDefault = (value: unknown) =>
    encodeURIComponent(String(value))
      .replace(/%3A/gi, ':')
      .replace(/%24/g, '$')
      .replace(/%2C/gi, ',')
      .replace(/%20/g, '+')
  // Axios passes its form-style fallback as the second argument to encode.
  const encodeFallback = (value: unknown) =>
    encodeURIComponent(String(value)).replace(/[!'()~]|%20/g, (match) => {
      const substitutions: Record<string, string> = {
        '!': '%21',
        "'": '%27',
        '(': '%28',
        ')': '%29',
        '~': '%7E',
        '%20': '+'
      }
      return substitutions[match]
    })
  const customEncode =
    options && Object.prototype.hasOwnProperty.call(options, 'encode')
      ? options.encode
      : undefined
  const indexes =
    options && Object.prototype.hasOwnProperty.call(options, 'indexes')
      ? options.indexes
      : undefined
  const encode = customEncode
    ? (value: any) => customEncode(value, encodeFallback)
    : encodeDefault
  const visitable = (value: any): boolean => {
    if (!value || typeof value !== 'object') return false
    if (Array.isArray(value)) return true
    const proto = Object.getPrototypeOf(value)
    return (
      (proto === null ||
        proto === Object.prototype ||
        Object.getPrototypeOf(proto) === null) &&
      !Object.prototype.hasOwnProperty.call(value, Symbol.toStringTag) &&
      !Object.prototype.hasOwnProperty.call(value, Symbol.iterator)
    )
  }
  const append = (key: string, value: any) => {
    const converted =
      Object.prototype.toString.call(value) === '[object Date]'
        ? value.toISOString()
        : value
    pairs.push(`${encode(key)}=${encode(converted)}`)
  }
  const removeBrackets = (key: string) =>
    key.endsWith('[]') ? key.slice(0, -2) : key
  const renderKey = (path: string[], key: string) =>
    path.length
      ? path
          .concat(key)
          .map((part, i) =>
            i ? `[${removeBrackets(part)}]` : removeBrackets(part)
          )
          .join('')
      : key
  const build = (value: any, path: string[], depth: number) => {
    if (depth > 100) throw new Error('Query parameters are too deeply nested')
    if (ancestors.has(value))
      throw new Error(`Circular reference detected in ${path.join('.')}`)
    ancestors.add(value)
    for (const rawKey of Object.keys(value)) {
      const item = value[rawKey]
      if (item === null || item === undefined) continue
      const key = rawKey.trim()
      if (!path.length && typeof item === 'object') {
        if (key.endsWith('{}')) {
          append(key, JSON.stringify(item))
          continue
        }
        // Only expand dense own array-like indexes. Iterating a claimed length
        // before validating it would let an untrusted input exhaust resources.
        let arrayItems: any[] | undefined
        if (Array.isArray(item)) {
          if (
            key.endsWith('[]') ||
            !Object.keys(item).some((name) => {
              const index = Number(name)
              return (
                Number.isInteger(index) &&
                index >= 0 &&
                index < item.length &&
                String(index) === name &&
                visitable(item[index])
              )
            })
          )
            arrayItems = item
        } else if (key.endsWith('[]')) {
          const length = item.length
          if (
            Number.isSafeInteger(length) &&
            length >= 0 &&
            length <= 0xffffffff
          ) {
            const indexKeys = Object.getOwnPropertyNames(item).filter(
              (name) => {
                const index = Number(name)
                return (
                  Number.isInteger(index) &&
                  index >= 0 &&
                  index < length &&
                  String(index) === name
                )
              }
            )
            if (indexKeys.length === length) {
              arrayItems = indexKeys.map((name) => item[name])
            }
          }
        }
        if (arrayItems) {
          // Iterate present indexes only, so sparse arrays with huge lengths
          // cannot force a scan proportional to their claimed length.
          for (const name of Object.keys(arrayItems)) {
            const i = Number(name)
            if (
              !Number.isInteger(i) ||
              i < 0 ||
              i >= arrayItems.length ||
              String(i) !== name
            )
              continue
            const element = arrayItems[i]
            if (element !== null && element !== undefined) {
              const baseKey = removeBrackets(key)
              const arrayKey =
                indexes === true
                  ? `${baseKey}[${i}]`
                  : indexes === null
                    ? baseKey
                    : `${baseKey}[]`
              append(arrayKey, element)
            }
          }
          continue
        }
      }
      if (visitable(item)) build(item, path.concat(rawKey), depth + 1)
      else append(renderKey(path, key), item)
    }
    ancestors.delete(value)
  }
  build(params, [], 0)
  return pairs.join('&')
}

export const resolveRequestUrl = (config: HttpRequestConfig): string => {
  const combined =
    config.allowAbsoluteUrls === false && config.baseURL
      ? `${stripTrailingSlashes(config.baseURL)}/${stripLeadingSlashes(config.url || '')}`
      : combineUrls(config.baseURL, config.url)

  if (!config.params) return combined

  const serializer = (
    Object.prototype.hasOwnProperty.call(config, 'paramsSerializer')
      ? config.paramsSerializer
      : undefined
  ) as
    | SerializerOptions
    | ((params: Record<string, any>, options: SerializerOptions) => string)
    | undefined
  const options: SerializerOptions | undefined =
    typeof serializer === 'function' ? { serialize: serializer } : serializer
  // Allow explicitly supplied prototype methods, but never read a method
  // inherited from the root Object.prototype (including another realm's).
  let owner: any = options
  while (owner && !Object.prototype.hasOwnProperty.call(owner, 'serialize')) {
    const parent = Object.getPrototypeOf(owner)
    owner = parent && Object.getPrototypeOf(parent) !== null ? parent : null
  }
  const serialize = owner ? options!.serialize : undefined
  const query = serialize
    ? serialize.call(
        typeof serializer === 'function' ? undefined : options,
        config.params,
        options as SerializerOptions
      )
    : serializeParams(config.params, options)

  if (!query) return combined
  const hash = combined.indexOf('#')
  const withoutHash = hash < 0 ? combined : combined.slice(0, hash)
  return `${withoutHash}${withoutHash.includes('?') ? '&' : '?'}${query}`
}

export const captureMockReadiness = (): MockReadiness | undefined => {
  if (typeof window === 'undefined') return undefined
  const ready = (window as any).__sasjsMockReady
  if (!ready || typeof ready.then !== 'function') return undefined
  const promise = Promise.resolve(ready)
  promise.catch(() => {})
  const boot = Array.from(document.scripts).find((script) => {
    try {
      return new URL(script.src, window.location.href).pathname.endsWith(
        '/host/boot.js'
      )
    } catch {
      return false
    }
  })
  const scope = boot
    ? new URL('../', boot.src)
    : new URL('/', window.location.href)
  return { promise, scope }
}

type ReadinessListener = (value: unknown, failed: boolean) => void

interface ReadinessHub {
  subscribe: (listener: ReadinessListener) => () => void
}

// Native promises cannot unsubscribe reactions. Attach only one reaction per
// host promise, and keep removable per-request listeners in a separate hub.
const readinessHubs = new WeakMap<Promise<unknown>, ReadinessHub>()

const getReadinessHub = (promise: Promise<unknown>): ReadinessHub => {
  const existing = readinessHubs.get(promise)
  if (existing) return existing

  const listeners = new Set<ReadinessListener>()
  let outcome: { value: unknown; failed: boolean } | undefined
  const settle = (value: unknown, failed: boolean) => {
    outcome = { value, failed }
    for (const listener of listeners) listener(value, failed)
    listeners.clear()
  }
  const hub: ReadinessHub = {
    subscribe: (listener) => {
      if (outcome) {
        const settled = outcome
        Promise.resolve().then(() => listener(settled.value, settled.failed))
        return () => {}
      }
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
  readinessHubs.set(promise, hub)
  promise.then(
    (value) => settle(value, false),
    (error) => settle(error, true)
  )
  return hub
}

export const isMockTarget = (
  ready: MockReadiness | undefined,
  config: HttpRequestConfig
): boolean => {
  if (!ready || typeof window === 'undefined') return false
  const target = new URL(
    resolveRequestUrl({ ...config, params: null }),
    document.baseURI
  )
  return (
    target.origin === ready.scope.origin &&
    target.pathname.startsWith(ready.scope.pathname)
  )
}

export const waitForMockReadiness = async (
  ready: MockReadiness | undefined,
  config: HttpRequestConfig
) => {
  if (!ready || !isMockTarget(ready, config)) return
  let result: unknown
  try {
    result = await new Promise((resolve, reject) => {
      const signal = config.signal
      let unsubscribeReadiness = () => {}
      let finished = false
      const cleanup = () => {
        finished = true
        unsubscribeReadiness()
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
      }
      const onAbort = () => {
        cleanup()
        reject(new HttpError('canceled', 'ERR_CANCELED', config))
      }
      const timeout =
        typeof config.timeout === 'number' && config.timeout > 0
          ? config.timeout
          : 0
      const started = Date.now()
      const timer = setTimeout(
        () => {
          cleanup()
          if (timeout && timeout <= 120000) {
            reject(
              new MockReadinessError(
                `timeout of ${timeout}ms exceeded while waiting for mock initialization`,
                'ECONNABORTED'
              )
            )
          } else {
            reject(new MockReadinessError('Mock initialization timed out'))
          }
        },
        timeout ? Math.min(timeout, 120000) : 120000
      )
      if (signal?.aborted) return onAbort()
      signal?.addEventListener?.('abort', onAbort)
      if (finished) return
      unsubscribeReadiness = getReadinessHub(ready.promise).subscribe(
        (value, failed) => {
          if (finished) return
          cleanup()
          if (failed) {
            reject(value)
          } else {
            if (timeout)
              config.timeout = Math.max(1, timeout - (Date.now() - started))
            resolve(value)
          }
        }
      )
    })
  } catch (error) {
    if (error instanceof HttpError || error instanceof MockReadinessError)
      throw error
    throw new MockReadinessError(`Mock initialization failed: ${String(error)}`)
  }
  if (result && typeof result === 'object') {
    const value = result as {
      error?: unknown
      driveError?: unknown
      boot?: { driveError?: unknown }
    }
    const failure = value.error || value.driveError || value.boot?.driveError
    if (failure)
      throw new MockReadinessError(
        `Mock initialization failed: ${String(failure)}`
      )
  }
  return true
}
