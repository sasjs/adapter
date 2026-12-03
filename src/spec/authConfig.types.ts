import { AuthConfig } from '../index'

const legacy: AuthConfig = {
  client: 'id',
  secret: 'secret',
  access_token: 'token',
  refresh_token: 'refresh'
}
const authorizationCode: AuthConfig = {
  grantType: 'authorization_code',
  client: 'id',
  secret: 'secret',
  access_token: 'token',
  refresh_token: 'refresh'
}
const clientCredentials: AuthConfig = {
  grantType: 'client_credentials',
  client: 'id',
  secret: 'secret'
}
const invalid: AuthConfig = {
  // @ts-expect-error unknown explicit grants are not accepted
  grantType: 'password',
  client: 'id',
  secret: 'secret'
}
void [legacy, authorizationCode, clientCredentials, invalid]
