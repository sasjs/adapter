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
import { getLogger } from '../utils/host'
import { DEFAULT_API_BASE_PATH } from '../apiBasePath'
import { getClientCredentialsForViya } from './getClientCredentialsForViya'
import { isNode } from '../utils/isNode'

type ClientTokenState = { token: string; renewAt: number }
type TokenScope = {
  result?: Promise<AuthConfig>
  callbacks: Set<OnTokensRefreshed>
  clientToken?: ClientTokenState
  legacyTokens?: { access_token?: string; refresh_token?: string }
  legacySnapshots?: WeakMap<
    object,
    { access_token?: string; refresh_token?: string }
  >
}
const tokenScopes = new WeakMap<
  object,
  WeakMap<RequestClient, Map<string, TokenScope>>
>()
const legacyBindings = new WeakMap<
  object,
  { client: RequestClient; key: string }
>()
const legacyScopes = new WeakMap<object, Map<string, TokenScope>>()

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

export function getTokens(
  requestClient: RequestClient,
  authConfig: AuthConfig,
  serverType: ServerType = ServerType.SasViya,
  onTokensRefreshed?: OnTokensRefreshed,
  apiBasePath: string = DEFAULT_API_BASE_PATH
): Promise<AuthConfig> {
  const grantType = (authConfig as AuthConfig & { grantType?: string })
    .grantType
  if (
    grantType !== undefined &&
    grantType !== 'client_credentials' &&
    grantType !== 'authorization_code'
  ) {
    return Promise.reject(new Error('Unsupported OAuth grant type'))
  }
  if (grantType === 'client_credentials' && !isNode()) {
    return Promise.reject(
      new Error('client_credentials is only supported in Node')
    )
  }
  if (grantType === 'client_credentials' && serverType !== ServerType.SasViya) {
    return Promise.reject(
      new Error('client_credentials is only supported for SAS Viya')
    )
  }
  let clients = tokenScopes.get(authConfig)
  if (!clients) tokenScopes.set(authConfig, (clients = new WeakMap()))
  let scopes = clients.get(requestClient)
  if (!scopes) clients.set(requestClient, (scopes = new Map()))
  const key = JSON.stringify([
    serverType,
    apiBasePath,
    requestClient.getBaseUrl?.() || '',
    grantType,
    authConfig.client,
    authConfig.secret
  ])
  if (grantType !== 'client_credentials') {
    const binding = legacyBindings.get(authConfig)
    const baseUrl = requestClient.getBaseUrl?.() || ''
    if (
      isNode() &&
      binding &&
      (binding.key !== key || (!baseUrl && binding.client !== requestClient))
    ) {
      return Promise.reject(
        new Error(
          'Auth config is already bound to another request client or server configuration'
        )
      )
    }
    legacyBindings.set(authConfig, { client: requestClient, key })
    // Rotating refresh tokens must be single-flight even across HTTP clients
    // that target the same server and share the same config object.
    if (baseUrl) {
      let shared = legacyScopes.get(authConfig)
      if (!shared) legacyScopes.set(authConfig, (shared = new Map()))
      scopes = shared
    }
  }
  let scope = scopes.get(key)
  if (!scope) scopes.set(key, (scope = { callbacks: new Set() }))
  if (scope.result) {
    if (onTokensRefreshed) scope.callbacks.add(onTokensRefreshed)
    return scope.result
  }
  const callbacks = scope.callbacks
  if (grantType !== 'client_credentials') {
    const snapshots =
      scope.legacySnapshots || (scope.legacySnapshots = new WeakMap())
    const snapshot = snapshots.get(authConfig)
    if (
      snapshot &&
      scope.legacyTokens &&
      authConfig.access_token === snapshot.access_token &&
      authConfig.refresh_token === snapshot.refresh_token
    ) {
      Object.assign(authConfig, scope.legacyTokens)
    }
  }
  callbacks.clear()
  if (onTokensRefreshed) callbacks.add(onTokensRefreshed)
  const notify: OnTokensRefreshed = async (tokens) => {
    for (const callback of callbacks) {
      try {
        await callback(tokens)
      } catch {
        getLogger().error('onTokensRefreshed handler failed.')
      }
    }
  }
  const result = getTokensInternal(
    requestClient,
    authConfig,
    serverType,
    notify,
    apiBasePath,
    scope
  ).then((value) => {
    tokenScopes.set(value, clients!)
    const shared = legacyScopes.get(authConfig)
    if (shared) legacyScopes.set(value, shared)
    if (grantType !== 'client_credentials') {
      legacyBindings.set(value, { client: requestClient, key })
      const tokens = {
        access_token: value.access_token,
        refresh_token: value.refresh_token
      }
      scope!.legacyTokens = tokens
      scope!.legacySnapshots!.set(authConfig, { ...tokens })
      scope!.legacySnapshots!.set(value, { ...tokens })
    }
    return value
  })
  scope.result = result
  void result
    .finally(() => {
      scope!.result = undefined
    })
    .catch(() => {})
  return result
}

async function getTokensInternal(
  requestClient: RequestClient,
  authConfig: AuthConfig,
  serverType: ServerType,
  onTokensRefreshed: OnTokensRefreshed | undefined,
  apiBasePath: string,
  scope: TokenScope
): Promise<AuthConfig> {
  const logger = getLogger()
  // Note: client/secret are NOT mutated. The sas.cli public-client fallback
  // is applied only to the refresh call itself, so a caller that round-trips
  // the returned AuthConfig into persistent storage never ends up saving
  // fabricated CLIENT/SECRET values.
  let { access_token, refresh_token } = authConfig
  const { client, secret } = authConfig

  if (
    (authConfig as AuthConfig & { grantType?: string }).grantType ===
    'client_credentials'
  ) {
    if (serverType !== ServerType.SasViya) {
      throw new Error('client_credentials is only supported for SAS Viya')
    }
    const expiry = scope.clientToken
    if (!expiry || Date.now() >= expiry.renewAt) {
      const requestedAt = Date.now()
      const tokens = await getClientCredentialsForViya(
        requestClient,
        client || '',
        secret || ''
      )
      access_token = tokens.access_token
      if (
        typeof tokens.expires_in === 'number' &&
        Number.isFinite(tokens.expires_in) &&
        tokens.expires_in > 0
      ) {
        const ttl = tokens.expires_in * 1000
        if (Date.now() >= requestedAt + ttl) {
          scope.clientToken = undefined
          throw new Error(
            'Client credentials token expired before it was received'
          )
        }
        scope.clientToken = {
          token: access_token,
          renewAt: requestedAt + ttl - Math.min(300000, ttl * 0.1)
        }
      } else {
        scope.clientToken = undefined
      }
    } else {
      access_token = expiry?.token || access_token
    }
    return { ...authConfig, client, secret, access_token } as AuthConfig
  }

  // A caller may supply only an access token; without a refresh credential,
  // let the server determine whether it is still valid.
  if (!refresh_token)
    return { ...authConfig, client, secret, access_token } as AuthConfig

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
            refresh_token!
          )
        : await refreshTokensForSasjs(
            requestClient,
            refresh_token!,
            apiBasePath
          )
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
    } catch {
      logger.error('onTokensRefreshed handler failed.')
    }
  }

  return {
    ...authConfig,
    access_token,
    refresh_token,
    client,
    secret
  } as AuthConfig
}
