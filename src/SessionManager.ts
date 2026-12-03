import { Session, Context, SessionVariable, SessionState } from './types'
import { ContextSessionDeniedError, NoSessionStateError } from './types/errors'
import { asyncForEach, isUrl } from './utils'
import { prefixMessage } from '@sasjs/utils/error'
import { RequestClient } from './request/RequestClient'
import { getLogger } from './utils/host'
import { serverLink } from './utils/serverLink'
import { pathSegment } from './utils/pathSegment'
import { isNode } from './utils/isNode'
import { AuthConfig } from './auth/AuthConfig'
import { getTokens } from './auth/getTokens'
import { ServerType } from '@sasjs/utils/types'

const MAX_SESSION_COUNT = 1
// Each state request is a 30-second long poll; also bound immediate responses.
const MAX_SESSION_STATE_POLLS = 60

interface ApiErrorResponse {
  message?: string
  response?: { status?: number | string; data?: { message?: string } }
}

export class SessionManager {
  private loggedErrors: NoSessionStateError[] = []
  private sessionStateLinkError = 'Error while getting session state link. '

  constructor(
    private serverUrl: string,
    private contextName: string,
    private requestClient: RequestClient,
    private contextId?: string
  ) {
    if (serverUrl) isUrl(serverUrl)
  }

  // INFO: session pool
  private sessions: Session[] = []
  private poolToken?: string
  private poolIdentity?: string
  private poolGeneration = 0
  private disposed = false
  private warming = false
  private currentContext: Context | null = null
  private settingContext: boolean = false
  private _debug: boolean = false
  private printedSessionState = {
    printed: false,
    state: SessionState.NoState
  }

  public get debug() {
    return this._debug
  }

  public set debug(value: boolean) {
    this._debug = value
  }

  /**
   * Checks if session is valid. Session is considered valid if time since it's creation is less than 'sessionInactiveTimeout' attribute.
   * @param session - session object.
   * @returns - boolean indicating if session is valid.
   */
  private isSessionValid(session: Session): boolean {
    if (!session) return false

    const secondsSinceSessionCreation =
      (new Date().getTime() - new Date(session.creationTimeStamp).getTime()) /
      1000

    if (
      !session!.attributes ||
      secondsSinceSessionCreation >= session!.attributes.sessionInactiveTimeout
    ) {
      return false
    } else {
      return true
    }
  }

  /**
   * Removes session from pool of hot sessions.
   * @param session - session object.
   * @returns - void.
   */
  private removeSessionFromPool(session: Session): void {
    this.sessions = this.sessions.filter((ses) => ses.id !== session.id)
  }

  /**
   * Filters session pool to keep only valid sessions.
   * @param session - session object.
   * @returns - void.
   */
  private removeExpiredSessions(): void {
    this.sessions = this.sessions.filter((session) =>
      this.isSessionValid(session)
    )
  }

  /**
   * Throws set of errors as a single error.
   * @param errors - array of errors or string.
   * @param prefix - an optional final error prefix.
   * @returns - never.
   */
  private throwErrors(errors: (Error | string)[], prefix?: string): never {
    throw prefix
      ? prefixMessage(new Error(errors.join('. ')), prefix)
      : new Error(
          errors
            .map((err) =>
              (err as Error).message ? (err as Error).message : err
            )
            .join('. ')
        )
  }

  /**
   * Returns session.
   * Reuses cookie sessions in browsers and bearer sessions for a stable token.
   * @param accessToken - an optional access token.
   * @returns - a promise which resolves with a session.
   */
  async getSession(
    accessToken?: string,
    tokenProvider?: () => Promise<string | undefined>
  ) {
    return this.acquireSession(accessToken, tokenProvider, false)
  }

  /** Internal client-grant execution only: never prewarm renewable sessions. */
  async getClientGrantSession(
    accessToken: string | undefined,
    auth: AuthConfig,
    executionClient: RequestClient
  ) {
    if (!isNode() || (auth as any).grantType !== 'client_credentials')
      throw new Error('Expected a Node client credentials grant')
    if (executionClient !== this.requestClient)
      throw new Error('Session manager uses a different request client')
    const client = auth.client,
      secret = auth.secret
    const assertTransport = this.requestClient.captureTransport?.()
    const assertOwner = () => {
      assertTransport?.()
      if (
        (auth as any).grantType !== 'client_credentials' ||
        auth.client !== client ||
        auth.secret !== secret
      )
        throw new Error('Compute operation credentials changed')
    }
    const provider = async () => {
      assertOwner()
      const token = (
        await getTokens(this.requestClient, auth, ServerType.SasViya)
      ).access_token
      assertOwner()
      return token
    }
    const session = await this.acquireSession(accessToken, provider, true)
    assertOwner()
    return session
  }

  private async acquireSession(
    accessToken: string | undefined,
    tokenProvider: (() => Promise<string | undefined>) | undefined,
    disablePool: boolean
  ) {
    // Preserve legacy browser cookie pooling; Node cookie identities are not keyed.
    const canPool =
      !disablePool &&
      (!!accessToken || (!isNode() && !tokenProvider)) &&
      !this.disposed
    const identity = canPool
      ? accessToken
        ? `bearer:${accessToken}`
        : 'browser-cookie'
      : undefined
    if (this.poolIdentity !== identity) {
      this.poolGeneration++
      const stale = this.sessions.splice(0)
      const oldToken = this.poolToken
      for (const session of stale)
        void this.clearSession(session.id, oldToken).catch(() => {})
    }
    this.poolIdentity = identity
    this.poolToken = canPool ? accessToken : undefined
    this.removeExpiredSessions()
    if (canPool && this.sessions.length) {
      const session = this.sessions.shift()!
      this.prewarm(accessToken, tokenProvider)
      return session
    }
    if (canPool && !isNode() && !accessToken && !tokenProvider)
      this.prewarm(undefined)
    const isolated = new SessionManager(
      this.serverUrl,
      this.contextName,
      this.requestClient,
      this.contextId
    )
    isolated.debug = this.debug
    const sessionToken =
      tokenProvider && !disablePool && isNode()
        ? async () => {
            const current = await tokenProvider()
            if (current !== accessToken)
              throw new Error('Token changed while creating session')
            return current
          }
        : tokenProvider || accessToken
    const session = await isolated.createAndWaitForSession(
      sessionToken,
      disablePool
    )
    if (canPool && this.poolIdentity === identity)
      this.prewarm(accessToken, tokenProvider)
    return session
  }

  /** Discard unused sessions and prevent in-flight work from warming this pool. */
  dispose(): void {
    this.disposed = true
    this.poolGeneration++
    const token = this.poolToken
    this.poolToken = undefined
    this.poolIdentity = undefined
    for (const session of this.sessions.splice(0))
      void this.clearSession(session.id, token).catch(() => {})
  }

  private prewarm(
    token: string | undefined,
    tokenProvider?: () => Promise<string | undefined>
  ) {
    if (this.warming || this.sessions.length) return
    this.warming = true
    const generation = this.poolGeneration
    const worker = new SessionManager(
      this.serverUrl,
      this.contextName,
      this.requestClient,
      this.contextId
    )
    worker.debug = this.debug
    const stableToken = tokenProvider
      ? async () => {
          const current = await tokenProvider()
          if (current !== token)
            throw new Error('Token changed while prewarming session')
          return current
        }
      : token
    void worker
      .createAndWaitForSession(stableToken)
      .then(async (session) => {
        if (
          this.poolGeneration === generation &&
          this.poolToken === token &&
          !this.sessions.length
        )
          this.sessions.push(session)
        else await worker.clearSession(session.id, token).catch(() => {})
      })
      .catch(() => {})
      .finally(() => {
        this.warming = false
      })
  }

  /**
   * Returns error message based on the response from SAS API.
   * @param err - an optional access token.
   * @param accessToken - an optional access token.
   * @returns - an error message.
   */
  private getErrorMessage(
    err: ApiErrorResponse,
    url: string,
    method: 'GET' | 'POST' | 'DELETE'
  ) {
    const status = err?.response?.status ?? 'unknown'
    const message =
      err?.response?.data?.message ??
      err?.message ??
      (typeof err === 'string' ? err : '')
    return `${method} request to ${url} failed with status code ${status}. ${message}`
  }

  /**
   * Deletes session.
   * @param id - a session id.
   * @param accessToken - an optional access token.
   * @returns - a promise which resolves when session is deleted.
   */
  async clearSession(id: string, accessToken?: string): Promise<void> {
    const url = `/compute/sessions/${pathSegment(id)}`

    return await this.requestClient
      .delete<Session>(url, accessToken)
      .then(() => {
        this.sessions = this.sessions.filter((s) => s.id !== id)
      })
      .catch((err: ApiErrorResponse) => {
        throw prefixMessage(
          this.getErrorMessage(err, url, 'DELETE'),
          'Error while deleting session. '
        )
      })
  }

  /**
   * Creates sessions in amount equal to MAX_SESSION_COUNT.
   * @param accessToken - an optional access token.
   * @returns - a promise which resolves when required amount of sessions is created.
   */
  private async createSessions(accessToken?: string): Promise<void> {
    const errors: (Error | string)[] = []

    if (!this.sessions.length) {
      await asyncForEach(new Array(MAX_SESSION_COUNT), async () => {
        await this.createAndWaitForSession(accessToken).catch((err) => {
          errors.push(err)
        })
      })
    }

    if (errors.length) {
      this.throwErrors(errors, 'Error while creating session. ')
    }
  }

  /**
   * Waits for the current context to be set.
   * @returns - a promise which resolves when current context is set.
   */
  private async waitForCurrentContext(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setInterval(() => {
        if (this.currentContext) {
          this.settingContext = false

          clearInterval(timer)

          resolve()
        }
      }, 100)
    })
  }

  /**
   * Creates and waits for session to be ready.
   * @param accessToken - an optional access token.
   * @returns - a promise which resolves with a session.
   */
  private async createAndWaitForSession(
    accessToken?: string | (() => Promise<string | undefined>),
    renewableOwner = false
  ): Promise<Session> {
    const assertTransport = isNode()
      ? this.requestClient.captureTransport?.()
      : undefined
    if (!this.currentContext) {
      if (!this.settingContext) {
        await this.setCurrentContext(accessToken)
      } else {
        await this.waitForCurrentContext()
      }
    }

    const url = `${this.serverUrl}/compute/contexts/${pathSegment(this.currentContext!.id)}/sessions`

    const creationToken = await this.resolveToken(accessToken)
    const { result: createdSession, etag } = await this.requestClient
      .post<Session>(url, {}, creationToken)
      .catch((err: any) => {
        // Preserve the actual error (including 401 / token renewal errors) rather
        // than deriving a status from a possibly absent response.
        if (err?.response?.status === 403 && !err.sasjsCsrfRetried)
          throw new ContextSessionDeniedError()
        if (err instanceof Error || !err?.response)
          throw prefixMessage(err, 'Error while creating session. ')
        throw prefixMessage(
          this.getErrorMessage(err, url, 'POST'),
          'Error while creating session. '
        )
      })

    try {
      if (
        !createdSession ||
        typeof createdSession.id !== 'string' ||
        !createdSession.id
      )
        throw new Error('Invalid session creation response.')
      pathSegment(createdSession.id)
      createdSession.etag = etag
      const stateLink = Array.isArray(createdSession.links)
        ? createdSession.links.find((link) => link.rel === 'state')
        : undefined
      if (!stateLink) throw this.sessionStateLinkError
      createdSession.stateUrl = serverLink(this.requestClient, stateLink.href)
      const state = await this.waitForSession(createdSession, etag, accessToken)
      if (state !== SessionState.Idle)
        throw new Error('Session did not become ready.')
      // A provider may change while the final HTTP response is in flight.
      // Revalidate before releasing the session; renewable owners validate
      // credential identity rather than comparing individual bearer tokens.
      if (typeof accessToken === 'function')
        await this.resolveToken(accessToken)
      assertTransport?.()
    } catch (error) {
      let cleanupToken: string | undefined
      let cleanupAllowed = true
      if (renewableOwner) {
        try {
          cleanupToken = await this.resolveToken(accessToken)
        } catch {
          // A changed owner/transport is indistinguishable from renewal failure.
          cleanupAllowed = false
        }
      } else if (typeof accessToken !== 'function' || !isNode()) {
        cleanupToken = await this.resolveToken(accessToken).catch(
          () => undefined
        )
      }
      if (
        cleanupAllowed &&
        createdSession &&
        typeof createdSession.id === 'string' &&
        createdSession.id &&
        (typeof accessToken !== 'function' || cleanupToken || creationToken)
      ) {
        try {
          assertTransport?.()
          await this.clearSession(
            createdSession.id,
            cleanupToken || creationToken
          )
        } catch {}
      }
      throw error
    }

    this.sessions.push(createdSession)

    return createdSession
  }

  /**
   * Sets current context.
   * @param accessToken - an optional access token.
   * @returns - a promise which resolves when current context is set.
   */
  private async setCurrentContext(
    accessToken?: string | (() => Promise<string | undefined>)
  ): Promise<void> {
    if (!this.currentContext) {
      if (this.contextId) {
        this.currentContext = {
          id: this.contextId,
          name: this.contextName
        } as Context
        return
      }
      const url = `${this.serverUrl}/compute/contexts?limit=10000`

      this.settingContext = true

      const { result: contexts } = await this.requestClient
        .get<{
          items: Context[]
        }>(url, await this.resolveToken(accessToken))
        .catch((err: ApiErrorResponse) => {
          throw prefixMessage(
            this.getErrorMessage(err, url, 'GET'),
            `Error while getting list of contexts. `
          )
        })

      const contextsList =
        contexts && contexts.items && contexts.items.length
          ? contexts.items
          : []

      const currentContext = contextsList.find(
        (c: any) => c.name === this.contextName
      )

      if (!currentContext) {
        throw new Error(
          `The context '${this.contextName}' was not found on the server ${this.serverUrl}.`
        )
      }

      this.currentContext = currentContext

      Promise.resolve()
    }
  }

  /**
   * Waits for session to be ready.
   * @param session - a session object.
   * @param etag - an etag that can be a string or null.
   * @param accessToken - an optional access token.
   * @returns - a promise which resolves with a session state.
   */
  private async waitForSession(
    session: Session,
    etag: string | null,
    accessToken?: string | (() => Promise<string | undefined>)
  ): Promise<string> {
    let { state: sessionState } = session
    const { stateUrl } = session
    const logger = getLogger()
    let pollCount = 0

    while (
      sessionState === SessionState.Pending ||
      sessionState === SessionState.Running ||
      sessionState === SessionState.NoState
    ) {
      if (pollCount++ >= MAX_SESSION_STATE_POLLS)
        throw new Error('Session did not become ready: polling limit reached.')
      if (stateUrl) {
        if (this.debug && !this.printedSessionState.printed) {
          logger.info('Polling session state.')

          this.printedSessionState.printed = true
        }

        const href = serverLink(this.requestClient, stateUrl)
        const target = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)
          ? href
          : `${this.serverUrl}${href.startsWith('/') ? '' : '/'}${href}`
        const url = `${target}${target.includes('?') ? '&' : '?'}wait=30`

        const {
          result: state,
          responseStatus,
          etag: stateEtag
        } = await this.getSessionState(url, etag, accessToken).catch((err) => {
          throw prefixMessage(err, 'Error while waiting for session. ')
        })

        // A 304 has no representation: keep the last state and validator.
        if (responseStatus === 304) continue
        // A 200 without a validator must not reuse the previous one.
        etag = stateEtag || null
        sessionState = state.trim() as SessionState

        if (this.debug && this.printedSessionState.state !== sessionState) {
          logger.info('Session state changed.')

          this.printedSessionState.state = sessionState
          this.printedSessionState.printed = false
        }

        if (!sessionState) {
          const stateError = new NoSessionStateError(
            responseStatus,
            this.serverUrl + stateUrl,
            session.links.find((l: any) => l.rel === 'log')?.href as string
          )

          if (
            !this.loggedErrors.find(
              (err: NoSessionStateError) =>
                err.serverResponseStatus === stateError.serverResponseStatus
            )
          ) {
            this.loggedErrors.push(stateError)

            logger.info(
              `Session state unavailable (HTTP ${Number(responseStatus) || 0}).`
            )
          }

          continue
        }

        this.loggedErrors = []
      } else {
        throw this.sessionStateLinkError
      }
    }
    this.loggedErrors = []
    return sessionState
  }

  /**
   * Gets session state.
   * @param url - a URL to get session state.
   * @param etag - an etag string.
   * @param accessToken - an optional access token.
   * @returns - a promise which resolves with a result string and response status.
   */
  private async getSessionState(
    url: string,
    etag: string | null,
    accessToken?: string | (() => Promise<string | undefined>)
  ): Promise<{
    result: string
    responseStatus: number
    etag: string | undefined
  }> {
    return await this.requestClient
      .get(
        url,
        await this.resolveToken(accessToken),
        'text/plain',
        etag ? { 'If-None-Match': etag } : {}
      )
      .then((res) => ({
        result: res.result as SessionState,
        responseStatus: res.status,
        etag: res.etag
      }))
      .catch((err) => {
        throw prefixMessage(
          this.getErrorMessage(err, url, 'GET'),
          'Error while getting session state. '
        )
      })
  }

  private resolveToken(token?: string | (() => Promise<string | undefined>)) {
    return typeof token === 'function' ? token() : Promise.resolve(token)
  }

  /**
   * Gets variable.
   * @param sessionId - a session id.
   * @param variable - a variable string.
   * @param accessToken - an optional access token.
   * @returns - a promise which resolves with a result that confirms to SessionVariable interface, etag string and status code.
   */
  async getVariable(
    sessionId: string,
    variable: string,
    accessToken?: string
  ): Promise<{
    result: SessionVariable
    etag: string
    status: number
  }> {
    const url = `${this.serverUrl}/compute/sessions/${pathSegment(sessionId)}/variables/${pathSegment(variable)}`

    return await this.requestClient
      .get<SessionVariable>(url, accessToken)
      .catch((err) => {
        throw prefixMessage(
          this.getErrorMessage(err, url, 'GET'),
          `Error while fetching session variable '${variable}'. `
        )
      })
  }
}
