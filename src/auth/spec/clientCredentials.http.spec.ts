jest.unmock('axios')

import { createServer, Server } from 'http'
import { AddressInfo } from 'net'
import { RequestClient } from '../../request/RequestClient'
import { getTokens } from '../getTokens'

describe('Viya client credentials', () => {
  let server: Server
  let client: RequestClient
  const requests: { authorization?: string; body: string }[] = []
  let rejectToken = false
  let onTokenResponse: () => void = () => {}

  beforeEach(async () => {
    onTokenResponse = () => {}
    requests.length = 0
    rejectToken = false
    server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        requests.push({ authorization: req.headers.authorization, body })
        res.setHeader('Content-Type', 'application/json')
        if (rejectToken) {
          res.statusCode = 401
          return res.end(JSON.stringify({ error: 'invalid_client' }))
        }
        onTokenResponse()
        res.end(
          JSON.stringify({
            access_token: `token${requests.length}`,
            expires_in: 1
          })
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    client = new RequestClient(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    )
  })
  afterEach(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    )
  })

  it('acquires and renews application tokens without a refresh token', async () => {
    const auth = {
      grantType: 'client_credentials',
      client: 'app',
      secret: 'secret'
    } as any
    const now = jest.spyOn(Date, 'now').mockReturnValue(100000)
    try {
      expect((await getTokens(client, auth)).access_token).toBe('token1')
      expect((await getTokens(client, auth)).access_token).toBe('token1')
      now.mockReturnValue(101001)
      expect((await getTokens(client, auth)).access_token).toBe('token2')
      expect(requests).toHaveLength(2)
      expect(requests[0].authorization).toBe(
        `Basic ${Buffer.from('app:secret').toString('base64')}`
      )
      expect(new URLSearchParams(requests[0].body).get('grant_type')).toBe(
        'client_credentials'
      )
    } finally {
      now.mockRestore()
    }
  })

  it('does not return a token that expires before its response arrives', async () => {
    let clock = 100000
    const now = jest.spyOn(Date, 'now').mockImplementation(() => clock)
    onTokenResponse = () => {
      clock += 1000
    }
    const auth = {
      grantType: 'client_credentials',
      client: 'app',
      secret: 'secret'
    } as const
    try {
      await expect(getTokens(client, auth)).rejects.toThrow('expired')
      onTokenResponse = () => {}
      expect((await getTokens(client, auth)).access_token).toBe('token2')
    } finally {
      now.mockRestore()
    }
  })

  it('rejects refused authentication rather than returning a token', async () => {
    rejectToken = true
    const auth = {
      grantType: 'client_credentials',
      client: 'app',
      secret: 'secret'
    } as const
    await expect(getTokens(client, auth)).rejects.toThrow()
    expect(requests).toHaveLength(1)
  })

  it('reports a refused token request without its credentials', async () => {
    rejectToken = true
    const auth = {
      grantType: 'client_credentials',
      client: 'app',
      secret: 'top-secret-value'
    } as const
    const error = await getTokens(client, auth).catch((e) => e)
    const report = String(error?.message ?? error)
    expect(report).toContain(
      'Error while fetching access token from /SASLogon/oauth/token'
    )
    expect(report).toContain('"Authorization": "Basic <redacted>"')
    expect(report).toContain('ClientSecret: <redacted>')
    expect(report).not.toContain('top-secret-value')
    expect(report).not.toContain(
      Buffer.from('app:top-secret-value').toString('base64')
    )
  })

  it('builds the Basic header where Buffer does not exist', async () => {
    const post = jest
      .fn()
      .mockResolvedValue({ result: { access_token: 'token', expires_in: 60 } })
    const browserLike = {
      getBaseUrl: () => 'http://viya.example',
      post
    } as unknown as RequestClient
    const nodeBuffer = global.Buffer
    ;(global as any).Buffer = undefined
    try {
      await getTokens(browserLike, {
        grantType: 'client_credentials',
        client: 'app',
        secret: 'secret'
      })
    } finally {
      global.Buffer = nodeBuffer
    }
    expect(post.mock.calls[0][4].Authorization).toBe(
      `Basic ${btoa('app:secret')}`
    )
  })

  it('reacquires a token when the same auth configuration changes client identity', async () => {
    const mutable = {
      grantType: 'client_credentials' as const,
      client: 'app',
      secret: 'secret'
    }
    await getTokens(client, mutable)
    mutable.client = 'other'
    await getTokens(client, mutable)
    expect(requests).toHaveLength(2)
    expect(requests[1].authorization).toBe(
      `Basic ${Buffer.from('other:secret').toString('base64')}`
    )
  })
})
