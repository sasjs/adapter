import SASjsBase, { ExecuteScriptParams } from '../SASjsBase'
import type { SASViyaApiClient } from '../SASViyaApiClient'
import type { RequestClient } from '../request/RequestClient'
import type { JobExecutor } from '../job-execution/JobExecutor'
import type {
  EditContextInput,
  PollOptions,
  VerboseMode,
  DeployProgress
} from '../types'
import {
  ServerType,
  MacroVar,
  ExtraResponseAttributes,
  SasAuthResponse
} from '@sasjs/utils/types'
import type { AuthConfig } from '../auth/AuthConfig'
import type { OnTokensRefreshed } from '../auth/getTokens'
import { validateInput } from '../utils'
import { ErrorResponse } from '../types/errors'
import {
  buildViyaClients,
  executeViyaScript,
  executeViyaRequest,
  startViyaComputeJob
} from './viyaPlatform'

/**
 * SAS Viya-only SASjs adapter facade.
 *
 * Exposes the full SASjs surface while importing only the SAS Viya client,
 * executors, and shared core. Defaults `serverType` to `ServerType.SasViya`
 * and throws at construction if configured with another server type.
 */
export class SASjsViya extends SASjsBase {
  protected sasViyaApiClient!: SASViyaApiClient | null
  protected webJobExecutor!: JobExecutor | null
  protected computeJobExecutor!: JobExecutor | null
  protected jesJobExecutor!: JobExecutor | null

  protected getDefaultServerType(): ServerType {
    return ServerType.SasViya
  }

  protected getAllowedServerTypes(): ServerType[] {
    return [ServerType.SasViya]
  }

  protected setupPlatformClients(requestClient: RequestClient) {
    this.sasViyaApiClient ??= null
    const clients = buildViyaClients(
      this.sasjsConfig,
      this.jobsPath,
      requestClient,
      this.sasViyaApiClient,
      true
    )
    this.sasViyaApiClient = clients.sasViyaApiClient
    this.webJobExecutor = clients.webJobExecutor
    this.computeJobExecutor = clients.computeJobExecutor
    this.jesJobExecutor = clients.jesJobExecutor
  }

  protected async resendPlatformWaitingRequests() {
    await this.webJobExecutor?.resendWaitingRequests()
    await this.computeJobExecutor?.resendWaitingRequests()
    await this.jesJobExecutor?.resendWaitingRequests()
  }

  public setDebugState(value: boolean) {
    super.setDebugState(value)
    if (this.sasViyaApiClient) {
      this.sasViyaApiClient.debug = value
    }
  }

  public async executeScript(params: ExecuteScriptParams) {
    this.isMethodSupported('executeScript', [ServerType.SasViya])
    return await executeViyaScript(
      {
        sasjsConfig: this.sasjsConfig,
        sasViyaApiClient: this.sasViyaApiClient
      },
      params
    )
  }

  public async getComputeContexts(accessToken: string) {
    this.isMethodSupported('getComputeContexts', [ServerType.SasViya])
    return await this.sasViyaApiClient!.getComputeContexts(accessToken)
  }

  public async getLauncherContexts(accessToken: string) {
    this.isMethodSupported('getLauncherContexts', [ServerType.SasViya])
    return await this.sasViyaApiClient!.getLauncherContexts(accessToken)
  }

  public getDefaultComputeContexts() {
    this.isMethodSupported('getDefaultComputeContexts', [ServerType.SasViya])
    return this.sasViyaApiClient!.getDefaultComputeContexts()
  }

  public async getExecutableContexts(authConfig: AuthConfig) {
    this.isMethodSupported('getExecutableContexts', [ServerType.SasViya])
    return await this.sasViyaApiClient!.getExecutableContexts(authConfig)
  }

  public async createComputeContext(
    contextName: string,
    launchContextName: string,
    sharedAccountId: string,
    autoExecLines: string[],
    accessToken: string,
    authorisedUsers?: string[]
  ) {
    this.isMethodSupported('createComputeContext', [ServerType.SasViya])
    return await this.sasViyaApiClient!.createComputeContext(
      contextName,
      launchContextName,
      sharedAccountId,
      autoExecLines,
      accessToken,
      authorisedUsers
    )
  }

  public async createLauncherContext(
    contextName: string,
    description: string,
    launchType: string,
    accessToken: string
  ) {
    this.isMethodSupported('createLauncherContext', [ServerType.SasViya])
    return await this.sasViyaApiClient!.createLauncherContext(
      contextName,
      description,
      launchType,
      accessToken
    )
  }

  public async editComputeContext(
    contextName: string,
    editedContext: EditContextInput,
    accessToken?: string
  ) {
    this.isMethodSupported('editComputeContext', [ServerType.SasViya])
    return await this.sasViyaApiClient!.editComputeContext(
      contextName,
      editedContext,
      accessToken
    )
  }

  public async deleteComputeContext(contextName: string, accessToken?: string) {
    this.isMethodSupported('deleteComputeContext', [ServerType.SasViya])
    return await this.sasViyaApiClient!.deleteComputeContext(
      contextName,
      accessToken
    )
  }

  public async getComputeContextByName(
    contextName: string,
    accessToken?: string
  ) {
    this.isMethodSupported('getComputeContextByName', [ServerType.SasViya])
    return await this.sasViyaApiClient!.getComputeContextByName(
      contextName,
      accessToken
    )
  }

  public async getComputeContextById(contextId: string, accessToken?: string) {
    this.isMethodSupported('getComputeContextById', [ServerType.SasViya])
    return await this.sasViyaApiClient!.getComputeContextById(
      contextId,
      accessToken
    )
  }

  public async createSession(contextName: string, accessToken: string) {
    this.isMethodSupported('createSession', [ServerType.SasViya])
    return await this.sasViyaApiClient!.createSession(contextName, accessToken)
  }

  public async createFolder(
    folderName: string,
    parentFolderPath: string,
    parentFolderUri?: string,
    accessToken?: string,
    sasApiClient?: SASViyaApiClient,
    isForced?: boolean
  ) {
    if (sasApiClient) {
      return await sasApiClient.createFolder(
        folderName,
        parentFolderPath,
        parentFolderUri,
        accessToken,
        isForced
      )
    }

    return await this.sasViyaApiClient!.createFolder(
      folderName,
      parentFolderPath,
      parentFolderUri,
      accessToken,
      isForced
    )
  }

  public async createFile(
    fileName: string,
    content: Buffer,
    parentFolderPath: string,
    parentFolderUri?: string,
    accessToken?: string,
    sasApiClient?: SASViyaApiClient
  ) {
    if (sasApiClient)
      return await sasApiClient.createFile(
        fileName,
        content,
        parentFolderPath,
        parentFolderUri,
        accessToken
      )
    return await this.sasViyaApiClient!.createFile(
      fileName,
      content,
      parentFolderPath,
      parentFolderUri,
      accessToken
    )
  }

  public async getFileContent(
    folderPath: string,
    fileName: string,
    accessToken?: string
  ) {
    this.isMethodSupported('getFileContent', [ServerType.SasViya])
    return await this.sasViyaApiClient!.getFileContent(
      folderPath,
      fileName,
      accessToken
    )
  }

  public async updateFileContent(
    folderPath: string,
    fileName: string,
    content: string,
    accessToken?: string
  ) {
    this.isMethodSupported('updateFileContent', [ServerType.SasViya])
    return await this.sasViyaApiClient!.updateFileContent(
      folderPath,
      fileName,
      content,
      accessToken
    )
  }

  public async getFolder(folderPath: string, accessToken?: string) {
    this.isMethodSupported('getFolder', [ServerType.SasViya])
    return await this.sasViyaApiClient!.getFolder(folderPath, accessToken)
  }

  public async deleteFolder(folderPath: string, accessToken: string) {
    this.isMethodSupported('deleteFolder', [ServerType.SasViya])
    return await this.sasViyaApiClient?.deleteFolder(folderPath, accessToken)
  }

  public async listFolder(
    sourceFolder: string,
    accessToken?: string,
    limit?: number,
    returnDetails = false
  ) {
    this.isMethodSupported('listFolder', [ServerType.SasViya])
    return await this.sasViyaApiClient?.listFolder(
      sourceFolder,
      accessToken,
      limit,
      {
        returnDetails
      }
    )
  }

  public async moveFolder(
    sourceFolder: string,
    targetParentFolder: string,
    targetFolderName: string,
    accessToken: string
  ) {
    this.isMethodSupported('moveFolder', [ServerType.SasViya])
    return await this.sasViyaApiClient?.moveFolder(
      sourceFolder,
      targetParentFolder,
      targetFolderName,
      accessToken
    )
  }

  public async createJobDefinition(
    jobName: string,
    code: string,
    parentFolderPath?: string,
    parentFolderUri?: string,
    accessToken?: string,
    sasApiClient?: SASViyaApiClient
  ) {
    this.isMethodSupported('createJobDefinition', [ServerType.SasViya])

    if (sasApiClient)
      return await sasApiClient.createJobDefinition(
        jobName,
        code,
        parentFolderPath,
        parentFolderUri,
        accessToken
      )
    return await this.sasViyaApiClient!.createJobDefinition(
      jobName,
      code,
      parentFolderPath,
      parentFolderUri,
      accessToken
    )
  }

  public async getAuthCode(clientId: string) {
    this.isMethodSupported('getAuthCode', [ServerType.SasViya])
    return await this.sasViyaApiClient!.getAuthCode(clientId)
  }

  public async getAccessToken(
    clientId: string,
    clientSecret: string,
    authCode: string
  ): Promise<SasAuthResponse> {
    this.isMethodSupported('getAccessToken', [ServerType.SasViya])
    return await this.sasViyaApiClient!.getAccessToken(
      clientId,
      clientSecret,
      authCode
    )
  }

  public async refreshTokens(
    clientId: string,
    clientSecret: string,
    refreshToken: string
  ): Promise<SasAuthResponse> {
    this.isMethodSupported('refreshTokens', [ServerType.SasViya])
    return await this.sasViyaApiClient!.refreshTokens(
      clientId,
      clientSecret,
      refreshToken
    )
  }

  public async deleteClient(clientId: string, accessToken: string) {
    this.isMethodSupported('deleteClient', [ServerType.SasViya])
    return await this.sasViyaApiClient!.deleteClient(clientId, accessToken)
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
    return await executeViyaRequest(
      {
        webJobExecutor: this.webJobExecutor,
        computeJobExecutor: this.computeJobExecutor,
        jesJobExecutor: this.jesJobExecutor
      },
      sasJob,
      data,
      config,
      loginRequiredCallback,
      authConfig,
      extraResponseAttributes
    )
  }

  public async deployServicePack(
    serviceJson: any,
    appLoc?: string,
    serverUrl?: string,
    accessToken?: string | (() => Promise<string> | string),
    isForced = false,
    onProgress?: (progress: DeployProgress) => void
  ) {
    this.isMethodSupported('deployServicePack', [ServerType.SasViya])
    const { deployViyaServicePack } = await import('./viyaDeploy')
    await deployViyaServicePack(
      {
        sasjsConfig: this.sasjsConfig,
        requestClient: this.requestClient,
        sasViyaApiClient: this.sasViyaApiClient,
        createFolder: this.createFolder.bind(this),
        createFile: this.createFile.bind(this),
        createJobDefinition: this.createJobDefinition.bind(this)
      },
      serviceJson,
      appLoc,
      serverUrl,
      accessToken,
      isForced,
      onProgress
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

    this.isMethodSupported('startComputeJob', [ServerType.SasViya])
    this.validateServerType(config.serverType)

    if (verboseMode) {
      this.requestClient?.setVerboseMode(verboseMode)
      this.requestClient?.enableVerboseMode()
    } else if (verboseMode === false) this.requestClient?.disableVerboseMode()

    return await startViyaComputeJob(
      { sasViyaApiClient: this.sasViyaApiClient },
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

export default SASjsViya
