import { SASViyaApiClient } from '../SASViyaApiClient'
import { RequestClient } from '../request/RequestClient'
import { WebJobExecutor } from '../job-execution/WebJobExecutor'
import { ComputeJobExecutor } from '../job-execution/ComputeJobExecutor'
import { JesJobExecutor } from '../job-execution/JesJobExecutor'
import type { JobExecutor } from '../job-execution/JobExecutor'
import { validateForcedServicePack } from '../utils/validateForcedServicePack'
import { asyncForEach } from '../utils'
import type { SASjsConfig, DeployProgress, PollOptions } from '../types'
import { MacroVar, ExtraResponseAttributes } from '@sasjs/utils/types'
import type { AuthConfig } from '../auth/AuthConfig'
import type { OnTokensRefreshed } from '../auth/getTokens'
import type { ExecuteScriptParams } from '../SASjsBase'

export interface ViyaContext {
  sasjsConfig: SASjsConfig
  requestClient: RequestClient | null
  sasViyaApiClient: SASViyaApiClient | null
  webJobExecutor: JobExecutor | null
  computeJobExecutor: JobExecutor | null
  jesJobExecutor: JobExecutor | null
  createFolder: (
    folderName: string,
    parentFolderPath: string,
    parentFolderUri?: string,
    accessToken?: string,
    sasApiClient?: SASViyaApiClient,
    isForced?: boolean
  ) => Promise<any>
  createFile: (
    fileName: string,
    content: Buffer,
    parentFolderPath: string,
    parentFolderUri?: string,
    accessToken?: string,
    sasApiClient?: SASViyaApiClient
  ) => Promise<any>
  createJobDefinition: (
    jobName: string,
    code: string,
    parentFolderPath?: string,
    parentFolderUri?: string,
    accessToken?: string,
    sasApiClient?: SASViyaApiClient
  ) => Promise<any>
}

export function buildViyaClients(
  sasjsConfig: SASjsConfig,
  jobsPath: string,
  requestClient: RequestClient,
  existingApiClient: SASViyaApiClient | null,
  createApiClient = true
) {
  let sasViyaApiClient = existingApiClient
  if (createApiClient) {
    if (sasViyaApiClient) {
      sasViyaApiClient.setConfig(sasjsConfig.serverUrl, sasjsConfig.appLoc)
    } else {
      sasViyaApiClient = new SASViyaApiClient(
        sasjsConfig.serverUrl,
        sasjsConfig.appLoc,
        sasjsConfig.contextName,
        requestClient
      )
    }

    sasViyaApiClient.debug = sasjsConfig.debug
  }

  const webJobExecutor = new WebJobExecutor(
    sasjsConfig.serverUrl,
    sasjsConfig.serverType!,
    jobsPath,
    requestClient,
    sasViyaApiClient ?? undefined
  )

  const computeJobExecutor = new ComputeJobExecutor(
    sasjsConfig.serverUrl,
    sasViyaApiClient!
  )

  const jesJobExecutor = new JesJobExecutor(
    sasjsConfig.serverUrl,
    sasViyaApiClient!
  )

  return {
    sasViyaApiClient,
    webJobExecutor,
    computeJobExecutor,
    jesJobExecutor
  }
}

export async function executeViyaScript(
  ctx: Pick<ViyaContext, 'sasjsConfig' | 'sasViyaApiClient'>,
  {
    linesOfCode,
    fileName,
    contextName,
    authConfig,
    debug,
    onTokensRefreshed
  }: ExecuteScriptParams
) {
  const resolvedContext = contextName || ctx.sasjsConfig.contextName

  if (!resolvedContext) {
    throw new Error(
      'Context name is undefined. Please set a `contextName` in your SASjs or override config.'
    )
  }

  if (!fileName) {
    throw new Error(
      'File name is required in case of SAS VIYA. Please provide a `fileName`.'
    )
  }

  return await ctx.sasViyaApiClient!.executeScript(
    fileName,
    linesOfCode,
    resolvedContext,
    authConfig,
    null,
    debug ? debug : ctx.sasjsConfig.debug,
    false,
    true,
    undefined,
    false,
    undefined,
    onTokensRefreshed
  )
}

export async function executeViyaRequest(
  ctx: Pick<
    ViyaContext,
    'webJobExecutor' | 'computeJobExecutor' | 'jesJobExecutor'
  >,
  sasJob: string,
  data: any,
  config: any,
  loginRequiredCallback?: () => any,
  authConfig?: AuthConfig,
  extraResponseAttributes: ExtraResponseAttributes[] = []
) {
  if (config.useComputeApi !== undefined && config.useComputeApi !== null) {
    if (config.useComputeApi) {
      return await ctx.computeJobExecutor!.execute(
        sasJob,
        data,
        config,
        loginRequiredCallback,
        authConfig
      )
    } else {
      if (!config.contextName)
        config = {
          ...config,
          contextName: 'SAS Job Execution compute context'
        }
      return await ctx.jesJobExecutor!.execute(
        sasJob,
        data,
        config,
        loginRequiredCallback,
        authConfig,
        extraResponseAttributes
      )
    }
  }

  return await ctx.webJobExecutor!.execute(
    sasJob,
    data,
    config,
    loginRequiredCallback,
    authConfig,
    extraResponseAttributes
  )
}

export async function startViyaComputeJob(
  ctx: Pick<ViyaContext, 'sasViyaApiClient'>,
  sasJob: string,
  data: any,
  config: any,
  authConfig?: AuthConfig,
  waitForResult?: boolean,
  pollOptions?: PollOptions,
  printPid = false,
  variables?: MacroVar,
  onTokensRefreshed?: OnTokensRefreshed
) {
  if (!config.contextName) {
    throw new Error(
      'Context name is undefined. Please set a `contextName` in your SASjs or override config.'
    )
  }

  return ctx.sasViyaApiClient?.executeComputeJob(
    sasJob,
    config.contextName,
    config.debug,
    data,
    authConfig,
    !!waitForResult,
    false,
    pollOptions,
    printPid,
    variables,
    onTokensRefreshed
  )
}

export async function deployViyaServicePack(
  ctx: Pick<
    ViyaContext,
    | 'sasjsConfig'
    | 'requestClient'
    | 'sasViyaApiClient'
    | 'createFolder'
    | 'createFile'
    | 'createJobDefinition'
  >,
  serviceJson: any,
  appLoc?: string,
  serverUrl?: string,
  accessToken?: string | (() => Promise<string> | string),
  isForced = false,
  onProgress?: (progress: DeployProgress) => void
) {
  const tokenProvider =
    typeof accessToken === 'function' ? accessToken : undefined
  const staticToken = typeof accessToken === 'string' ? accessToken : undefined

  let sasApiClient: SASViyaApiClient | null = null

  if (serverUrl !== undefined || appLoc !== undefined) {
    if (serverUrl === undefined) serverUrl = ctx.sasjsConfig.serverUrl
    if (appLoc === undefined) appLoc = ctx.sasjsConfig.appLoc

    sasApiClient = new SASViyaApiClient(
      serverUrl,
      appLoc,
      ctx.sasjsConfig.contextName,
      serverUrl === ctx.sasjsConfig.serverUrl
        ? ctx.requestClient!
        : new RequestClient(serverUrl, ctx.sasjsConfig.httpsAgentOptions)
    )
    sasApiClient.debug = ctx.sasjsConfig.debug
  } else {
    const sasClientConfig = ctx.sasViyaApiClient!.getConfig()
    serverUrl = sasClientConfig.serverUrl
    appLoc = sasClientConfig.rootFolderName as string
  }

  const safeServer = (() => {
    try {
      const origin = new URL(
        serverUrl || (typeof location !== 'undefined' ? location.href : '')
      )
      return (
        (origin.protocol === 'https:' || origin.protocol === 'http:') &&
        !origin.username &&
        !origin.password &&
        !origin.search &&
        !origin.hash
      )
    } catch {
      return false
    }
  })()
  if (isForced && !safeServer) throw new Error('Invalid deployment server URL')

  if (isForced) {
    validateForcedServicePack(appLoc!, serviceJson)
    const deploymentClient = new RequestClient(
      serverUrl!,
      ctx.sasjsConfig.httpsAgentOptions
    )
    if (serverUrl === ctx.sasjsConfig.serverUrl)
      deploymentClient.copyCsrfFrom(ctx.requestClient!)
    deploymentClient.restrictDeploymentTransport()
    let api = new SASViyaApiClient(
      serverUrl!,
      appLoc!,
      ctx.sasjsConfig.contextName,
      deploymentClient
    )
    if (tokenProvider) api = api.withAccessTokenProvider(tokenProvider)
    ctx.sasViyaApiClient?.invalidateFolderCache()
    try {
      const { parentId, recycled } = await api.recycleDeploymentFolder(
        appLoc!,
        staticToken
      )
      try {
        const parent = appLoc!.slice(0, appLoc!.lastIndexOf('/'))
        const name = appLoc!.slice(appLoc!.lastIndexOf('/') + 1)
        const root = await api.createFolder(
          name,
          parent,
          `/folders/folders/${parentId}`,
          staticToken,
          false
        )
        if (
          !root ||
          root.name !== name ||
          root.parentFolderUri !== `/folders/folders/${parentId}` ||
          root.type !== 'folder' ||
          typeof root.id !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            root.id
          )
        )
          throw new Error('Invalid created app folder identity')
        await createViyaFoldersAndServices(
          ctx,
          appLoc!,
          serviceJson.members,
          staticToken,
          api,
          false,
          {
            onProgress,
            index: 0,
            total: countMembers(serviceJson.members),
            strict: true
          },
          `/folders/folders/${root.id}`
        )
      } catch (e) {
        const recovery = recycled
          ? `Original folder ${recycled.identity} is in recycle bin ${recycled.binId} as '${recycled.recycleName}'.`
          : 'No prior folder was recycled.'
        throw new Error(
          `Deployment may be partial at ${appLoc}. ${recovery} ${e instanceof Error ? e.message : String(e)}`
        )
      }
    } finally {
      ctx.sasViyaApiClient?.invalidateFolderCache()
    }
    return
  }

  // members of type 'folder' should be processed first
  if (serviceJson.members[0]?.members) {
    serviceJson.members[0].members.sort((member: { type: string }) =>
      member.type === 'folder' ? -1 : 1
    )
  }

  const members = serviceJson.members

  if (tokenProvider)
    sasApiClient = (
      sasApiClient || ctx.sasViyaApiClient!
    ).withAccessTokenProvider(tokenProvider)
  await createViyaFoldersAndServices(
    ctx,
    appLoc!,
    members,
    staticToken,
    sasApiClient ?? undefined,
    isForced,
    { onProgress, index: 0, total: countMembers(members), strict: false }
  )
}

export async function createViyaFoldersAndServices(
  ctx: Pick<ViyaContext, 'createFolder' | 'createFile' | 'createJobDefinition'>,
  parentFolder: string,
  membersJson: any[],
  accessToken?: string,
  sasApiClient?: SASViyaApiClient,
  isForced?: boolean,
  progress: DeployProgressState = {
    index: 0,
    total: countMembers(membersJson),
    strict: false
  },
  parentFolderUri?: string
) {
  await asyncForEach(membersJson, async (member: any) => {
    let childUri: string | undefined
    switch (member.type) {
      case 'folder': {
        reportMember(progress, 'folder', member.name, parentFolder)
        const folder = await ctx.createFolder(
          member.name,
          parentFolder,
          parentFolderUri,
          accessToken,
          sasApiClient,
          isForced
        )
        if (progress.strict) {
          if (
            !folder ||
            folder.name !== member.name ||
            folder.parentFolderUri !== parentFolderUri ||
            folder.type !== 'folder' ||
            typeof folder.id !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
              folder.id
            )
          )
            throw new Error('Invalid created folder identity')
        }
        childUri = folder?.id ? `/folders/folders/${folder.id}` : undefined
        break
      }
      case 'file':
        reportMember(progress, 'file', member.name, parentFolder)
        await ctx.createFile(
          member.name,
          member.code,
          parentFolder,
          parentFolderUri,
          accessToken,
          sasApiClient
        )
        break
      case 'service': {
        reportMember(progress, 'service', member.name, parentFolder)
        const response = await ctx.createJobDefinition(
          member.name,
          member.code,
          parentFolder,
          parentFolderUri,
          accessToken,
          sasApiClient
        )
        if (progress.strict && (!response || response.status !== 201))
          throw new Error('Job definition creation did not return success')
        break
      }
      default:
        throw new Error(`Unidentified member '${member.name}' provided.`)
    }
    if (member.type === 'folder' && member.members && member.members.length)
      await createViyaFoldersAndServices(
        ctx,
        `${parentFolder}/${member.name}`,
        member.members,
        accessToken,
        sasApiClient,
        isForced,
        progress,
        childUri
      )
  })
}

interface DeployProgressState {
  onProgress?: (progress: DeployProgress) => void
  index: number
  total: number
  strict: boolean
}

const countMembers = (members: any[] = []): number =>
  members.reduce(
    (count, member) =>
      count + 1 + (member.members ? countMembers(member.members) : 0),
    0
  )

const reportMember = (
  progress: DeployProgressState,
  type: DeployProgress['type'],
  name: string,
  parentFolder: string
) => {
  const index = ++progress.index

  progress.onProgress?.({
    type,
    name,
    parentFolder,
    index,
    total: progress.total
  })
}
