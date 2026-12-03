import { RequestClient } from '../request/RequestClient'
import { getValidJson } from '../utils'
import { extractWeboutBlob } from './extractWeboutBlob'
import { serverLink } from './serverLink'

/**
 * When querying a Viya job using the Web approach (as opposed to using the APIs) with _DEBUG enabled,
 * the first response contains the log with the content in an iframe. Therefore when debug is enabled,
 * and the serverType is VIYA, and useComputeApi is null (WEB), we call this function to extract the
 * (_webout) content from the iframe.
 * @param response - first response from viya job
 * @param requestClient
 * @param serverUrl
 * @returns
 */
export const parseSasViyaDebugResponse = async (
  response: string,
  requestClient: RequestClient,
  serverUrl: string,
  accessToken?: string,
  tokenProvider?: () => Promise<string | undefined>
) => {
  // On viya 3.5, iframe is like <iframe style="width: 99%; height: 500px" src="..."></iframe>
  // On viya 4, iframe is like <iframe style="width: 99%; height: 500px; background-color:Canvas;" src=...></iframe>

  const match = response.match(
    /<iframe\s+style="width: 99%; height: 500px(?:; background-color:Canvas;)?"\s+src=(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*><\/iframe>/
  )
  const jsonUrl = match?.[1] || match?.[2] || match?.[3]

  if (jsonUrl) {
    serverLink(requestClient, jsonUrl)
    const base =
      serverUrl || (typeof location !== 'undefined' ? location.href : '')
    const url = new URL(jsonUrl, base).href
    if (requestClient.getBaseUrl?.()) serverLink(requestClient, url)
    return requestClient
      .get(
        url,
        tokenProvider ? await tokenProvider() : accessToken,
        'text/plain'
      )
      .then((res: any) => getValidJson(res.result))
  }

  // Fallback: some Viya configurations inline the webout via a
  // script-constructed Blob instead of an iframe src URL, e.g. when the
  // _debug=128 format is served on a path expecting the older _debug=131
  // iframe-URL format.
  const blobResult = extractWeboutBlob(response)
  if (blobResult !== null) return blobResult

  throw new Error(
    'Unable to find webout content - no iframe URL and no inline blob.'
  )
}
