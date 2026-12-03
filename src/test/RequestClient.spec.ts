import * as pem from 'pem'
import * as http from 'http'
import * as https from 'https'
import { app, mockedAuthResponse } from './SAS_server_app'
import { ServerType } from '@sasjs/utils/types'
import SASjs from '../SASjs'
import * as axiosModules from '../utils/createAxiosInstance'
import axios, { AxiosRequestHeaders } from 'axios'
import {
  LoginRequiredError,
  AuthorizeError,
  NotFoundError,
  InternalServerError,
  VerboseMode
} from '../types'
import { RequestClient } from '../request/RequestClient'
import { getTokenRequestErrorPrefixResponse } from '../auth/getTokenRequestErrorPrefix'
import {
  markResponseReceived,
  responseWasReceived
} from '../request/responseReceived'
import { AxiosResponse, AxiosError } from 'axios'
import { Logger, LogLevel } from '@sasjs/utils/logger'
import * as UtilsModule from 'util'

const axiosActual = jest.requireActual('axios')

jest
  .spyOn(axiosModules, 'createAxiosInstance')
  .mockImplementation((baseURL: string, httpsAgent?: https.Agent) =>
    axiosActual.create({ baseURL, httpsAgent, withXSRFToken: true })
  )

jest.mock('util', () => {
  const actualUtil = jest.requireActual('util')
  return {
    ...actualUtil,
    inspect: jest.fn(actualUtil.inspect)
  }
})

const PORT = 8000
const SERVER_URL = `https://localhost:${PORT}/`

describe('RequestClient', () => {
  let server: http.Server

  const adapter = new SASjs({
    serverUrl: `http://localhost:${PORT}/`,
    serverType: ServerType.SasViya
  })

  beforeAll(async () => {
    await new Promise((resolve: any, reject: any) => {
      server = app
        .listen(PORT, () => resolve())
        .on('error', (err: any) => reject(err))
    })
  })

  afterAll(() => {
    server.close()
  })

  it('never logs bearer credentials for normal API requests', () => {
    const client = new RequestClient('http://localhost') as any
    const info = jest
      .spyOn(require('../utils/host').getLogger(), 'info')
      .mockImplementation(() => {})
    try {
      client.handleAxiosResponse({
        status: 200,
        config: { url: '/compute/sessions', data: '' },
        request: {
          _header:
            'GET /compute HTTP/1.1\r\nAuthorization: Bearer private-token\r\n',
          res: { rawHeaders: [] }
        },
        data: {}
      })
      expect(JSON.stringify(info.mock.calls)).not.toContain('private-token')
    } finally {
      info.mockRestore()
    }
  })

  it('never logs token endpoint credentials or token bodies in verbose mode', () => {
    const client = new RequestClient('http://localhost') as any
    const logger = require('../utils/host').getLogger()
    const info = jest.spyOn(logger, 'info').mockImplementation(() => {})
    try {
      const response = {
        status: 200,
        config: {
          url: '/SASLogon/oauth/token',
          data: 'client_secret=topsecret'
        },
        request: {
          _header: 'Authorization: Basic abc123',
          res: { rawHeaders: [] }
        },
        data: { access_token: 'tokenvalue' }
      }
      client.handleAxiosResponse(response)
      const logged = JSON.stringify(info.mock.calls)
      expect(logged).not.toContain('abc123')
      expect(logged).not.toContain('topsecret')
      expect(logged).not.toContain('tokenvalue')
    } finally {
      info.mockRestore()
    }
  })

  it('should response the POST method', async () => {
    const authResponse = await adapter.getAccessToken(
      'clientId',
      'clientSecret',
      'authCode'
    )

    expect(authResponse.access_token).toBe(mockedAuthResponse.access_token)
  })

  it('should response the POST method with Unauthorized', async () => {
    const expectedError = new LoginRequiredError({
      error: 'unauthorized',
      error_description: 'Bad credentials'
    })

    let thrown: any

    const rejectionErrorMessage = await adapter
      .getAccessToken('clientId', 'clientSecret', 'incorrect')
      .catch((err) => {
        thrown = err

        return getTokenRequestErrorPrefixResponse(
          err.message,
          ServerType.SasViya
        )
      })

    expect(rejectionErrorMessage).toEqual(expectedError.message)

    // The server answered 401, and the request client rethrows that as a
    // LoginRequiredError of its own - which carries no `response` property, so
    // the message cannot be titled from the error's shape (sasjs/adapter#895).
    // The boundary marks it instead.
    expect(thrown.message).toContain('Response from Viya is below.')
    expect(thrown.message).not.toContain('No response from Viya')
    expect(responseWasReceived(thrown)).toBe(true)
  })

  describe('default verbose interception', () => {
    it('reports method and status without disclosing arbitrary request or response data', () => {
      const client = new RequestClient('') as any
      const info = jest
        .spyOn(require('../utils/host').getLogger(), 'info')
        .mockImplementation(() => {})
      try {
        const response = {
          status: 200,
          config: {
            method: 'get',
            url: '/secret?token=secret',
            data: 'request-secret'
          },
          request: {
            _header: 'Authorization: request-secret',
            res: { rawHeaders: ['Location', 'header-secret'] }
          },
          data: 'response-secret'
        }
        client.handleAxiosResponse(response)
        const output = JSON.stringify(info.mock.calls)
        expect(output).toContain('HTTP GET response status: 200')
        expect(output).not.toMatch(
          /request-secret|header-secret|response-secret|token=secret/
        )
      } finally {
        info.mockRestore()
      }
    })
  })

  describe('enableVerboseMode', () => {
    it('should add defaultInterceptionCallBack functions to response interceptors', () => {
      const requestClient = new RequestClient('')
      const interceptorSpy = jest.spyOn(
        requestClient['httpClient'].interceptors.response,
        'use'
      )

      requestClient.enableVerboseMode()

      expect(interceptorSpy).toHaveBeenCalledWith(
        requestClient['handleAxiosResponse'],
        requestClient['handleAxiosError']
      )
    })

    it('should add callback functions to response interceptors', () => {
      const requestClient = new RequestClient('')
      const interceptorSpy = jest.spyOn(
        requestClient['httpClient'].interceptors.response,
        'use'
      )

      const successCallback = (response: AxiosResponse) => {
        console.log('success')

        return response
      }
      const failureCallback = (response: AxiosError) => {
        console.log('failure')

        return response
      }

      requestClient.enableVerboseMode(successCallback, failureCallback)

      expect(interceptorSpy).toHaveBeenCalledWith(
        successCallback,
        failureCallback
      )
    })
  })

  describe('setVerboseMode', () => {
    it(`should set verbose mode`, () => {
      const requestClient = new RequestClient('')
      let verbose: VerboseMode = false
      requestClient.setVerboseMode(verbose)

      expect(requestClient['verboseMode']).toEqual(verbose)

      verbose = true
      requestClient.setVerboseMode(verbose)

      expect(requestClient['verboseMode']).toEqual(verbose)

      verbose = 'bleached'
      requestClient.setVerboseMode(verbose)

      expect(requestClient['verboseMode']).toEqual(verbose)
    })
  })

  describe('prettifyString', () => {
    const inspectMock = UtilsModule.inspect as unknown as jest.Mock

    beforeEach(() => {
      // Reset the mock before each test to ensure a clean slate
      inspectMock.mockClear()
    })

    it(`should call inspect without colors when verbose mode is set to 'bleached'`, () => {
      const requestClient = new RequestClient('')
      requestClient.setVerboseMode('bleached')

      const testStr = JSON.stringify({ test: 'test' })
      requestClient['prettifyString'](testStr)

      expect(UtilsModule.inspect).toHaveBeenCalledWith(testStr, {
        colors: false
      })
    })

    it(`should call inspect with colors when verbose mode is set to true`, () => {
      const requestClient = new RequestClient('')
      requestClient.setVerboseMode(true)

      const testStr = JSON.stringify({ test: 'test' })
      requestClient['prettifyString'](testStr)

      expect(UtilsModule.inspect).toHaveBeenCalledWith(testStr, {
        colors: true
      })
    })
  })

  describe('disableVerboseMode', () => {
    it('should eject interceptor', () => {
      const requestClient = new RequestClient('')

      const interceptorSpy = jest.spyOn(
        requestClient['httpClient'].interceptors.response,
        'eject'
      )

      const interceptorId = 100

      requestClient['httpInterceptor'] = interceptorId
      requestClient.disableVerboseMode()

      expect(interceptorSpy).toHaveBeenCalledWith(interceptorId)
    })
  })

  describe('handleError', () => {
    const requestClient = new RequestClient('https://localhost:8009')
    const randomError = 'some error'

    it('should throw an error if could not get confirmUrl', async () => {
      const authError = new AuthorizeError('message', 'confirm_url')

      jest
        .spyOn(requestClient['httpClient'], 'get')
        .mockImplementation(() => Promise.reject(randomError))

      await expect(
        requestClient['handleError'](authError, () => {})
      ).rejects.toEqual(`Error while getting error confirmUrl. ${randomError}`)
    })

    it('should throw an error if authorize form is required', async () => {
      const authError = new AuthorizeError('message', 'confirm_url')

      jest
        .spyOn(requestClient['httpClient'], 'get')
        .mockImplementation(() =>
          Promise.resolve({ data: '<form action="(Logon/oauth/authorize")>' })
        )

      jest
        .spyOn(requestClient, 'authorize')
        .mockImplementation(() => Promise.reject(randomError))

      await expect(
        requestClient['handleError'](authError, () => {})
      ).rejects.toEqual(`Error while authorizing request. ${randomError}`)
    })

    it('should throw an error from callback function', async () => {
      const authError = new AuthorizeError('message', 'confirm_url')

      jest
        .spyOn(requestClient['httpClient'], 'get')
        .mockImplementation(() => Promise.resolve({ data: '' }))

      await expect(
        requestClient['handleError'](authError, () =>
          Promise.reject(randomError)
        )
      ).rejects.toEqual(
        `Error while executing callback in handleError. ${randomError}`
      )
    })

    it('should handle error with 403 response status', async () => {
      const error = {
        response: {
          status: 403,
          headers: { 'x-csrf-header': 'x-csrf-header' }
        }
      }

      await expect(
        requestClient['handleError'](error, () => Promise.reject(randomError))
      ).rejects.toEqual(
        `Error while executing callback in handleError. ${randomError}`
      )

      error.response.headers = {} as unknown as { 'x-csrf-header': string }
      requestClient['csrfToken'].headerName = ''

      await expect(
        requestClient['handleError'](error, () => Promise.reject(randomError))
      ).rejects.toEqual(error)
    })

    it('should handle error with 404 response status', async () => {
      const error = {
        response: {
          status: 404,
          config: { url: 'test url' }
        }
      }

      await expect(
        requestClient['handleError'](error, () => {})
      ).rejects.toEqual(new NotFoundError(error.response.config.url))
    })

    it('should handle error with 502 response status', async () => {
      const error = {
        response: {
          status: 502
        }
      }

      await expect(
        requestClient['handleError'](error, () => {}, true)
      ).rejects.toEqual(new InternalServerError())
      await expect(
        requestClient['handleError'](error, () => {}, false)
      ).resolves.toEqual(undefined)
    })

    it('should clear CSRF and retry once on opaque ERR_NETWORK', async () => {
      const networkError = {
        isAxiosError: true,
        code: 'ERR_NETWORK',
        message: 'Network Error'
      }
      requestClient['csrfToken'] = { headerName: 'h', value: 'v' }
      const callback = jest.fn().mockResolvedValue('ok')

      await expect(
        requestClient['handleError'](networkError, callback)
      ).resolves.toEqual('ok')

      expect(callback).toHaveBeenCalledTimes(1)
      expect(requestClient['csrfToken']).toEqual({ headerName: '', value: '' })
    })

    it('should mark the recovered failure with the retry response, not the network error', async () => {
      // the opaque ERR_NETWORK is what starts the recovery; if the retry then
      // reaches the server and is refused, the failure DID arrive (sasjs/adapter#895)
      const networkError = {
        isAxiosError: true,
        code: 'ERR_NETWORK',
        message: 'Network Error'
      }
      const refused = markResponseReceived(new LoginRequiredError(), true)

      let thrown: any

      await requestClient['handleError'](networkError, () =>
        Promise.reject(refused)
      ).catch((e: any) => {
        thrown = e
      })

      expect(thrown).toBeInstanceOf(LoginRequiredError)
      expect(responseWasReceived(thrown)).toBe(true)
    })

    it('should throw LoginRequiredError if retry also fails with ERR_NETWORK', async () => {
      const networkError = {
        isAxiosError: true,
        code: 'ERR_NETWORK',
        message: 'Network Error'
      }
      const innerHandle = jest.fn(() =>
        requestClient['handleError'](networkError, () =>
          Promise.reject(networkError)
        )
      )

      await expect(
        requestClient['handleError'](networkError, innerHandle)
      ).rejects.toThrow(LoginRequiredError)

      expect(innerHandle).toHaveBeenCalledTimes(1)
    })
  })
})

describe('RequestClient - Self Signed Server', () => {
  let adapter: SASjs

  let httpsServer: https.Server
  let sslConfig: pem.CertificateCreationResult

  beforeAll(async () => {
    ;({ httpsServer, keys: sslConfig } = await setupSelfSignedServer())
    await new Promise((resolve: any, reject: any) => {
      httpsServer
        .listen(PORT, () => resolve())
        .on('error', (err: any) => reject(err))
    })

    adapter = new SASjs({
      serverUrl: SERVER_URL,
      serverType: ServerType.SasViya,
      httpsAgentOptions: { ca: [sslConfig.certificate] }
    })
  })

  afterAll(() => {
    httpsServer.close()
  })

  it('should throw error for not providing certificate', async () => {
    const adapterWithoutCertificate = new SASjs({
      serverUrl: SERVER_URL,
      serverType: ServerType.SasViya
    })

    const expectedError = 'self-signed certificate'

    const rejectionErrorMessage = await adapterWithoutCertificate
      .getAccessToken('clientId', 'clientSecret', 'authCode')
      .catch((err) =>
        getTokenRequestErrorPrefixResponse(err.message, ServerType.SasViya)
      )

    expect(rejectionErrorMessage).toContain(expectedError)
  })

  it('should response the POST method using insecure flag', async () => {
    const adapterAllowInsecure = new SASjs({
      serverUrl: SERVER_URL,
      serverType: ServerType.SasViya,
      httpsAgentOptions: { rejectUnauthorized: false }
    })

    const authResponse = await adapterAllowInsecure.getAccessToken(
      'clientId',
      'clientSecret',
      'authCode'
    )

    expect(authResponse.access_token).toBe(mockedAuthResponse.access_token)
  })

  it('should response the POST method', async () => {
    const authResponse = await adapter.getAccessToken(
      'clientId',
      'clientSecret',
      'authCode'
    )

    expect(authResponse.access_token).toBe(mockedAuthResponse.access_token)
  })

  it('should response the POST method with Unauthorized', async () => {
    const expectedError = new LoginRequiredError({
      error: 'unauthorized',
      error_description: 'Bad credentials'
    })

    let thrown: any

    const rejectionErrorMessage = await adapter
      .getAccessToken('clientId', 'clientSecret', 'incorrect')
      .catch((err) => {
        thrown = err

        return getTokenRequestErrorPrefixResponse(
          err.message,
          ServerType.SasViya
        )
      })

    expect(rejectionErrorMessage).toEqual(expectedError.message)

    // The server answered 401, and the request client rethrows that as a
    // LoginRequiredError of its own - which carries no `response` property, so
    // the message cannot be titled from the error's shape (sasjs/adapter#895).
    // The boundary marks it instead.
    expect(thrown.message).toContain('Response from Viya is below.')
    expect(thrown.message).not.toContain('No response from Viya')
    expect(responseWasReceived(thrown)).toBe(true)
  })
})

const setupSelfSignedServer = async (): Promise<{
  httpsServer: https.Server
  keys: pem.CertificateCreationResult
}> => {
  return await new Promise(async (resolve) => {
    const keys = await createCertificate()

    const httpsServer = https.createServer(
      { key: keys.clientKey, cert: keys.certificate },
      app
    )

    resolve({ httpsServer, keys })
  })
}

const createCertificate = async (): Promise<pem.CertificateCreationResult> => {
  return await new Promise((resolve, reject) => {
    pem.createCertificate(
      { days: 1, selfSigned: true },
      (error: any, keys: pem.CertificateCreationResult) => {
        if (error) reject(false)
        resolve(keys)
      }
    )
  })
}

/**
 * Returns a random status code.
 * @param statuses - an array of available statuses.
 * @returns - random item from an array of statuses.
 */
const getRandomStatus = (statuses: number[]) =>
  statuses[Math.floor(Math.random() * statuses.length)]
