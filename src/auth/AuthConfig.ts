import { AuthConfig as UserAuthConfig } from '@sasjs/utils/types'

/** Viya client credentials are opt-in; existing user-token configurations remain supported. */
export type AuthConfig =
  | UserAuthConfig
  | (UserAuthConfig & { grantType: 'authorization_code' })
  | {
      grantType: 'client_credentials'
      client: string
      secret: string
      access_token?: string
      refresh_token?: string
    }
