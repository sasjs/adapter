import { HttpError, HttpRequestConfig } from '../types/RequestClient'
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

export const resolveRequestUrl = (config: HttpRequestConfig): string => {
  const combined =
    config.allowAbsoluteUrls === false && config.baseURL
      ? `${stripTrailingSlashes(config.baseURL)}/${stripLeadingSlashes(config.url || '')}`
      : combineUrls(config.baseURL, config.url)

  if (!config.params) return combined

  const query = config.paramsSerializer?.serialize
    ? config.paramsSerializer.serialize(config.params)
    : (() => {
        const sp = new URLSearchParams()
        for (const [key, val] of Object.entries(config.params)) {
          if (val === undefined || val === null) continue
          sp.append(key, String(val))
        }
        return sp.toString()
      })()

  if (!query) return combined
  return `${combined}${combined.includes('?') ? '&' : '?'}${query}`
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
