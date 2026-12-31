import { ServerType } from '@sasjs/utils/types'
import SASjs from '../SASjs'
import { SASjsSas9 } from '../entries/SASjsSas9'
import { SASjsViya } from '../entries/SASjsViya'
import { SASjsServer } from '../entries/SASjsServer'
import { RequestClient } from '../request/RequestClient'

const platforms = [
  ['SAS9', SASjsSas9, ServerType.Sas9, '/SASStoredProcess/do'],
  ['SASVIYA', SASjsViya, ServerType.SasViya, '/SASJobExecution'],
  ['SASJS', SASjsServer, ServerType.Sasjs, '/SASjsApi/stp/execute']
] as const

const files = [
  { file: new File(['payload'], 'file.txt'), fileName: 'file.txt' }
]

describe('facade uploads', () => {
  afterEach(() => jest.restoreAllMocks())

  it.each(platforms)(
    '%s rejects every mismatched upload before sending',
    async (_name, Facade, expected) => {
      const adapter = new Facade({
        serverUrl: 'https://example.test',
        contextName: 'ctx'
      })
      const post = jest
        .spyOn(RequestClient.prototype, 'post')
        .mockResolvedValue({ result: { ok: true } } as never)
      for (const wrong of [
        ServerType.Sas9,
        ServerType.SasViya,
        ServerType.Sasjs
      ].filter((type) => type !== expected)) {
        await expect(
          adapter.uploadFile('upload', files, null, { serverType: wrong })
        ).rejects.toThrow(new RegExp(`${expected}.*${wrong}`))
      }
      expect(post).not.toHaveBeenCalled()
    }
  )

  it.each(platforms)(
    '%s sends matching and default uploads with the expected route and context',
    async (_name, Facade, expected, path) => {
      const adapter = new Facade({
        serverUrl: 'https://example.test',
        contextName: 'ctx',
        appLoc: '/Public/app'
      })
      const post = jest
        .spyOn(RequestClient.prototype, 'post')
        .mockResolvedValue({ result: { ok: true } } as never)
      jest
        .spyOn(RequestClient.prototype, 'appendRequest')
        .mockImplementation(() => {})
      await expect(adapter.uploadFile('upload', files, null)).resolves.toEqual({
        ok: true
      })
      await expect(
        adapter.uploadFile('upload', files, null, { serverType: expected })
      ).resolves.toEqual({ ok: true })
      expect(post).toHaveBeenCalledTimes(2)
      for (const call of post.mock.calls) {
        expect(call[0]).toBe(`${path}/?_program=/Public/app/upload`)
        const form = call[1] as FormData
        expect(form.get('_contextname')).toBe(
          expected === ServerType.SasViya ? 'ctx' : null
        )
        expect(form.get('file')).toBeInstanceOf(Blob)
      }
    }
  )

  it('retains the root facade per-call serverType override behavior', async () => {
    const adapter = new SASjs({
      serverUrl: 'https://example.test',
      serverType: ServerType.Sas9,
      contextName: 'ctx'
    })
    const post = jest
      .spyOn(RequestClient.prototype, 'post')
      .mockResolvedValue({ result: { ok: true } } as never)
    jest
      .spyOn(RequestClient.prototype, 'appendRequest')
      .mockImplementation(() => {})
    await expect(
      adapter.uploadFile('upload', files, null, {
        serverType: ServerType.SasViya
      })
    ).resolves.toEqual({ ok: true })
    expect(post).toHaveBeenCalledTimes(1)
    expect(post.mock.calls[0][0]).toContain('/SASStoredProcess/do/')
    expect((post.mock.calls[0][1] as FormData).get('_contextname')).toBe('ctx')
  })
})
