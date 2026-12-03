import type * as https from 'https'
import { AxiosInstance, AxiosRequestConfig } from 'axios'
import { wrapper } from 'axios-cookiejar-support'
import * as tough from 'tough-cookie'
import { prefixMessage } from '@sasjs/utils/error'
import { RequestClient, throwIfError } from './RequestClient'
import { CsrfToken } from '..'
import { JobExecutionError, UnsafeRedirectError } from '../types/errors'
import { getLogger } from '../utils/host'

let hasWarnedAboutSas9Login = false

/**
 * Warns once per process rather than per request: a job that runs repeatedly
 * through the SAS 9 credential path should not repeat this on every call, and
 * a single line is enough for the reader to find the README note.
 */
const warnDeprecatedSas9Login = () => {
  if (hasWarnedAboutSas9Login) return
  hasWarnedAboutSas9Login = true

  getLogger().warn(
    'The SAS 9 username / password login is deprecated and will be removed in a future major version. It appends the credentials to the _program query string, which SAS 9 only accepts when the platform is configured to allow URL credentials.'
  )
}

/**
 * Specific request client for SAS9 in Node.js environments.
 * Handles redirects and cookie management.
 */
/**
 * The cookie wrapper carries its jar on the request config, and axios types
 * `defaults` as a separate shape, so the property is named here rather than
 * relied on through the package's module augmentation.
 */
const jarredDefaults = (
  client: AxiosInstance
): AxiosInstance['defaults'] & { jar?: tough.CookieJar } =>
  client.defaults as AxiosInstance['defaults'] & { jar?: tough.CookieJar }

export class Sas9RequestClient extends RequestClient {
  constructor(baseUrl: string, httpsAgentOptions?: https.AgentOptions) {
    super(baseUrl, httpsAgentOptions)
    this.allowSas9ManualRedirect = true
    this.httpClient.defaults.maxRedirects = 0
    this.httpClient.defaults.validateStatus = (status) =>
      status >= 200 && status < 303

    if (wrapper) {
      // the published signature is a union over axios's two declaration files,
      // which TypeScript resolves as distinct types here; the call is unchanged
      ;(wrapper as (client: AxiosInstance) => AxiosInstance)(this.httpClient)
      jarredDefaults(this.httpClient).jar = new tough.CookieJar()
    }
  }

  public resetInMemoryAuthState() {
    super.resetInMemoryAuthState()
    const jar = jarredDefaults(this.httpClient).jar

    if (jar) jar.removeAllCookiesSync()
  }

  /**
   * Logs into SAS 9 by appending the credentials to a `_program` call.
   *
   * @deprecated The credentials travel in the query string, and SAS 9 only
   * accepts them when the platform is configured to allow URL credentials -
   * which is why this was never usable without a server-side change. There is
   * no drop-in replacement for the mechanism itself; it will be removed in a
   * future major version, so new work should not depend on it.
   */
  public async login(username: string, password: string, jobsPath: string) {
    if (username && password) warnDeprecatedSas9Login()

    const codeInjectorPath = `/User Folders/${username}/My Folder/sasjs/runner`
    const jar = jarredDefaults(this.httpClient).jar

    if (jar) {
      jar.removeAllCookies()
      await this.get(
        `${jobsPath}?_program=${codeInjectorPath}&_username=${username}&_password=${password}`,
        undefined,
        'text/plain'
      )
    }
  }

  /**
   * A 302 is followed by hand rather than by axios (maxRedirects is 0), and the
   * request carries the access token, so the token would otherwise travel to
   * whatever host the response names. Only a redirect to the origin of the
   * request is followed.
   *
   * Resolving against `url` and `baseUrl` is what makes the check hold for
   * every form a Location can take: a relative path or a protocol-relative
   * value resolves to the origin it was resolved against, and an absolute one
   * that leaves it is refused. The Location is passed through unchanged, so a
   * same-origin redirect behaves exactly as it did before.
   */
  private assertSafeRedirect(location: string | undefined, url: string) {
    if (!location) {
      throw new UnsafeRedirectError(
        url,
        'the response carried no Location header'
      )
    }

    const requested = new URL(url, this.baseUrl)
    const target = new URL(location, requested)

    if (target.origin !== requested.origin) {
      throw new UnsafeRedirectError(
        url,
        `${target.origin} is not the origin of the request`,
        location
      )
    }
  }

  public async get<T>(
    url: string,
    accessToken: string | undefined,
    contentType: string = 'application/json',
    overrideHeaders: { [key: string]: string | number } = {},
    debug: boolean = false,
    csrfRetried: boolean = false,
    csrfAuthorization?: string | null,
    redirectCount: number = 0
  ): Promise<{ result: T; etag: string; status: number }> {
    const assertTransport = this.captureTransport()
    this.assertUniqueAuthorization(
      this.getHeaders(accessToken, contentType, overrideHeaders),
      overrideHeaders
    )
    const headers = {
      ...this.getHeaders(accessToken, contentType, overrideHeaders),
      ...overrideHeaders
    }

    const requestConfig: AxiosRequestConfig & {
      sasjsCsrfAuthorization?: string | null
    } = {
      headers,
      responseType: contentType === 'text/plain' ? 'text' : 'json',
      withXSRFToken: true,
      sasjsCsrfAuthorization: csrfAuthorization
    }
    if (contentType === 'text/plain') {
      requestConfig.transformResponse = undefined
    }

    return this.httpClient
      .get<T>(url, requestConfig)
      .then((response) => {
        assertTransport()
        if (response.status === 302) {
          const location = response.headers['location']
          this.assertSafeRedirect(location, url)

          if (redirectCount >= 10) throw new Error('Too many SAS 9 redirects')
          // Headers used to answer a challenge belong to the original bearer.
          // A redirect remains same-origin and retains that bearer.
          return this.get(
            location,
            accessToken,
            contentType,
            overrideHeaders,
            debug,
            csrfRetried,
            csrfAuthorization,
            redirectCount + 1
          )
        }
        throwIfError(response)
        return this.parseResponse<T>(response)
      })
      .catch(async (e: any) => {
        if (e instanceof JobExecutionError) throw e

        return await this.handleError(
          e,
          (
            retried: boolean,
            challenge?: CsrfToken,
            expectedAuthorization?: string | null
          ) =>
            this.get<T>(
              url,
              accessToken,
              contentType,
              {
                ...overrideHeaders,
                ...(challenge
                  ? { [challenge.headerName]: challenge.value }
                  : {})
              },
              debug,
              retried,
              expectedAuthorization,
              redirectCount
            ).catch((err) => {
              throw prefixMessage(
                err,
                'Error while executing handle error callback. '
              )
            }),
          debug,
          csrfRetried,
          assertTransport
        ).catch((err) => {
          throw prefixMessage(err, 'Error while handling error. ')
        })
      })
  }

  public async post<T>(
    url: string,
    data: any,
    accessToken: string | undefined,
    contentType = 'application/json',
    overrideHeaders: { [key: string]: string | number } = {},
    additionalSettings: { [key: string]: string | number } = {},
    csrfRetried: boolean = false,
    csrfAuthorization?: string | null
  ): Promise<{ result: T; etag: string }> {
    const assertTransport = this.captureTransport()
    this.assertUniqueAuthorization(
      this.getHeaders(accessToken, contentType, overrideHeaders),
      overrideHeaders
    )
    const headers = {
      ...this.getHeaders(accessToken, contentType, overrideHeaders),
      ...overrideHeaders
    }

    return this.httpClient
      .post<T>(url, data, {
        headers,
        withXSRFToken: true,
        sasjsCsrfAuthorization: csrfAuthorization
      } as any)
      .then(async (response) => {
        assertTransport()
        if (response.status === 302) {
          const location = response.headers['location']
          this.assertSafeRedirect(location, url)

          // 302 changes POST to GET; do not forward body-specific headers.
          // Keep authorization for an explicit bearer and the operation budget.
          return await this.get(
            location,
            accessToken,
            contentType,
            {},
            false,
            csrfRetried,
            csrfAuthorization,
            1
          )
        }
        throwIfError(response)
        return this.parseResponse<T>(response)
      })
      .catch(async (e: any) => {
        if (data && typeof data.pipe === 'function') throw e
        return await this.handleError(
          e,
          (
            retried: boolean,
            challenge?: CsrfToken,
            expectedAuthorization?: string | null
          ) =>
            this.post<T>(
              url,
              data,
              accessToken,
              contentType,
              {
                ...overrideHeaders,
                ...(challenge
                  ? { [challenge.headerName]: challenge.value }
                  : {})
              },
              additionalSettings,
              retried,
              expectedAuthorization
            ),
          false,
          csrfRetried,
          assertTransport
        )
      })
  }
}
