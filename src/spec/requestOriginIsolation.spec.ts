/** @jest-environment jsdom */
import SASjs from '../SASjs'
import { ServerType } from '@sasjs/utils/types'
import { RequestClient } from '../request/RequestClient'

describe('authenticated request origin isolation', () => {
  it.each([
    {
      grantType: 'client_credentials' as const,
      client: 'id',
      secret: 'secret'
    },
    { access_token: 'bearer' },
    {
      access_token: 'bearer',
      refresh_token: 'refresh',
      client: 'id',
      secret: 'secret'
    },
    undefined
  ])(
    'rejects a cross-origin override before token minting or discovery',
    async (auth) => {
      const sasjs = new SASjs({
        serverType: ServerType.SasViya,
        serverUrl: 'https://old.example',
        debug: false
      })
      const post = jest
        .spyOn(RequestClient.prototype, 'post')
        .mockResolvedValue({
          result: { access_token: 'minted', expires_in: 3600 }
        } as any)
      const get = jest.spyOn(RequestClient.prototype, 'get').mockResolvedValue({
        result: { id: 'folder-id', memberCount: 0, items: [] }
      } as any)
      try {
        await expect(
          sasjs.request(
            'job',
            null,
            { serverUrl: 'https://evil.example' },
            undefined,
            auth
          )
        ).rejects.toThrow(/origin/i)
        expect(post).not.toHaveBeenCalled()
        expect(get).not.toHaveBeenCalled()
      } finally {
        post.mockRestore()
        get.mockRestore()
      }
    }
  )

  it('rejects a relative override that composes a protocol-relative job URL', async () => {
    const sasjs = new SASjs({
      serverType: ServerType.SasViya,
      serverUrl: location.origin,
      debug: false
    })
    const post = jest
      .spyOn(RequestClient.prototype, 'post')
      .mockResolvedValue({ result: { ok: true } } as any)
    const get = jest
      .spyOn(RequestClient.prototype, 'get')
      .mockResolvedValue({ result: { items: [] } } as any)
    try {
      await expect(
        sasjs.request('job', null, { serverUrl: '/' }, undefined, {
          access_token: 'bearer'
        })
      ).rejects.toThrow(/origin/i)
      expect(post).not.toHaveBeenCalled()
      expect(get).not.toHaveBeenCalled()
    } finally {
      post.mockRestore()
      get.mockRestore()
    }
  })

  it.each(['https://old.example:443', 'https://old.example/path'])(
    'allows same-origin override %s',
    async (serverUrl) => {
      const sasjs = new SASjs({
        serverType: ServerType.SasViya,
        serverUrl: 'https://old.example',
        debug: false
      })
      const post = jest
        .spyOn(RequestClient.prototype, 'post')
        .mockResolvedValue({ result: { ok: true } } as any)
      const get = jest.spyOn(RequestClient.prototype, 'get').mockResolvedValue({
        result: { id: 'folder-id', memberCount: 0, items: [] }
      } as any)
      try {
        await expect(
          sasjs.request('job', null, { serverUrl }, undefined, {
            access_token: 'bearer'
          })
        ).resolves.toEqual({ ok: true })
        expect(
          post.mock.calls.some(
            ([url, , token]) => url.startsWith(serverUrl) && token === 'bearer'
          )
        ).toBe(true)
      } finally {
        post.mockRestore()
        get.mockRestore()
      }
    }
  )
})
