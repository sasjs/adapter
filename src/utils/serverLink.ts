import { RequestClient } from '../request/RequestClient'
import { isNode } from './isNode'

/** Validate a URL supplied by the server before it is used for an API request. */
export function serverLink(client: RequestClient, href: string): string {
  if (!isNode() && !client.isDeploymentTransport?.()) return href
  if (typeof href !== 'string' || !href || /[\\\u0000-\u001f\u007f]/.test(href))
    throw new Error('Unsafe server link')
  const locationBase =
    typeof location !== 'undefined' ? location.href : undefined
  const base = client.getBaseUrl?.() || locationBase
  // Relative links in test doubles without a configured base remain relative.
  if (!base) {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href))
      throw new Error('Cannot validate absolute server link without a base URL')
    return href
  }
  const origin = new URL(base, locationBase)
  if (new URL(href, origin).origin !== origin.origin)
    throw new Error('Unsafe server link origin')
  return href
}

/** Append a path segment before the query, without bypassing origin validation. */
export function serverLinkChild(
  client: RequestClient,
  href: string,
  child: string
): string {
  const validated = serverLink(client, href)
  const absolute = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(validated)
  const base =
    client.getBaseUrl?.() ||
    (typeof location !== 'undefined' ? location.href : 'https://sasjs.invalid/')
  const url = new URL(validated, base)
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${child}`
  url.hash = ''
  const result = absolute ? url.href : `${url.pathname}${url.search}`
  return serverLink(client, result)
}
