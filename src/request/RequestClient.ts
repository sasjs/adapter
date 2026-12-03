import {
  AxiosError,
  AxiosInstance,
  AxiosRequestConfig,
  AxiosResponse
} from 'axios'
import type * as https from 'https'
import { CsrfToken } from '..'
import { isAuthorizeFormRequired, isLogInRequired } from '../auth'
import {
  AuthorizeError,
  LoginRequiredError,
  NotFoundError,
  InternalServerError,
  JobExecutionError,
  CertificateError,
  RefreshTokenRejectedError
} from '../types/errors'
import { SASjsRequest, HttpClient, VerboseMode } from '../types'
import { parseWeboutResponse } from '../utils/parseWeboutResponse'
import { prefixMessage } from '@sasjs/utils/error'
import { SAS9AuthError } from '../types/errors/SAS9AuthError'
import {
  parseGeneratedCode,
  parseSourceCode,
  createAxiosInstance
} from '../utils'
import { InvalidSASjsCsrfError } from '../types/errors/InvalidSASjsCsrfError'
import { getLogger, inspectValue } from '../utils/host'
import { markResponseReceived, responseWasReceived } from './responseReceived'
import { isNode } from '../utils/isNode'
import { captureMockReadiness, installMockReadinessGate } from './mockReadiness'
import { MockReadinessError } from '../types/errors/MockReadinessError'

export class RequestClient implements HttpClient {
  private requests: SASjsRequest[] = []
  private requestsLimit: number = 10
  private httpInterceptor?: number
  private verboseMode: VerboseMode = false

  protected csrfToken: CsrfToken = { headerName: '', value: '' }
  protected fileUploadCsrfToken: CsrfToken | undefined
  // Cache one authenticated identity, retaining only a digest, never the credential.
  private csrfIdentity?: string
  private csrfIdentityToken?: CsrfToken
  private fileCsrfIdentityToken?: CsrfToken
  private csrfGeneration = 0
  private transportGeneration = 0
  protected httpClient!: AxiosInstance
  private isRecoveringFromNetworkError = false
  private deploymentTransport = false
  protected allowSas9ManualRedirect = false
  private mockReadiness = captureMockReadiness()

  constructor(
    protected baseUrl: string,
    httpsAgentOptions?: https.AgentOptions,
    requestsLimit?: number,
    verboseMode?: VerboseMode
  ) {
    this.createHttpClient(baseUrl, httpsAgentOptions)

    if (requestsLimit) this.requestsLimit = requestsLimit

    if (verboseMode) {
      this.setVerboseMode(verboseMode)
    }
  }

  public setConfig(baseUrl: string, httpsAgentOptions?: https.AgentOptions) {
    this.transportGeneration++
    this.clearCsrfTokens()
    this.baseUrl = baseUrl
    this.deploymentTransport = false
    this.createHttpClient(baseUrl, httpsAgentOptions)
  }

  public saveLocalStorageToken(accessToken: string, refreshToken: string) {
    localStorage.setItem('accessToken', accessToken)
    localStorage.setItem('refreshToken', refreshToken)
  }

  public getCsrfToken(type: 'general' | 'file' = 'general') {
    return type === 'file' ? this.fileUploadCsrfToken : this.csrfToken
  }

  public clearCsrfTokens() {
    this.csrfToken = { headerName: '', value: '' }
    this.fileUploadCsrfToken = { headerName: '', value: '' }
    this.csrfIdentity = undefined
    this.csrfIdentityToken = undefined
    this.fileCsrfIdentityToken = undefined
    this.csrfGeneration++
  }

  public clearLocalStorageTokens() {
    localStorage.setItem('accessToken', '')
    localStorage.setItem('refreshToken', '')
  }

  public resetInMemoryAuthState() {
    this.transportGeneration++
    this.clearCsrfTokens()
    if (typeof localStorage !== 'undefined') {
      this.clearLocalStorageTokens()
    }
    if (typeof document !== 'undefined') {
      this.clearAllCookies()
    }
  }

  private clearAllCookies() {
    const cookies = document.cookie.split(';')
    for (const cookie of cookies) {
      const name = cookie.split('=')[0].trim()
      if (!name) continue
      document.cookie = `${name}=; Max-Age=0; Path=/;`
    }
  }

  public copyCsrfFrom(source: RequestClient) {
    const locationBase =
      typeof location !== 'undefined' ? location.href : undefined
    const targetUrl = new URL(
      this.getBaseUrl() || locationBase || '',
      locationBase
    )
    const sourceUrl = new URL(
      source.getBaseUrl() || locationBase || '',
      locationBase
    )
    if (targetUrl.origin !== sourceUrl.origin)
      throw new Error('Cannot copy cross-origin CSRF state')
    this.csrfToken = { ...source.csrfToken }
    this.csrfIdentity = source.csrfIdentity
    this.csrfIdentityToken = source.csrfIdentityToken && {
      ...source.csrfIdentityToken
    }
    this.fileCsrfIdentityToken = source.fileCsrfIdentityToken && {
      ...source.fileCsrfIdentityToken
    }
    this.csrfGeneration++
  }

  /** Restrict a dedicated deployment client to its origin and prohibit redirects. */
  public restrictDeploymentTransport() {
    const locationBase =
      typeof location !== 'undefined' ? location.href : undefined
    const base = new URL(this.getBaseUrl() || locationBase || '', locationBase)
    this.httpClient.defaults.maxRedirects = 0
    if (!isNode()) {
      if (
        typeof Request === 'undefined' ||
        new Request(base.href, { redirect: 'error' }).redirect !== 'error'
      )
        throw new Error('Safe deployment requires fetch redirect support')
      this.httpClient.defaults.adapter = 'fetch'
      ;(this.httpClient.defaults as any).fetchOptions = { redirect: 'error' }
    }
    this.httpClient.interceptors.request.use((config) => {
      if (
        config.data &&
        typeof config.data.getBuffer === 'function' &&
        typeof config.data.getBoundary === 'function'
      ) {
        const boundary = config.data.getBoundary()
        config.data = config.data.getBuffer()
        config.headers.set(
          'Content-Type',
          `multipart/form-data; boundary=${boundary}`
        )
      }
      const url = new URL(config.url || '', config.baseURL || base.href)
      if (
        url.origin !== base.origin ||
        /[\\\u0000-\u001f\u007f]/.test(config.url || '')
      )
        throw new Error('Unsafe deployment request URL')
      return config
    })
    this.deploymentTransport = true
  }

  public isDeploymentTransport() {
    return this.deploymentTransport
  }

  public getBaseUrl() {
    return this.httpClient.defaults.baseURL || ''
  }

  public captureTransport() {
    const generation = this.transportGeneration
    return () => {
      if (generation !== this.transportGeneration)
        throw new Error('Request canceled because server configuration changed')
    }
  }

  // Axios normalizes header casing during merge, so reject ambiguity first.
  protected assertUniqueAuthorization(...sources: any[]) {
    if (!isNode() && !this.deploymentTransport) return
    let count = 0
    const visit = (value: any) => {
      if (!value || typeof value !== 'object') return
      for (const [name, item] of Object.entries(value)) {
        if (name.toLowerCase() === 'authorization') count++
        else if (
          [
            'common',
            'get',
            'post',
            'put',
            'patch',
            'delete',
            'head',
            'options'
          ].includes(name.toLowerCase())
        )
          visit(item)
      }
    }
    sources.forEach(visit)
    if (count > 1)
      throw new Error('Duplicate Authorization headers are not allowed')
  }

  /**
   * this method returns all requests, an array of SASjsRequest type
   * @returns SASjsRequest[]
   */
  public getRequests = () => this.requests

  /**
   * this method clears the requests array, i.e set to empty
   */
  public clearRequests = () => {
    this.requests = []
  }

  /**
   * this method appends the response from sasjs request to requests array
   * @param response - response from sasjs request
   * @param program - name of program
   * @param debug - a boolean that indicates whether debug was enabled or not
   */
  public appendRequest(response: any, program: string, debug: boolean) {
    let sourceCode = ''
    let generatedCode = ''
    let sasWork = null

    if (debug) {
      if (response?.log) {
        sourceCode = parseSourceCode(response.log)
        generatedCode = parseGeneratedCode(response.log)

        if (response?.result) {
          sasWork = response.result.WORK
        } else {
          sasWork = response.log
        }
      } else if (response?.result) {
        // We parse only if it's a string, otherwise it would throw error
        if (typeof response.result === 'string') {
          sourceCode = parseSourceCode(response.result)
          generatedCode = parseGeneratedCode(response.result)
        }

        sasWork = response.result.WORK
      }
    }

    const stringifiedResult =
      typeof response?.result === 'string'
        ? response?.result
        : JSON.stringify(response?.result, null, 2)

    this.requests.push({
      logFile: response?.log || stringifiedResult || response,
      serviceLink: program,
      timestamp: new Date(),
      sourceCode,
      generatedCode,
      SASWORK: sasWork
    })

    if (this.requests.length > this.requestsLimit) {
      this.requests.splice(0, 1)
    }
  }

  public async get<T>(
    url: string,
    accessToken: string | undefined,
    contentType: string = 'application/json',
    overrideHeaders: { [key: string]: string | number } = {},
    debug: boolean = false,
    csrfRetried: boolean = false,
    csrfAuthorization?: string | null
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
        throwIfError(response)

        return this.parseResponse<T>(response)
      })
      .catch(async (e: any) => {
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
              expectedAuthorization
            ).catch((err) => {
              throw prefixMessage(
                err,
                'Error while executing handle error callback. '
              )
            }),
          debug,
          csrfRetried,
          assertTransport
        )
      })
  }

  /** Node-only legacy authentication redirects. Never replay a credential POST. */
  private async authRequest<T>(
    url: string,
    data?: string
  ): Promise<{ result: T; etag: string; status: number }> {
    const assertTransport = this.captureTransport()
    if (!isNode()) {
      const result =
        data === undefined
          ? await this.get<T>(url, undefined, 'text/plain')
          : await this.post<T>(url, data, undefined, 'text/plain', {
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: '*/*'
            })
      return result as { result: T; etag: string; status: number }
    }
    const base = new URL(this.getBaseUrl())
    let target = new URL(url, base)
    let body = data
    for (let i = 0; i <= 10; i++) {
      assertTransport()
      if (
        target.origin !== base.origin ||
        target.username ||
        target.password ||
        /[\\\u0000-\u001f\u007f]/.test(target.href)
      )
        throw new Error('Unsafe authentication redirect')
      const headers = this.getHeaders(undefined, 'text/plain')
      if (body !== undefined)
        headers['Content-Type'] = 'application/x-www-form-urlencoded'
      const response = await this.httpClient.request<T>({
        url: target.href,
        method: body === undefined ? 'GET' : 'POST',
        data: body,
        headers,
        responseType: 'text',
        transformResponse: undefined,
        withXSRFToken: true,
        sasjsAuthRedirect: true
      } as any)
      assertTransport()
      if ([301, 302, 303].includes(response.status)) {
        const location = response.headers['location']
        if (!location || /[\\\u0000-\u001f\u007f]/.test(location))
          throw new Error('Unsafe authentication redirect')
        target = new URL(location, target)
        body = undefined
        continue
      }
      if (response.status >= 400) throwIfError(response)
      return this.parseResponse<T>(response)
    }
    throw new Error('Too many authentication redirects')
  }

  public authGet<T>(url: string) {
    return this.authRequest<T>(url)
  }
  public authPost<T>(url: string, data: string) {
    return this.authRequest<T>(url, data)
  }

  /**
   * @param contentType  Newer version of Axios is more strict so if you don't
   * set the contentType to `form data` while sending a FormData object
   * application/json will be used by default, axios won’t treat it as FormData.
   * Instead, it serializes data as JSON—resulting in a payload like
   * {"sometable":{}} and we lose the multipart/form-data formatting.
   */
  public async post<T>(
    url: string,
    data: any,
    accessToken: string | undefined,
    contentType = 'application/json',
    overrideHeaders: { [key: string]: string | number } = {},
    additionalSettings: { [key: string]: string | number } = {},
    csrfRetried: boolean = false,
    csrfAuthorization?: string | null
  ): Promise<{ result: T; etag: string; status?: number }> {
    const assertTransport = this.captureTransport()
    const settingsHeaders = (additionalSettings as any).headers
    const baseHeaders = this.getHeaders(
      accessToken,
      contentType,
      settingsHeaders || overrideHeaders
    )
    this.assertUniqueAuthorization(
      baseHeaders,
      overrideHeaders,
      settingsHeaders
    )
    const headers = {
      ...baseHeaders,
      ...overrideHeaders
    }

    const effectiveHeaders = (additionalSettings as any).headers || headers
    return this.httpClient
      .post<T>(url, data, {
        withXSRFToken: true,
        ...additionalSettings,
        headers: effectiveHeaders,
        sasjsCsrfAuthorization: csrfAuthorization
      } as any)
      .then((response) => {
        throwIfError(response)

        return this.parseResponse<T>(response)
      })
      .catch(async (e: any) => {
        // Node streams (including multipart forms) are consumed by the first
        // attempt. A retry cannot safely reuse them.
        if (
          data &&
          typeof data.pipe === 'function' &&
          (!this.deploymentTransport ||
            !e.response ||
            e.response.config?.data == null ||
            typeof e.response.config.data.pipe === 'function')
        )
          throw e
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
                ...(challenge && !settingsHeaders
                  ? { [challenge.headerName]: challenge.value }
                  : {})
              },
              settingsHeaders && challenge
                ? ({
                    ...additionalSettings,
                    headers: {
                      ...settingsHeaders,
                      [challenge.headerName]: challenge.value
                    }
                  } as any)
                : additionalSettings,
              retried,
              expectedAuthorization
            ),
          false,
          csrfRetried,
          assertTransport
        )
      })
  }

  public async put<T>(
    url: string,
    data: any,
    accessToken: string | undefined,
    overrideHeaders: { [key: string]: string | number } = {},
    csrfRetried: boolean = false,
    csrfAuthorization?: string | null
  ): Promise<{ result: T; etag: string }> {
    const assertTransport = this.captureTransport()
    this.assertUniqueAuthorization(
      this.getHeaders(accessToken, 'application/json', overrideHeaders),
      overrideHeaders
    )
    const headers = {
      ...this.getHeaders(accessToken, 'application/json', overrideHeaders),
      ...overrideHeaders
    }

    return this.httpClient
      .put<T>(url, data, {
        headers,
        withXSRFToken: true,
        sasjsCsrfAuthorization: csrfAuthorization
      } as any)
      .then((response) => {
        throwIfError(response)
        return this.parseResponse<T>(response)
      })
      .catch(async (e: any) => {
        if (
          data &&
          typeof data.pipe === 'function' &&
          (!this.deploymentTransport ||
            !e.response ||
            e.response.config?.data == null ||
            typeof e.response.config.data.pipe === 'function')
        )
          throw e
        return await this.handleError(
          e,
          (
            retried: boolean,
            challenge?: CsrfToken,
            expectedAuthorization?: string | null
          ) =>
            this.put<T>(
              url,
              data,
              accessToken,
              {
                ...overrideHeaders,
                ...(challenge
                  ? { [challenge.headerName]: challenge.value }
                  : {})
              },
              retried,
              expectedAuthorization
            ),
          false,
          csrfRetried,
          assertTransport
        )
      })
  }

  public async delete<T>(
    url: string,
    accessToken?: string,
    csrfRetried: boolean = false,
    challenge?: CsrfToken,
    csrfAuthorization?: string | null
  ): Promise<{ result: T; etag: string }> {
    const assertTransport = this.captureTransport()
    const headers = this.getHeaders(accessToken, 'application/json')
    if (challenge) headers[challenge.headerName] = challenge.value

    return this.httpClient
      .delete<T>(url, {
        headers,
        withXSRFToken: true,
        sasjsCsrfAuthorization: csrfAuthorization
      } as any)
      .then((response) => {
        throwIfError(response)
        return this.parseResponse<T>(response)
      })
      .catch(async (e: any) => {
        return await this.handleError(
          e,
          (
            retried: boolean,
            challenge?: CsrfToken,
            expectedAuthorization?: string | null
          ) =>
            this.delete<T>(
              url,
              accessToken,
              retried,
              challenge,
              expectedAuthorization
            ),
          false,
          csrfRetried,
          assertTransport
        )
      })
  }

  public async patch<T>(
    url: string,
    data: any = {},
    accessToken?: string,
    overrideHeaders: { [key: string]: string | number } = {},
    csrfRetried: boolean = false,
    csrfAuthorization?: string | null
  ): Promise<{ result: T; etag: string; status: number }> {
    const assertTransport = this.captureTransport()
    this.assertUniqueAuthorization(
      this.getHeaders(accessToken, 'application/json', overrideHeaders),
      overrideHeaders
    )
    const headers = {
      ...this.getHeaders(accessToken, 'application/json', overrideHeaders),
      ...overrideHeaders
    }

    return this.httpClient
      .patch<T>(url, data, {
        headers,
        withXSRFToken: true,
        sasjsCsrfAuthorization: csrfAuthorization
      } as any)
      .then((response) => {
        throwIfError(response)
        return this.parseResponse<T>(response)
      })
      .catch(async (e: any) => {
        if (
          data &&
          typeof data.pipe === 'function' &&
          (!this.deploymentTransport ||
            !e.response ||
            e.response.config?.data == null ||
            typeof e.response.config.data.pipe === 'function')
        )
          throw e
        return await this.handleError(
          e,
          (
            retried: boolean,
            challenge?: CsrfToken,
            expectedAuthorization?: string | null
          ) =>
            this.patch<T>(
              url,
              data,
              accessToken,
              {
                ...overrideHeaders,
                ...(challenge
                  ? { [challenge.headerName]: challenge.value }
                  : {})
              },
              retried,
              expectedAuthorization
            ),
          false,
          csrfRetried,
          assertTransport
        )
      })
  }

  public async uploadFile(
    url: string,
    content: string,
    accessToken?: string,
    csrfRetried: boolean = false,
    challenge?: CsrfToken,
    csrfAuthorization?: string | null
  ): Promise<any> {
    const assertTransport = this.captureTransport()
    const headers = this.getHeaders(accessToken, 'application/json')

    if (
      ((!isNode() && !this.deploymentTransport) || !accessToken) &&
      this.fileUploadCsrfToken?.value
    ) {
      headers[this.fileUploadCsrfToken.headerName] =
        this.fileUploadCsrfToken.value
    }

    if (challenge) headers[challenge.headerName] = challenge.value

    try {
      const response = await this.httpClient.post(url, content, {
        headers,
        sasjsFileCsrf: true,
        sasjsCsrfAuthorization: csrfAuthorization,
        transformRequest: (requestBody: any) => requestBody
      } as any)

      return {
        result: response.data,
        etag: response.headers['etag'] as string
      }
    } catch (e: any) {
      assertTransport()
      const response = e.response as AxiosResponse
      if (response?.status === 403 || response?.status === 449) {
        const challenge = this.parseCsrfToken(response)
        const sent =
          challenge && response.config?.headers?.get?.(challenge.headerName)
        if (csrfRetried || !challenge?.value || sent === challenge.value)
          throw e
        await this.storeChallenge(response, challenge, true)
        assertTransport()
        return this.uploadFile(
          url,
          content,
          accessToken,
          true,
          challenge,
          this.responseAuthorization(response)
        )
      }
      throw e
    }
  }

  public authorize = async (response: string) => {
    let authUrl: string | null = null
    const params: any = {}

    const responseBody = response.split('<body>')[1].split('</body>')[0]
    const bodyElement = document.createElement('div')
    bodyElement.innerHTML = responseBody

    const form = bodyElement.querySelector('#application_authorization')
    authUrl = form ? this.baseUrl + form.getAttribute('action') : null

    const inputs: any = form?.querySelectorAll('input')

    for (const input of inputs) {
      if (input.name === 'user_oauth_approval') {
        input.value = 'true'
      }

      params[input.name] = input.value
    }

    const csrfTokenKey = Object.keys(params).find((k) =>
      k?.toLowerCase().includes('csrf')
    )

    if (csrfTokenKey) {
      this.csrfToken.value = params[csrfTokenKey]
      this.csrfToken.headerName = this.csrfToken.headerName || 'x-csrf-token'
    }

    const formData = new FormData()

    for (const key in params) {
      if (params.hasOwnProperty(key)) {
        formData.append(key, params[key])
      }
    }

    if (!authUrl) {
      throw new Error('Auth Form URL is null or undefined.')
    }

    return await this.httpClient
      .post(authUrl, formData, {
        responseType: 'text',
        headers: { Accept: '*/*', 'Content-Type': 'text/plain' }
      })
      .then((res) => res.data)
      .catch((error) => {
        const logger = getLogger()
        logger.error('Authorization request failed.')
      })
  }

  /**
   * Adds colors to the string.
   * If verboseMode is set to 'bleached', colors should be disabled
   * @param str - string to be prettified.
   * @returns - prettified string
   */
  private prettifyString = (str: any) =>
    inspectValue(str, this.verboseMode !== 'bleached')

  // URLs, headers and bodies can all contain secrets, including arbitrary SAS
  // output and server-provided links. Log only fixed-shape transport metadata.
  private logHttpSummary = (
    config: AxiosRequestConfig | undefined,
    status?: number
  ) => {
    const candidate = (config?.method || '').toUpperCase()
    const method = [
      'GET',
      'POST',
      'PUT',
      'PATCH',
      'DELETE',
      'HEAD',
      'OPTIONS'
    ].includes(candidate)
      ? candidate
      : 'UNKNOWN'
    const code =
      typeof status === 'number' &&
      Number.isInteger(status) &&
      status >= 100 &&
      status <= 599
        ? String(status)
        : 'unavailable'
    getLogger().info(
      `HTTP ${method} response status: ${code} (URL, headers and bodies omitted)`
    )
  }

  private handleAxiosResponse = (response: AxiosResponse) => {
    this.logHttpSummary(response.config, response.status)
    return response
  }

  private handleAxiosError = (error: AxiosError): AxiosError => {
    if (error instanceof MockReadinessError || error?.code === 'ERR_CANCELED')
      throw error
    this.logHttpSummary(
      error?.config || error?.response?.config,
      error?.response?.status
    )
    throw error
  }

  /**
   * Sets verbose mode.
   * @param verboseMode - value of the verbose mode, can be true, false or bleached(without extra colors).
   */
  public setVerboseMode = (verboseMode: VerboseMode) => {
    this.verboseMode = verboseMode

    if (this.verboseMode) this.enableVerboseMode()
    else this.disableVerboseMode()
  }

  /**
   * Turns on verbose mode to log every HTTP response.
   * @param successCallBack - function that should be triggered on every HTTP response with the status 2**.
   * @param errorCallBack - function that should be triggered on every HTTP response with the status different from 2**.
   */
  public enableVerboseMode = (
    successCallBack = this.handleAxiosResponse,
    errorCallBack = this.handleAxiosError
  ) => {
    this.disableVerboseMode()
    this.httpInterceptor = this.httpClient.interceptors.response.use(
      successCallBack,
      errorCallBack
    )
  }

  /**
   * Turns off verbose mode to log every HTTP response.
   */
  public disableVerboseMode = () => {
    if (this.httpInterceptor !== undefined) {
      this.httpClient.interceptors.response.eject(this.httpInterceptor)
      this.httpInterceptor = undefined
    }
  }

  private csrfKey(authorization: unknown): string | undefined {
    if (typeof authorization !== 'string' || !authorization) return undefined
    if (isNode())
      return require('crypto')
        .createHash('sha256')
        .update(authorization)
        .digest('hex')
    // Asynchronous browser hashing would delay the dispatch of mutable bodies;
    // avoid caching there and use the operation-local challenge instead.
    return undefined
  }

  // Attach cached state only to an exactly matching authorization identity.
  // A generation fence prevents in-flight responses from repopulating state after logout.
  protected scopeCsrfHeaders(headers: any, file = false): void {
    this.assertUniqueAuthorization(headers)
    const authorizationName = Object.keys(headers).find(
      (name) => name.toLowerCase() === 'authorization'
    )
    if (!authorizationName) return
    const generation = this.csrfGeneration
    const apply = (key: string | undefined) => {
      if (!key || generation !== this.csrfGeneration) return
      if (key !== this.csrfIdentity) {
        this.csrfIdentity = key
        this.csrfIdentityToken = undefined
        this.fileCsrfIdentityToken = undefined
      }
      const token = file ? this.fileCsrfIdentityToken : this.csrfIdentityToken
      if (
        token?.value &&
        !Object.keys(headers).some(
          (name) => name.toLowerCase() === token.headerName
        )
      )
        if (typeof headers.set === 'function')
          headers.set(token.headerName, token.value)
        else headers[token.headerName] = token.value
    }
    const key = this.csrfKey(headers[authorizationName])
    apply(key)
  }

  protected responseAuthorization(response: AxiosResponse): string | null {
    const auth = response.config?.headers?.get?.('authorization')
    return typeof auth === 'string' ? auth : null
  }

  private async storeChallenge(
    response: AxiosResponse,
    challenge: CsrfToken,
    file = false
  ) {
    if (!isNode() && !this.deploymentTransport) {
      if (file) this.fileUploadCsrfToken = challenge
      else this.csrfToken = challenge
      return
    }
    const requestGeneration = (response.config as any)?.sasjsCsrfGeneration
    if (
      requestGeneration !== undefined &&
      requestGeneration !== this.csrfGeneration
    )
      return
    const locationBase =
      typeof location !== 'undefined' ? location.href : undefined
    const responseBase = response.config?.baseURL
    if (
      responseBase &&
      new URL(responseBase, locationBase).origin !==
        new URL(this.getBaseUrl() || locationBase || '', locationBase).origin
    )
      return
    const auth = response.config?.headers?.get?.('authorization')
    if (!auth) {
      if (file) this.fileUploadCsrfToken = challenge
      else this.csrfToken = challenge
      return
    }
    const generation = this.csrfGeneration
    const key = this.csrfKey(auth)
    if (
      key &&
      generation === this.csrfGeneration &&
      key === this.csrfIdentity
    ) {
      if (file) this.fileCsrfIdentityToken = challenge
      else this.csrfIdentityToken = challenge
    }
  }

  protected getHeaders = (
    accessToken: string | undefined,
    contentType: string,
    overrideHeaders: { [key: string]: string | number } = {}
  ) => {
    const headers: any = {}

    if (contentType !== 'application/x-www-form-urlencoded') {
      headers['Content-Type'] = contentType
    }

    if (contentType === 'application/json') {
      headers.Accept = 'application/json'
    } else {
      headers.Accept = '*/*'
    }
    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken}`
    }
    if (
      ((!isNode() && !this.deploymentTransport) ||
        (!accessToken &&
          !Object.keys(overrideHeaders).some(
            (name) => name.toLowerCase() === 'authorization'
          ))) &&
      this.csrfToken.headerName &&
      this.csrfToken.value
    ) {
      headers[this.csrfToken.headerName] = this.csrfToken.value
    }

    return headers
  }

  protected parseAndSetFileUploadCsrfToken = (response: AxiosResponse) => {
    const token = this.parseCsrfToken(response)

    if (token) {
      this.fileUploadCsrfToken = token
    }
  }

  protected parseAndSetCsrfToken = (response: AxiosResponse) => {
    const token = this.parseCsrfToken(response)

    if (token) {
      this.csrfToken = token
    }
  }

  private parseCsrfToken = (response: AxiosResponse): CsrfToken | undefined => {
    const tokenHeader = response.headers['x-csrf-header']

    if (typeof tokenHeader === 'string') {
      const headerName = tokenHeader.toLowerCase()
      if (
        (isNode() || this.deploymentTransport) &&
        !/^x-[a-z0-9-]*(?:csrf|xsrf)[a-z0-9-]*$/.test(headerName)
      )
        return undefined
      const token = response.headers[headerName]
      const csrfToken = {
        headerName,
        value: typeof token === 'string' ? token : ''
      }

      return csrfToken
    }
  }

  protected handleError = async (
    e: any,
    callback: any,
    debug: boolean = false,
    csrfRetried: boolean = false,
    assertTransport: () => void = () => {}
  ) => {
    assertTransport()
    const response = e.response as AxiosResponse
    if (e?.sasjsCsrfRetried) throw e

    if (e.isAxiosError && e.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
      throw markResponseReceived(new CertificateError(e.message), false)
    }

    // A missing response may mean a write succeeded or a redirect was blocked.
    // Retrying would repeat an operation whose outcome is unknown.
    if (!response && e.isAxiosError && (e.config as any)?.sasjsNoRedirect) {
      throw markResponseReceived(e, false)
    }

    // These recovery callbacks recursively replay the original operation and can
    // repeat an uncertain deployment write. Only the bounded CSRF challenge
    // retry below is permitted on the restricted transport.
    if (
      this.deploymentTransport &&
      (e instanceof AuthorizeError || e instanceof InvalidSASjsCsrfError)
    )
      throw e

    if (e instanceof AuthorizeError) {
      const res = await this.httpClient
        .get(e.confirmUrl, {
          responseType: 'text',
          headers: { 'Content-Type': 'text/plain', Accept: '*/*' }
        })
        .catch((err) => {
          throw prefixMessage(err, 'Error while getting error confirmUrl. ')
        })

      assertTransport()
      if (isAuthorizeFormRequired(res?.data as string)) {
        await this.authorize(res.data as string).catch((err) => {
          throw prefixMessage(err, 'Error while authorizing request. ')
        })
      }

      assertTransport()
      return await callback(csrfRetried).catch((err: any) => {
        throw prefixMessage(
          err,
          'Error while executing callback in handleError. '
        )
      })
    }

    if (e instanceof LoginRequiredError) {
      this.clearCsrfTokens()

      throw e
    }

    if (e instanceof InvalidSASjsCsrfError) {
      if (csrfRetried && isNode()) throw e
      // Fetching root and creating CSRF cookie
      await this.httpClient
        .get('/', {
          withXSRFToken: true
        })
        .then((response) => {
          const cookie =
            /<script>document.cookie = '(XSRF-TOKEN=.*; Max-Age=86400; SameSite=Strict; Path=\/;)'<\/script>/.exec(
              response.data
            )?.[1]

          if (cookie && typeof document !== 'undefined')
            document.cookie = cookie
        })
        .catch((err) => {
          throw prefixMessage(err, 'Error while re-fetching CSRF token.')
        })

      assertTransport()
      return await callback(isNode()).catch((err: any) => {
        if (isNode() && err && typeof err === 'object')
          err.sasjsCsrfRetried = true
        throw prefixMessage(
          err,
          'Error while executing callback in handleError. '
        )
      })
    }

    if (response?.status === 403 || response?.status === 449) {
      if (this.deploymentTransport) {
        const challenge = this.parseCsrfToken(response)
        const previous =
          challenge && response.config.headers?.get(challenge.headerName)
        if (
          !challenge?.headerName ||
          !challenge.value ||
          previous === challenge.value
        )
          throw markResponseReceived(e, true)
        await this.storeChallenge(response, challenge)
        assertTransport()
        assertTransport()
        try {
          const config = response.config
          config.headers.set(challenge.headerName, challenge.value)
          ;(config as any).sasjsCsrfAuthorization =
            this.responseAuthorization(response)
          const retried = await this.httpClient.request(config)
          throwIfError(retried)
          return this.parseResponse(retried)
        } catch (retryError: any) {
          throw markResponseReceived(retryError, Boolean(retryError.response))
        }
      }
      const challenge = this.parseCsrfToken(response)
      if (!isNode()) {
        if (!challenge?.headerName || !challenge.value)
          throw markResponseReceived(e, true)
        await this.storeChallenge(response, challenge)
        return callback(false, challenge, this.responseAuthorization(response))
      }
      const sentToken =
        challenge && response.config?.headers?.get?.(challenge.headerName)
      if (
        csrfRetried ||
        !challenge?.headerName ||
        !challenge.value ||
        sentToken === challenge.value
      )
        throw markResponseReceived(e, true)
      await this.storeChallenge(response, challenge)
      return await callback(
        true,
        challenge,
        this.responseAuthorization(response)
      ).catch((err: any) => {
        if (err && typeof err === 'object') err.sasjsCsrfRetried = true
        throw prefixMessage(
          err,
          'Error while executing callback in handleError. '
        )
      })
    } else if (response?.status === 404) {
      throw markResponseReceived(new NotFoundError(response.config.url!), true)
    } else if (response?.status === 502) {
      if (debug) throw markResponseReceived(new InternalServerError(), true)
      else return
    }

    if (
      e.isAxiosError &&
      !response &&
      e.code === 'ERR_NETWORK' &&
      !this.isRecoveringFromNetworkError
    ) {
      // Opaque ERR_NETWORK usually means the server rejected stale credentials.
      // Wipe in-memory auth state, re-establish session via GET /,
      // then retry the original request.
      this.resetInMemoryAuthState()
      assertTransport = this.captureTransport()
      this.isRecoveringFromNetworkError = true
      try {
        // Re-establish session and CSRF cookie
        const rootResponse = await this.httpClient
          .get('/', { withXSRFToken: true })
          .catch((err) => err.response)

        assertTransport()
        if (rootResponse?.data) {
          const cookie =
            /<script>document.cookie = '(XSRF-TOKEN=.*; Max-Age=86400; SameSite=Strict; Path=\/;)'<\/script>/.exec(
              rootResponse.data
            )?.[1]

          if (cookie && typeof document !== 'undefined') {
            document.cookie = cookie
          }

          this.parseAndSetCsrfToken(rootResponse)
        }

        return await callback(csrfRetried)
      } catch (retryError) {
        // Session could not be recovered — surface LoginRequiredError
        throw markResponseReceived(
          new LoginRequiredError(),
          responseWasReceived(retryError)
        )
      } finally {
        this.isRecoveringFromNetworkError = false
      }
    }

    if (e.message) throw markResponseReceived(e, Boolean(response))
    throw markResponseReceived(
      prefixMessage(e, 'Error while handling error. '),
      Boolean(response)
    )
  }

  protected parseResponse<T>(response: AxiosResponse<any>) {
    const etag = response?.headers ? response.headers['etag'] : ''
    let parsedResponse
    let includeSAS9Log: boolean = false

    try {
      if (typeof response.data === 'string') {
        parsedResponse = JSON.parse(response.data)
      } else {
        parsedResponse = response.data
      }
    } catch {
      try {
        parsedResponse = JSON.parse(parseWeboutResponse(response.data))
      } catch {
        parsedResponse = response.data
      }

      includeSAS9Log = true
    }

    let responseToReturn: {
      result: T
      etag: any
      log?: string
      status: number
    } = {
      result: parsedResponse as T,
      etag,
      status: response.status
    }

    if (includeSAS9Log) {
      responseToReturn.log = response.data
    }

    return responseToReturn
  }

  private createHttpClient(
    baseUrl: string,
    httpsAgentOptions?: https.AgentOptions
  ) {
    // Node only: a browser has no https module, and axios uses XHR there.
    const httpsAgent =
      isNode() && httpsAgentOptions
        ? new (require('https').Agent)(httpsAgentOptions)
        : undefined

    this.httpClient = createAxiosInstance(baseUrl, httpsAgent)
    // Only explicitly anonymous, bodyless Node requests may leave the server
    // origin. Browser cookies and the SAS 9 jar are attached after this hook.
    this.httpClient.interceptors?.request?.use(
      (config) => {
        // Ordinary browser sessions keep upstream XHR redirect behaviour. The
        // dedicated deployment transport retains its fail-closed protections.
        if (!isNode() && !this.deploymentTransport) return config
        const expected = (config as any).sasjsCsrfAuthorization
        if (
          expected !== undefined &&
          (config.headers.get('authorization') || null) !== expected
        )
          throw new Error('CSRF challenge authorization changed')
        this.scopeCsrfHeaders(
          config.headers,
          Boolean((config as any).sasjsFileCsrf)
        )
        const locationBase =
          typeof location !== 'undefined' ? location.href : undefined
        const base = new URL(baseUrl || locationBase || '', locationBase)
        // Match Axios's baseURL combination rather than WHATWG's resolution
        // of a leading slash. Per-request baseURL overrides must not bypass it.
        const requestUrl = config.url || ''
        const axiosBase = config.baseURL || ''
        const absolute = /^([a-z][a-z\d+.-]*:)?\/\//i.test(requestUrl)
        const combined =
          absolute && config.allowAbsoluteUrls !== false
            ? requestUrl
            : axiosBase
              ? `${axiosBase.replace(/\/+$/, '')}/${requestUrl.replace(/^\/+/, '')}`
              : requestUrl
        const url = new URL(combined, locationBase || base.href)
        const customHeaders = Object.entries(
          config.headers?.toJSON?.() || {}
        ).some(([name, value]) => {
          const key = name.toLowerCase()
          return !(
            (key === 'accept' &&
              [
                'application/json',
                '*/*',
                'application/json, text/plain, */*'
              ].includes(value as string)) ||
            (key === 'content-type' &&
              ['application/json', 'text/plain'].includes(value as string))
          )
        })
        const sensitive =
          !isNode() ||
          !!(config as any).jar ||
          !!config.auth ||
          !!config.withCredentials ||
          config.data != null ||
          customHeaders
        if (
          sensitive &&
          (url.origin !== base.origin ||
            /[\\\u0000-\u001f\u007f]/.test(requestUrl))
        )
          throw new Error('Unsafe authenticated request URL')
        if (url.origin !== base.origin) return config
        ;(config as any).sasjsNoRedirect = true
        ;(config as any).sasjsCsrfGeneration = this.csrfGeneration
        config.maxRedirects = 0
        // 304 is a conditional response, not a redirect to another resource.
        // SAS 9's Node client handles 302 itself after validating Location.
        const sas9ManualRedirect =
          this.allowSas9ManualRedirect && !this.deploymentTransport
        config.validateStatus = (status) =>
          (status >= 200 && status < 300) ||
          status === 304 ||
          (sas9ManualRedirect && status === 302) ||
          ((config as any).sasjsAuthRedirect &&
            [301, 302, 303].includes(status)) ||
          (status >= 400 && status <= 401)
        if (!isNode()) {
          // Axios fetch maps maxRedirects=0 to manual, whose opaque redirect
          // response looks like success in browsers. Use fetch's error mode.
          config.maxRedirects = undefined
          if (
            typeof Request === 'undefined' ||
            new Request(base.href, { redirect: 'error' }).redirect !== 'error'
          )
            throw new Error(
              'Safe server requests require fetch redirect support'
            )
          config.adapter = 'fetch'
          ;(config as any).fetchOptions = { redirect: 'error' }
        }
        return config
      },
      (error) => {
        throw error
      },
      { synchronous: true }
    )
    if (this.mockReadiness) {
      installMockReadinessGate(this.httpClient, this.mockReadiness)
    }

    this.httpClient.defaults.validateStatus = (status) => {
      return status >= 200 && status <= 401
    }
  }
}

/**
 * Whether a url is a refresh-token endpoint, whichever server it belongs to.
 *
 * Matched on the path rather than on the server type because this runs where
 * the response is turned into an error, before any caller knows which client
 * made the request. `/auth/refresh` is SASjs Server's route; Viya's refresh
 * goes through `/SASLogon/oauth/token`, where a 401 means the client
 * credentials were refused rather than the refresh token, so it is not
 * included here.
 */
const isTokenRefreshUrl = (url?: string) =>
  !!url && /(^|\/)auth\/refresh(\?|$)/.test(url)

export const throwIfError = (response: AxiosResponse) => {
  try {
    throwForStatus(response)
  } catch (error) {
    throw markResponseReceived(error, true)
  }
}

const throwForStatus = (response: AxiosResponse) => {
  switch (response.status) {
    case 400:
      if (
        typeof response.data === 'object' &&
        response.data.error === 'invalid_grant'
      ) {
        // In SASVIYA when trying to get access token, if auth code is wrong status code will be 400 so in such case we return login required error.
        throw new LoginRequiredError(response.data)
      }

      if (
        typeof response.data === 'string' &&
        response.data.toLowerCase() === 'invalid csrf token!'
      ) {
        throw new InvalidSASjsCsrfError()
      }
      break
    case 401:
      // A 401 on the refresh route is the server refusing the credential that
      // was presented - the refresh token - not the caller failing to log in.
      // See RefreshTokenRejectedError for why the distinction matters.
      if (isTokenRefreshUrl(response.config?.url)) {
        throw new RefreshTokenRejectedError(response.data)
      }

      if (typeof response.data === 'object') {
        throw new LoginRequiredError(response.data)
      } else {
        throw new LoginRequiredError()
      }
  }

  if (response.data?.entityID?.includes('login')) {
    throw new LoginRequiredError()
  }

  if (
    typeof response.data === 'string' &&
    isAuthorizeFormRequired(response.data)
  ) {
    throw new AuthorizeError(
      'Authorization required',
      response.request.responseURL
    )
  }

  if (
    typeof response.data === 'string' &&
    isLogInRequired(response.data) &&
    !response.config?.url?.includes('/SASLogon/login')
  ) {
    throw new LoginRequiredError()
  }
  if (response.data?.auth_request) {
    const authorizeRequestUrl = response.request.responseURL
    throw new AuthorizeError(response.data.message, authorizeRequestUrl)
  }

  if (response.config?.url?.includes('sasAuthError')) {
    throw new SAS9AuthError()
  }

  const error = parseError(response.data as string)

  if (error) {
    throw error
  }
}

const parseError = (data: string) => {
  if (!data) return null

  try {
    const responseJson = JSON.parse(data?.replace(/[\n\r]/g, ' '))
    if (responseJson.errorCode && responseJson.message) {
      return new JobExecutionError(
        responseJson.errorCode,
        responseJson.message,
        data?.replace(/[\n\r]/g, ' ')
      )
    }
  } catch (_) {}

  try {
    const hasError = data?.includes('{"errorCode')
    if (hasError) {
      const parts = data.split('{"errorCode')
      if (parts.length > 1) {
        const error = '{"errorCode' + parts[1].split('"}')[0] + '"}'
        const errorJson = JSON.parse(error.replace(/[\n\r]/g, ' '))
        return new JobExecutionError(
          errorJson.errorCode,
          errorJson.message,
          data?.replace(/[\n\r]/g, '\n')
        )
      }
    }
  } catch (_) {}

  try {
    const hasError = !!data?.match(/stored process not found: /i)
    if (hasError) {
      const parts = data.split(/stored process not found: /i)
      if (parts.length > 1) {
        const storedProcessPath = parts[1].split('<i>')[1].split('</i>')[0]
        const message = storedProcessPath.endsWith('runner')
          ? `SASJS runner not found. Register the SASjs runner in SAS - the SAS code is in the SASjs CLI documentation, under Authentication / SASjs runner`
          : `Stored process not found: ${storedProcessPath}`
        return new JobExecutionError(500, message, '')
      }
    }
  } catch (_) {}

  try {
    // There are some edge cases in which the SAS mp_abort macro
    // (https://core.sasjs.io/mp__abort_8sas.html) is unable to
    // provide a clean exit.  In this case the JSON response will
    // be wrapped in >>weboutBEGIN<< and >>weboutEND<< strings.
    // Therefore, if the first string exists, we won't throw an
    // error just yet (the parser may yet throw one instead)
    const hasError =
      !data?.match(/>>weboutBEGIN<</) &&
      !!data?.match(/Stored Process Error/i) &&
      !!data?.match(/This request completed with errors./i)
    if (hasError) {
      const parts = data.split('<h2>SAS Log</h2>')
      if (parts.length > 1) {
        const log = parts[1].split('<pre>')[1].split('</pre>')[0]
        const message = `This request completed with errors.`
        return new JobExecutionError(500, message, log)
      }
    }
  } catch (_) {}

  return null
}
