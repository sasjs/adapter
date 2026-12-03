import { AuthConfig } from '../auth/AuthConfig'
import NodeFormData from 'form-data'
import { ExtraResponseAttributes, ServerType } from '@sasjs/utils/types'
import {
  ErrorResponse,
  JobExecutionError,
  LoginRequiredError
} from '../types/errors'
import { generateFileUploadForm } from '../file/generateFileUploadForm'
import { RequestClient } from '../request/RequestClient'
import { getFormData } from '../utils'

import {
  isRelativePath,
  appendExtraResponseAttributes,
  getValidJson
} from '../utils'
import { BaseJobExecutor } from './JobExecutor'
import { UNAUTHENTICATED_REQUEST_MESSAGE } from './unauthenticatedRequestMessage'

export class SasjsJobExecutor extends BaseJobExecutor {
  constructor(
    serverUrl: string,
    private jobsPath: string,
    private requestClient: RequestClient
  ) {
    super(serverUrl, ServerType.Sasjs)
  }

  async execute(
    sasJob: string,
    data: any,
    config: any,
    loginRequiredCallback?: any,
    authConfig?: AuthConfig,
    extraResponseAttributes: ExtraResponseAttributes[] = []
  ) {
    const grantType = (
      authConfig as (AuthConfig & { grantType?: string }) | undefined
    )?.grantType
    if (grantType === 'client_credentials')
      throw new Error('client_credentials is only supported for SAS Viya')
    if (grantType !== undefined && grantType !== 'authorization_code')
      throw new Error('Unsupported OAuth grant type')

    const loginCallback = loginRequiredCallback
    const program =
      isRelativePath(sasJob) && config.appLoc
        ? config.appLoc.replace(/\/?$/, '/') + sasJob.replace(/^\//, '')
        : sasJob

    let apiUrl = `${config.serverUrl}${this.jobsPath}/?${'_program=' + program}`

    let requestParams = {
      ...this.getRequestParams(config)
    }

    /**
     * Use the available form data object (FormData in Browser, NodeFormData in
     *  Node)
     */
    let formData = getFormData()

    if (data) {
      // file upload approach
      try {
        formData = generateFileUploadForm(formData, data)
      } catch (e: any) {
        return Promise.reject(new ErrorResponse(e?.message, e))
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

    const requestPromise = new Promise((resolve, reject) => {
      this.requestClient!.post(
        apiUrl,
        formData,
        authConfig?.access_token,
        contentType
      )
        .then(async (res: any) => {
          if (Object.entries(res.result).length < 1) {
            throw new JobExecutionError(
              0,
              `No webout was returned by job ${program}.  Please check the SAS log for more info.`,
              res.log
            )
          }

          const { result } = res

          if (result && typeof result === 'string' && result.trim())
            res.result = getValidJson(result)

          this.requestClient!.appendRequest(res, sasJob, config.debug)

          const responseObject = appendExtraResponseAttributes(
            res,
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
}
