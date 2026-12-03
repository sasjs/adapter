import { AuthConfig } from '../auth/AuthConfig'
import { ServerType } from '@sasjs/utils/types'
import { SASViyaApiClient } from '../SASViyaApiClient'
import {
  ErrorResponse,
  JobExecutionError,
  LoginRequiredError
} from '../types/errors'
import { ExtraResponseAttributes } from '@sasjs/utils/types'
import { BaseJobExecutor } from './JobExecutor'
import { UNAUTHENTICATED_REQUEST_MESSAGE } from './unauthenticatedRequestMessage'
import { appendExtraResponseAttributes } from '../utils'

export class JesJobExecutor extends BaseJobExecutor {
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
    authConfig?: AuthConfig,
    extraResponseAttributes: ExtraResponseAttributes[] = []
  ) {
    if (
      (authConfig as (AuthConfig & { grantType?: string }) | undefined)
        ?.grantType === 'client_credentials' &&
      config.serverType !== undefined &&
      config.serverType !== ServerType.SasViya
    )
      throw new Error('client_credentials is only supported for SAS Viya')
    const loginCallback = loginRequiredCallback || (() => Promise.resolve())

    const requestPromise = new Promise((resolve, reject) => {
      this.sasViyaApiClient
        ?.executeJob(
          sasJob,
          config.contextName,
          config.debug,
          data,
          authConfig,
          ...(config.onTokensRefreshed
            ? ([config.onTokensRefreshed] as const)
            : [])
        )
        .then((response: any) => {
          this.sasViyaApiClient.appendRequest(response, sasJob, config.debug)

          const responseObject = appendExtraResponseAttributes(
            response,
            extraResponseAttributes
          )

          resolve(responseObject)
        })
        .catch(async (e: Error) => {
          if (e instanceof JobExecutionError) {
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

            await loginCallback()
          } else {
            reject(new ErrorResponse(e?.message, e))
          }
        })
    })

    return requestPromise
  }
}
