import { AuthConfig } from '../auth/AuthConfig'
import { ServerType } from '@sasjs/utils/types'
import { SASViyaApiClient } from '../SASViyaApiClient'
import {
  ErrorResponse,
  ComputeJobExecutionError,
  LoginRequiredError
} from '../types/errors'
import { BaseJobExecutor } from './JobExecutor'
import { UNAUTHENTICATED_REQUEST_MESSAGE } from './unauthenticatedRequestMessage'

export class ComputeJobExecutor extends BaseJobExecutor {
  constructor(
    serverUrl: string,
    private sasViyaApiClient: SASViyaApiClient
  ) {
    super(serverUrl, ServerType.SasViya)
  }

  async execute(
    sasJob: string,
    data: any,
    config: any,
    loginRequiredCallback?: any,
    authConfig?: AuthConfig
  ) {
    if (
      (authConfig as (AuthConfig & { grantType?: string }) | undefined)
        ?.grantType === 'client_credentials' &&
      config.serverType !== undefined &&
      config.serverType !== ServerType.SasViya
    )
      throw new Error('client_credentials is only supported for SAS Viya')
    const loginCallback = loginRequiredCallback || (() => Promise.resolve())
    const waitForResult = true
    const expectWebout = true

    const requestPromise = new Promise((resolve, reject) => {
      this.sasViyaApiClient
        ?.executeComputeJob(
          sasJob,
          config.contextName,
          config.debug,
          data,
          authConfig,
          waitForResult,
          expectWebout,
          ...(config.onTokensRefreshed
            ? ([
                undefined,
                undefined,
                undefined,
                config.onTokensRefreshed
              ] as const)
            : [])
        )
        .then((response) => {
          this.sasViyaApiClient.appendRequest(response, sasJob, config.debug)
          resolve(response.result)
        })
        .catch(async (e: Error) => {
          if (e instanceof ComputeJobExecutionError) {
            this.sasViyaApiClient.appendRequest(e, sasJob, config.debug)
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
                authConfig
              ).then(
                (res: any) => {
                  resolve(res)
                },
                (err: any) => {
                  reject(err)
                }
              )
            })

            await loginCallback()
          } else {
            reject(new ErrorResponse(e?.message, e))
          }
        })
    })

    return requestPromise
  }
}
