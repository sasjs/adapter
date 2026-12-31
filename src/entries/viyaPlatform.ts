import { SASViyaApiClient } from '../SASViyaApiClient'
import { RequestClient } from '../request/RequestClient'
import { WebJobExecutor } from '../job-execution/WebJobExecutor'
import { ComputeJobExecutor } from '../job-execution/ComputeJobExecutor'
import { JesJobExecutor } from '../job-execution/JesJobExecutor'
import type { JobExecutor } from '../job-execution/JobExecutor'
import type { SASjsConfig, PollOptions } from '../types'
import { MacroVar, ExtraResponseAttributes } from '@sasjs/utils/types'
import type { AuthConfig } from '../auth/AuthConfig'
import type { OnTokensRefreshed } from '../auth/getTokens'
import type { ExecuteScriptParams } from '../SASjsBase'

export {
  deployViyaServicePack,
  createViyaFoldersAndServices
} from './viyaDeploy'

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
