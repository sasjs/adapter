import { SAS9ApiClient } from '../SAS9ApiClient'
import { RequestClient } from '../request/RequestClient'
import { Sas9JobExecutor } from '../job-execution/Sas9JobExecutor'
import { WebJobExecutor } from '../job-execution/WebJobExecutor'
import type { JobExecutor } from '../job-execution/JobExecutor'
import type { SASjsConfig } from '../types'
import type { ExtraResponseAttributes } from '@sasjs/utils/types'
import type { AuthConfig } from '../auth/AuthConfig'
import type { ExecuteScriptParams } from '../SASjsBase'

export interface Sas9Context {
  sas9ApiClient: SAS9ApiClient | null
  sas9JobExecutor: JobExecutor | null
  webJobExecutor: JobExecutor | null
}

export function buildSas9Clients(
  sasjsConfig: SASjsConfig,
  jobsPath: string,
  requestClient: RequestClient,
  existingApiClient: SAS9ApiClient | null,
  createApiClient = true,
  createWebExecutor = true
) {
  let sas9ApiClient = existingApiClient
  if (createApiClient) {
    if (sas9ApiClient) {
      sas9ApiClient.setConfig(sasjsConfig.serverUrl)
    } else {
      sas9ApiClient = new SAS9ApiClient(
        sasjsConfig.serverUrl,
        jobsPath,
        sasjsConfig.httpsAgentOptions
      )
    }
  }

  const sas9JobExecutor = new Sas9JobExecutor(
    sasjsConfig.serverUrl,
    sasjsConfig.serverType!,
    jobsPath,
    requestClient,
    sasjsConfig.httpsAgentOptions
  )

  const webJobExecutor = createWebExecutor
    ? new WebJobExecutor(
        sasjsConfig.serverUrl,
        sasjsConfig.serverType!,
        jobsPath,
        requestClient
      )
    : null

  return {
    sas9ApiClient,
    sas9JobExecutor,
    webJobExecutor
  }
}

export async function executeSas9Script(
  sas9ApiClient: SAS9ApiClient | null,
  { linesOfCode, authConfigSas9 }: ExecuteScriptParams
) {
  if (!authConfigSas9) throw new Error('Auth config for sas9 is not provided')

  return await sas9ApiClient?.executeScript(
    linesOfCode,
    authConfigSas9.userName,
    authConfigSas9.password
  )
}

export async function executeSas9Request(
  ctx: Pick<Sas9Context, 'sas9JobExecutor' | 'webJobExecutor'>,
  sasJob: string,
  data: any,
  config: any,
  loginRequiredCallback?: () => any,
  authConfig?: AuthConfig,
  extraResponseAttributes: ExtraResponseAttributes[] = []
) {
  if (config.username && config.password) {
    return await ctx.sas9JobExecutor!.execute(sasJob, data, config)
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
