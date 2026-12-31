import { compareTimestamps, validateInput } from './utils'
import {
  SASjsConfig,
  UploadFile,
  EditContextInput,
  PollOptions,
  LoginMechanism,
  VerboseMode,
  ErrorResponse,
  LoginOptions,
  LoginResult,
  ExecutionQuery,
  Tables,
  DeployProgress
} from './types'
import type {
  Context,
  ContextAllAttributes,
  Folder,
  File,
  Job,
  Session
} from './types'
import type { FileResource } from './types/FileResource'
import type { SASViyaApiClient } from './SASViyaApiClient'
import type { SAS9ApiClient } from './SAS9ApiClient'
import type { SASjsApiClient, SASjsAuthResponse } from './SASjsApiClient'
import {
  apiBaseFromPathSASJS,
  apiBasePrefix,
  DEFAULT_API_BASE_PATH,
  DEFAULT_PATH_SASJS,
  STP_EXECUTE_SUFFIX
} from './apiBasePath'
import { AuthManager } from './auth'
import type { OnTokensRefreshed } from './auth/getTokens'
import type { AuthConfig } from './auth/AuthConfig'
import {
  ServerType,
  MacroVar,
  ExtraResponseAttributes,
  SasAuthResponse,
  AuthConfigSas9
} from '@sasjs/utils/types'
import { RequestClient } from './request/RequestClient'
import type { JobExecutor } from './job-execution/JobExecutor'
import { FileUploader } from './job-execution/FileUploader'
import type { HttpError, HttpResponse } from './types/RequestClient'

export interface ExecuteScriptParams {
  linesOfCode: string[]
  fileName?: string
  contextName?: string
  runTime?: string
  authConfig?: AuthConfig
  /**
   * @deprecated The credentials are appended to the `_program` query string,
   * which SAS 9 only accepts when the platform is configured to allow URL
   * credentials. See the "SAS 9 credentials" note in the README.
   */
  authConfigSas9?: AuthConfigSas9
  debug?: boolean
  onTokensRefreshed?: OnTokensRefreshed
}

export const defaultConfig: SASjsConfig = {
  serverUrl: '',
  // The one name the adapter needs for SASjs Server: the mount its routes sit
  // under. The stored-program endpoint under it is appended in the callers.
  pathSASJS: DEFAULT_PATH_SASJS,
  pathSAS9: '/SASStoredProcess/do',
  pathSASViya: '/SASJobExecution',
  appLoc: '/Public/seedapp',
  serverType: ServerType.SasViya,
  debug: false,
  contextName: 'SAS Job Execution compute context',
  useComputeApi: null,
  loginMechanism: LoginMechanism.Default
}

/**
 * Platform-independent base facade for SASjs.
 *
 * Holds shared configuration, HTTP request plumbing, session/auth management,
 * file upload, and request history without statically importing any
 * platform-specific API clients or job executors. Platform subclasses
 * (`SASjsViya`, `SASjsSas9`, `SASjsServer`, and the full `SASjs` root class)
 * supply their own clients via `createRequestClient` and
 * `setupPlatformClients` and override the methods for their platform.
 */
export default class SASjsBase {
  protected sasjsConfig: SASjsConfig = new SASjsConfig()
  protected jobsPath: string = ''
  protected fileUploader: FileUploader | null = null
  protected authManager: AuthManager | null = null
  protected requestClient: RequestClient | null = null

  // Type-only declarations keep the shared facade assignable to the root
  // without initializing or importing another platform's runtime clients.
  declare protected sasViyaApiClient: SASViyaApiClient | null
  declare protected sas9ApiClient: SAS9ApiClient | null
  declare protected sasJSApiClient: SASjsApiClient | null
  declare protected sasJSApiBasePath: string | null
  declare protected webJobExecutor: JobExecutor | null
  declare protected sasjsJobExecutor: JobExecutor | null
  declare protected computeJobExecutor: JobExecutor | null
  declare protected jesJobExecutor: JobExecutor | null
  declare protected sas9JobExecutor: JobExecutor | null

  constructor(config?: Partial<SASjsConfig>) {
    const allowed = this.getAllowedServerTypes()
    const merged: SASjsConfig = {
      ...defaultConfig,
      serverType: this.getDefaultServerType(),
      ...config
    }
    if (allowed && config && config.serverType === undefined) {
      merged.serverType = this.getDefaultServerType()
    }
    this.validateServerType(merged.serverType)
    this.sasjsConfig = merged

    this.setupConfiguration()
  }

  protected getDefaultServerType(): ServerType {
    return ServerType.SasViya
  }

  protected getAllowedServerTypes(): ServerType[] | null {
    return null
  }

  protected validateServerType(serverType: ServerType | null | undefined) {
    const allowed = this.getAllowedServerTypes()
    if (!allowed) return

    if (!serverType || !allowed.includes(serverType)) {
      throw new Error(
        `${this.constructor.name} only supports serverType ${allowed
          .map((t) => `'${t}'`)
          .join(' or ')}, received '${String(serverType)}'.`
      )
    }
  }

  public getCsrfToken(type: 'general' | 'file' = 'general') {
    return this.requestClient?.getCsrfToken(type)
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
  public async executeScript(_params: ExecuteScriptParams): Promise<any> {
    this.isMethodSupported('executeScript', [
      ServerType.Sas9,
      ServerType.Sasjs,
      ServerType.SasViya
    ])
    throw new Error(
      `Method 'executeScript' is not supported on ${this.constructor.name}.`
    )
  }

  /**
   * Executes job on SASJS server.
   * @param query - an object containing job path and debug level.
   * @param appLoc - an application path.
   * @param authConfig - an object for authentication.
   * @returns a promise that resolves into job execution result and log.
   */
  public async executeJob(
    _query: ExecutionQuery,
    _appLoc: string,
    _authConfig?: AuthConfig
  ): Promise<{ result: any; log: any } | undefined> {
    this.isMethodSupported('executeScript', [ServerType.Sasjs])
    throw new Error(
      `Method 'executeJob' is only supported on ${ServerType.Sasjs} servers.`
    )
  }

  /**
   * Gets compute contexts.
   * @param accessToken - an access token for an authorised user.
   */
  public async getComputeContexts(_accessToken: string): Promise<
    {
      createdBy: any
      id: any
      name: any
      version: any
      attributes: {}
    }[]
  > {
    this.isMethodSupported('getComputeContexts', [ServerType.SasViya])
    throw new Error(
      `Method 'getComputeContexts' is only supported on ${ServerType.SasViya} servers.`
    )
  }

  /**
   * Gets launcher contexts.
   * @param accessToken - an access token for an authorised user.
   */
  public async getLauncherContexts(_accessToken: string): Promise<
    {
      createdBy: any
      id: any
      name: any
      version: any
      attributes: {}
    }[]
  > {
    this.isMethodSupported('getLauncherContexts', [ServerType.SasViya])
    throw new Error(
      `Method 'getLauncherContexts' is only supported on ${ServerType.SasViya} servers.`
    )
  }

  /**
   * Gets default(system) launcher contexts.
   */
  public getDefaultComputeContexts(): string[] {
    this.isMethodSupported('getDefaultComputeContexts', [ServerType.SasViya])
    throw new Error(
      `Method 'getDefaultComputeContexts' is only supported on ${ServerType.SasViya} servers.`
    )
  }

  /**
   * Gets executable compute contexts.
   * @param authConfig - an access token, refresh token, client and secret for an authorised user.
   */
  public async getExecutableContexts(_authConfig: AuthConfig): Promise<any[]> {
    this.isMethodSupported('getExecutableContexts', [ServerType.SasViya])
    throw new Error(
      `Method 'getExecutableContexts' is only supported on ${ServerType.SasViya} servers.`
    )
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
    _contextName: string,
    _launchContextName: string,
    _sharedAccountId: string,
    _autoExecLines: string[],
    _accessToken: string,
    _authorisedUsers?: string[]
  ): Promise<Context> {
    this.isMethodSupported('createComputeContext', [ServerType.SasViya])
    throw new Error(
      `Method 'createComputeContext' is only supported on ${ServerType.SasViya} servers.`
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
    _contextName: string,
    _description: string,
    _launchType: string,
    _accessToken: string
  ): Promise<Context> {
    this.isMethodSupported('createLauncherContext', [ServerType.SasViya])
    throw new Error(
      `Method 'createLauncherContext' is only supported on ${ServerType.SasViya} servers.`
    )
  }

  /**
   * Updates a compute context on the given server.
   * @param contextName - the original name of the context to be deleted.
   * @param editedContext - an object with the properties to be updated.
   * @param accessToken - an access token for an authorised user.
   */
  public async editComputeContext(
    _contextName: string,
    _editedContext: EditContextInput,
    _accessToken?: string
  ): Promise<{ result: Context; etag: string }> {
    this.isMethodSupported('editComputeContext', [ServerType.SasViya])
    throw new Error(
      `Method 'editComputeContext' is only supported on ${ServerType.SasViya} servers.`
    )
  }

  /**
   * Deletes a compute context on the given server.
   * @param contextName - the name of the context to be deleted.
   * @param accessToken - an access token for an authorised user.
   */
  public async deleteComputeContext(
    _contextName: string,
    _accessToken?: string
  ): Promise<{ result: Context; etag: string }> {
    this.isMethodSupported('deleteComputeContext', [ServerType.SasViya])
    throw new Error(
      `Method 'deleteComputeContext' is only supported on ${ServerType.SasViya} servers.`
    )
  }

  /**
   * Returns a JSON representation of a compute context.
   * @example: { "createdBy": "admin", "links": [...], "id": "ID", "version": 2, "name": "context1" }
   * @param contextName - the name of the context to return.
   * @param accessToken - an access token for an authorised user.
   */
  public async getComputeContextByName(
    _contextName: string,
    _accessToken?: string
  ): Promise<Context> {
    this.isMethodSupported('getComputeContextByName', [ServerType.SasViya])
    throw new Error(
      `Method 'getComputeContextByName' is only supported on ${ServerType.SasViya} servers.`
    )
  }

  /**
   * Returns a JSON representation of a compute context.
   * @param contextId - an id of the context to return.
   * @param accessToken - an access token for an authorised user.
   */
  public async getComputeContextById(
    _contextId: string,
    _accessToken?: string
  ): Promise<ContextAllAttributes> {
    this.isMethodSupported('getComputeContextById', [ServerType.SasViya])
    throw new Error(
      `Method 'getComputeContextById' is only supported on ${ServerType.SasViya} servers.`
    )
  }

  public async createSession(
    _contextName: string,
    _accessToken: string
  ): Promise<Session> {
    this.isMethodSupported('createSession', [ServerType.SasViya])
    throw new Error(
      `Method 'createSession' is only supported on ${ServerType.SasViya} servers.`
    )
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
    _folderName: string,
    _parentFolderPath: string,
    _parentFolderUri?: string,
    _accessToken?: string,
    _sasApiClient?: SASViyaApiClient,
    _isForced?: boolean
  ): Promise<Folder> {
    this.isMethodSupported('createFolder', [ServerType.SasViya])
    throw new Error(
      `Method 'createFolder' is only supported on ${ServerType.SasViya} servers.`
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
    _fileName: string,
    _content: Buffer,
    _parentFolderPath: string,
    _parentFolderUri?: string,
    _accessToken?: string,
    _sasApiClient?: SASViyaApiClient
  ): Promise<File> {
    this.isMethodSupported('createFile', [ServerType.SasViya])
    throw new Error(
      `Method 'createFile' is only supported on ${ServerType.SasViya} servers.`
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
    _folderPath: string,
    _fileName: string,
    _accessToken?: string
  ): Promise<string> {
    this.isMethodSupported('getFileContent', [ServerType.SasViya])
    throw new Error(
      `Method 'getFileContent' is only supported on ${ServerType.SasViya} servers.`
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
    _folderPath: string,
    _fileName: string,
    _content: string,
    _accessToken?: string
  ): Promise<FileResource> {
    this.isMethodSupported('updateFileContent', [ServerType.SasViya])
    throw new Error(
      `Method 'updateFileContent' is only supported on ${ServerType.SasViya} servers.`
    )
  }

  /**
   * Fetches a folder from the SAS file system.
   * @param folderPath - path of the folder to be fetched.
   * @param accessToken - the access token to authorize the request.
   */
  public async getFolder(
    _folderPath: string,
    _accessToken?: string
  ): Promise<unknown> {
    this.isMethodSupported('getFolder', [ServerType.SasViya])
    throw new Error(
      `Method 'getFolder' is only supported on ${ServerType.SasViya} servers.`
    )
  }

  /**
   * For performance (and in case of accidental error) the `deleteFolder` function does not actually delete the folder (and all its content and subfolder content). Instead the folder is simply moved to the recycle bin. Deletion time will be added to the folder name.
   * @param folderPath - the full path (eg `/Public/example/deleteThis`) of the folder to be deleted.
   * @param accessToken - an access token for authorizing the request.
   */
  public async deleteFolder(
    _folderPath: string,
    _accessToken: string
  ): Promise<Folder | undefined> {
    this.isMethodSupported('deleteFolder', [ServerType.SasViya])
    throw new Error(
      `Method 'deleteFolder' is only supported on ${ServerType.SasViya} servers.`
    )
  }

  /**
   * Lists children folders for given Viya folder.
   * @param sourceFolder - the full path (eg `/Public/example/myFolder`) or URI of the source folder listed. Providing URI instead of path will save one extra request.
   * @param accessToken - an access token for authorizing the request.
   * @param returnDetails - when set to true, the function will return an array of objects with member details, otherwise it will return an array of member names.
   */
  public async listFolder(
    _sourceFolder: string,
    _accessToken?: string,
    _limit?: number,
    _returnDetails = false
  ): Promise<any[] | undefined> {
    this.isMethodSupported('listFolder', [ServerType.SasViya])
    throw new Error(
      `Method 'listFolder' is only supported on ${ServerType.SasViya} servers.`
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
    _sourceFolder: string,
    _targetParentFolder: string,
    _targetFolderName: string,
    _accessToken: string
  ): Promise<Folder | undefined> {
    this.isMethodSupported('moveFolder', [ServerType.SasViya])
    throw new Error(
      `Method 'moveFolder' is only supported on ${ServerType.SasViya} servers.`
    )
  }

  public async createJobDefinition(
    _jobName: string,
    _code: string,
    _parentFolderPath?: string,
    _parentFolderUri?: string,
    _accessToken?: string,
    _sasApiClient?: SASViyaApiClient
  ): Promise<{ result: Job; etag: string; status?: number }> {
    this.isMethodSupported('createJobDefinition', [ServerType.SasViya])
    throw new Error(
      `Method 'createJobDefinition' is only supported on ${ServerType.SasViya} servers.`
    )
  }

  public async getAuthCode(_clientId: string): Promise<string | null> {
    this.isMethodSupported('getAuthCode', [ServerType.SasViya])
    throw new Error(
      `Method 'getAuthCode' is only supported on ${ServerType.SasViya} servers.`
    )
  }

  /**
   * Exchanges the auth code for an access token for the given client.
   * @param clientId - the client ID to authenticate with.
   * @param clientSecret - the client secret to authenticate with.
   * @param authCode - the auth code received from the server.
   */
  public async getAccessToken(
    _clientId: string,
    _clientSecret: string,
    _authCode: string
  ): Promise<SasAuthResponse | SASjsAuthResponse> {
    this.isMethodSupported('getAccessToken', [
      ServerType.SasViya,
      ServerType.Sasjs
    ])
    throw new Error(
      `Method 'getAccessToken' is only supported on ${ServerType.SasViya}, ${ServerType.Sasjs} servers.`
    )
  }

  /**
   * Exchanges the refresh token for an access token for the given client.
   * @param clientId - the client ID to authenticate with.
   * @param clientSecret - the client secret to authenticate with.
   * @param refreshToken - the refresh token received from the server.
   */
  public async refreshTokens(
    _clientId: string,
    _clientSecret: string,
    _refreshToken: string
  ): Promise<SasAuthResponse | SASjsAuthResponse> {
    this.isMethodSupported('refreshTokens', [
      ServerType.SasViya,
      ServerType.Sasjs
    ])
    throw new Error(
      `Method 'refreshTokens' is only supported on ${ServerType.SasViya}, ${ServerType.Sasjs} servers.`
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
  public async deleteClient(
    _clientId: string,
    _accessToken: string
  ): Promise<unknown> {
    this.isMethodSupported('deleteClient', [ServerType.SasViya])
    throw new Error(
      `Method 'deleteClient' is only supported on ${ServerType.SasViya} servers.`
    )
  }

  /**
   * Returns the current SASjs configuration.
   *
   */
  public getSasjsConfig() {
    return this.sasjsConfig
  }

  /**
   * Returns the username of the user currently logged in.
   *
   */
  public getUserName() {
    return this.authManager!.userName
  }

  /**
   * Sets the SASjs configuration.
   * @param config - SASjs configuration.
   */
  public async setSASjsConfig(config: Partial<SASjsConfig>) {
    const nextConfig = {
      ...this.sasjsConfig,
      ...config
    }
    this.validateServerType(nextConfig.serverType)
    this.sasjsConfig = nextConfig

    this.setupConfiguration()
  }

  /**
   * The mount every SASjs Server route sits under, normalised.
   *
   * This is the read side of `pathSASJS`, and the only place the value is
   * interpreted: one leading slash, no trailing one (`/api/` and ` api/ ` are
   * both `/api`), a value carrying the stored-program endpoint
   * (`/api/stp/execute`) is read as the mount it names, and absent or empty
   * means `/SASjsApi`. A root mount is `/` - a proxy that puts the API at the
   * origin - and a caller concatenating onto it contributes `''` for that
   * case rather than the value verbatim, because `${serverUrl}/` + `/stp/...`
   * is a doubled slash and a different URL to a proxy.
   *
   * A Viya or SAS 9 project has no such mount: neither server type reads
   * `pathSASJS`, so this answers the default `/SASjsApi` for them.
   *
   * Public so a consumer that composes a URL by hand - `<mount>/stp/execute`
   * for a `?_program=` link, or a route it builds for the drive and info
   * endpoints - asks the adapter instead of re-implementing the normalisation
   * or deep-importing the `apiBasePath` module. Note that
   * `getSasjsConfig().pathSASJS` is not this value: it reads back as configured,
   * or `/SASjsApi` when it was never set (the constructor's default), so a
   * caller cannot tell a defaulted value from one configured as `/SASjsApi`
   * there - this accessor is the answer to what the mount is.
   */
  public getApiBasePath(): string {
    // Only a SASjs Server project has this mount; a Viya or SAS 9 project never
    // reads the value.
    if (this.sasjsConfig.serverType !== ServerType.Sasjs)
      return DEFAULT_API_BASE_PATH

    return apiBaseFromPathSASJS(this.sasjsConfig.pathSASJS)
  }

  /**
   * Sets the debug state. Turning this on will enable additional logging in the adapter.
   * @param value - boolean indicating debug state (on/off).
   */
  public setDebugState(value: boolean) {
    this.sasjsConfig.debug = value
  }

  /**
   * Checks whether a session is active, or login is required.
   * @returns - a promise which resolves with an object containing two values - a boolean `isLoggedIn`, and a string `userName`.
   */
  public async checkSession() {
    return this.authManager!.checkSession()
  }

  /**
   * Logs into the SAS server with the supplied credentials.
   * @param username - a string representing the username.
   * @param password - a string representing the password.
   * @param clientId - a string representing the client ID.
   */
  public async logIn(
    username?: string,
    password?: string,
    clientId?: string,
    options: LoginOptions = {}
  ): Promise<LoginResult> {
    if (this.sasjsConfig.loginMechanism === LoginMechanism.Default) {
      if (!username || !password)
        throw new Error(
          'A username and password are required when using the default login mechanism.'
        )

      return this.authManager!.logIn(username, password)
    }

    if (typeof window === typeof undefined) {
      throw new Error(
        'The redirected login mechanism is only available for use in the browser.'
      )
    }

    return this.authManager!.redirectedLogIn(options)
  }

  /**
   * Logs out of the configured SAS server.
   */
  public logOut() {
    return this.authManager!.logOut()
  }

  /**
   * Uploads a file to the given service.
   * @param sasJob - the path to the SAS program (ultimately resolves to
   *  the SAS `_program` parameter to run a Job Definition or SAS 9 Stored
   *  Process). Is prepended at runtime with the value of `appLoc`.
   * @param files - array of files to be uploaded, including File object and file name.
   * @param params - request URL parameters.
   * @param config - provide any changes to the config here, for instance to
   * enable/disable `debug`. Any change provided will override the global config,
   * for that particular function call.
   * @param loginRequiredCallback - a function that is called if the
   * user is not logged in (eg to display a login form). The request will be
   * resubmitted after successful login.
   */
  public async uploadFile(
    sasJob: string,
    files: UploadFile[],
    params: { [key: string]: any } | null,
    config: { [key: string]: any } = {},
    loginRequiredCallback?: () => any
  ) {
    config = {
      ...this.sasjsConfig,
      ...config
    }
    this.validateServerType(config.serverType)
    const data = { files, params }

    return await this.fileUploader!.execute(
      sasJob,
      data,
      config,
      loginRequiredCallback
    )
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
    _sasJob: string,
    data: { [key: string]: any } | null,
    _config: { [key: string]: any } = {},
    _loginRequiredCallback?: () => any,
    _authConfig?: AuthConfig,
    _extraResponseAttributes: ExtraResponseAttributes[] = []
  ): Promise<any> {
    const validationResult = validateInput(data)
    if (!validationResult.status) {
      return Promise.reject(new ErrorResponse(validationResult.msg))
    }

    throw new Error(
      `Method 'request' is not implemented on ${this.constructor.name}.`
    )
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
    _serviceJson: any,
    _appLoc?: string,
    _serverUrl?: string,
    _accessToken?: string | (() => Promise<string> | string),
    _isForced = false,
    _onProgress?: (progress: DeployProgress) => void
  ): Promise<void> {
    this.isMethodSupported('deployServicePack', [ServerType.SasViya])
    throw new Error(
      `Method 'deployServicePack' is only supported on ${ServerType.SasViya} servers.`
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
    _sasJob: string,
    _data: any,
    _config: any = {},
    _authConfig?: AuthConfig,
    _waitForResult?: boolean,
    _pollOptions?: PollOptions,
    _printPid = false,
    _variables?: MacroVar,
    _verboseMode?: VerboseMode,
    _onTokensRefreshed?: OnTokensRefreshed
  ): Promise<any> {
    this.isMethodSupported('startComputeJob', [
      ServerType.SasViya,
      ServerType.Sasjs
    ])
    throw new Error(
      `Method 'startComputeJob' is only supported on ${ServerType.SasViya}, ${ServerType.Sasjs} servers.`
    )
  }

  protected resendWaitingRequests = async () => {
    await this.resendPlatformWaitingRequests()
    await this.fileUploader?.resendWaitingRequests()
  }

  protected async resendPlatformWaitingRequests() {}

  /**
   * Fetches content of the log file
   * @param logUrl - url of the log file.
   * @param accessToken - an access token for an authorised user.
   */
  public async fetchLogFileContent(logUrl: string, accessToken?: string) {
    return await this.requestClient!.get(logUrl, accessToken).then((res) => {
      if (!res)
        return Promise.reject(
          new ErrorResponse(
            'Error while fetching log. Response was not provided.'
          )
        )

      try {
        const result = JSON.stringify(res.result)

        return result
      } catch (err) {
        return Promise.reject(
          new ErrorResponse(
            'Error while fetching log. The result is not valid.',
            err
          )
        )
      }
    })
  }

  /**
   * this method returns an array of SASjsRequest
   * @returns SASjsRequest[]
   */
  public getSasRequests() {
    const requests = [...this.requestClient!.getRequests()].reverse()
    const sortedRequests = requests.sort(compareTimestamps)
    return sortedRequests
  }

  public clearSasRequests() {
    this.requestClient!.clearRequests()
  }

  protected createRequestClient(): RequestClient {
    return new RequestClient(
      this.sasjsConfig.serverUrl,
      this.sasjsConfig.httpsAgentOptions,
      this.sasjsConfig.requestHistoryLimit,
      this.sasjsConfig.verbose
    )
  }

  protected setupConfiguration() {
    if (
      this.sasjsConfig.serverUrl === undefined ||
      this.sasjsConfig.serverUrl === ''
    ) {
      if (typeof location !== 'undefined') {
        let url = `${location.protocol}//${location.hostname}`

        if (location.port) url = `${url}:${location.port}`

        this.sasjsConfig.serverUrl = url
      } else {
        this.sasjsConfig.serverUrl = ''
      }
    }

    if (this.sasjsConfig.serverUrl.slice(-1) === '/') {
      this.sasjsConfig.serverUrl = this.sasjsConfig.serverUrl.slice(0, -1)
    }

    if (!this.requestClient) {
      this.requestClient = this.createRequestClient()
    } else {
      this.requestClient.setConfig(
        this.sasjsConfig.serverUrl,
        this.sasjsConfig.httpsAgentOptions
      )
    }

    // A path the executors append `?_program=` to. Viya and SAS 9 name that
    // endpoint outright, so their value is used as it stands; `pathSASJS` names
    // the mount, and the endpoint under it is hard-coded here so a caller cannot
    // point the two at different places.
    const apiBasePath = this.getApiBasePath()

    this.jobsPath =
      this.sasjsConfig.serverType === ServerType.SasViya
        ? this.sasjsConfig.pathSASViya
        : this.sasjsConfig.serverType === ServerType.Sas9
          ? this.sasjsConfig.pathSAS9
          : // a root mount would otherwise compose '//stp/execute'
            `${apiBasePrefix(apiBasePath)}${STP_EXECUTE_SUFFIX}`

    this.authManager = new AuthManager(
      this.sasjsConfig.serverUrl,
      this.sasjsConfig.serverType!,
      this.requestClient,
      this.resendWaitingRequests,
      apiBasePath
    )

    this.fileUploader = new FileUploader(
      this.sasjsConfig.serverUrl,
      this.sasjsConfig.serverType!,
      this.jobsPath,
      this.requestClient
    )

    this.setupPlatformClients(this.requestClient!, apiBasePath)
  }

  /**
   * Builds the platform-specific API clients and job executors for the
   * configured server type.
   */
  protected setupPlatformClients(
    _requestClient: RequestClient,
    _apiBasePath: string
  ) {
    // Subclasses populate their own API clients and job executors.
  }

  protected isMethodSupported(method: string, serverTypes: ServerType[]) {
    if (
      !this.sasjsConfig.serverType ||
      !serverTypes.includes(this.sasjsConfig.serverType)
    ) {
      throw new Error(
        `Method '${method}' is only supported on ${serverTypes.join(
          ', '
        )} servers.`
      )
    }
  }

  /**
   * Enables verbose mode that will log a summary of every HTTP response.
   * @param successCallBack - function that should be triggered on every HTTP response with the status 2**.
   * @param errorCallBack - function that should be triggered on every HTTP response with the status different from 2**.
   */
  public enableVerboseMode(
    successCallBack?: (response: HttpResponse) => HttpResponse,
    errorCallBack?: (response: HttpError) => HttpError
  ) {
    this.requestClient?.enableVerboseMode(successCallBack, errorCallBack)
  }

  /**
   * Turns off verbose mode to log every HTTP response.
   */
  public disableVerboseMode() {
    this.requestClient?.disableVerboseMode()
  }

  /**
   * Sets verbose mode.
   * @param verboseMode - value of the verbose mode, can be true, false or bleached(without extra colors).
   */
  public setVerboseMode = (verboseMode: VerboseMode) => {
    this.requestClient?.setVerboseMode(verboseMode)
  }

  /**
   * Create a tables class containing one or more tables to be sent to
   * SAS.
   * @param table - initial table data
   * @param macroName - macro name
   * @returns Tables class
   */
  Tables(table: Record<string, any>, macroName: string) {
    return new Tables(table, macroName)
  }
}
