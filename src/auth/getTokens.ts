import { AuthConfig } from './AuthConfig'
import {
  isAccessTokenExpiring,
  isRefreshTokenExpiring,
  hasTokenExpired
} from '@sasjs/utils/auth'
import { ServerType } from '@sasjs/utils/types'
import { RequestClient } from '../request/RequestClient'
import { refreshTokensForViya } from './refreshTokensForViya'
import { refreshTokensForSasjs } from './refreshTokensForSasjs'
import { tokenRequestErrorMessage } from './getTokenRequestErrorPrefix'
import { CertificateError } from '../types/errors'
import { getLogger } from '../utils/host'
import { DEFAULT_API_BASE_PATH } from '../apiBasePath'

/**
 * Callback invoked with the rotated token pair after a successful internal
 * refresh. Viya refresh tokens are single-use/rotating, so consumers that
 * persist tokens (e.g. the CLI writing `.env.{target}`) should pass a handler
 * wherever this is accepted to avoid the persisted pair going stale.
 */
export type OnTokensRefreshed = (tokens: {
  access_token: string
  refresh_token: string
}) => void | Promise<void>

type ClientCredentialsAuthConfig = Extract<
  AuthConfig,
  { grantType: 'client_credentials' }
>

const clientTokens = new WeakMap<
  object,
  {
    token: string
    expiresAt: number
    client: string
    secret: string
    baseUrl: string
    pending?: Promise<string>
  }
>()

/**
 * Returns the auth configuration for a Viya client-credentials identity,
 * requesting an access token when there is none or the held one has expired.
 * This grant has no refresh token.
 *
 * The token is also written to `authConfig.access_token`, as the user-token
 * path below does: code further down an execution chain (the job poll, for
 * one) reads the token from the shared `authConfig`, not from this return
 * value.
 *
 * A token's lifetime is counted from the moment the request was sent, so the
 * held token is dropped no later than the server's own expiry. No further
 * margin is subtracted. A response that states no `expires_in` is never held:
 * the next call requests a new token.
 * @param requestClient - the pre-configured HTTP request client
 * @param authConfig - the client ID and secret, with `grantType` set to
 * `client_credentials`
 * @param serverType - must be SASVIYA.
 */
async function getClientCredentialsTokens(
  requestClient: RequestClient,
  authConfig: ClientCredentialsAuthConfig,
  serverType: ServerType
): Promise<AuthConfig> {
  const { client, secret } = authConfig
  if (serverType !== ServerType.SasViya)
    throw new Error('Client credentials require SAS Viya')
  if (!client || !secret)
    throw new Error('Client credentials require a client and secret')
  const baseUrl = requestClient.getBaseUrl()
  let state = clientTokens.get(authConfig)
  if (
    !state ||
    state.client !== client ||
    state.secret !== secret ||
    state.baseUrl !== baseUrl
  ) {
    state = { token: '', expiresAt: 0, client, secret, baseUrl }
    clientTokens.set(authConfig, state)
  }
  let access_token: string
  if (!state.token || Date.now() >= state.expiresAt) {
    if (!state.pending) {
      const tokenState = state
      const requestedAt = Date.now()
      const pair = `${client}:${secret}`
      const url = '/SASLogon/oauth/token'
      const data = 'grant_type=client_credentials'
      const headers = {
        Authorization:
          'Basic ' +
          (typeof Buffer === 'undefined'
            ? btoa(pair)
            : Buffer.from(pair).toString('base64')),
        'Content-Type': 'application/x-www-form-urlencoded'
      }
      state.pending = requestClient
        .post<{ access_token: string; expires_in?: number }>(
          url,
          data,
          undefined,
          'application/x-www-form-urlencoded',
          headers
        )
        .catch((err) => {
          if (err instanceof CertificateError) throw err
          throw tokenRequestErrorMessage(
            err,
            'fetching access token',
            'getTokens',
            ServerType.SasViya,
            url,
            data,
            headers,
            client,
            secret
          )
        })
        .then(({ result }) => {
          if (!result?.access_token)
            throw new Error(
              'Client credentials response did not contain an access token'
            )
          const expiresAt =
            requestedAt + (Number(result.expires_in) || 0) * 1000
          if (result.expires_in != null && Date.now() >= expiresAt)
            throw new Error(
              'Client credentials access token expired before receipt'
            )
          tokenState.token = result.access_token
          tokenState.expiresAt = expiresAt
          return tokenState.token
        })
        .finally(() => {
          tokenState.pending = undefined
        })
    }
    access_token = await state.pending
  } else access_token = state.token
  authConfig.access_token = access_token
  return { ...authConfig, access_token }
}

/**
 * Returns the auth configuration, refreshing the tokens if necessary.
 * This function can only be used by Node, if a server type is SASVIYA.
 * @param requestClient - the pre-configured HTTP request client
 * @param authConfig - an object containing a client ID, secret, access token and refresh token
 * @param serverType - server type for which refreshing the tokens, defaults to SASVIYA
 * @param onTokensRefreshed - optional callback invoked with the rotated token
 * pair after a successful internal refresh.
 * @param apiBasePath - the path the SASjs API is mounted at, default `/SASjsApi`.
 * Only used for `ServerType.Sasjs`.
 */
export async function getTokens(
  requestClient: RequestClient,
  authConfig: AuthConfig,
  serverType: ServerType = ServerType.SasViya,
  onTokensRefreshed?: OnTokensRefreshed,
  apiBasePath: string = DEFAULT_API_BASE_PATH
): Promise<AuthConfig> {
  if (
    'grantType' in authConfig &&
    authConfig.grantType === 'client_credentials'
  )
    return getClientCredentialsTokens(requestClient, authConfig, serverType)

  const logger = getLogger()
  // Note: client/secret are NOT mutated. The sas.cli public-client fallback
  // is applied only to the refresh call itself, so a caller that round-trips
  // the returned AuthConfig into persistent storage never ends up saving
  // fabricated CLIENT/SECRET values.
  let { access_token, refresh_token } = authConfig
  const { client, secret } = authConfig

  // Tokens are not always decodable JWTs - some servers issue opaque tokens.
  // jwt-decode throws InvalidTokenError for these; only in that case is the
  // token treated as still valid (the server is the authority on expiry and
  // will reject a genuinely expired token on use/refresh).
  // Use a 300 s (5 min) safety margin instead of the isAccessTokenExpiring
  // default of 3600 s (1 h).  Some Viya estates issue access tokens with a
  // 1-hour TTL; with the 3600 s default a brand-new 1 h token is immediately
  // considered "expiring", causing a redundant refresh even when the CLI has
  // already refreshed the token moments earlier.  300 s is short enough that a
  // fresh 1 h token (TTL ≈ 3600 ≫ 300) is NOT considered expiring, yet long
  // enough to let a single API call complete before the token actually expires.
  // Long-running jobs are protected because pollJobState calls getTokens on
  // every poll, so a token that does expire mid-job is refreshed in-place.
  let isAccessTokenExpiringSoon = false
  try {
    isAccessTokenExpiringSoon = isAccessTokenExpiring(access_token, 300)
  } catch (e) {
    if ((e as Error).name !== 'InvalidTokenError') throw e
  }

  let isRefreshTokenExpired = false
  try {
    isRefreshTokenExpired = hasTokenExpired(refresh_token)
  } catch (e) {
    if ((e as Error).name !== 'InvalidTokenError') throw e
  }

  let isRefreshTokenExpiringSoon = false
  try {
    isRefreshTokenExpiringSoon = isRefreshTokenExpiring(refresh_token)
  } catch (e) {
    if ((e as Error).name !== 'InvalidTokenError') throw e
  }

  if (isAccessTokenExpiringSoon || isRefreshTokenExpiringSoon) {
    if (isRefreshTokenExpired) {
      const error =
        'Unable to obtain new access token. Your refresh token has expired.'

      logger.error(error)

      throw new Error(error)
    }

    logger.info('Refreshing access and refresh tokens.')

    // Tokens minted without a registered OAuth client (e.g. via the
    // password grant against the built-in public client) can still be
    // refreshed using that same secret-less client. A configured client
    // with a missing secret is treated as a public client (empty secret).
    const tokens =
      serverType === ServerType.SasViya
        ? await refreshTokensForViya(
            requestClient,
            client || 'sas.cli',
            secret || '',
            refresh_token
          )
        : await refreshTokensForSasjs(requestClient, refresh_token, apiBasePath)
    ;({ access_token, refresh_token } = tokens)

    // Viya refresh tokens are single-use/rotating. Callers throughout the
    // compute-execution chain (executeOnComputeApi, pollJobState's poll
    // loop, executeComputeJob -> executeJob, etc.) share this same
    // authConfig object by reference and call getTokens again later in the
    // same execution - update it in place so a later call in the same chain
    // refreshes with the token that was just issued, not the one that was
    // just consumed. client/secret are deliberately left untouched (see
    // note above).
    authConfig.access_token = access_token
    authConfig.refresh_token = refresh_token

    // A failing persistence handler must not turn a successful refresh into
    // an auth failure - log the error and return the fresh pair regardless.
    try {
      await onTokensRefreshed?.({ access_token, refresh_token })
    } catch (e) {
      logger.error('onTokensRefreshed handler failed:', e)
    }
  }

  return { access_token, refresh_token, client, secret }
}
