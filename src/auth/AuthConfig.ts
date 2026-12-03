import { AuthConfig as ExistingAuthConfig } from '@sasjs/utils/types'

/** Client mode is opt-in; legacy configurations retain their existing shape. */
export type AuthConfig =
  | ExistingAuthConfig
  | (Omit<ExistingAuthConfig, 'refresh_token'> & {
      refresh_token?: string
      grantType?: 'authorization_code'
    })
  | {
      grantType: 'client_credentials'
      client: string
      secret: string
      access_token?: string
      refresh_token?: string
    }
