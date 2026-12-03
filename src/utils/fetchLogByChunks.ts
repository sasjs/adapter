import { RequestClient } from '../request/RequestClient'
import { prefixMessage } from '@sasjs/utils/error'
import { getLogger } from './host'
import { serverLink } from './serverLink'

/**
 * Fetches content of the log file
 * @param {object} requestClient - client object of Request Client.
 * @param {string} accessToken - an access token for an authorized user.
 * @param {string} logUrl - url of the log file.
 * @param {number} logCount- total number of log lines in file.
 * @returns an string containing log lines.
 */
export const fetchLogByChunks = async (
  requestClient: RequestClient,
  accessToken: string,
  logUrl: string,
  logCount: number,
  tokenProvider?: () => Promise<string | undefined>
): Promise<string> => {
  return await fetchLog(
    requestClient,
    accessToken,
    logUrl,
    0,
    logCount,
    tokenProvider
  )
}

/**
 * Fetches a section of the log file delineated by start and end lines
 * @param {object} requestClient - client object of Request Client.
 * @param {string} accessToken - an access token for an authorized user.
 * @param {string} logUrl - url of the log file.
 * @param {number} start - the line at which to start fetching the log.
 * @param {number} end - the line at which to stop fetching the log.
 * @returns an string containing log lines.
 */
export const fetchLog = async (
  requestClient: RequestClient,
  accessToken: string,
  logUrl: string,
  start: number,
  end: number,
  tokenProvider?: () => Promise<string | undefined>
): Promise<string> => {
  const logger = getLogger()

  let log: string = ''

  const loglimit = end < 10000 ? end : 10000
  do {
    logger.info(
      `Fetching logs from line no: ${start + 1} to ${
        start + loglimit
      } of ${end}.`
    )
    const logChunkJson = await requestClient!
      .get<any>(
        `${serverLink(requestClient, logUrl)}${logUrl.includes('?') ? '&' : '?'}start=${start}&limit=${loglimit}`,
        tokenProvider ? await tokenProvider() : accessToken
      )
      .then((res: any) => res.result)
      .catch((err) => {
        throw prefixMessage(err, 'Error while getting log. ')
      })

    if (logChunkJson.items.length === 0) break

    const logChunk = logChunkJson.items.map((i: any) => i.line).join('\n')
    log += logChunk

    start += loglimit
  } while (start < end)
  return log
}
