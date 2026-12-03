import { getTokens } from '../getTokens'
import { RequestClient } from '../../request/RequestClient'
import { ServerType } from '@sasjs/utils/types'

describe('Viya client credentials', () => {
  it('uses the latest rotated refresh token when a returned alias rotates first', async () => {
    const { generateToken } = require('./mockResponses')
    const refresh = jest
      .spyOn(require('../refreshTokensForViya'), 'refreshTokensForViya')
      .mockResolvedValueOnce({
        access_token: generateToken(1),
        refresh_token: 'r1'
      })
      .mockResolvedValueOnce({
        access_token: generateToken(1),
        refresh_token: 'r2'
      })
      .mockResolvedValueOnce({ access_token: 'valid', refresh_token: 'r3' })
    const auth = {
      access_token: generateToken(1),
      refresh_token: 'r0',
      client: 'id'
    }
    const client = { getBaseUrl: () => 'https://example.test' } as RequestClient
    try {
      const alias = await getTokens(client, auth)
      await getTokens(client, alias)
      await getTokens(client, auth)
      expect(refresh.mock.calls.map((args: any[]) => args[3])).toEqual([
        'r0',
        'r1',
        'r2'
      ])
    } finally {
      refresh.mockRestore()
    }
  })
  it('does not return a client token already expired when the response arrives', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01'))
    try {
      const post = jest.fn(async () => {
        jest.advanceTimersByTime(10000)
        return { result: { access_token: 'expired', expires_in: 10 } }
      })
      await expect(
        getTokens({ post } as unknown as RequestClient, {
          grantType: 'client_credentials',
          client: 'id',
          secret: 'secret'
        })
      ).rejects.toThrow(/expir/i)
    } finally {
      jest.useRealTimers()
    }
  })
  it('does not print the client ID when it contains the client secret', async () => {
    const post = jest.fn().mockRejectedValue(new Error('failed'))
    const failure = await getTokens({ post } as unknown as RequestClient, {
      grantType: 'client_credentials',
      client: 'prefix-private-value',
      secret: 'private-value'
    }).catch((e) => e)
    expect(failure.message).not.toContain('private-value')
  })
  it('does not expose arbitrary credentials or tokens in server error descriptions', async () => {
    const response = {
      status: 400,
      result: {
        error: 'invalid_client',
        error_description: 'private-bearer-value'
      }
    }
    const post = jest.fn().mockResolvedValue(response)
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret: 'secret'
    }
    const failure = await getTokens(
      { post } as unknown as RequestClient,
      auth
    ).catch((e) => e)
    expect(failure.message).toContain('invalid_client')
    expect(failure.message).not.toContain('private-bearer-value')
    expect(JSON.stringify(failure)).not.toContain('private-bearer-value')
  })
  it('rejects an unrecognized grant without using supplied tokens', async () => {
    const post = jest.fn()
    const auth = {
      grantType: 'not_a_grant',
      access_token: 'opaque',
      refresh_token: 'opaque'
    } as any
    await expect(
      getTokens({ post } as unknown as RequestClient, auth)
    ).rejects.toThrow(/grant/i)
    expect(post).not.toHaveBeenCalled()
  })
  it('counts request latency against the token lifetime', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'))
    try {
      const post = jest
        .fn()
        .mockImplementationOnce(async () => {
          jest.advanceTimersByTime(60000)
          return { result: { access_token: 'first', expires_in: 100 } }
        })
        .mockResolvedValueOnce({
          result: { access_token: 'second', expires_in: 100 }
        })
      const client = { post } as unknown as RequestClient
      const auth = {
        grantType: 'client_credentials' as const,
        client: 'id',
        secret: 'secret'
      }
      await getTokens(client, auth)
      jest.advanceTimersByTime(30000)
      expect((await getTokens(client, auth)).access_token).toBe('second')
    } finally {
      jest.useRealTimers()
    }
  })
  it('coalesces legacy refreshes across clients sharing one server', async () => {
    let finish!: (value: any) => void
    const refresh = jest
      .spyOn(require('../refreshTokensForViya'), 'refreshTokensForViya')
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
    const { generateToken } = require('./mockResponses')
    const auth = {
      access_token: generateToken(1),
      refresh_token: 'opaque',
      client: 'id'
    }
    const a = { getBaseUrl: () => 'https://server.example' } as RequestClient
    const b = { getBaseUrl: () => 'https://server.example' } as RequestClient
    try {
      const one = getTokens(a, auth)
      const two = getTokens(b, auth)
      expect(refresh).toHaveBeenCalledTimes(1)
      finish({ access_token: 'new', refresh_token: 'rotated' })
      const result = await Promise.all([one, two])
      expect(result.map((v) => v.refresh_token)).toEqual(['rotated', 'rotated'])
    } finally {
      refresh.mockRestore()
    }
  })
  it('reports an OAuth 400 response instead of treating it as a successful token response', async () => {
    const client = {
      post: jest.fn().mockResolvedValue({
        status: 400,
        result: {
          error: 'invalid_client',
          error_description: 'bad credentials'
        }
      })
    } as unknown as RequestClient
    const result = await getTokens(client, {
      grantType: 'client_credentials',
      client: 'id',
      secret: 'secret'
    }).catch((e) => e)
    expect(result.message).toContain('invalid_client')
    expect(result.message).toContain('400')
  })
  it('does not disclose arbitrary response fields from a converted 401', async () => {
    const { throwIfError } = require('../../request/RequestClient')
    let rejection: unknown
    try {
      throwIfError({
        status: 401,
        config: { url: '/SASLogon/oauth/token' },
        data: { error: 'invalid_client', access_token: 'server-leaked-token' }
      })
    } catch (error) {
      rejection = error
    }
    const client = {
      post: jest.fn().mockRejectedValue(rejection)
    } as unknown as RequestClient
    const result = await getTokens(client, {
      grantType: 'client_credentials',
      client: 'id',
      secret: 'secret'
    }).catch((e) => e)
    expect(result.message).not.toContain('server-leaked-token')
    expect(result.message).toContain('invalid_client')
  })
  it('preserves safe HTTP failure status and body without exposing credentials', async () => {
    const error = Object.assign(new Error('Request failed'), {
      response: {
        status: 401,
        data: {
          error: 'invalid_client',
          error_description: 'bad credentials',
          password: 'private'
        },
        config: { headers: { Authorization: 'Basic private' } }
      }
    })
    const client = {
      post: jest.fn().mockRejectedValue(error)
    } as unknown as RequestClient
    const result = await getTokens(client, {
      grantType: 'client_credentials',
      client: 'id',
      secret: 'private'
    }).catch((e) => e)
    expect(result.message).toContain('401')
    expect(result.message).toContain('invalid_client')
    expect(result.message).not.toContain('bad credentials')
    expect(result.message).not.toContain('private')
    expect(JSON.stringify(result)).not.toContain('private')
  })
  it('allows the same legacy auth config on two clients for the same server', async () => {
    const a = { getBaseUrl: () => 'https://server.example' } as RequestClient
    const b = { getBaseUrl: () => 'https://server.example' } as RequestClient
    const auth = {
      access_token: 'opaque',
      refresh_token: 'opaque',
      client: 'id'
    }
    await getTokens(a, auth)
    await expect(getTokens(b, auth)).resolves.toMatchObject({
      access_token: 'opaque'
    })
  })
  it('rejects use with a non-Viya server rather than using a refresh grant', async () => {
    const post = jest.fn()
    const client = { post } as unknown as RequestClient
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret: 'secret'
    }
    await expect(getTokens(client, auth, ServerType.Sasjs)).rejects.toThrow(
      'client_credentials is only supported for SAS Viya'
    )
    expect(post).not.toHaveBeenCalled()
  })

  it('persists a rotated refresh token when a concurrent caller provides the callback', async () => {
    const refresh = jest.spyOn(
      require('../refreshTokensForViya'),
      'refreshTokensForViya'
    )
    let finish!: (value: any) => void
    refresh.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const { generateToken } = require('./mockResponses')
    const auth = {
      access_token: generateToken(1),
      refresh_token: 'opaque-refresh',
      client: 'id',
      secret: 'secret'
    }
    const callback = jest.fn()
    const client = {} as RequestClient
    const first = getTokens(client, auth)
    const second = getTokens(client, auth, ServerType.SasViya, callback)
    finish({ access_token: 'new', refresh_token: 'rotated' })
    await Promise.all([first, second])
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(callback).toHaveBeenCalledWith({
      access_token: 'new',
      refresh_token: 'rotated'
    })
    refresh.mockRestore()
  })

  it('keeps opaque expiry tracking when the returned config is reused', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'))
    try {
      const post = jest
        .fn()
        .mockResolvedValueOnce({
          result: { access_token: 'first', expires_in: 600 }
        })
        .mockResolvedValueOnce({
          result: { access_token: 'second', expires_in: 600 }
        })
      const client = { post } as unknown as RequestClient
      const auth = {
        grantType: 'client_credentials' as const,
        client: 'id',
        secret: 'secret'
      }
      const returned = await getTokens(client, auth)
      jest.advanceTimersByTime(541000)
      expect((await getTokens(client, returned)).access_token).toBe('second')
    } finally {
      jest.useRealTimers()
    }
  })

  it('never retains Axios response config or headers on token errors', async () => {
    const error = Object.assign(new Error('rejected'), {
      response: {
        status: 500,
        config: { headers: { Authorization: 'Basic sensitive' } },
        data: { secret: 'sensitive' }
      }
    })
    const client = {
      post: jest.fn().mockRejectedValue(error)
    } as unknown as RequestClient
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret: 'secret'
    }
    const result = await getTokens(client, auth).catch((e) => e)
    expect(JSON.stringify(result)).not.toContain('sensitive')
  })

  it('redacts secrets echoed by a token endpoint failure', async () => {
    const secret = 'sensitive-secret'
    const encoded = Buffer.from(`id:${secret}`).toString('base64')
    const post = jest
      .fn()
      .mockRejectedValue(new Error(`rejected ${secret} and ${encoded}`))
    const client = { post } as unknown as RequestClient
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret
    }
    const err = (await getTokens(client, auth).catch((e: Error) => e)) as Error
    expect(err.message).not.toContain(secret)
    expect(err.message).not.toContain(encoded)
  })

  it('reports token request failures without exposing the Basic credential', async () => {
    const post = jest
      .fn()
      .mockRejectedValue(new Error('server rejected request'))
    const client = { post } as unknown as RequestClient
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret: 'sensitive-secret'
    }
    const err = (await getTokens(client, auth).catch((e: Error) => e)) as Error
    expect(err.message).toContain('OAuth token request failed')
    expect(err.message).not.toContain('sensitive-secret')
    expect(err.message).not.toContain(
      Buffer.from('id:sensitive-secret').toString('base64')
    )
    expect(auth).not.toHaveProperty('access_token')
  })

  it('does not mutate client credential configs with server-specific tokens', async () => {
    const post = jest.fn().mockResolvedValue({
      result: { access_token: 'private-token', expires_in: 3600 }
    })
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret: 'secret'
    }
    const result = await getTokens({ post } as unknown as RequestClient, auth)
    expect(result.access_token).toBe('private-token')
    expect(auth).not.toHaveProperty('access_token')
  })

  it('does not reuse an in-place rotated legacy token on another server', async () => {
    const refresh = jest
      .spyOn(require('../refreshTokensForViya'), 'refreshTokensForViya')
      .mockResolvedValue({ access_token: 'new', refresh_token: 'rotated' })
    const { generateToken } = require('./mockResponses')
    const auth = {
      access_token: generateToken(1),
      refresh_token: 'opaque-refresh',
      client: 'id',
      secret: 'secret'
    }
    const a = {} as RequestClient
    const b = {} as RequestClient
    try {
      await getTokens(a, auth)
      await expect(getTokens(b, auth)).rejects.toThrow(/server|client/i)
    } finally {
      refresh.mockRestore()
    }
  })

  it('does not label an in-flight token with credentials changed while it was being issued', async () => {
    let finish!: (value: any) => void
    const post = jest.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'first',
      secret: 'secret'
    }
    const promise = getTokens({ post } as unknown as RequestClient, auth)
    auth.client = 'second'
    finish({ result: { access_token: 'first-token', expires_in: 3600 } })
    const result = await promise
    expect(result.client).toBe('first')
  })

  it('does not coalesce client token requests across request clients or invalid server types', async () => {
    const a = {
      post: jest.fn().mockResolvedValue({
        result: { access_token: 'token-a', expires_in: 3600 }
      })
    } as unknown as RequestClient
    const b = {
      post: jest.fn().mockResolvedValue({
        result: { access_token: 'token-b', expires_in: 3600 }
      })
    } as unknown as RequestClient
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret: 'secret'
    }
    const first = getTokens(a, auth)
    const second = getTokens(b, auth)
    const invalid = getTokens(a, auth, ServerType.Sasjs)
    const [ra, rb] = await Promise.all([first, second])
    expect(ra.access_token).toBe('token-a')
    expect(rb.access_token).toBe('token-b')
    await expect(invalid).rejects.toThrow('only supported for SAS Viya')
    expect((await getTokens(a, auth)).access_token).toBe('token-a')
    expect((await getTokens(b, auth)).access_token).toBe('token-b')
  })

  it('coalesces concurrent client token requests sharing the same auth object', async () => {
    let finish!: (value: any) => void
    const post = jest.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const requestClient = { post } as unknown as RequestClient
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret: 'secret'
    }
    const first = getTokens(requestClient, auth)
    const second = getTokens(requestClient, auth)
    expect(post).toHaveBeenCalledTimes(1)
    finish({ result: { access_token: 'new', expires_in: 3600 } })
    expect(
      (await Promise.all([first, second])).map((v) => v.access_token)
    ).toEqual(['new', 'new'])
  })

  it('accepts an access token without a refresh token', async () => {
    const client = { post: jest.fn() } as unknown as RequestClient
    const auth = { access_token: 'opaque-external' }
    expect((await getTokens(client, auth)).access_token).toBe('opaque-external')
    expect(client.post).not.toHaveBeenCalled()
  })

  it('mints client credentials without a refresh token in the public API', async () => {
    const post = jest.fn().mockResolvedValue({
      result: { access_token: 'minted', expires_in: 3600 }
    })
    const requestClient = { post } as unknown as RequestClient
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret: 'secret',
      access_token: 'external-opaque'
    }
    expect((await getTokens(requestClient, auth)).access_token).toBe('minted')
  })

  it('mints another opaque token when expires_in is absent', async () => {
    const post = jest
      .fn()
      .mockResolvedValueOnce({ result: { access_token: 'first' } })
      .mockResolvedValueOnce({ result: { access_token: 'second' } })
    const client = { post } as unknown as RequestClient
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret: 'secret'
    }
    expect((await getTokens(client, auth)).access_token).toBe('first')
    expect((await getTokens(client, auth)).access_token).toBe('second')
  })

  it('renews opaque client tokens using expires_in on subsequent calls', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'))
    try {
      const post = jest
        .fn()
        .mockResolvedValueOnce({
          result: { access_token: 'first', expires_in: 600 }
        })
        .mockResolvedValueOnce({
          result: { access_token: 'second', expires_in: 600 }
        })
      const requestClient = { post } as unknown as RequestClient
      const auth = {
        grantType: 'client_credentials',
        client: 'id',
        secret: 'secret'
      } as any
      await getTokens(requestClient, auth)
      jest.advanceTimersByTime(541000)
      const renewed = await getTokens(requestClient, auth)
      expect(post).toHaveBeenCalledTimes(2)
      expect(renewed.access_token).toBe('second')
    } finally {
      jest.useRealTimers()
    }
  })

  it('does not allow redirects on client credential token requests', async () => {
    const post = jest.fn().mockResolvedValue({
      result: { access_token: 'token', expires_in: 3600 }
    })
    const auth = {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret: 'secret'
    }
    await getTokens({ post } as unknown as RequestClient, auth)
    expect(post.mock.calls[0][5]).toEqual(
      expect.objectContaining({ maxRedirects: 0 })
    )
  })

  it('obtains an access token without a refresh token and retains its grant', async () => {
    const post = jest.fn().mockResolvedValue({
      result: { access_token: 'opaque-token', expires_in: 3600 }
    })
    const requestClient = { post } as unknown as RequestClient
    const auth = {
      grantType: 'client_credentials',
      client: 'client-id',
      secret: 'client-secret'
    } as any
    const callback = jest.fn()

    const result = await getTokens(
      requestClient,
      auth,
      ServerType.SasViya,
      callback
    )

    expect(post).toHaveBeenCalledTimes(1)
    const [url, form, , contentType, headers] = post.mock.calls[0]
    expect(url).toBe('/SASLogon/oauth/token')
    expect(form.toString()).toContain('client_credentials')
    expect(form.toString()).not.toContain('refresh_token')
    expect(contentType).toContain('multipart/form-data')
    expect(headers.Authorization).toBe(
      'Basic ' + Buffer.from('client-id:client-secret').toString('base64')
    )
    expect(result.access_token).toBe('opaque-token')
    expect((result as any).grantType).toBe('client_credentials')
    expect(result.refresh_token).toBeUndefined()
    expect(auth.access_token).toBeUndefined()
    expect(callback).not.toHaveBeenCalled()
  })
})
