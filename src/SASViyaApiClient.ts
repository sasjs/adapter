import { AuthConfig } from './auth/AuthConfig'
import { isRelativePath, isUri, isUrl } from './utils'
import { joinFolderPath, normaliseFolderPath } from './utils/joinFolderPath'
import NodeFormData from 'form-data'
import { isNode } from './utils/isNode'
import {
  Job,
  Session,
  Context,
  ContextAllAttributes,
  Folder,
  File,
  EditContextInput,
  JobDefinition,
  PollOptions
} from './types'
import {
  CertificateError,
  JobExecutionError,
  RootFolderNotFoundError
} from './types/errors'
import { SessionManager } from './SessionManager'
import { ContextManager } from './ContextManager'
import { SasAuthResponse, MacroVar, ServerType } from '@sasjs/utils/types'
import { isAuthorizeFormRequired } from './auth/isAuthorizeFormRequired'
import { RequestClient } from './request/RequestClient'
import { pathSegment } from './utils/pathSegment'
import { prefixMessage } from '@sasjs/utils/error'
import { pollJobState } from './api/viya/pollJobState'
import { getTokens, OnTokensRefreshed } from './auth/getTokens'
import { uploadTables } from './api/viya/uploadTables'
import { executeOnComputeApi } from './api/viya/executeOnComputeApi'
import { getAccessTokenForViya } from './auth/getAccessTokenForViya'
import { refreshTokensForViya } from './auth/refreshTokensForViya'
import { FileResource } from './types/FileResource'
import { getLogger } from './utils/host'
import { NotFoundError } from './types/errors/NotFoundError'
import { validateForcedServicePack } from './utils/validateForcedServicePack'
import { serverLink, serverLinkChild } from './utils/serverLink'

class AccessTokenProviderError extends Error {
  constructor(error: unknown) {
    super(error instanceof Error ? error.message : String(error))
    this.name = 'AccessTokenProviderError'
  }
}

interface JobExecutionResult {
  result?: { result: object }
  log?: string
  error?: object
}
/* Viya /types/types?limit=999999 response structure */
interface IViyaTypesResponse {
  accept: string
  count: number
  items: IViyaTypesItem[]
  limit: number
  links: IViyaTypesLink[]
  name: string
  start: number
  version: number
}

/* Item element within the Viya types response */
interface IViyaTypesItem {
  description?: string
  extensions?: string[]
  iconUri?: string
  label: string
  links: IViyaTypesLink[]
  mappedTypes?: string[]
  mediaType?: string
  mediaTypes?: string[]
  name?: string | undefined
  pluralLabel?: string
  properties?: IViyaTypesProperties
  resourceUri?: string
  serviceRootUri?: string
  tags?: string[]
  version: number
}

/**
 * Generic structure for a link
 * in the links array of a Viya
 * types/types api response
 */
type IViyaTypesLink = Record<string, string>

/**
 * Generic structure for a type's
 * 'properties' object from the Viya
 * types/types api response
 */
type IViyaTypesProperties = Record<string, string>

/**
 * Arbitrary interface for storing
 * sufficient additional detail to
 * create and patch a new file.
 */
interface IViyaTypesExtensionInfo {
  typeDefName: string | undefined
  properties: IViyaTypesProperties | undefined
}

/**
 * A client for interfacing with the SAS Viya REST API.
 *
 */
export class SASViyaApiClient {
  constructor(
    private serverUrl: string,
    private rootFolderName: string,
    private contextName: string,
    private requestClient: RequestClient
  ) {
    if (serverUrl) isUrl(serverUrl)
  }

  private _debug = false
  private sessionManager = new SessionManager(
    this.serverUrl,
    this.contextName,
    this.requestClient
  )
  private contextManager = new ContextManager(
    this.serverUrl,
    this.requestClient
  )
  private folderMap = new Map<string, Job[]>()
  private folderMapGeneration = 0
  private usesAccessTokenProvider = false

  public invalidateFolderCache() {
    this.folderMapGeneration++
    this.folderMap.clear()
  }

  private fileExtensionMap = new Map<string, IViyaTypesExtensionInfo>()
  private boolExtensionMap = false // required in case the map has zero entries
  // after an attempt to populate it.

  /** Return an independent client which obtains a token for each HTTP operation. */
  public withAccessTokenProvider(provider: () => Promise<string> | string) {
    const target = this.requestClient
    const base =
      this.serverUrl ||
      target.getBaseUrl() ||
      (typeof location !== 'undefined' ? location.href : '')
    const positions: Record<string, number> = {
      get: 1,
      delete: 1,
      post: 2,
      put: 2,
      patch: 2
    }
    const client = new Proxy(target, {
      get(object, property) {
        const value = Reflect.get(object, property, object)
        if (typeof value !== 'function') return value
        if (typeof property === 'string' && property in positions) {
          return async (...args: any[]) => {
            const destination = new URL(args[0], base)
            if (destination.origin !== new URL(base).origin) {
              throw new AccessTokenProviderError(
                'Refusing to send a provider token to another origin'
              )
            }
            let token: string
            try {
              token = await provider()
            } catch {
              throw new AccessTokenProviderError('Access token provider failed')
            }
            if (typeof token !== 'string' || !token.trim()) {
              throw new AccessTokenProviderError(
                'Access token provider must return a non-empty string'
              )
            }
            args[positions[property]] = token
            args[0] = destination.href
            return value.apply(object, args)
          }
        }
        return value.bind(object)
      }
    })
    const result = new SASViyaApiClient(
      this.serverUrl,
      this.rootFolderName,
      this.contextName,
      client
    )
    result.usesAccessTokenProvider = true
    result.debug = this.debug
    return result
  }

  /**
   * A helper method used to call appendRequest method of RequestClient
   * @param response - response from sasjs request
   * @param program - name of program
   * @param debug - a boolean that indicates whether debug was enabled or not
   */
  public appendRequest(response: any, program: string, debug: boolean) {
    this.requestClient!.appendRequest(response, program, debug)
  }

  public get debug() {
    return this._debug
  }

  public set debug(value: boolean) {
    this._debug = value
    if (this.sessionManager) {
      this.sessionManager.debug = value
    }
  }

  /**
   * Returns a list of jobs in the currently set root folder.
   */
  public async getJobsInFolder(
    folderPath: string,
    accessToken?: string,
    tokenProvider?: () => Promise<string | undefined>
  ) {
    const path = this.folderMapKey(folderPath)
    return this.fetchFolderMembers(path, accessToken, tokenProvider)
  }

  /**
   * Returns an object containing the server URL and root folder name.
   */
  public getConfig() {
    return {
      serverUrl: this.serverUrl,
      rootFolderName: this.rootFolderName
    }
  }

  /** Dispose unused compute sessions when this client is replaced. */
  public dispose(): void {
    this.sessionManager.dispose()
  }

  /**
   * Updates server URL and root folder name, if it was not set.
   * @param serverUrl - the URL of the server.
   * @param rootFolderName - the name for root folder.
   */
  public setConfig(
    serverUrl: string,
    rootFolderName: string,
    contextName = this.contextName
  ) {
    if (serverUrl !== this.serverUrl || contextName !== this.contextName) {
      if (serverUrl) isUrl(serverUrl)
      this.sessionManager.dispose()
      this.serverUrl = serverUrl
      this.contextName = contextName
      this.sessionManager = new SessionManager(
        serverUrl,
        contextName,
        this.requestClient
      )
      this.sessionManager.debug = this.debug
      this.contextManager = new ContextManager(serverUrl, this.requestClient)
      this.fileExtensionMap.clear()
      this.boolExtensionMap = false
    }
    if (rootFolderName) this.rootFolderName = rootFolderName
  }

  /**
   * Returns all available compute contexts on this server.
   * @param accessToken - an access token for an authorized user.
   */
  public async getComputeContexts(accessToken?: string) {
    return await this.contextManager.getComputeContexts(accessToken)
  }

  /**
   * Returns default(system) compute contexts.
   */
  public getDefaultComputeContexts() {
    return this.contextManager.getDefaultComputeContexts
  }

  /**
   * Returns all available launcher contexts on this server.
   * @param accessToken - an access token for an authorized user.
   */
  public async getLauncherContexts(accessToken?: string) {
    return await this.contextManager.getLauncherContexts(accessToken)
  }

  /**
   * Returns all compute contexts on this server that the user has access to.
   * @param authConfig - an access token, refresh token, client and secret for an authorized user.
   */
  public async getExecutableContexts(
    authConfig?: AuthConfig,
    onTokensRefreshed?: OnTokensRefreshed
  ) {
    const bindedExecuteScript = this.executeScript.bind(this)

    return await this.contextManager.getExecutableContexts(
      bindedExecuteScript,
      authConfig,
      onTokensRefreshed
    )
  }

  /** Return a structured result for each compute context probe. */
  public async getContextAccessResults(
    authConfig?: AuthConfig,
    onTokensRefreshed?: OnTokensRefreshed
  ) {
    return this.contextManager.getContextAccessResults(
      this.executeScript.bind(this),
      authConfig,
      onTokensRefreshed
    )
  }

  /**
   * Creates a session on the given context.
   * @param contextName - the name of the context to create a session on.
   * @param accessToken - an access token for an authorized user.
   */
  public async createSession(contextName: string, accessToken?: string) {
    const headers: any = {
      'Content-Type': 'application/json'
    }

    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken}`
    }

    const { result: contexts } = await this.requestClient.get<{
      items: Context[]
    }>(`/compute/contexts?limit=10000`, accessToken)

    const executionContext =
      contexts.items && contexts.items.length
        ? contexts.items.find((c: any) => c.name === contextName)
        : null
    if (!executionContext) {
      throw new Error(`Execution context ${contextName} not found.`)
    }

    const { result: createdSession } = await this.requestClient.post<Session>(
      `/compute/contexts/${pathSegment(executionContext.id)}/sessions`,
      {},
      accessToken
    )

    return createdSession
  }

  /**
   * Creates a compute context on the given server.
   * @param contextName - the name of the context to be created.
   * @param launchContextName - the name of the launcher context used by the compute service.
   * @param sharedAccountId - the ID of the account to run the servers for this context.
   * @param autoExecLines - the lines of code to execute during session initialization.
   * @param accessToken - an access token for an authorized user.
   * @param authorizedUsers - an optional list of authorized user IDs.
   */
  public async createComputeContext(
    contextName: string,
    launchContextName: string,
    sharedAccountId: string,
    autoExecLines: string[],
    accessToken?: string,
    authorizedUsers?: string[]
  ) {
    return await this.contextManager.createComputeContext(
      contextName,
      launchContextName,
      sharedAccountId,
      autoExecLines,
      accessToken,
      authorizedUsers
    )
  }

  /**
   * Creates a launcher context on the given server.
   * @param contextName - the name of the context to be created.
   * @param description - the description of the context to be created.
   * @param launchType - launch type of the context to be created.
   * @param accessToken - an access token for an authorized user.
   */
  public async createLauncherContext(
    contextName: string,
    description: string,
    launchType = 'direct',
    accessToken?: string
  ) {
    return await this.contextManager.createLauncherContext(
      contextName,
      description,
      launchType,
      accessToken
    )
  }

  /**
   * Updates a compute context on the given server.
   * @param contextName - the original name of the context to be updated.
   * @param editedContext - an object with the properties to be updated.
   * @param accessToken - an access token for an authorized user.
   */
  public async editComputeContext(
    contextName: string,
    editedContext: EditContextInput,
    accessToken?: string
  ) {
    return await this.contextManager.editComputeContext(
      contextName,
      editedContext,
      accessToken
    )
  }

  /**
   * Deletes a compute context on the given server.
   * @param contextName - the name of the context to be deleted.
   * @param accessToken - an access token for an authorized user.
   */
  public async deleteComputeContext(contextName: string, accessToken?: string) {
    return await this.contextManager.deleteComputeContext(
      contextName,
      accessToken
    )
  }

  /**
   * Executes code on the current SAS Viya server.
   * @param jobPath - the path to the file being submitted for execution.
   * @param linesOfCode - an array of code lines to execute.
   * @param contextName - the context to execute the code in.
   * @param authConfig - an object containing an access token, refresh token, client ID and secret.
   * @param data - execution data.
   * @param debug - when set to true, the log will be returned.
   * @param expectWebout - when set to true, the automatic _webout fileref will be checked for content, and that content returned. This fileref is used when the Job contains a SASjs web request (as opposed to executing arbitrary SAS code).
   * @param waitForResult - when set to true, function will return the session
   * @param pollOptions - an object that represents poll interval(milliseconds) and maximum amount of attempts. Object example: { maxPollCount: 24 * 60 * 60, pollInterval: 1000 }. More information available at src/api/viya/pollJobState.ts.
   * @param printPid - a boolean that indicates whether the function should print (PID) of the started job.
   * @param variables - an object that represents macro variables.
   * @param onTokensRefreshed - optional callback invoked with the rotated token pair after a successful internal refresh, so consumers that persist tokens can store the new pair.
   */
  public async executeScript(
    jobPath: string,
    linesOfCode: string[],
    contextName: string,
    authConfig?: AuthConfig,
    data = null,
    debug: boolean = false,
    expectWebout = false,
    waitForResult = true,
    pollOptions?: PollOptions,
    printPid = false,
    variables?: MacroVar,
    onTokensRefreshed?: OnTokensRefreshed,
    probeContextId?: string
  ): Promise<any> {
    const manager =
      probeContextId || (contextName && contextName !== this.contextName)
        ? new SessionManager(
            this.serverUrl,
            contextName,
            this.requestClient,
            probeContextId
          )
        : this.sessionManager
    if (probeContextId) manager.dispose()
    manager.debug = this.debug
    try {
      return await executeOnComputeApi(
        this.requestClient,
        manager,
        this.rootFolderName,
        jobPath,
        linesOfCode,
        contextName,
        authConfig,
        data,
        debug,
        expectWebout,
        waitForResult,
        pollOptions,
        printPid,
        variables,
        onTokensRefreshed
      )
    } finally {
      if (manager !== this.sessionManager) manager.dispose()
    }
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
    const fileUri = await this.getFileUri(
      folderPath,
      fileName,
      accessToken
    ).catch((err) => {
      throw prefixMessage(
        err,
        `Error while getting file URI for: ${fileName} in folder: ${folderPath}. `
      )
    })

    return await this.requestClient
      .get<string>(`${fileUri}/content`, accessToken)
      .then((res) => res.result)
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
    const fileUri = await this.getFileUri(
      folderPath,
      fileName,
      accessToken
    ).catch((err) => {
      throw prefixMessage(
        err,
        `Error while getting file URI for: ${fileName} in folder: ${folderPath}. `
      )
    })

    // Fetch the file resource details to get the Etag and content type
    const { result: originalFileResource, etag } =
      await this.requestClient.get<FileResource>(fileUri, accessToken)

    if (!originalFileResource || !etag)
      throw new Error(
        `File ${fileName} does not have an ETag, or request failed.`
      )

    return await this.requestClient
      .put<FileResource>(`${fileUri}/content`, content, accessToken, {
        'If-Match': etag,
        'Content-Type': originalFileResource.contentType
      })
      .then((res) => res.result)
  }

  /**
   * Fetches a folder. Path to the folder is required.
   * @param folderPath - the absolute path to the folder.
   * @param accessToken - an access token for authorizing the request.
   */
  public async getFolder(folderPath: string, accessToken?: string) {
    // one of the three places a path becomes a request, so the same normalisation
    // applies here as in getFolderDetails - otherwise getFolder('//app') sends the
    // string this class now refuses to send anywhere else
    return await this.requestClient
      .get(
        `/folders/folders/@item?path=${normaliseFolderPath(folderPath)}`,
        accessToken
      )
      .then((res) => res.result)
  }

  /**
   * Creates a file. Path to or URI of the parent folder is required.
   * @param fileName - the name of the new file.
   * @param contentBuffer - the content of the new file in Buffer.
   * @param parentFolderPath - the full path to the parent folder.  If not
   *  provided, the parentFolderUri must be provided.
   * @param parentFolderUri - the URI (eg /folders/folders/UUID) of the parent
   *  folder. If not provided, the parentFolderPath must be provided.
   * @param accessToken - an access token for authorizing the request.
   */
  public async createFile(
    fileName: string,
    contentBuffer: Buffer,
    parentFolderPath?: string,
    parentFolderUri?: string,
    accessToken?: string
  ): Promise<File> {
    if (!parentFolderPath && !parentFolderUri) {
      throw new Error('Path or URI of the parent folder is required.')
    }

    if (!parentFolderUri && parentFolderPath) {
      parentFolderUri = await this.getFolderUri(parentFolderPath, accessToken)
    }

    const headers = {
      Accept: 'application/vnd.sas.file+json',
      'Content-Disposition': `filename="${fileName}";`
    }

    const formData: any = isNode() ? new NodeFormData() : new FormData()
    if (!isNode()) {
      const bytes =
        typeof contentBuffer === 'string'
          ? contentBuffer
          : new Uint8Array(
              contentBuffer.buffer,
              contentBuffer.byteOffset,
              contentBuffer.byteLength
            ).slice()
      formData.append('file', new Blob([bytes]), fileName)
    } else if (ArrayBuffer.isView(contentBuffer)) {
      formData.append(
        'file',
        Buffer.from(
          contentBuffer.buffer,
          contentBuffer.byteOffset,
          contentBuffer.byteLength
        ),
        fileName
      )
    } else formData.append('file', contentBuffer, fileName)

    /** Query Viya for file metadata based on extension type. */

    // typeDefName - Viya accepts this property during the file creation
    let typeDefName: string | undefined = undefined
    // Additional properties are supplied by a patch.
    let filePatch:
      | {
          name: string
          properties: IViyaTypesProperties | undefined
        }
      | undefined = undefined

    // The patching process requires properties related to the file-extension
    const fileExtension: string | undefined = fileName
      .split('.')
      .pop()
      ?.toLowerCase()

    if (fileExtension) {
      if (!this.boolExtensionMap) {
        // Populate the file extension map
        // 1. Get Viya's response to this api call
        const typesQueryUrl = `/types/types?limit=999999`
        const typesResult = await this.requestClient.get(
          typesQueryUrl,
          accessToken
        )
        if (
          this.requestClient.isDeploymentTransport() &&
          (!typesResult ||
            !Number.isInteger(typesResult.status) ||
            typesResult.status < 200 ||
            typesResult.status >= 300 ||
            !Array.isArray((typesResult.result as IViyaTypesResponse)?.items))
        )
          throw new Error('File type registry did not return success')
        const response = typesResult.result as IViyaTypesResponse
        // 2. Filter the returned items that have file extensions into a map
        //    using forEach as an item may relate to multiple file extensions.
        response.items
          .filter((e) => e.extensions)
          .forEach((e) => {
            e.extensions?.forEach((ext) => {
              this.fileExtensionMap.set(ext, {
                // `name` becomes the typeDefName value at file creation time.
                // `name` is ignored here if it is not populated in the map, or
                // has a blank/empty value.
                typeDefName: e.name
                  ? e.name.trim().length
                    ? e.name.trim()
                    : undefined
                  : undefined,
                properties: e.properties
              })
            })
          })
        // 3. Toggle the flag to avoid repeating this step
        this.boolExtensionMap = true
      }

      // Query the map for the current file extension
      const fileExtInfo = this.fileExtensionMap.get(fileExtension)
      if (fileExtInfo) {
        // If the extension was found in the map, record the typeDefName and
        // create a patch if a properties object was returned.
        typeDefName = fileExtInfo.typeDefName
        if (fileExtInfo.properties)
          filePatch = { name: fileName, properties: fileExtInfo.properties }
      }
    }

    // Create the file
    const createFileResponse = await this.requestClient.post<File>(
      `/files/files?parentFolderUri=${parentFolderUri}&typeDefName=${
        typeDefName ?? 'file'
      }#rawUpload`,
      formData,
      accessToken,
      isNode()
        ? 'multipart/form-data; boundary=' + formData.getBoundary()
        : 'multipart/form-data',
      headers
    )

    if (
      !createFileResponse ||
      typeof createFileResponse.status !== 'number' ||
      createFileResponse.status < 200 ||
      createFileResponse.status >= 300 ||
      (this.requestClient.isDeploymentTransport() &&
        createFileResponse.status !== 201)
    )
      throw new Error('File creation did not return success')

    // If a patch was created...
    if (filePatch) {
      try {
        const links = createFileResponse.result?.links?.filter(
          (e) => e.method == 'PATCH' && e.rel == 'patch'
        )
        let fileUri = links?.[0]?.uri
        if (typeof fileUri !== 'string' || !fileUri)
          throw new Error('Missing file metadata patch link')
        const patchHeaders = {
          Accept: 'application/json',
          'If-Match': '*'
        }
        if (this.requestClient.isDeploymentTransport()) {
          const id = createFileResponse.result?.id
          const etag = createFileResponse.etag
          if (
            typeof id !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
              id
            ) ||
            links?.length !== 1 ||
            fileUri !== `/files/files/${id}` ||
            typeof etag !== 'string' ||
            !/^"[\x21\x23-\x7e\x80-\xff]+"$/.test(etag)
          )
            throw new Error('Invalid created file identity, patch link or ETag')
          patchHeaders['If-Match'] = etag
          fileUri = `/files/files/${id}`
        }
        // and apply the patch
        const patched = await this.requestClient.patch<File>(
          serverLink(this.requestClient, fileUri),
          filePatch,
          accessToken,
          patchHeaders
        )
        if (
          !patched ||
          (this.requestClient.isDeploymentTransport() &&
            (typeof patched.status !== 'number' ||
              !Number.isInteger(patched.status))) ||
          patched.status < 200 ||
          patched.status >= 300
        )
          throw new Error('File metadata patch did not return success')
        return patched.result
      } catch (e: any) {
        throw new Error(`Error patching file ${fileName}.\n${e.message}`)
      }
    }
    return createFileResponse.result
  }

  /** Recycle exactly the validated app folder; caller must own the scope exclusively. */
  public async recycleDeploymentFolder(path: string, accessToken?: string) {
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    this.requestClient.restrictDeploymentTransport()
    validateForcedServicePack(path, { members: [] })
    const requireFolder = (response: any, expectedName?: string) => {
      if (
        !response ||
        response.status < 200 ||
        response.status >= 300 ||
        !Number.isInteger(response.status) ||
        !response.result ||
        typeof response.result.id !== 'string' ||
        !uuid.test(response.result.id) ||
        (expectedName !== undefined && response.result.name !== expectedName)
      )
        throw new Error('Invalid folder response during deployment')
      return response.result
    }
    const parentPath = path.slice(0, path.lastIndexOf('/'))
    const name = path.slice(path.lastIndexOf('/') + 1)
    const lookup = async (folderPath: string) => {
      try {
        const response = await this.requestClient.get<any>(
          `${this.serverUrl}/folders/folders/@item?path=${encodeURIComponent(folderPath)}`,
          accessToken
        )
        if (!response) throw new Error('No response to folder lookup')
        return response
      } catch (e) {
        if (e instanceof NotFoundError) return null
        throw e
      }
    }
    const parent = requireFolder(
      await lookup(parentPath),
      parentPath.split('/').pop()
    )
    // Accept the user home and its personal folder as parents, never targets.
    const isUserHome = /^\/users\/[^/]+$/i.test(parentPath)
    const isPersonalFolder = /^\/users\/[^/]+\/my folder$/i.test(parentPath)
    if (
      parent.type !== 'folder' &&
      !(isUserHome && ['myFolder', 'userFolder'].includes(parent.type)) &&
      !(isPersonalFolder && parent.type === 'myFolder')
    )
      throw new Error('Cannot safely identify deployment parent folder')
    const existing = await lookup(path)
    if (existing === null) return { parentId: parent.id, recycled: undefined }
    const folder = requireFolder(existing, name)
    if (!existing) throw new Error('Invalid folder response during deployment')
    if (
      folder.id === parent.id ||
      folder.type !== 'folder' ||
      folder.parentFolderUri !== `/folders/folders/${parent.id}` ||
      typeof existing.etag !== 'string' ||
      !/^(W\/)?"[\x21\x23-\x7e\x80-\xff]+"$/.test(existing.etag)
    )
      throw new Error('Cannot safely identify deployment folder')
    const bin = requireFolder(
      await this.requestClient.get<any>(
        `${this.serverUrl}/folders/folders/@myRecycleBin`,
        accessToken
      )
    )
    if (
      bin.type !== 'trashFolder' ||
      bin.id === folder.id ||
      bin.id === parent.id
    )
      throw new Error('Invalid recycle bin')
    // A UUID keeps the destination name bounded even for long app names.
    const recycleName = folder.id
    const url = `${this.serverUrl}/folders/folders/${bin.id}/members?limit=100&start=`
    const requireEmptyNextPage = async (start: number, total: number) => {
      const page = await this.requestClient.get<any>(url + start, accessToken)
      if (
        !Number.isInteger(page?.status) ||
        page.status < 200 ||
        page.status >= 300 ||
        !Array.isArray(page.result?.items) ||
        page.result.items.length !== 0 ||
        page.result.count !== total
      )
        throw new Error('Ambiguous recycle bin listing count')
    }
    let start = 0
    let total: number | undefined
    do {
      const page = await this.requestClient.get<any>(url + start, accessToken)
      if (
        !page ||
        page.status < 200 ||
        page.status >= 300 ||
        !Number.isInteger(page.status) ||
        !page.result ||
        !Array.isArray(page.result.items) ||
        !Number.isSafeInteger(page.result.count) ||
        page.result.count < 0 ||
        (total !== undefined && page.result.count !== total) ||
        page.result.items.length > 100 ||
        start + page.result.items.length > page.result.count
      )
        throw new Error('Invalid recycle bin listing')
      total = page.result.count
      if (
        page.result.items.some(
          (item: any) =>
            !item ||
            typeof item.name !== 'string' ||
            typeof item.uri !== 'string' ||
            item.name.toLowerCase() === recycleName.toLowerCase() ||
            item.uri === `/folders/folders/${folder.id}`
        )
      )
        throw new Error('Recycle destination collision or invalid member')
      if (!page.result.items.length && start < total!)
        throw new Error('Incomplete recycle bin listing')
      start += page.result.items.length
      // A full terminal page cannot prove that there are no further members.
      if (start === total && page.result.items.length === 100)
        await requireEmptyNextPage(start, total)
    } while (start < total!)
    const identity = `/folders/folders/${folder.id}`
    try {
      // PUT replaces the folder; retain all writable fields from the GET.
      const moved: any = await this.requestClient.put<any>(
        `${this.serverUrl}${identity}`,
        {
          name: recycleName,
          type: folder.type,
          ...(folder.description !== undefined && {
            description: folder.description
          }),
          ...(folder.version !== undefined && { version: folder.version }),
          parentFolderUri: `/folders/folders/${bin.id}`
        },
        accessToken,
        { 'If-Match': existing.etag }
      )
      requireFolder(moved)
      if (
        moved.result.id !== folder.id ||
        moved.result.name !== recycleName ||
        moved.result.type !== 'folder' ||
        moved.result.parentFolderUri !== `/folders/folders/${bin.id}`
      )
        throw new Error('Moved folder identity mismatch')
    } catch (e) {
      throw new Error(
        `Recycle move failed or outcome unknown for ${path}; inspect recycle bin /folders/folders/${bin.id} for ${identity} as '${recycleName}' before retrying. ${e instanceof Error ? e.message : ''}`
      )
    }
    try {
      const confirmed = await lookup(path)
      if (confirmed !== null) throw new Error('Original path is still occupied')
      let position = 0
      let expected: number | undefined
      let matches = 0
      do {
        const page = await this.requestClient.get<any>(
          url + position,
          accessToken
        )
        const data = page?.result
        if (
          !page ||
          !Number.isInteger(page.status) ||
          page.status < 200 ||
          page.status >= 300 ||
          !data ||
          !Array.isArray(data.items) ||
          !Number.isSafeInteger(data.count) ||
          data.count < 0 ||
          (expected !== undefined && data.count !== expected) ||
          data.items.length > 100 ||
          position + data.items.length > data.count ||
          (!data.items.length && position < data.count)
        )
          throw new Error('Invalid recycle listing after move')
        expected = data.count
        for (const item of data.items) {
          if (
            !item ||
            typeof item.name !== 'string' ||
            typeof item.uri !== 'string'
          )
            throw new Error('Invalid recycle member after move')
          if (item.uri === identity && item.name === recycleName) matches++
          else if (
            item.uri === identity ||
            item.name.toLowerCase() === recycleName.toLowerCase()
          )
            throw new Error('Ambiguous recycle member after move')
        }
        position += data.items.length
        if (position === expected && data.items.length === 100)
          await requireEmptyNextPage(position, expected!)
      } while (position < expected!)
      if (matches !== 1)
        throw new Error('Moved folder not found in recycle bin')
    } catch (e) {
      throw new Error(
        `Recycle move outcome could not be verified for ${path}; inspect ${identity} in recycle bin ${bin.id} before retrying. ${e instanceof Error ? e.message : ''}`
      )
    }
    return {
      parentId: parent.id,
      recycled: { identity, recycleName, binId: bin.id }
    }
  }

  /**
   * Creates a folder. Path to or URI of the parent folder is required.
   * @param folderName - the name of the new folder.
   * @param parentFolderPath - the full path to the parent folder.  If not
   *  provided, the parentFolderUri must be provided.
   * @param parentFolderUri - the URI (eg /folders/folders/UUID) of the parent
   *  folder. If not provided, the parentFolderPath must be provided.
   * @param accessToken - an access token for authorizing the request.
   * @param isForced - flag that indicates if target folder already exists, it and all subfolders have to be deleted.
   */
  public async createFolder(
    folderName: string,
    parentFolderPath?: string,
    parentFolderUri?: string,
    accessToken?: string,
    isForced?: boolean
  ): Promise<Folder> {
    const logger = getLogger()

    if (!parentFolderPath && !parentFolderUri) {
      throw new Error('Path or URI of the parent folder is required.')
    }

    if (!parentFolderUri && parentFolderPath) {
      parentFolderUri = await this.getFolderUri(parentFolderPath, accessToken)

      if (!parentFolderUri) {
        logger.info(
          `Parent folder at path '${parentFolderPath}' is not present.`
        )

        const newParentFolderPath = parentFolderPath.substring(
          0,
          parentFolderPath.lastIndexOf('/')
        )
        const newFolderName = `${parentFolderPath.split('/').pop()}`

        if (newParentFolderPath === '') {
          throw new RootFolderNotFoundError(
            parentFolderPath,
            this.serverUrl,
            accessToken
          )
        }

        logger.info(
          `Creating parent folder:\n'${newFolderName}' in '${newParentFolderPath}'`
        )

        const parentFolder = await this.createFolder(
          newFolderName,
          newParentFolderPath,
          undefined,
          accessToken
        )

        logger.info(
          `Parent folder '${newFolderName}' has been successfully created.`
        )

        parentFolderUri = `/folders/folders/${pathSegment(parentFolder.id)}`
      }
    }

    // Resolve the child by path even when the caller supplied its parent URI.
    if (isForced && parentFolderPath) {
      const folderPath = joinFolderPath(parentFolderPath, folderName)
      const folderUri = await this.getFolderUri(folderPath, accessToken)
      if (folderUri) await this.deleteFolder(folderPath, accessToken)
    }

    const createResponse = await this.requestClient
      .post<Folder>(
        `/folders/folders?parentFolderUri=${parentFolderUri}`,
        {
          name: folderName,
          type: 'folder'
        },
        accessToken
      )
      .catch((err) => {
        const { message, response } = err

        if (message && response && response.data && response.data.message) {
          const { status } = response
          const { message: responseMessage } = response.data
          const messages = [message, responseMessage].map((mes: string) =>
            /\.$/.test(mes) ? mes : `${mes}.`
          )

          if (!isForced && status === 409) {
            messages.push(`To override, please set "isForced" to "true".`)
          }

          const errMessage = messages.join(' ')

          throw errMessage
        }

        throw err
      })

    if (
      !createResponse ||
      typeof createResponse.status !== 'number' ||
      createResponse.status < 200 ||
      createResponse.status >= 300 ||
      (this.requestClient.isDeploymentTransport() &&
        createResponse.status !== 201) ||
      !createResponse.result ||
      !createResponse.result.id
    )
      throw new Error('Folder creation did not return success')
    const createFolderResponse = createResponse.result

    // The POST answered with the folder it created, so there is nothing to look up:
    // a new folder has no members, and re-reading it by a path joined here by hand
    // is how the doubled slash in adapter#974 reached the server.
    //
    // An empty member list is only ever written for a folder that has just been
    // created, which is the one case where it is exact: a folder that already
    // existed refuses the POST (409) unless `isForced` deleted it first, and a
    // deleted folder takes its members with it. So this cannot drop members the
    // server still has.
    //
    // A caller may have given a URI instead of a path, in which case there is no
    // key to file it under - and the previous code filed it under "undefined/name".
    if (
      parentFolderPath &&
      !isNode() &&
      !accessToken &&
      !this.usesAccessTokenProvider
    ) {
      this.folderMap.set(
        this.folderMapKey(joinFolderPath(parentFolderPath, folderName)),
        []
      )
    }

    return createFolderResponse
  }

  /**
   * Creates a Job in the specified folder (or folder uri).
   * @param parentFolderPath - the location of the new job.
   * @param parentFolderUri - the URI location of the new job. The function is a
   * little faster if the folder URI is supplied instead of the path.
   * @param jobName - the name of the new job to be created.
   * @param code - the SAS code for the new job.
   */
  public async createJobDefinition(
    jobName: string,
    code: string,
    parentFolderPath?: string,
    parentFolderUri?: string,
    accessToken?: string
  ) {
    if (!parentFolderPath && !parentFolderUri) {
      throw new Error(`Path to or URI of the parent folder is required.`)
    }

    if (!parentFolderUri && parentFolderPath) {
      parentFolderUri = await this.getFolderUri(parentFolderPath, accessToken)
    }

    return await this.requestClient.post<Job>(
      `${this.serverUrl}/jobDefinitions/definitions?parentFolderUri=${parentFolderUri}`,
      {
        name: jobName,
        parameters: [
          {
            name: '_addjesbeginendmacros',
            type: 'CHARACTER',
            defaultValue: 'false'
          }
        ],
        type: 'Compute',
        code
      },
      accessToken
    )
  }

  /**
   * Performs a login redirect and returns an auth code for the given client.
   * @param clientId - the client ID to authenticate with.
   */
  public async getAuthCode(clientId: string) {
    const authUrl = `${this.serverUrl}/SASLogon/oauth/authorize?client_id=${clientId}&response_type=code`

    const authCode = await this.requestClient
      .get<string>(authUrl, undefined, 'text/plain')
      .then((response) => response.result)
      .then(async (response) => {
        let code = ''
        if (isAuthorizeFormRequired(response)) {
          const formResponse: any = await this.requestClient.authorize(response)

          const responseBody = formResponse
            .split('<body>')[1]
            .split('</body>')[0]
          const bodyElement: any = document.createElement('div')
          bodyElement.innerHTML = responseBody

          code = bodyElement.querySelector('.infobox h4').innerText

          return code
        } else {
          const responseBody = response.split('<body>')[1].split('</body>')[0]
          const bodyElement: any = document.createElement('div')
          bodyElement.innerHTML = responseBody

          if (bodyElement) {
            code = bodyElement.querySelector('.infobox h4').innerText
          }

          return code
        }
      })
      .catch(() => null)

    return authCode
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
  ): Promise<SasAuthResponse> {
    return getAccessTokenForViya(
      this.requestClient,
      clientId,
      clientSecret,
      authCode
    )
  }

  /**
   * Exchanges the refresh token for an access token for the given client.
   * This method can only be used by Node.
   * @param clientId - the client ID to authenticate with.
   * @param clientSecret - the client secret to authenticate with.
   * @param refreshToken - the refresh token received from the server.
   */
  public async refreshTokens(
    clientId: string,
    clientSecret: string,
    refreshToken: string
  ) {
    return refreshTokensForViya(
      this.requestClient,
      clientId,
      clientSecret,
      refreshToken
    )
  }

  /**
   * Deletes the client representing the supplied ID.
   *
   * @deprecated Removing an OAuth client is an identity provider's administrative
   * action: on Viya it takes an administrator's token, and the client it removes
   * is a credential other callers sign in with. Nothing in this framework calls
   * it, from a browser or from the CLI, so it is kept only until the next major
   * release and will be removed then.
   * @param clientId - the client ID to authenticate with.
   * @param accessToken - an access token for authorizing the request.
   */
  public async deleteClient(clientId: string, accessToken?: string) {
    const url =
      this.serverUrl +
      `/oauth/clients/${isNode() || this.requestClient.isDeploymentTransport() ? pathSegment(clientId) : clientId}`
    const headers: any = {}
    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken}`
    }

    const deleteResponse = await this.requestClient.delete(url, accessToken)

    return deleteResponse.result
  }

  /**
   * Executes a job via the SAS Viya Compute API.
   * @param sasJob - the relative path to the job.
   * @param contextName - the name of the context where the job is to be executed.
   * @param debug - sets the _debug flag in the job arguments.
   * @param data - any data to be passed in as input to the job.
   * @param accessToken - an optional access token for an authorized user.
   * @param waitForResult - a boolean indicating if the function should wait for a result.
   * @param expectWebout - a boolean indicating whether to expect a _webout response.
   * @param pollOptions - an object that represents poll interval(milliseconds) and maximum amount of attempts. Object example: { maxPollCount: 24 * 60 * 60, pollInterval: 1000 }. More information available at src/api/viya/pollJobState.ts.
   * @param printPid - a boolean that indicates whether the function should print (PID) of the started job.
   * @param variables - an object that represents macro variables.
   */
  public async executeComputeJob(
    sasJob: string,
    contextName: string,
    debug?: boolean,
    data?: any,
    authConfig?: AuthConfig,
    waitForResult = true,
    expectWebout = false,
    pollOptions?: PollOptions,
    printPid = false,
    variables?: MacroVar,
    onTokensRefreshed?: OnTokensRefreshed
  ) {
    let access_token = (authConfig || {}).access_token
    const tokenProvider = authConfig
      ? async () =>
          (
            await getTokens(
              this.requestClient,
              authConfig,
              ServerType.SasViya,
              onTokensRefreshed
            )
          ).access_token
      : undefined
    if (authConfig) {
      ;({ access_token } = await getTokens(
        this.requestClient,
        authConfig,
        ServerType.SasViya,
        onTokensRefreshed
      ))
    }

    if (isRelativePath(sasJob) && !this.rootFolderName) {
      throw new Error(
        'Relative paths cannot be used without specifying a root folder name'
      )
    }

    const folderPathParts = sasJob.split('/')
    const jobName = folderPathParts.pop()
    const folderPath = folderPathParts.join('/')
    const fullFolderPath = isRelativePath(sasJob)
      ? `${this.rootFolderName}/${folderPath}`
      : folderPath

    const jobFolder = await this.fetchFolderMembers(
      this.folderMapKey(fullFolderPath),
      access_token,
      tokenProvider
    ).catch((err) => {
      throw prefixMessage(err, 'Error while populating folder map. ')
    })

    if (!jobFolder) {
      throw new Error(
        `The folder '${fullFolderPath}' was not found on '${this.serverUrl}'`
      )
    }

    const jobToExecute = jobFolder?.find((item) => item.name === jobName)

    if (!jobToExecute) {
      throw new Error(`Job was not found.`)
    }

    let code = jobToExecute?.code

    if (!code) {
      const jobDefinitionLink = jobToExecute?.links.find(
        (l) => l.rel === 'getResource'
      )

      if (!jobDefinitionLink) {
        throw new Error(`URI of job definition was not found.`)
      }

      const { result: jobDefinition } = await this.requestClient
        .get<JobDefinition>(
          serverLink(this.requestClient, jobDefinitionLink.href),
          tokenProvider ? await tokenProvider() : access_token
        )
        .catch((err) => {
          throw prefixMessage(err, 'Error while getting job definition. ')
        })

      code = jobDefinition.code

      // Adds code to existing job definition
      jobToExecute.code = code
    }

    if (!code) code = ''

    const linesToExecute = code.replace(/\r\n/g, '\n').split('\n')

    return await this.executeScript(
      sasJob,
      linesToExecute,
      contextName,
      authConfig,
      data,
      debug,
      expectWebout,
      waitForResult,
      pollOptions,
      printPid,
      variables,
      onTokensRefreshed
    )
  }

  /**
   * Executes a job via the SAS Viya Job Execution API
   * @param sasJob - the relative or absolute path to the job.
   * @param contextName - the name of the context where the job is to be executed.
   * @param debug - sets the _debug flag in the job arguments.
   * @param data - any data to be passed in as input to the job.
   * @param accessToken - an optional access token for an authorized user.
   * @param onTokensRefreshed - optional callback invoked with the rotated token pair after a successful internal refresh, so consumers that persist tokens can store the new pair.
   */
  public async executeJob(
    sasJob: string,
    contextName: string,
    debug: boolean,
    data?: any,
    authConfig?: AuthConfig,
    onTokensRefreshed?: OnTokensRefreshed
  ): Promise<JobExecutionResult> {
    let access_token = (authConfig || {}).access_token
    const tokenProvider = authConfig
      ? async () =>
          (
            await getTokens(
              this.requestClient,
              authConfig,
              ServerType.SasViya,
              onTokensRefreshed
            )
          ).access_token
      : undefined

    if (authConfig) {
      ;({ access_token } = await getTokens(
        this.requestClient,
        authConfig,
        ServerType.SasViya,
        onTokensRefreshed
      ))
    }

    if (isRelativePath(sasJob) && !this.rootFolderName) {
      throw new Error(
        'Relative paths cannot be used without specifying a root folder name.'
      )
    }

    const folderPathParts = sasJob.split('/')
    const jobName = folderPathParts.pop()
    const folderPath = folderPathParts.join('/')
    const fullFolderPath = isRelativePath(sasJob)
      ? `${this.rootFolderName}/${folderPath}`
      : folderPath

    const jobFolder = await this.fetchFolderMembers(
      this.folderMapKey(fullFolderPath),
      access_token,
      tokenProvider
    )
    if (!jobFolder) {
      throw new Error(
        `The folder '${fullFolderPath}' was not found on '${this.serverUrl}'.`
      )
    }

    const jobToExecute = jobFolder?.find((item) => item.name === jobName)

    let files: any[] = []
    if (data && Object.keys(data).length) {
      files = await uploadTables(
        this.requestClient,
        data,
        access_token,
        tokenProvider
      )
    }

    if (!jobToExecute) throw new Error(`Job was not found.`)

    const jobDefinitionLink = jobToExecute?.links.find(
      (l) => l.rel === 'getResource'
    )?.href

    const { result: jobDefinition } = await this.requestClient.get<Job>(
      serverLink(this.requestClient, jobDefinitionLink!),
      tokenProvider ? await tokenProvider() : access_token
    )

    const jobArguments: { [key: string]: any } = {
      _contextName: contextName,
      _program: `${fullFolderPath}/${jobName}`,
      _webin_file_count: files.length,
      _OMITJSONLISTING: true,
      _OMITJSONLOG: true,
      _omitSessionResults: false,
      _OMITTEXTLISTING: true,
      _OMITTEXTLOG: true
    }

    if (debug) {
      jobArguments['_OMITTEXTLOG'] = 'false'
      jobArguments['_omitSessionResults'] = 'false'
      jobArguments['_DEBUG'] = 131
    }

    files.forEach((fileInfo, index) => {
      jobArguments[`_webin_fileuri${index + 1}`] =
        `/files/files/${pathSegment(fileInfo.file.id)}`
      jobArguments[`_webin_name${index + 1}`] = fileInfo.tableName
    })

    // Viya JES requires arguments to be Map<String,String>; coerce booleans/numbers.
    const stringifiedArguments: { [key: string]: string } = {}
    for (const k of Object.keys(jobArguments)) {
      stringifiedArguments[k] = String(jobArguments[k])
    }

    const postJobRequestBody = {
      name: `exec-${jobName}`,
      description: 'Powered by SASjs',
      jobDefinition,
      arguments: stringifiedArguments
    }

    const { result: postedJob } = await this.requestClient.post<Job>(
      `${this.serverUrl}/jobExecution/jobs?_action=wait`,
      postJobRequestBody,
      tokenProvider ? await tokenProvider() : access_token
    )

    const jobStatus = await this.pollJobState(
      postedJob,
      authConfig,
      undefined,
      onTokensRefreshed
    ).catch((err) => {
      throw prefixMessage(err, 'Error while polling job status. ')
    })

    if (authConfig) {
      ;({ access_token } = await getTokens(
        this.requestClient,
        authConfig,
        ServerType.SasViya,
        onTokensRefreshed
      ))
    }

    const { result: currentJob } = await this.requestClient.get<Job>(
      `${this.serverUrl}/jobExecution/jobs/${pathSegment(postedJob.id)}`,
      tokenProvider ? await tokenProvider() : access_token
    )

    let jobResult
    let log

    const resultLink = currentJob.results['_webout.json']
    const logLink = currentJob.links.find((l) => l.rel === 'log')

    if (resultLink) {
      jobResult = await this.requestClient.get<any>(
        serverLinkChild(this.requestClient, resultLink, 'content'),
        tokenProvider ? await tokenProvider() : access_token,
        'text/plain'
      )
    }

    if (debug && logLink) {
      log = await this.requestClient
        .get<any>(
          serverLinkChild(this.requestClient, logLink.href, 'content'),
          tokenProvider ? await tokenProvider() : access_token
        )
        .then((res: any) => res.result.items.map((i: any) => i.line).join('\n'))
    }

    if (jobStatus === 'failed') {
      throw new JobExecutionError(
        currentJob.error?.errorCode,
        currentJob.error?.message,
        log
      )
    }

    const executionResult: JobExecutionResult = {
      result: jobResult?.result,
      log
    }

    const { error } = currentJob
    if (error) executionResult.error = error

    return executionResult
  }

  /** Normalise relative and absolute folder paths before querying the server. */
  private folderMapKey(folderPath: string) {
    return normaliseFolderPath(
      isRelativePath(folderPath)
        ? `${this.rootFolderName}/${folderPath}`
        : folderPath
    )
  }

  private async fetchFolderMembers(
    path: string,
    accessToken?: string,
    tokenProvider?: () => Promise<string | undefined>
  ): Promise<Job[]> {
    const generation = this.folderMapGeneration
    const cacheable =
      !isNode() &&
      !accessToken &&
      !tokenProvider &&
      !this.usesAccessTokenProvider
    if (cacheable && this.folderMap.has(path)) return this.folderMap.get(path)!
    const url = '/folders/folders/@item?path=' + path
    const { result: folder } = await this.requestClient
      .get<Folder>(
        `${url}`,
        tokenProvider ? await tokenProvider() : accessToken
      )
      .catch((err) => {
        throw prefixMessage(err, 'Error while getting folder. ')
      })

    if (!folder) {
      throw new Error(`The path ${path} does not exist on ${this.serverUrl}`)
    }

    const { result: members } = await this.requestClient
      .get<{ items: any[] }>(
        `/folders/folders/${pathSegment(folder.id)}/members?limit=${
          folder.memberCount < 500 ? 500 : folder.memberCount
        }`, // this is a fix for https://github.com/sasjs/adapter/issues/669
        tokenProvider ? await tokenProvider() : accessToken
      )
      .catch((err) => {
        throw prefixMessage(err, 'Error while getting members. ')
      })

    if (generation !== this.folderMapGeneration)
      return this.fetchFolderMembers(path, accessToken, tokenProvider)
    if (cacheable) this.folderMap.set(path, members.items as Job[])
    return members.items as Job[]
  }

  private async pollJobState(
    postedJob: Job,
    authConfig?: AuthConfig,
    pollOptions?: PollOptions,
    onTokensRefreshed?: OnTokensRefreshed
  ) {
    return pollJobState(
      this.requestClient,
      postedJob,
      this.debug,
      authConfig,
      pollOptions,
      undefined,
      onTokensRefreshed
    )
  }

  private async uploadTables(data: any, accessToken?: string) {
    return uploadTables(this.requestClient, data, accessToken)
  }

  private async getFolderDetails(
    folderPath: string,
    accessToken?: string
  ): Promise<Folder | undefined> {
    // every caller reaches the server through here, so the collapse happens at the
    // point a path becomes a URL rather than at each place one is built
    const normalisedPath = normaliseFolderPath(folderPath)
    const url = isUri(normalisedPath)
      ? normalisedPath
      : `/folders/folders/@item?path=${normalisedPath}`

    const { result: folder } = await this.requestClient
      .get<Folder>(`${this.serverUrl}${url}`, accessToken)
      .catch((err) => {
        if (
          err instanceof CertificateError ||
          err instanceof AccessTokenProviderError
        )
          throw err
        return { result: null }
      })

    if (!folder) return undefined

    return folder
  }

  private async getFolderUri(folderPath: string, accessToken?: string) {
    const folderDetails = await this.getFolderDetails(folderPath, accessToken)

    if (!folderDetails) return undefined

    return `/folders/folders/${pathSegment(folderDetails.id)}`
  }

  private async getFileUri(
    folderPath: string,
    fileName: string,
    accessToken?: string
  ): Promise<string> {
    const folderMembers = await this.listFolder(folderPath, accessToken, 1000, {
      returnDetails: true
    }).catch((err) => {
      throw prefixMessage(err, `Error while listing folder: ${folderPath}. `)
    })

    if (!folderMembers || !folderMembers.length)
      throw new Error(`No members found in folder: ${folderPath}`)

    const fileUri = folderMembers.find(
      (member) => member.name === fileName
    )?.uri

    if (!fileUri)
      throw new Error(`File ${fileName} not found in folder: ${folderPath}`)

    return serverLink(this.requestClient, fileUri)
  }

  private async getRecycleBinUri(accessToken?: string) {
    const url = '/folders/folders/@myRecycleBin'

    const { result: folder } = await this.requestClient
      .get<Folder>(`${this.serverUrl}${url}`, accessToken)
      .catch((err) => {
        if (
          err instanceof CertificateError ||
          err instanceof AccessTokenProviderError
        )
          throw err
        return { result: null }
      })

    if (!folder) return undefined

    return `/folders/folders/${pathSegment(folder.id)}`
  }

  /**
   * Returns a JSON representation of a compute context.
   * @example: { "createdBy": "admin", "links": [...], "id": "ID", "version": 2, "name": "context1" }
   * @param contextName - the name of the context to return.
   * @param accessToken - an access token for an authorized user.
   */
  public async getComputeContextByName(
    contextName: string,
    accessToken?: string
  ): Promise<Context> {
    return await this.contextManager.getComputeContextByName(
      contextName,
      accessToken
    )
  }

  /**
   * Returns a JSON representation of a compute context.
   * @param contextId - an id of the context to return.
   * @param accessToken - an access token for an authorized user.
   */
  public async getComputeContextById(
    contextId: string,
    accessToken?: string
  ): Promise<ContextAllAttributes> {
    return await this.contextManager.getComputeContextById(
      contextId,
      accessToken
    )
  }

  /**
   * Lists children folders/files for given Viya folder.
   * @param sourceFolder - the full path (eg `/Public/example/myFolder`) or URI of the source folder listed. Providing URI instead of path will save one extra request.
   * @param accessToken - an access token for authorizing the request.
   * @param {Object} [options] - Additional options.
   * @param {boolean} [options.returnDetails=false] - when set to true, the function will return an array of objects with member details, otherwise it will return an array of member names.
   */
  public async listFolder(
    sourceFolder: string,
    accessToken?: string,
    limit: number = 20,
    options?: {
      returnDetails?: boolean
    }
  ) {
    // checks if 'sourceFolder' is already a URI
    const sourceFolderUri = isUri(sourceFolder)
      ? sourceFolder
      : await this.getFolderUri(sourceFolder, accessToken)

    const { result: members } = await this.requestClient.get<{ items: any[] }>(
      `${this.serverUrl}${sourceFolderUri}/members?limit=${limit}`,
      accessToken
    )

    let membersToReturn = []

    if (members && members.items) {
      // If returnDetails is true, return full member details
      if (options?.returnDetails) {
        membersToReturn = members.items
      } else {
        // If returnDetails is false, return only member names
        membersToReturn = members.items.map((item: any) => item.name)
      }
    }

    // Return members without Etag
    return membersToReturn
  }

  /**
   * Moves Viya folder to a new location.  The folder may be renamed at the same time.
   * @param sourceFolder - the full path (eg `/Public/example/myFolder`) or URI of the source folder to be moved. Providing URI instead of path will save one extra request.
   * @param targetParentFolder - the full path or URI of the _parent_ folder to which the `sourceFolder` will be moved (eg `/Public/newDestination`). To move a folder, a user has to have write permissions in targetParentFolder. Providing URI instead of the path will save one extra request.
   * @param targetFolderName - the name of the "moved" folder.  If left blank, the original folder name will be used (eg `myFolder` in `/Public/newDestination/myFolder` for the example above).  Optional field.
   * @param accessToken - an access token for authorizing the request.
   */
  public async moveFolder(
    sourceFolder: string,
    targetParentFolder: string,
    targetFolderName: string,
    accessToken?: string
  ) {
    // If target path is an existing folder, than keep source folder name, othervise rename it with given target folder name
    const sourceFolderName = sourceFolder.split('/').pop() as string
    const targetFolderDetails = await this.getFolderDetails(
      targetParentFolder,
      accessToken
    )

    if (!targetFolderDetails) {
      let targetParentFolderArr = targetParentFolder.split('/')
      targetParentFolderArr.splice(targetParentFolderArr.length - 1, 1)
      targetParentFolder = targetParentFolderArr.join('/')
    } else {
      targetFolderName = sourceFolderName
    }

    // checks if 'sourceFolder' is already an URI
    const sourceFolderUri = await this.getFolderUri(sourceFolder, accessToken)

    // checks if 'targetParentFolder' is already a URI
    const targetParentFolderUri = await this.getFolderUri(
      targetParentFolder,
      accessToken
    )

    if (!sourceFolderUri) {
      return undefined
    }
    const sourceFolderId = sourceFolderUri?.split('/').pop()

    const { result: folder } = await this.requestClient
      .patch<Folder>(
        `${this.serverUrl}${sourceFolderUri}`,
        {
          id: sourceFolderId,
          name: targetFolderName,
          parentFolderUri: targetParentFolderUri
        },
        accessToken
      )
      .catch((err) => {
        if (err.code && err.code === 'ENOTFOUND') {
          const notFoundError = {
            body: {
              message: `Folder '${sourceFolder
                .split('/')
                .pop()}' was not found.`
            }
          }

          throw notFoundError
        }

        throw err
      })

    if (!folder) return undefined

    return folder
  }

  /**
   * For performance (and in case of accidental error) the `deleteFolder` function does not actually delete the folder (and all its content and subfolder content). Instead the folder is simply moved to the recycle bin. Deletion time will be added to the folder name.
   * @param folderPath - the full path (eg `/Public/example/deleteThis`) of the folder to be deleted.
   * @param accessToken - an access token for authorizing the request.
   */
  public async deleteFolder(folderPath: string, accessToken?: string) {
    const recycleBinUri = await this.getRecycleBinUri(accessToken)
    const folderName = folderPath.split('/').pop() || ''
    const date = new Date()
    const timeMark = date.toLocaleDateString() + ' ' + date.toLocaleTimeString()
    const deletedFolderName = folderName + ' ' + timeMark

    const movedFolder = await this.moveFolder(
      folderPath,
      recycleBinUri!,
      deletedFolderName,
      accessToken
    )

    return movedFolder
  }
}
