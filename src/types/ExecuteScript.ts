import type { AuthConfigSas9 } from '@sasjs/utils/types'
import type { AuthConfig } from '../auth/AuthConfig'
import type { OnTokensRefreshed } from '../auth/getTokens'

export interface ExecutionQuery {
  _program: string
  _debug?: number
}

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
