import SASjsBase, { ExecuteScriptParams } from '../SASjsBase'
import type { SAS9ApiClient } from '../SAS9ApiClient'
import type { RequestClient } from '../request/RequestClient'
import type { JobExecutor } from '../job-execution/JobExecutor'
import { ServerType, ExtraResponseAttributes } from '@sasjs/utils/types'
import type { AuthConfig } from '../auth/AuthConfig'
import { validateInput } from '../utils'
import { ErrorResponse } from '../types/errors'
import {
  buildSas9Clients,
  executeSas9Script,
  executeSas9Request
} from './sas9Platform'

/**
 * SAS 9-only SASjs adapter facade.
 *
 * Exposes the full SASjs surface while importing only the SAS 9 API client,
 * SAS 9/web job executors, and shared core. Defaults `serverType` to
 * `ServerType.Sas9` and throws at construction if configured with another
 * server type.
 */
export class SASjsSas9 extends SASjsBase {
  protected sas9ApiClient!: SAS9ApiClient | null
  protected sas9JobExecutor!: JobExecutor | null
  protected webJobExecutor!: JobExecutor | null

  protected getDefaultServerType(): ServerType {
    return ServerType.Sas9
  }

  protected getAllowedServerTypes(): ServerType[] {
    return [ServerType.Sas9]
  }

  protected setupPlatformClients(requestClient: RequestClient) {
    this.sas9ApiClient ??= null
    const clients = buildSas9Clients(
      this.sasjsConfig,
      this.jobsPath,
      requestClient,
      this.sas9ApiClient,
      true,
      true
    )
    this.sas9ApiClient = clients.sas9ApiClient
    this.sas9JobExecutor = clients.sas9JobExecutor
    this.webJobExecutor = clients.webJobExecutor
  }

  protected async resendPlatformWaitingRequests() {
    await this.webJobExecutor?.resendWaitingRequests()
  }

  public async executeScript(params: ExecuteScriptParams) {
    this.isMethodSupported('executeScript', [ServerType.Sas9])
    return await executeSas9Script(this.sas9ApiClient, params)
  }

  public async request(
    sasJob: string,
    data: { [key: string]: any } | null,
    config: { [key: string]: any } = {},
    loginRequiredCallback?: () => any,
    authConfig?: AuthConfig,
    extraResponseAttributes: ExtraResponseAttributes[] = []
  ) {
    config = {
      ...this.sasjsConfig,
      ...config
    }

    const validationResult = validateInput(data)
    if (!validationResult.status) {
      return Promise.reject(new ErrorResponse(validationResult.msg))
    }

    this.validateServerType(config.serverType)
    return await executeSas9Request(
      {
        sas9JobExecutor: this.sas9JobExecutor,
        webJobExecutor: this.webJobExecutor
      },
      sasJob,
      data,
      config,
      loginRequiredCallback,
      authConfig,
      extraResponseAttributes
    )
  }
}

export default SASjsSas9
