import { ServerType } from '@sasjs/utils/types'
import SASjs from '../SASjs'
import SASjsViyaEntry, { SASjsViya, SASViyaApiClient } from '../entries/viya'
import SASjsSas9Entry, { SASjsSas9, SAS9ApiClient } from '../entries/sas9'
import SASjsServerEntry, {
  SASjsServer,
  SASjsApiClient,
  SasjsRequestClient
} from '../entries/server'
import SASjsRootEntry from '../entries/sasjs'

const collectPublicMembers = (instance: any): string[] => {
  const names = new Set<string>()
  for (const key of Object.keys(instance)) {
    if (typeof instance[key] === 'function') names.add(key)
  }
  let proto = Object.getPrototypeOf(instance)
  while (proto && proto !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key === 'constructor') continue
      if (typeof proto[key] === 'function') names.add(key)
    }
    proto = Object.getPrototypeOf(proto)
  }
  return Array.from(names).sort()
}

describe('Per-platform SASjs facades', () => {
  describe('entry exports', () => {
    it('keeps named API client exports alongside default facade exports', () => {
      expect(SASjsViyaEntry).toBe(SASjsViya)
      expect(typeof SASViyaApiClient).toBe('function')

      expect(SASjsSas9Entry).toBe(SASjsSas9)
      expect(typeof SAS9ApiClient).toBe('function')

      expect(SASjsServerEntry).toBe(SASjsServer)
      expect(typeof SASjsApiClient).toBe('function')
      expect(typeof SasjsRequestClient).toBe('function')

      expect(SASjsRootEntry).toBe(SASjs)
    })
  })

  describe('public method parity with root SASjs', () => {
    const rootInstance = new SASjs({ serverUrl: 'https://sas.example.com' })
    const rootMembers = collectPublicMembers(rootInstance)

    it.each([
      [
        'SASjsViya',
        () => new SASjsViya({ serverUrl: 'https://sas.example.com' })
      ],
      [
        'SASjsSas9',
        () => new SASjsSas9({ serverUrl: 'https://sas.example.com' })
      ],
      [
        'SASjsServer',
        () => new SASjsServer({ serverUrl: 'https://sas.example.com' })
      ]
    ])(
      '%s exposes the exact same public methods as root SASjs',
      (_name, build) => {
        const facade = build()
        const facadeMembers = collectPublicMembers(facade)
        const missingFromFacade = rootMembers.filter(
          (m) => !facadeMembers.includes(m)
        )
        expect(missingFromFacade).toEqual([])
        expect(facadeMembers).toEqual(rootMembers)
      }
    )
  })

  describe('serverType defaulting and mismatch rejection', () => {
    it.each([
      [
        'SASjsViya',
        SASjsViya,
        ServerType.SasViya,
        [ServerType.Sas9, ServerType.Sasjs]
      ],
      [
        'SASjsSas9',
        SASjsSas9,
        ServerType.Sas9,
        [ServerType.SasViya, ServerType.Sasjs]
      ],
      [
        'SASjsServer',
        SASjsServer,
        ServerType.Sasjs,
        [ServerType.SasViya, ServerType.Sas9]
      ]
    ])(
      '%s defaults serverType to %s and rejects mismatches without half-initialising',
      async (_label, FacadeClass, expectedType, mismatchedTypes) => {
        const defaultInstance = new FacadeClass({
          serverUrl: 'https://sas.example.com'
        })
        expect(defaultInstance.getSasjsConfig().serverType).toBe(expectedType)

        const undefInstance = new FacadeClass({
          serverUrl: 'https://sas.example.com',
          serverType: undefined
        })
        expect(undefInstance.getSasjsConfig().serverType).toBe(expectedType)

        for (const wrong of mismatchedTypes) {
          expect(
            () =>
              new FacadeClass({
                serverUrl: 'https://sas.example.com',
                serverType: wrong
              })
          ).toThrow(new RegExp(`${expectedType}.*${wrong}`))

          await expect(
            defaultInstance.setSASjsConfig({ serverType: wrong })
          ).rejects.toThrow(new RegExp(`${expectedType}.*${wrong}`))

          expect(defaultInstance.getSasjsConfig().serverType).toBe(expectedType)

          await expect(
            defaultInstance.request('common/test', null, { serverType: wrong })
          ).rejects.toThrow(new RegExp(`${expectedType}.*${wrong}`))
        }

        expect(
          () =>
            new FacadeClass({
              serverUrl: 'https://sas.example.com',
              serverType: null
            })
        ).toThrow(new RegExp(`${expectedType}.*null`))
      }
    )
  })

  describe('platform isolation and unsupported method errors', () => {
    it('SASjsViya creates only Viya clients and rejects SASjs Server methods', async () => {
      const viya = new SASjsViya({ serverUrl: 'https://viya.example.com' })
      expect((viya as any).sasViyaApiClient).toBeInstanceOf(SASViyaApiClient)
      expect((viya as any).sas9ApiClient).toBeUndefined()
      expect((viya as any).sasJSApiClient).toBeUndefined()

      await expect(
        viya.executeJob({ _program: '/Public/a' }, '/Public')
      ).rejects.toThrow(/only supported on SASJS/)
    })

    it('SASjsSas9 creates only SAS 9 clients and rejects Viya/SASjs Server methods', async () => {
      const sas9 = new SASjsSas9({ serverUrl: 'https://sas9.example.com' })
      expect((sas9 as any).sas9ApiClient).toBeInstanceOf(SAS9ApiClient)
      expect((sas9 as any).sasViyaApiClient).toBeUndefined()
      expect((sas9 as any).sasJSApiClient).toBeUndefined()

      await expect(sas9.getComputeContexts('tok')).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(sas9.createFolder('child', '/Public')).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(sas9.deployServicePack({ members: [] })).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(sas9.startComputeJob('/Public/a', null)).rejects.toThrow(
        /only supported on SASVIYA, SASJS/
      )
      await expect(sas9.getAccessToken('id', 'secret', 'code')).rejects.toThrow(
        /only supported on SASVIYA, SASJS/
      )
    })

    it('SASjsServer creates SasjsRequestClient + SASjsApiClient and normalises pathSASJS', async () => {
      const server = new SASjsServer({
        serverUrl: 'https://server.example.com',
        pathSASJS: '/api'
      })
      expect((server as any).requestClient).toBeInstanceOf(SasjsRequestClient)
      expect((server as any).sasJSApiClient).toBeInstanceOf(SASjsApiClient)
      expect((server as any).sasViyaApiClient).toBeUndefined()
      expect((server as any).sas9ApiClient).toBeUndefined()
      expect(server.getApiBasePath()).toBe('/api')

      await expect(server.getComputeContexts('tok')).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(server.deployServicePack({ members: [] })).rejects.toThrow(
        /only supported on SASVIYA/
      )
    })

    it('routes request() to the matching executor on each facade', async () => {
      const viya = new SASjsViya({ serverUrl: 'https://viya.example.com' })
      const viyaSpy = jest
        .spyOn((viya as any).webJobExecutor, 'execute')
        .mockResolvedValue({ ok: 'viya' })
      await expect(viya.request('common/app', null)).resolves.toEqual({
        ok: 'viya'
      })
      expect(viyaSpy).toHaveBeenCalledTimes(1)

      const sas9 = new SASjsSas9({ serverUrl: 'https://sas9.example.com' })
      const sas9WebSpy = jest
        .spyOn((sas9 as any).webJobExecutor, 'execute')
        .mockResolvedValue({ ok: 'sas9-web' })
      await expect(sas9.request('common/app', null)).resolves.toEqual({
        ok: 'sas9-web'
      })
      expect(sas9WebSpy).toHaveBeenCalledTimes(1)

      const sas9CredSpy = jest
        .spyOn((sas9 as any).sas9JobExecutor, 'execute')
        .mockResolvedValue({ ok: 'sas9-cred' })
      await expect(
        sas9.request('common/app', null, { username: 'u', password: 'p' })
      ).resolves.toEqual({ ok: 'sas9-cred' })
      expect(sas9CredSpy).toHaveBeenCalledTimes(1)

      const server = new SASjsServer({
        serverUrl: 'https://server.example.com'
      })
      const serverSpy = jest
        .spyOn((server as any).sasjsJobExecutor, 'execute')
        .mockResolvedValue({ ok: 'server' })
      await expect(server.request('common/app', null)).resolves.toEqual({
        ok: 'server'
      })
      expect(serverSpy).toHaveBeenCalledTimes(1)
    })
  })
})
