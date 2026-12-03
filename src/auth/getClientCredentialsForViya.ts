import NodeFormData from 'form-data'
import { ServerType } from '@sasjs/utils/types'
import { RequestClient } from '../request/RequestClient'
import { isNode } from '../utils'
import { tokenRequestErrorMessage } from './getTokenRequestErrorPrefix'
import {
  markResponseReceived,
  responseWasReceived
} from '../request/responseReceived'

/** Obtain an application token; client-credentials grants do not use refresh tokens. */
export async function getClientCredentialsForViya(
  requestClient: RequestClient,
  client: string,
  secret: string
): Promise<{ access_token: string; expires_in?: number }> {
  if (!isNode())
    throw new Error(
      "Method 'getClientCredentialsForViya' can only be used by Node."
    )
  if (!client || !secret)
    throw new Error('Client credentials require a client and secret.')
  const url = '/SASLogon/oauth/token'
  const token = Buffer.from(client + ':' + secret).toString('base64')
  const headers = { Authorization: 'Basic ' + token }
  const formData = new NodeFormData()
  formData.append('grant_type', 'client_credentials')
  const response = await requestClient
    .post<{ access_token: string; expires_in?: number }>(
      url,
      formData.getBuffer(),
      undefined,
      'multipart/form-data; boundary=' + (formData as any)._boundary,
      headers,
      { maxRedirects: 0 }
    )
    .then((res) => {
      const status = (res as typeof res & { status?: number }).status
      if (status !== undefined && status >= 400) {
        throw Object.assign(
          new Error(`OAuth token request failed with HTTP ${status}`),
          {
            response: { status, data: res.result }
          }
        )
      }
      return res.result
    })
    .catch((err) => {
      const response = err?.response
      let details = response?.data
      const message = String(err instanceof Error ? err.message : err)
      if (!details && message.startsWith('Auth error: ')) {
        try {
          details = JSON.parse(message.slice('Auth error: '.length))
        } catch {}
      }
      const knownErrors = [
        'invalid_request',
        'invalid_client',
        'invalid_grant',
        'unauthorized_client',
        'unsupported_grant_type',
        'invalid_scope'
      ]
      const safeDetails =
        details && knownErrors.includes(details.error)
          ? `error: ${details.error}`
          : ''
      const sanitized = new Error(
        [
          'OAuth token request failed',
          typeof response?.status === 'number' ? `HTTP ${response.status}` : '',
          safeDetails
        ]
          .filter(Boolean)
          .join(' - ')
      )
      markResponseReceived(sanitized, responseWasReceived(err))
      throw tokenRequestErrorMessage(
        sanitized,
        'fetching access token',
        'getClientCredentialsForViya',
        ServerType.SasViya,
        url,
        formData,
        headers,
        undefined,
        secret
      )
    })
  if (
    !response ||
    typeof response.access_token !== 'string' ||
    !response.access_token
  ) {
    throw new Error(
      'Client credentials response did not contain an access token.'
    )
  }
  return response
}
