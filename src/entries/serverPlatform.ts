import { SASjsApiClient } from '../SASjsApiClient'
import { SasjsRequestClient } from '../request/SasjsRequestClient'
import { SasjsJobExecutor } from '../job-execution/SasjsJobExecutor'
import type { JobExecutor } from '../job-execution/JobExecutor'
import type { RequestClient } from '../request/RequestClient'
import type { SASjsConfig, PollOptions } from '../types'
import type { MacroVar, ExtraResponseAttributes } from '@sasjs/utils/types'
import type { AuthConfig } from '../auth/AuthConfig'
import type { OnTokensRefreshed } from '../auth/getTokens'
import type { ExecuteScriptParams } from '../SASjsBase'

export function createSasjsRequestClient(config: SASjsConfig): RequestClient {
  return new SasjsRequestClient(
    config.serverUrl,
    config.httpsAgentOptions,
    config.requestHistoryLimit,
    config.verbose
  )
}

export function buildSasjsClients(
  sasjsConfig: SASjsConfig,
  jobsPath: string,
  requestClient: RequestClient,
  apiBasePath: string,
  existingApiClient: SASjsApiClient | null,
  existingBasePath: string | null,
  createApiClient = true
) {
  let sasJSApiClient = existingApiClient
  let sasJSApiBasePath = existingBasePath

  if (createApiClient) {
    if (!sasJSApiClient || sasJSApiBasePath !== apiBasePath) {
      sasJSApiClient = new SASjsApiClient(requestClient, apiBasePath)
      sasJSApiBasePath = apiBasePath
    }
  }

  const sasjsJobExecutor = new SasjsJobExecutor(
    sasjsConfig.serverUrl,
    jobsPath,
    requestClient
  )

  return {
    sasJSApiClient,
    sasJSApiBasePath,
    sasjsJobExecutor
  }
}

export async function executeSasjsScript(
  sasJSApiClient: SASjsApiClient | null,
  { linesOfCode, runTime, authConfig }: ExecuteScriptParams
) {
  return await sasJSApiClient?.executeScript(
    linesOfCode.join('\n'),
    runTime,
    authConfig
  )
}

export async function executeSasjsRequest(
  sasjsJobExecutor: JobExecutor | null,
  sasJob: string,
  data: any,
  config: any,
  loginRequiredCallback?: () => any,
  authConfig?: AuthConfig,
  extraResponseAttributes: ExtraResponseAttributes[] = []
) {
  return await sasjsJobExecutor!.execute(
    sasJob,
    data,
    config,
    loginRequiredCallback,
    authConfig,
    extraResponseAttributes
  )
}

export function startSasjsComputeJob(
  sasJSApiClient: SASjsApiClient | null,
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
  return sasJSApiClient?.startComputeJob(
    sasJob,
    data,
    config,
    authConfig,
    !!waitForResult,
    pollOptions,
    printPid,
    variables,
    onTokensRefreshed
  )
}
