import SASjsBase, { ExecuteScriptParams } from '../SASjsBase'
import type { SASjsApiClient } from '../SASjsApiClient'
import type { SASjsAuthResponse } from '../SASjsApiClient'
import type { RequestClient } from '../request/RequestClient'
import type { JobExecutor } from '../job-execution/JobExecutor'
import type { ExecutionQuery, PollOptions, VerboseMode } from '../types'
import {
  ServerType,
  MacroVar,
  ExtraResponseAttributes
} from '@sasjs/utils/types'
import type { AuthConfig } from '../auth/AuthConfig'
import type { OnTokensRefreshed } from '../auth/getTokens'
import { validateInput } from '../utils'
import { ErrorResponse } from '../types/errors'
import {
  createSasjsRequestClient,
  buildSasjsClients,
  executeSasjsScript,
  executeSasjsRequest,
  startSasjsComputeJob
} from './serverPlatform'

/**
 * SASjs Server-only SASjs adapter facade.
 *
 * Exposes the full SASjs surface while importing only `SASjsApiClient`,
 * `SasjsRequestClient`, `SasjsJobExecutor`, and shared core. Defaults
 * `serverType` to `ServerType.Sasjs` and throws at construction if configured
 * with another server type.
 */
export class SASjsServer extends SASjsBase {
  protected sasJSApiClient!: SASjsApiClient | null
  protected sasJSApiBasePath!: string | null
  protected sasjsJobExecutor!: JobExecutor | null

  protected getDefaultServerType(): ServerType {
    return ServerType.Sasjs
  }

  protected getAllowedServerTypes(): ServerType[] {
    return [ServerType.Sasjs]
  }

  protected createRequestClient(): RequestClient {
    return createSasjsRequestClient(this.sasjsConfig)
  }

  protected setupPlatformClients(
    requestClient: RequestClient,
    apiBasePath: string
  ) {
    this.sasJSApiClient ??= null
    this.sasJSApiBasePath ??= null
    const clients = buildSasjsClients(
      this.sasjsConfig,
      this.jobsPath,
      requestClient,
      apiBasePath,
      this.sasJSApiClient,
      this.sasJSApiBasePath,
      true
    )
    this.sasJSApiClient = clients.sasJSApiClient
    this.sasJSApiBasePath = clients.sasJSApiBasePath
    this.sasjsJobExecutor = clients.sasjsJobExecutor
  }

  protected async resendPlatformWaitingRequests() {
    await this.sasjsJobExecutor?.resendWaitingRequests()
  }

  public async executeScript(params: ExecuteScriptParams) {
    this.isMethodSupported('executeScript', [ServerType.Sasjs])
    return await executeSasjsScript(this.sasJSApiClient, params)
  }

  public async executeJob(
    query: ExecutionQuery,
    appLoc: string,
    authConfig?: AuthConfig
  ) {
    this.isMethodSupported('executeScript', [ServerType.Sasjs])
    return await this.sasJSApiClient?.executeJob(query, appLoc, authConfig)
  }

  public async getAccessToken(
    clientId: string,
    _clientSecret: string,
    authCode: string
  ): Promise<SASjsAuthResponse> {
    this.isMethodSupported('getAccessToken', [ServerType.Sasjs])
    return await this.sasJSApiClient!.getAccessToken(clientId, authCode)
  }

  public async refreshTokens(
    _clientId: string,
    _clientSecret: string,
    refreshToken: string
  ): Promise<SASjsAuthResponse> {
    this.isMethodSupported('refreshTokens', [ServerType.Sasjs])
    return await this.sasJSApiClient!.refreshTokens(refreshToken)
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
    return await executeSasjsRequest(
      this.sasjsJobExecutor,
      sasJob,
      data,
      config,
      loginRequiredCallback,
      authConfig,
      extraResponseAttributes
    )
  }

  public async startComputeJob(
    sasJob: string,
    data: any,
    config: any = {},
    authConfig?: AuthConfig,
    waitForResult?: boolean,
    pollOptions?: PollOptions,
    printPid = false,
    variables?: MacroVar,
    verboseMode?: VerboseMode,
    onTokensRefreshed?: OnTokensRefreshed
  ) {
    config = {
      ...this.sasjsConfig,
      ...config
    }

    this.isMethodSupported('startComputeJob', [ServerType.Sasjs])
    this.validateServerType(config.serverType)

    if (verboseMode) {
      this.requestClient?.setVerboseMode(verboseMode)
      this.requestClient?.enableVerboseMode()
    } else if (verboseMode === false) this.requestClient?.disableVerboseMode()

    return startSasjsComputeJob(
      this.sasJSApiClient,
      sasJob,
      data,
      config,
      authConfig,
      waitForResult,
      pollOptions,
      printPid,
      variables,
      onTokensRefreshed
    )
  }
}

export default SASjsServer
