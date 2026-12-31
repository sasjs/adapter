import { validateInput } from './utils'
import {
  EditContextInput,
  PollOptions,
  VerboseMode,
  ErrorResponse,
  ExecutionQuery,
  DeployProgress
} from './types'
import { SASViyaApiClient } from './SASViyaApiClient'
import { SAS9ApiClient } from './SAS9ApiClient'
import { SASjsApiClient, SASjsAuthResponse } from './SASjsApiClient'
import type { OnTokensRefreshed } from './auth/getTokens'
import type { AuthConfig } from './auth/AuthConfig'
import {
  ServerType,
  MacroVar,
  ExtraResponseAttributes,
  SasAuthResponse
} from '@sasjs/utils/types'
import { RequestClient } from './request/RequestClient'
import type { JobExecutor } from './job-execution/JobExecutor'
import SASjsBase, { ExecuteScriptParams } from './SASjsBase'
import {
  buildViyaClients,
  executeViyaScript,
  executeViyaRequest,
  startViyaComputeJob
} from './entries/viyaPlatform'
import {
  buildSas9Clients,
  executeSas9Script,
  executeSas9Request
} from './entries/sas9Platform'
import {
  createSasjsRequestClient,
  buildSasjsClients,
  executeSasjsScript,
  executeSasjsRequest,
  startSasjsComputeJob
} from './entries/serverPlatform'

/**
 * SASjs is a JavaScript adapter for SAS.
 *
 */
export default class SASjs extends SASjsBase {
  protected sasViyaApiClient!: SASViyaApiClient | null
  protected sas9ApiClient!: SAS9ApiClient | null
  protected sasJSApiClient!: SASjsApiClient | null
  /** The mount the cached client was built for, so a change rebuilds it. */
  protected sasJSApiBasePath!: string | null
  protected webJobExecutor!: JobExecutor | null
  protected sasjsJobExecutor!: JobExecutor | null
  protected computeJobExecutor!: JobExecutor | null
  protected jesJobExecutor!: JobExecutor | null
  protected sas9JobExecutor!: JobExecutor | null

  protected createRequestClient(): RequestClient {
    return this.sasjsConfig.serverType === ServerType.Sasjs
      ? createSasjsRequestClient(this.sasjsConfig)
      : super.createRequestClient()
  }

  /**
   * Builds the platform-specific API clients and job executors for the
   * configured server type. Kept separate from setupConfiguration so a
   * platform facade can supply its own set without touching the shared setup.
   */
  protected setupPlatformClients(
    requestClient: RequestClient,
    apiBasePath: string
  ) {
    this.sasViyaApiClient ??= null
    this.sas9ApiClient ??= null
    this.sasJSApiClient ??= null
    this.sasJSApiBasePath ??= null

    const viya = buildViyaClients(
      this.sasjsConfig,
      this.jobsPath,
      requestClient,
      this.sasViyaApiClient,
      this.sasjsConfig.serverType === ServerType.SasViya
    )
    this.sasViyaApiClient = viya.sasViyaApiClient
    this.webJobExecutor = viya.webJobExecutor
    this.computeJobExecutor = viya.computeJobExecutor
    this.jesJobExecutor = viya.jesJobExecutor

    const sas9 = buildSas9Clients(
      this.sasjsConfig,
      this.jobsPath,
      requestClient,
      this.sas9ApiClient,
      this.sasjsConfig.serverType === ServerType.Sas9,
      false
    )
    this.sas9ApiClient = sas9.sas9ApiClient
    this.sas9JobExecutor = sas9.sas9JobExecutor

    const sasjs = buildSasjsClients(
      this.sasjsConfig,
      this.jobsPath,
      requestClient,
      apiBasePath,
      this.sasJSApiClient,
      this.sasJSApiBasePath,
      this.sasjsConfig.serverType === ServerType.Sasjs
    )
    this.sasJSApiClient = sasjs.sasJSApiClient
    this.sasJSApiBasePath = sasjs.sasJSApiBasePath
    this.sasjsJobExecutor = sasjs.sasjsJobExecutor
  }

  protected async resendPlatformWaitingRequests() {
    await this.webJobExecutor?.resendWaitingRequests()
    await this.computeJobExecutor?.resendWaitingRequests()
    await this.jesJobExecutor?.resendWaitingRequests()
    await this.sasjsJobExecutor?.resendWaitingRequests()
  }

  /**
   * Executes code on a SAS server.
   * @param linesOfCode - lines of code to run.
   * @param fileName - (required for server type sas viya) name of the file to run. It will be converted to path to the file being submitted for execution.
   * @param contextName - (required for server type sas viya) context name on which code will be run on the server.
   * @param runTime - (required for server type sasjs) a string to represent runTime for code execution.
   * @param authConfig - (optional) a valid client, secret, refresh and access tokens that are authorised to execute scripts.
   * @param authConfigSas9 - (required for server type sas9) a valid username and password that are authorised to execute scripts. Deprecated: the credentials are appended to the `_program` query string, which SAS 9 only accepts when the platform is configured to allow URL credentials. See the "SAS 9 credentials" note in the README.
   * @param debug - (optional) if true, global debug config will be overriden
   * @param onTokensRefreshed - (optional, SAS Viya only) callback invoked with the rotated token pair after a successful internal refresh, so consumers that persist tokens can store the new pair.
   */
  public async executeScript(params: ExecuteScriptParams) {
    this.isMethodSupported('executeScript', [
      ServerType.Sas9,
      ServerType.Sasjs,
      ServerType.SasViya
    ])

    if (this.sasjsConfig.serverType === ServerType.Sas9) {
      return await executeSas9Script(this.sas9ApiClient, params)
    }

    if (this.sasjsConfig.serverType === ServerType.Sasjs) {
      return await executeSasjsScript(this.sasJSApiClient, params)
    }

    if (this.sasjsConfig.serverType === ServerType.SasViya) {
      return await executeViyaScript(
        {
          sasjsConfig: this.sasjsConfig,
          sasViyaApiClient: this.sasViyaApiClient
        },
        params
      )
    }
  }

  /**
   * Executes job on SASJS server.
   * @param query - an object containing job path and debug level.
   * @param appLoc - an application path.
   * @param authConfig - an object for authentication.
   * @returns a promise that resolves into job execution result and log.
   */
  public async executeJob(
    query: ExecutionQuery,
    appLoc: string,
    authConfig?: AuthConfig
  ) {
    this.isMethodSupported('executeScript', [ServerType.Sasjs])

    return await this.sasJSApiClient?.executeJob(query, appLoc, authConfig)
  }

  /**
   * Gets compute contexts.
   * @param accessToken - an access token for an authorised user.
   */
  public async getComputeContexts(accessToken: string) {
    this.isMethodSupported('getComputeContexts', [ServerType.SasViya])

    return await this.sasViyaApiClient!.getComputeContexts(accessToken)
  }

  /**
   * Gets launcher contexts.
   * @param accessToken - an access token for an authorised user.
   */
  public async getLauncherContexts(accessToken: string) {
    this.isMethodSupported('getLauncherContexts', [ServerType.SasViya])

    return await this.sasViyaApiClient!.getLauncherContexts(accessToken)
  }

  /**
   * Gets default(system) launcher contexts.
   */
  public getDefaultComputeContexts() {
    this.isMethodSupported('getDefaultComputeContexts', [ServerType.SasViya])

    return this.sasViyaApiClient!.getDefaultComputeContexts()
  }

  /**
   * Gets executable compute contexts.
   * @param authConfig - an access token, refresh token, client and secret for an authorised user.
   */
  public async getExecutableContexts(authConfig: AuthConfig) {
    this.isMethodSupported('getExecutableContexts', [ServerType.SasViya])

    return await this.sasViyaApiClient!.getExecutableContexts(authConfig)
  }

  /**
   * Creates a compute context on the given server.
   * @param contextName - the name of the context to be created.
   * @param launchContextName - the name of the launcher context used by the compute service.
   * @param sharedAccountId - the ID of the account to run the servers for this context as.
   * @param autoExecLines - the lines of code to execute during session initialization.
   * @param accessToken - an access token for an authorised user.
   * @param authorisedUsers - an optional list of authorised user IDs.
   */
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

  /**
   * Creates a launcher context on the given server.
   * @param contextName - the name of the context to be created.
   * @param description - the description of the context to be created.
   * @param launchType - launch type of the context to be created.
   * @param accessToken - an access token for an authorised user.
   */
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

  /**
   * Updates a compute context on the given server.
   * @param contextName - the original name of the context to be deleted.
   * @param editedContext - an object with the properties to be updated.
   * @param accessToken - an access token for an authorised user.
   */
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

  /**
   * Deletes a compute context on the given server.
   * @param contextName - the name of the context to be deleted.
   * @param accessToken - an access token for an authorised user.
   */
  public async deleteComputeContext(contextName: string, accessToken?: string) {
    this.isMethodSupported('deleteComputeContext', [ServerType.SasViya])

    return await this.sasViyaApiClient!.deleteComputeContext(
      contextName,
      accessToken
    )
  }

  /**
   * Returns a JSON representation of a compute context.
   * @example: { "createdBy": "admin", "links": [...], "id": "ID", "version": 2, "name": "context1" }
   * @param contextName - the name of the context to return.
   * @param accessToken - an access token for an authorised user.
   */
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

  /**
   * Returns a JSON representation of a compute context.
   * @param contextId - an id of the context to return.
   * @param accessToken - an access token for an authorised user.
   */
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

  /**
   * Creates a folder in the logical SAS folder tree
   * @param folderName - name of the folder to be created.
   * @param parentFolderPath - the full path (eg `/Public/example/myFolder`) of the parent folder.
   * @param parentFolderUri - the URI of the parent folder.
   * @param accessToken - the access token to authorizing the request.
   * @param sasApiClient - a client for interfacing with SAS API.
   * @param isForced - flag that indicates if target folder already exists, it and all subfolders have to be deleted. Applicable for SAS VIYA only.
   */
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

  /**
   * Creates a file in the logical SAS folder tree
   * @param fileName - name of the file to be created.
   * @param content - content of the file to be created.
   * @param parentFolderPath - the full path (eg `/Public/example/myFolder`) of the parent folder.
   * @param parentFolderUri - the URI of the parent folder.
   * @param accessToken - the access token to authorizing the request.
   * @param sasApiClient - a client for interfacing with SAS API.
   */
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

  /**
   * Fetches the file content for a file in the specified folder.
   *
   * @param folderPath - the full path to the folder containing the file. eg: /Public/folder1/folder2
   * @param fileName - the name of the file in the `folderPath`
   * @param accessToken - an access token for authorizing the request
   */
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

  /**
   * Updates the file content for a file in the specified folder.
   *
   * @param folderPath - the full path to the folder containing the file. eg: /Public/folder1/folder2
   * @param fileName - the name of the file in the `folderPath`
   * @param content - the new content to be written to the file
   * @param accessToken - an access token for authorizing the request
   */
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

  /**
   * Fetches a folder from the SAS file system.
   * @param folderPath - path of the folder to be fetched.
   * @param accessToken - the access token to authorize the request.
   */
  public async getFolder(folderPath: string, accessToken?: string) {
    this.isMethodSupported('getFolder', [ServerType.SasViya])
    return await this.sasViyaApiClient!.getFolder(folderPath, accessToken)
  }

  /**
   * For performance (and in case of accidental error) the `deleteFolder` function does not actually delete the folder (and all its content and subfolder content). Instead the folder is simply moved to the recycle bin. Deletion time will be added to the folder name.
   * @param folderPath - the full path (eg `/Public/example/deleteThis`) of the folder to be deleted.
   * @param accessToken - an access token for authorizing the request.
   */
  public async deleteFolder(folderPath: string, accessToken: string) {
    this.isMethodSupported('deleteFolder', [ServerType.SasViya])

    return await this.sasViyaApiClient?.deleteFolder(folderPath, accessToken)
  }

  /**
   * Lists children folders for given Viya folder.
   * @param sourceFolder - the full path (eg `/Public/example/myFolder`) or URI of the source folder listed. Providing URI instead of path will save one extra request.
   * @param accessToken - an access token for authorizing the request.
   * @param returnDetails - when set to true, the function will return an array of objects with member details, otherwise it will return an array of member names.
   */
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

  /**
   * Moves folder to a new location.  The folder may be renamed at the same time.
   * @param sourceFolder - the full path (eg `/Public/example/myFolder`) or URI of the source folder to be moved. Providing URI instead of path will save one extra request.
   * @param targetParentFolder - the full path or URI of the _parent_ folder to which the `sourceFolder` will be moved (eg `/Public/newDestination`). To move a folder, a user has to have write permissions in targetParentFolder. Providing URI instead of path will save one extra request.
   * @param targetFolderName - the name of the "moved" folder.  If left blank, the original folder name will be used (eg `myFolder` in `/Public/newDestination/myFolder` for the example above).  Optional field.
   * @param accessToken - an access token for authorizing the request.
   */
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

  /**
   * Exchanges the auth code for an access token for the given client.
   * @param clientId - the client ID to authenticate with.
   * @param clientSecret - the client secret to authenticate with.
   * @param authCode - the auth code received from the server.
   */
  public async getAccessToken(
    clientId: string,
    clientSecret: string,
    authCode: string
  ): Promise<SasAuthResponse | SASjsAuthResponse> {
    this.isMethodSupported('getAccessToken', [
      ServerType.SasViya,
      ServerType.Sasjs
    ])

    if (this.sasjsConfig.serverType === ServerType.Sasjs)
      return await this.sasJSApiClient!.getAccessToken(clientId, authCode)

    return await this.sasViyaApiClient!.getAccessToken(
      clientId,
      clientSecret,
      authCode
    )
  }

  /**
   * Exchanges the refresh token for an access token for the given client.
   * @param clientId - the client ID to authenticate with.
   * @param clientSecret - the client secret to authenticate with.
   * @param refreshToken - the refresh token received from the server.
   */
  public async refreshTokens(
    clientId: string,
    clientSecret: string,
    refreshToken: string
  ): Promise<SasAuthResponse | SASjsAuthResponse> {
    this.isMethodSupported('refreshTokens', [
      ServerType.SasViya,
      ServerType.Sasjs
    ])

    if (this.sasjsConfig.serverType === ServerType.Sasjs)
      return await this.sasJSApiClient!.refreshTokens(refreshToken)

    return await this.sasViyaApiClient!.refreshTokens(
      clientId,
      clientSecret,
      refreshToken
    )
  }

  /**
   * Deletes the client representing the supplied ID.
   *
   * @deprecated Nothing in the framework calls it - no CLI command, no SASjs
   * Server route and no published app - and deleting an OAuth client is an estate
   * administrator's action, taken in the platform against an administrator's
   * token, so a browser or CLI client has no use for it. It keeps working until
   * the next major release, when it will be removed.
   */
  public async deleteClient(clientId: string, accessToken: string) {
    this.isMethodSupported('deleteClient', [ServerType.SasViya])

    return await this.sasViyaApiClient!.deleteClient(clientId, accessToken)
  }

  /**
   * Sets the debug state. Turning this on will enable additional logging in the adapter.
   * @param value - boolean indicating debug state (on/off).
   */
  public setDebugState(value: boolean) {
    super.setDebugState(value)
    if (this.sasViyaApiClient) {
      this.sasViyaApiClient.debug = value
    }
  }

  /**
   * Makes a request to program specified in `SASjob` (could be a Viya Job, a
   * SAS 9 Stored Process, or a SASjs Server Stored Program). The response
   * object will always contain table names in lowercase, and column names in
   * uppercase. Values are returned formatted by default, unformatted
   * values can be configured as an option in the `%webout` macro.
   *
   * @param sasJob - the path to the SAS program (ultimately resolves to
   *  the SAS `_program` parameter to run a Job Definition or SAS 9 Stored
   *  Process). Is prepended at runtime with the value of `appLoc`.
   * @param data - a JSON object containing one or more tables to be sent to
   * SAS.  For an example of the table structure, see the project README. This
   * value can be `null` if no inputs are required.
   * @param config - provide any changes to the config here, for instance to
   * enable/disable `debug`. Any change provided will override the global config,
   * for that particular function call.
   * @param loginRequiredCallback - a function that is called if the
   * user is not logged in (eg to display a login form). The request will be
   * resubmitted after successful login.
   * When using a `loginRequiredCallback`, the call to the request will look, for example, like so:
   * `await request(sasJobPath, data, config, () => setIsLoggedIn(false))`
   * If you are not passing in any data and configuration, it will look like so:
   * `await request(sasJobPath, {}, {}, () => setIsLoggedIn(false))`
   * @param extraResponseAttributes - a array of predefined values that are used
   * to provide extra attributes (same names as those values) to be added in response
   * Supported values are declared in ExtraResponseAttributes type.
   */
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

    // status is true if the data passes validation checks above
    if (validationResult.status) {
      if (config.serverType === ServerType.Sasjs) {
        return await executeSasjsRequest(
          this.sasjsJobExecutor,
          sasJob,
          data,
          config,
          loginRequiredCallback,
          authConfig,
          extraResponseAttributes
        )
      } else if (config.serverType === ServerType.SasViya) {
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
      } else if (config.serverType === ServerType.Sas9) {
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
      } else {
        return await this.webJobExecutor!.execute(
          sasJob,
          data,
          config,
          loginRequiredCallback,
          authConfig,
          extraResponseAttributes
        )
      }
    } else {
      return Promise.reject(new ErrorResponse(validationResult.msg))
    }
  }

  /**
   * Creates the folders and services at the given location `appLoc` on the given server `serverUrl`.
   * @param serviceJson - the JSON specifying the folders and services to be created.
   * @param appLoc - the base folder in which to create the new folders and
   * services.  If not provided, is taken from SASjsConfig.
   * @param serverUrl - the server on which to deploy the folders and services.
   * If not provided, is taken from SASjsConfig.
   * @param accessToken - an optional access token to be passed in when
   * using this function from the command line.
   * @param isForced - move the entire existing appLoc to the recycle bin before deploying (including content omitted from this pack); defaults to false. Requires exclusive control of appLoc, its parent and recycle bin. A failure may leave an incomplete app; see README for recovery.
   * @param onProgress - called immediately before each pack member is written, with its name, folder, type and 1-based position.
   */
  public async deployServicePack(
    serviceJson: any,
    appLoc?: string,
    serverUrl?: string,
    accessToken?: string | (() => Promise<string> | string),
    isForced = false,
    onProgress?: (progress: DeployProgress) => void
  ) {
    this.isMethodSupported('deployServicePack', [ServerType.SasViya])
    const { deployViyaServicePack } = await import('./entries/viyaDeploy')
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

  /**
   * Kicks off execution of the given job via the compute API.
   * @returns an object representing the compute session created for the given job.
   * @param sasJob - the path to the SAS program (ultimately resolves to
   *  the SAS `_program` parameter to run a Job Definition or SAS 9 Stored
   *  Process). Is prepended at runtime with the value of `appLoc`.
   * @param data - a JSON object containing one or more tables to be sent to
   * SAS. Can be `null` if no inputs required.
   * @param config - provide any changes to the config here, for instance to
   * enable/disable `debug`. Any change provided will override the global config,
   * for that particular function call.
   * @param authConfig - a valid client, secret, refresh and access tokens that are authorised to execute compute jobs.
   * The access token is not required when the user is authenticated via the browser.
   * @param waitForResult - a boolean that indicates whether the function needs to wait for execution to complete.
   * @param pollOptions - an object that represents poll interval(milliseconds) and maximum amount of attempts. Object example: { maxPollCount: 24 * 60 * 60, pollInterval: 1000 }. More information available at src/api/viya/pollJobState.ts.
   * @param printPid - a boolean that indicates whether the function should print (PID) of the started job.
   * @param variables - an object that represents macro variables.
   * @param verboseMode - boolean or a string equal to 'bleached' to enable verbose mode (log every HTTP response).
   * @param onTokensRefreshed - (optional, SAS Viya only) callback invoked with the rotated token pair after a successful internal refresh, so consumers that persist tokens can store the new pair.
   */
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

    this.isMethodSupported('startComputeJob', [
      ServerType.SasViya,
      ServerType.Sasjs
    ])

    if (verboseMode) {
      this.requestClient?.setVerboseMode(verboseMode)
      this.requestClient?.enableVerboseMode()
    } else if (verboseMode === false) this.requestClient?.disableVerboseMode()

    // A SASjs Server has no compute contexts and no job definitions: the program
    // is a file in the drive, triggered by path. The result carries the same
    // `links` a Viya compute job does, so polling and log retrieval are shared.
    if (this.sasjsConfig.serverType === ServerType.Sasjs)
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
