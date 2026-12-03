import { AuthConfig } from '../../auth/AuthConfig'
import { timestampToYYYYMMDDHHMMSS } from '@sasjs/utils/time'
import { MacroVar, ServerType } from '@sasjs/utils/types'
import { prefixMessage } from '@sasjs/utils/error'
import {
  PollOptions,
  Job,
  ComputeJobExecutionError,
  NotFoundError
} from '../..'
import { getTokens, OnTokensRefreshed } from '../../auth/getTokens'
import { RequestClient } from '../../request/RequestClient'
import { SessionManager } from '../../SessionManager'
import { isRelativePath, fetchLogByChunks } from '../../utils'
import { formatDataForRequest } from '../../utils/formatDataForRequest'
import { pollJobState, JobState } from './pollJobState'
import { uploadTables } from './uploadTables'
import { getLogger } from '../../utils/host'
import { pathSegment } from '../../utils/pathSegment'
import { serverLinkChild } from '../../utils/serverLink'
import { isNode } from '../../utils/isNode'

interface JobRequestBody {
  [key: string]: number | string | string[]
}

/**
 * Executes SAS program on the current SAS Viya server using Compute API.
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
export async function executeOnComputeApi(
  requestClient: RequestClient,
  sessionManager: SessionManager,
  rootFolderName: string,
  jobPath: string,
  linesOfCode: string[],
  contextName: string,
  authConfig?: AuthConfig,
  data: any = null,
  debug: boolean = false,
  expectWebout = false,
  waitForResult = true,
  pollOptions?: PollOptions,
  printPid = false,
  variables?: MacroVar,
  onTokensRefreshed?: OnTokensRefreshed
): Promise<any> {
  const clientGrant =
    isNode() && (authConfig as any)?.grantType === 'client_credentials'
  const originalAuth = authConfig
  const owner = clientGrant
    ? {
        client: (authConfig as any).client,
        secret: (authConfig as any).secret,
        grantType: 'client_credentials'
      }
    : undefined
  const assertTransport = clientGrant
    ? requestClient.captureTransport?.()
    : undefined
  const assertOwner = () => {
    assertTransport?.()
    if (
      owner &&
      (originalAuth as any) &&
      ((originalAuth as any).client !== owner.client ||
        (originalAuth as any).secret !== owner.secret ||
        (originalAuth as any).grantType !== owner.grantType)
    )
      throw new Error('Compute operation credentials changed')
  }
  // A private operation config is shared with polling and token caching. Every
  // credential read also checks the original owner and transport generation.
  if (owner && authConfig) {
    const snapshot = { ...authConfig }
    authConfig = new Proxy(snapshot, {
      get(target, key, receiver) {
        assertOwner()
        return Reflect.get(target, key, receiver)
      },
      ownKeys(target) {
        assertOwner()
        return Reflect.ownKeys(target)
      },
      getOwnPropertyDescriptor(target, key) {
        assertOwner()
        return Reflect.getOwnPropertyDescriptor(target, key)
      }
    }) as AuthConfig
  }
  let access_token = (authConfig || {}).access_token
  const logTokenProvider = authConfig
    ? async () => {
        access_token = (
          await getTokens(
            requestClient,
            authConfig,
            ServerType.SasViya,
            onTokensRefreshed
          )
        ).access_token
        return access_token
      }
    : undefined

  if (authConfig) {
    ;({ access_token } = await getTokens(
      requestClient,
      authConfig,
      ServerType.SasViya,
      onTokensRefreshed
    ))
  }

  const logger = getLogger()

  let executionSessionId: string | undefined
  let cleanupAttempted = false
  try {
    const session = await (
      clientGrant && sessionManager.getClientGrantSession
        ? sessionManager.getClientGrantSession(
            access_token,
            authConfig!,
            requestClient
          )
        : logTokenProvider
          ? sessionManager.getSession(access_token, logTokenProvider)
          : sessionManager.getSession(access_token)
    ).catch((err) => {
      throw prefixMessage(err, 'Error while getting session. ')
    })

    executionSessionId = session!.id
    assertOwner()
    // Session startup may outlive the token used to start it.
    if (authConfig) {
      ;({ access_token } = await getTokens(
        requestClient,
        authConfig,
        ServerType.SasViya,
        onTokensRefreshed
      ))
    }

    if (printPid) {
      const { result: jobIdVariable } = await sessionManager
        .getVariable(executionSessionId, 'SYSJOBID', access_token)
        .catch((err) => {
          throw prefixMessage(err, 'Error while getting session variable. ')
        })

      if (jobIdVariable && jobIdVariable.value) {
        const relativeJobPath = rootFolderName
          ? jobPath.split(rootFolderName).join('').replace(/^\//, '')
          : jobPath

        const logger = getLogger()

        logger.info(
          `Triggering '${relativeJobPath}' with PID ${
            jobIdVariable.value
          } at ${timestampToYYYYMMDDHHMMSS()}`
        )
      }
    }

    let fileName

    if (isRelativePath(jobPath)) {
      fileName = `exec-${
        jobPath.includes('/') ? jobPath.split('/')[1] : jobPath
      }`
    } else {
      const jobPathParts = jobPath.split('/')

      fileName = jobPathParts.pop()
    }

    let jobVariables: any = {
      SYS_JES_JOB_URI: '',
      _program: isRelativePath(jobPath)
        ? rootFolderName + '/' + jobPath
        : jobPath
    }

    if (variables) jobVariables = { ...jobVariables, ...variables }
    if (debug) jobVariables = { ...jobVariables, _DEBUG: 131 }

    let files: any[] = []

    if (data) {
      if (JSON.stringify(data).includes(';')) {
        files = await uploadTables(
          requestClient,
          data,
          access_token,
          logTokenProvider
        ).catch((err) => {
          throw prefixMessage(err, 'Error while uploading tables. ')
        })

        jobVariables['_webin_file_count'] = files.length

        files.forEach((fileInfo, index) => {
          jobVariables[`_webin_fileuri${index + 1}`] =
            `/files/files/${pathSegment(fileInfo.file.id)}`
          jobVariables[`_webin_name${index + 1}`] = fileInfo.tableName
        })
      } else {
        jobVariables = { ...jobVariables, ...formatDataForRequest(data) }
      }
    }

    // Execute job in session
    const jobRequestBody: JobRequestBody = {
      name: fileName || 'Default Job Name',
      description: 'Powered by SASjs',
      code: linesOfCode,
      variables: jobVariables,
      version: 2
    }

    if (authConfig) {
      ;({ access_token } = await getTokens(
        requestClient,
        authConfig,
        ServerType.SasViya,
        onTokensRefreshed
      ))
    }
    const { result: postedJob, etag } = await requestClient
      .post<Job>(
        `/compute/sessions/${pathSegment(executionSessionId!)}/jobs`,
        jobRequestBody,
        access_token
      )
      .catch((err) => {
        throw prefixMessage(err, 'Error while posting job. ')
      })

    if (!waitForResult) return session

    if (debug) {
      logger.info('Job has been submitted.')
      logger.info('Monitoring job progress.')
    }

    const jobStatus = await pollJobState(
      requestClient,
      postedJob,
      debug,
      authConfig,
      pollOptions,
      {
        session,
        sessionManager,
        cleanupOnFailure: false
      },
      onTokensRefreshed
    ).catch(async (err) => {
      const error = err?.response?.data
      const result = /err=[0-9]*,/.exec(error)
      const errorCode = '5113'

      if (result?.[0]?.slice(4, -1) === errorCode) {
        const logCount = 1000000
        const sessionLogUrl = serverLinkChild(
          requestClient,
          postedJob.links.find((l: any) => l.rel === 'up')!.href,
          'log'
        )

        err.log = await fetchLogByChunks(
          requestClient,
          access_token!,
          sessionLogUrl,
          logCount,
          logTokenProvider
        )
      }

      throw prefixMessage(err, 'Error while polling job status. ')
    })

    if (authConfig) {
      ;({ access_token } = await getTokens(
        requestClient,
        authConfig,
        ServerType.SasViya,
        onTokensRefreshed
      ))
    }

    const { result: currentJob } = await requestClient
      .get<Job>(
        `/compute/sessions/${pathSegment(executionSessionId!)}/jobs/${pathSegment(postedJob.id)}`,
        access_token
      )
      .catch((err) => {
        throw prefixMessage(err, 'Error while getting job. ')
      })

    let jobResult
    let log = ''
    const logLink = currentJob.links.find((l) => l.rel === 'log')

    if (debug && logLink) {
      const logUrl = serverLinkChild(requestClient, logLink.href, 'content')
      const logCount = currentJob.logStatistics?.lineCount ?? 1000000

      log = await fetchLogByChunks(
        requestClient,
        access_token!,
        logUrl,
        logCount,
        logTokenProvider
      )
    }

    if (jobStatus === JobState.Failed || jobStatus === JobState.Error) {
      throw new ComputeJobExecutionError(currentJob, log)
    }
    if (jobStatus !== JobState.Completed)
      throw new Error('Job did not complete successfully.')

    if (!expectWebout) {
      if (isNode()) {
        // This additional Node cleanup is best-effort; do not fail completed work.
        if (logTokenProvider)
          access_token = await logTokenProvider().catch(() => access_token)
        assertOwner()
        cleanupAttempted = true
        await sessionManager
          .clearSession(executionSessionId, access_token)
          .catch(() => {})
      }
      return { job: currentJob, log }
    }

    const resultLink = `/compute/sessions/${pathSegment(executionSessionId!)}/filerefs/_webout/content`

    if (logTokenProvider) access_token = await logTokenProvider()
    jobResult = await requestClient
      .get<any>(resultLink, access_token, 'text/plain')
      .catch(async (e: any) => {
        if (e instanceof NotFoundError) {
          if (logLink) {
            const logUrl = serverLinkChild(
              requestClient,
              logLink.href,
              'content'
            )
            const logCount = currentJob.logStatistics?.lineCount ?? 1000000

            log = await fetchLogByChunks(
              requestClient,
              access_token!,
              logUrl,
              logCount,
              logTokenProvider
            )

            return Promise.reject({
              status: 500,
              log
            })
          }
        }

        return {
          result: JSON.stringify(e)
        }
      })

    if (logTokenProvider) access_token = await logTokenProvider()
    cleanupAttempted = true
    await sessionManager
      .clearSession(executionSessionId, access_token)
      .catch((err) => {
        throw prefixMessage(err, 'Error while clearing session. ')
      })

    return { result: jobResult?.result, log }
  } catch (e: any) {
    // Preserve the original failure. Renewal may itself be unavailable, so try
    // the most recently obtained bearer when cleaning up the acquired session.
    if (executionSessionId && !cleanupAttempted) {
      let cleanupToken = access_token
      if (logTokenProvider)
        cleanupToken = await logTokenProvider().catch(() => access_token)
      try {
        assertOwner()
        await sessionManager.clearSession(executionSessionId, cleanupToken)
      } catch {
        // Cleanup is best-effort and must not mask the execution error.
      }
    }
    interface HttpError {
      status: number
    }

    const error = e as HttpError

    if (error.status === 404) {
      return executeOnComputeApi(
        requestClient,
        sessionManager,
        rootFolderName,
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
    } else {
      throw prefixMessage(e as Error, 'Error while executing script. ')
    }
  }
}
