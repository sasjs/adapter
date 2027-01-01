import { CsrfToken } from './CsrfToken'

export interface CookieJar {
  removeAllCookiesSync(): void
  removeAllCookies(): Promise<void> | void
  getCookieStringSync?(url: string): string
  setCookieSync?(cookie: string, url: string): unknown
}

export interface HttpParamsSerializerOptions {
  indexes?: boolean | null
  encode?: (value: any, fallback: (value: any) => string) => string
  serialize?: (
    params: Record<string, any>,
    options: HttpParamsSerializerOptions
  ) => string
}

export interface HttpRequestConfig {
  url?: string
  method?: string
  baseURL?: string
  headers?: Record<string, string | number>
  data?: any
  params?: Record<string, any> | null
  paramsSerializer?:
    | HttpParamsSerializerOptions
    | ((
        params: Record<string, any>,
        options: HttpParamsSerializerOptions
      ) => string)
  transformRequest?: Array<(data: any, headers?: any) => any>
  responseType?: 'json' | 'text' | 'arraybuffer' | 'blob'
  timeout?: number
  maxRedirects?: number
  withCredentials?: boolean
  withXSRFToken?: boolean | ((config: HttpRequestConfig) => boolean)
  xsrfCookieName?: string
  xsrfHeaderName?: string
  signal?: AbortSignal
  validateStatus?: ((status: number) => boolean) | null
  fetchOptions?: RequestInit
  allowAbsoluteUrls?: boolean
  cookieJar?: CookieJar
  adapter?: string | ((config: HttpRequestConfig) => Promise<HttpResponse>)
}

export interface HttpResponse<T = any> {
  data: T
  status: number
  statusText?: string
  headers: Record<string, string>
  config: HttpRequestConfig
  request?: {
    responseURL?: string
    _header?: string
    res?: { rawHeaders?: string[] }
  }
}

export class HttpError extends Error {
  public code?: string
  public config?: HttpRequestConfig
  public request?: HttpResponse['request']
  public response?: HttpResponse
  public isHttpError = true

  constructor(
    message: string,
    code?: string,
    config?: HttpRequestConfig,
    request?: HttpResponse['request'],
    response?: HttpResponse
  ) {
    super(message)
    this.name = 'HttpError'
    this.code = code
    this.config = config
    this.request = request
    this.response = response
    Object.setPrototypeOf(this, HttpError.prototype)
  }
}

export interface HttpClient {
  get<T>(
    url: string,
    accessToken: string | undefined,
    contentType: string,
    overrideHeaders: { [key: string]: string | number }
  ): Promise<{ result: T; etag: string }>

  post<T>(
    url: string,
    data: any,
    accessToken: string | undefined,
    contentType: string,
    overrideHeaders: { [key: string]: string | number }
  ): Promise<{ result: T; etag: string }>

  put<T>(
    url: string,
    data: any,
    accessToken: string | undefined,
    overrideHeaders: { [key: string]: string | number }
  ): Promise<{ result: T; etag: string }>

  delete<T>(
    url: string,
    accessToken: string | undefined
  ): Promise<{ result: T; etag: string }>

  getCsrfToken(type: 'general' | 'file'): CsrfToken | undefined
  saveLocalStorageToken(accessToken: string, refreshToken: string): void
  clearCsrfTokens(): void
  clearLocalStorageTokens(): void
  getBaseUrl(): string
}

export interface SASjsRequest {
  serviceLink: string
  timestamp: Date
  sourceCode: string
  generatedCode: string
  logFile: string
  SASWORK: any
}

export interface SasjsParsedResponse<T> {
  result: T
  log: string
  etag: string
  status: number
  printOutput?: string
}

export type VerboseMode = boolean | 'bleached'
