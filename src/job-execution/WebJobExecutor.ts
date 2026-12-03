import { getTokens } from '../auth/getTokens'
import { AuthConfig } from '../auth/AuthConfig'
import NodeFormData from 'form-data'
import { ExtraResponseAttributes, ServerType } from '@sasjs/utils/types'
import {
  ErrorResponse,
  JobExecutionError,
  LoginRequiredError
} from '../types/errors'
import { generateFileUploadForm } from '../file/generateFileUploadForm'
import { generateTableUploadForm } from '../file/generateTableUploadForm'
import { RequestClient } from '../request/RequestClient'
import { SASViyaApiClient } from '../SASViyaApiClient'
import {
  isRelativePath,
  parseSasViyaDebugResponse,
  parseSasViyaLogDebugResponse,
  appendExtraResponseAttributes,
  parseWeboutResponse,
  getFormData,
  hasWeboutBlob,
  isNode
} from '../utils'
import { BaseJobExecutor } from './JobExecutor'
import { UNAUTHENTICATED_REQUEST_MESSAGE } from './unauthenticatedRequestMessage'

export interface WaitingRequstPromise {
  promise: Promise<any> | null
  resolve: any
  reject: any
}
export class WebJobExecutor extends BaseJobExecutor {
  constructor(
    serverUrl: string,
    serverType: ServerType,
    private jobsPath: string,
    private requestClient: RequestClient,
    private sasViyaApiClient: SASViyaApiClient
  ) {
    super(serverUrl, serverType)
  }

  async execute(
    sasJob: string,
    data: any,
    config: any,
    loginRequiredCallback?: any,
    authConfig?: AuthConfig,
    extraResponseAttributes: ExtraResponseAttributes[] = []
  ) {
    const loginCallback = loginRequiredCallback
    const program = isRelativePath(sasJob)
      ? config.appLoc
        ? config.appLoc.replace(/\/?$/, '/') + sasJob.replace(/^\//, '')
        : sasJob
      : sasJob
    let apiUrl = `${config.serverUrl}${this.jobsPath}/?${'_program=' + program}`

    let accessToken = authConfig?.access_token
    const grantType = (
      authConfig as (AuthConfig & { grantType?: string }) | undefined
    )?.grantType
    if (
      grantType !== undefined &&
      grantType !== 'client_credentials' &&
      grantType !== 'authorization_code'
    )
      throw new Error('Unsupported OAuth grant type')
    if (grantType === 'client_credentials') {
      if (!isNode())
        throw new Error('client_credentials is only supported in Node')
      if (
        this.serverType !== ServerType.SasViya ||
        config.serverType !== ServerType.SasViya
      )
        throw new Error('client_credentials is only supported for SAS Viya')
    }
    const tokenProvider =
      isNode() &&
      config.serverType === ServerType.SasViya &&
      authConfig &&
      ((authConfig as AuthConfig & { grantType?: string }).grantType ===
        'client_credentials' ||
        authConfig.refresh_token)
        ? async () =>
            (
              await getTokens(
                this.requestClient,
                authConfig,
                ServerType.SasViya,
                config.onTokensRefreshed
              )
            ).access_token
        : undefined
    if (tokenProvider && authConfig) {
      accessToken = (
        await getTokens(
          this.requestClient,
          authConfig,
          ServerType.SasViya,
          config.onTokensRefreshed
        )
      ).access_token
    }

    if (config.serverType === ServerType.SasViya) {
      let jobUri
      try {
        jobUri = await this.getJobUri(
          program,
          isNode() ? accessToken : undefined,
          tokenProvider
        )
      } catch (e: any) {
        return new Promise(async (resolve, reject) => {
          if (e instanceof LoginRequiredError) {
            if (!loginRequiredCallback) {
              reject(new ErrorResponse(UNAUTHENTICATED_REQUEST_MESSAGE, e))
              return
            }
            this.appendWaitingRequest(() => {
              return this.execute(
                sasJob,
                data,
                config,
                loginRequiredCallback,
                authConfig,
                extraResponseAttributes
              ).then(
                (res: any) => {
                  resolve(res)
                },
                (err: any) => {
                  reject(err)
                }
              )
            })

            if (loginCallback) await loginCallback()
          } else {
            reject(new ErrorResponse(e?.message, e))
          }
        })
      }

      if (jobUri.length > 0) {
        apiUrl += '&_job=' + jobUri
        /**
         * Using both _job and _program parameters will cause a conflict in the JES web app, as it's not clear whether or not the server should make the extra fetch for the job uri.
         * To handle this, we add the extra underscore and recreate the _program variable in the SAS side of the SASjs adapter so it remains available for backend developers.
         */
        apiUrl = apiUrl.replace('_program=', '__program=')
      }

      // Append context name to URL if provided and non-empty
      apiUrl += config.contextName?.trim()
        ? `&_contextname=${encodeURIComponent(config.contextName)}`
        : ''

      if (config.runAsTask === true) {
        apiUrl += '&_executionTasks=true'
      }
    }

    let requestParams = {
      ...this.getRequestParams(config)
    }

    /**
     * Use the available form data object (FormData in Browser, NodeFormData in
     *  Node)
     */
    let formData = getFormData()

    // FIXME(viya - SAS Track CS0409737): remove when Viya stops rejecting empty multipart on
    // _executionTasks=true. Dummy file keeps the body non-empty
    const hasExecutionTasksFlag = config.runAsTask === true

    // Move debug params to URL for viya; viya seems to honor them more
    // reliably in the query string than the multipart body.
    if (
      hasExecutionTasksFlag &&
      config.debug &&
      config.serverType === ServerType.SasViya
    ) {
      const debugKeys = ['_debug', '_omitSessionResults']
      debugKeys.forEach((key) => {
        if (requestParams[key] !== undefined) {
          apiUrl += `&${key}=${encodeURIComponent(requestParams[key])}`
          delete requestParams[key]
        }
      })
    }

    if (data) {
      const stringifiedData = JSON.stringify(data)
      if (
        config.serverType === ServerType.Sas9 ||
        stringifiedData.length > 500000 ||
        stringifiedData.includes(';')
      ) {
        // file upload approach
        try {
          formData = generateFileUploadForm(formData, data)
        } catch (e: any) {
          return Promise.reject(new ErrorResponse(e?.message, e))
        }
      } else {
        // param based approach
        try {
          const { formData: newFormData, requestParams: params } =
            generateTableUploadForm(formData, data)
          formData = newFormData
          requestParams = { ...requestParams, ...params }

          if (
            config.serverType === ServerType.SasViya &&
            hasExecutionTasksFlag
          ) {
            addDummyFile(formData)
          }
        } catch (e: any) {
          return Promise.reject(new ErrorResponse(e?.message, e))
        }
      }
    } else {
      if (config.serverType === ServerType.SasViya && hasExecutionTasksFlag) {
        addDummyFile(formData)
      }
    }

    for (const key in requestParams) {
      if (requestParams.hasOwnProperty(key)) {
        formData.append(key, requestParams[key])
      }
    }

    /* The NodeFormData object does not set the request header - so, set it */
    const contentType =
      formData instanceof NodeFormData && typeof FormData === 'undefined'
        ? `multipart/form-data; boundary=${
            formData.getHeaders()['content-type']
          }`
        : 'multipart/form-data'

    if (tokenProvider && authConfig) {
      accessToken = (
        await getTokens(
          this.requestClient,
          authConfig,
          ServerType.SasViya,
          config.onTokensRefreshed
        )
      ).access_token
    }

    const requestPromise = new Promise((resolve, reject) => {
      this.requestClient!.post(apiUrl, formData, accessToken, contentType)
        .then(async (res: any) => {
          this.requestClient!.appendRequest(res, sasJob, config.debug)

          let jsonResponse = res.result

          if (config.debug) {
            switch (this.serverType) {
              case ServerType.SasViya:
                // Route on the shape of the response itself. The JES web app
                // returns the webout inline in a script-constructed Blob when
                // it runs the job as a compute task, and as an iframe file URL
                // otherwise - but the _debug value sent does not determine
                // which: a _debug=128 request without _EXECUTIONTASKS gets the
                // iframe form back. A result that is already an object has
                // been parsed upstream, and parseSasViyaDebugResponse also
                // falls back to blob extraction, so either parser copes with
                // a response that mixes the two.
                jsonResponse =
                  typeof res.result !== 'string' || hasWeboutBlob(res.result)
                    ? await parseSasViyaLogDebugResponse(res.result)
                    : await parseSasViyaDebugResponse(
                        res.result,
                        this.requestClient,
                        this.serverUrl,
                        accessToken,
                        tokenProvider
                      )
                break
              case ServerType.Sas9:
                jsonResponse =
                  typeof res.result === 'string'
                    ? parseWeboutResponse(res.result, apiUrl)
                    : res.result
                break
            }
          }

          const responseObject = appendExtraResponseAttributes(
            { result: jsonResponse, log: res.log },
            extraResponseAttributes
          )
          resolve(responseObject)
        })
        .catch(async (e: Error) => {
          if (e instanceof JobExecutionError) {
            this.requestClient!.appendRequest(e, sasJob, config.debug)
            reject(new ErrorResponse(e?.message, e))
          }

          if (e instanceof LoginRequiredError) {
            if (!loginRequiredCallback) {
              reject(new ErrorResponse(UNAUTHENTICATED_REQUEST_MESSAGE, e))
              return
            }

            this.appendWaitingRequest(() => {
              return this.execute(
                sasJob,
                data,
                config,
                loginRequiredCallback,
                authConfig,
                extraResponseAttributes
              ).then(
                (res: any) => {
                  resolve(res)
                },
                (err: any) => {
                  reject(err)
                }
              )
            })

            if (loginCallback) await loginCallback()
          } else reject(new ErrorResponse(e?.message, e))
        })
    })

    return requestPromise
  }

  protected getRequestParams(config: any): any {
    const requestParams = super.getRequestParams(config)

    // FIXME(viya - possible issue with default debug flags)
    // runAsTask on Viya: use _debug=128 (not 131) and omit _omittextlog
    if (
      config.debug &&
      config.serverType === ServerType.SasViya &&
      config.runAsTask === true
    ) {
      requestParams['_debug'] = 128
      delete requestParams['_omittextlog']
    }

    return requestParams
  }

  private async getJobUri(
    sasJob: string,
    accessToken?: string,
    tokenProvider?: () => Promise<string | undefined>
  ) {
    if (!this.sasViyaApiClient) return ''
    let uri = ''

    // sasJob arrives with the appLoc already applied, so the folder is
    // everything before the last segment. Reading the first two segments only
    // would look up folder 'services' and job 'common' for a job like
    // services/common/configure.
    const folderPathParts = sasJob.split('/')
    const jobName = folderPathParts.pop() || ''
    const folderPath = folderPathParts.join('/')

    if (!jobName) {
      throw new Error('Job name is empty, null or undefined.')
    }

    const locJobs = tokenProvider
      ? await this.sasViyaApiClient.getJobsInFolder(
          folderPath,
          accessToken,
          tokenProvider
        )
      : accessToken
        ? await this.sasViyaApiClient.getJobsInFolder(folderPath, accessToken)
        : await this.sasViyaApiClient.getJobsInFolder(folderPath)
    if (locJobs) {
      const job = locJobs.find(
        (el: any) => el.name === jobName && el.contentType === 'jobDefinition'
      )
      if (job) {
        uri = job.uri
      }
    }
    return uri
  }
}

function addDummyFile(formData: NodeFormData | FormData) {
  if (isNode()) {
    ;(formData as NodeFormData).append('_sasjs_noop', '', {
      filename: '_sasjs_noop.txt',
      contentType: 'text/plain'
    })
  } else {
    ;(formData as FormData).append(
      '_sasjs_noop',
      new Blob([''], { type: 'text/plain' }),
      '_sasjs_noop.txt'
    )
  }
}
