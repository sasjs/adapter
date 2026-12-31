import { ServerType } from '@sasjs/utils/types'
import SASjs from '../SASjs'
import SASjsBase from '../SASjsBase'
import SASjsViyaEntry, { SASjsViya, SASViyaApiClient } from '../entries/viya'
import SASjsSas9Entry, { SASjsSas9, SAS9ApiClient } from '../entries/sas9'
import SASjsServerEntry, {
  SASjsServer,
  SASjsApiClient,
  SasjsRequestClient
} from '../entries/server'
import SASjsRootEntry from '../entries/sasjs'
import { ErrorResponse, LoginMechanism } from '../types'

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
  afterEach(() => {
    jest.restoreAllMocks()
  })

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

    it('SASjsSas9 creates only SAS 9 clients and rejects every Viya/SASjs Server method', async () => {
      const sas9 = new SASjsSas9({ serverUrl: 'https://sas9.example.com' })
      expect((sas9 as any).sas9ApiClient).toBeInstanceOf(SAS9ApiClient)
      expect((sas9 as any).sasViyaApiClient).toBeUndefined()
      expect((sas9 as any).sasJSApiClient).toBeUndefined()

      await expect(sas9.getComputeContexts('tok')).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(sas9.getLauncherContexts('tok')).rejects.toThrow(
        /only supported on SASVIYA/
      )
      expect(() => sas9.getDefaultComputeContexts()).toThrow(
        /only supported on SASVIYA/
      )
      await expect(
        sas9.getExecutableContexts({
          access_token: 'a',
          refresh_token: 'r',
          client: 'c',
          secret: 's'
        })
      ).rejects.toThrow(/only supported on SASVIYA/)
      await expect(
        sas9.createComputeContext('c', 'l', 'a', [], 'tok')
      ).rejects.toThrow(/only supported on SASVIYA/)
      await expect(
        sas9.createLauncherContext('l', 'd', 'Compute', 'tok')
      ).rejects.toThrow(/only supported on SASVIYA/)
      await expect(sas9.editComputeContext('c', {} as any)).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(sas9.deleteComputeContext('c')).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(sas9.getComputeContextByName('c')).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(sas9.getComputeContextById('id')).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(sas9.createSession('c', 'tok')).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(sas9.createFolder('child', '/Public')).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(
        sas9.createFile('f.txt', Buffer.from('x'), '/Public')
      ).rejects.toThrow(/only supported on SASVIYA/)
      await expect(sas9.getFileContent('/Public', 'f.txt')).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(
        sas9.updateFileContent('/Public', 'f.txt', 'y')
      ).rejects.toThrow(/only supported on SASVIYA/)
      await expect(sas9.getFolder('/Public')).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(sas9.deleteFolder('/Public/x', 'tok')).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(sas9.listFolder('/Public')).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(
        sas9.moveFolder('/Public/a', '/Public/b', 'c', 'tok')
      ).rejects.toThrow(/only supported on SASVIYA/)
      await expect(sas9.createJobDefinition('j', 'code')).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(sas9.getAuthCode('cid')).rejects.toThrow(
        /only supported on SASVIYA/
      )
      await expect(sas9.deleteClient('cid', 'tok')).rejects.toThrow(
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
      await expect(sas9.refreshTokens('id', 'secret', 'ref')).rejects.toThrow(
        /only supported on SASVIYA, SASJS/
      )
    })

    it('SASjsBase rejects unimplemented base execution methods', async () => {
      const base = new SASjsBase({ serverUrl: 'https://sas.example.com' })
      await expect(
        base.executeScript({ linesOfCode: ['%put hi;'] })
      ).rejects.toThrow(/not supported/)
      await expect(base.request('common/app', null)).rejects.toThrow(
        /not implemented/
      )
      await expect(
        base.request('common/app', { '1bad': [{ a: 1 }] })
      ).rejects.toBeInstanceOf(ErrorResponse)
      expect(base.getApiBasePath()).toBe('/SASjsApi')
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
  })

  describe('shared base helpers and platform facade operations', () => {
    it('routes request() and invalid-input rejection on each facade', async () => {
      const viya = new SASjsViya({ serverUrl: 'https://viya.example.com' })
      await expect(
        viya.request('common/app', { '1bad': [{ a: 1 }] })
      ).rejects.toBeInstanceOf(ErrorResponse)
      const viyaSpy = jest
        .spyOn((viya as any).webJobExecutor, 'execute')
        .mockResolvedValue({ ok: 'viya' })
      await expect(viya.request('common/app', null)).resolves.toEqual({
        ok: 'viya'
      })
      expect(viyaSpy).toHaveBeenCalledTimes(1)

      const sas9 = new SASjsSas9({ serverUrl: 'https://sas9.example.com' })
      await expect(
        sas9.request('common/app', { '1bad': [{ a: 1 }] })
      ).rejects.toBeInstanceOf(ErrorResponse)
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
      await expect(
        server.request('common/app', { '1bad': [{ a: 1 }] })
      ).rejects.toBeInstanceOf(ErrorResponse)
      const serverSpy = jest
        .spyOn((server as any).sasjsJobExecutor, 'execute')
        .mockResolvedValue({ ok: 'server' })
      await expect(server.request('common/app', null)).resolves.toEqual({
        ok: 'server'
      })
      expect(serverSpy).toHaveBeenCalledTimes(1)
    })

    it('delegates all SASjsViya methods to sasViyaApiClient and executors', async () => {
      const viya = new SASjsViya({
        serverUrl: 'https://viya.example.com/',
        appLoc: '/Public/app',
        contextName: 'ctx'
      })
      expect(viya.getSasjsConfig().serverUrl).toBe('https://viya.example.com')

      viya.setDebugState(true)
      expect(viya.getSasjsConfig().debug).toBe(true)
      expect((viya as any).sasViyaApiClient.debug).toBe(true)

      const api = (viya as any).sasViyaApiClient
      const stub = (name: string, val: any = { ok: name }) =>
        jest.spyOn(api, name).mockResolvedValue(val)

      stub('executeScript')
      await viya.executeScript({ linesOfCode: ['%put hi;'], fileName: 'a.sas' })
      stub('getComputeContexts')
      await viya.getComputeContexts('tok')
      stub('getLauncherContexts')
      await viya.getLauncherContexts('tok')
      jest.spyOn(api, 'getDefaultComputeContexts').mockReturnValue(['ctx'])
      expect(viya.getDefaultComputeContexts()).toEqual(['ctx'])
      stub('getExecutableContexts')
      await viya.getExecutableContexts({ access_token: 'a' } as any)
      stub('createComputeContext')
      await viya.createComputeContext('c', 'l', 'acct', [], 'tok', ['u'])
      stub('createLauncherContext')
      await viya.createLauncherContext('l', 'desc', 'Compute', 'tok')
      stub('editComputeContext')
      await viya.editComputeContext('c', {} as any, 'tok')
      stub('deleteComputeContext')
      await viya.deleteComputeContext('c', 'tok')
      stub('getComputeContextByName')
      await viya.getComputeContextByName('c', 'tok')
      stub('getComputeContextById')
      await viya.getComputeContextById('id', 'tok')
      stub('createSession')
      await viya.createSession('c', 'tok')
      stub('createFolder')
      await viya.createFolder('f', '/Public')
      await viya.createFolder('f', '/Public', undefined, 'tok', api)
      stub('createFile')
      await viya.createFile('a.txt', Buffer.from('hi'), '/Public')
      await viya.createFile(
        'a.txt',
        Buffer.from('hi'),
        '/Public',
        undefined,
        'tok',
        api
      )
      stub('getFileContent')
      await viya.getFileContent('/Public', 'a.txt', 'tok')
      stub('updateFileContent')
      await viya.updateFileContent('/Public', 'a.txt', 'new', 'tok')
      stub('getFolder')
      await viya.getFolder('/Public', 'tok')
      stub('deleteFolder')
      await viya.deleteFolder('/Public/x', 'tok')
      stub('listFolder')
      await viya.listFolder('/Public', 'tok', 10, true)
      stub('moveFolder')
      await viya.moveFolder('/Public/a', '/Public/b', 'c', 'tok')
      stub('createJobDefinition')
      await viya.createJobDefinition('j', 'code', '/Public')
      await viya.createJobDefinition(
        'j',
        'code',
        '/Public',
        undefined,
        'tok',
        api
      )
      stub('getAuthCode')
      await viya.getAuthCode('cid')
      stub('getAccessToken', { access_token: 'a', refresh_token: 'r' })
      await viya.getAccessToken('cid', 'sec', 'code')
      stub('refreshTokens', { access_token: 'a2', refresh_token: 'r2' })
      await viya.refreshTokens('cid', 'sec', 'ref')
      stub('deleteClient')
      await viya.deleteClient('cid', 'tok')
      stub('executeComputeJob')
      await viya.startComputeJob(
        '/Public/j',
        null,
        {},
        undefined,
        false,
        undefined,
        false,
        undefined,
        true
      )
      await viya.startComputeJob(
        '/Public/j',
        null,
        {},
        undefined,
        false,
        undefined,
        false,
        undefined,
        false
      )

      const webResend = jest
        .spyOn((viya as any).webJobExecutor, 'resendWaitingRequests')
        .mockResolvedValue(undefined)
      const cmpResend = jest
        .spyOn((viya as any).computeJobExecutor, 'resendWaitingRequests')
        .mockResolvedValue(undefined)
      const jesResend = jest
        .spyOn((viya as any).jesJobExecutor, 'resendWaitingRequests')
        .mockResolvedValue(undefined)
      await (viya as any).resendWaitingRequests()
      expect(webResend).toHaveBeenCalled()
      expect(cmpResend).toHaveBeenCalled()
      expect(jesResend).toHaveBeenCalled()

      await viya.deployServicePack(
        { members: [] },
        '/Public/app',
        'https://viya.example.com',
        'tok'
      )
    })

    it('delegates SASjsSas9 and SASjsServer platform methods and shared base methods', async () => {
      const sas9 = new SASjsSas9({ serverUrl: 'https://sas9.example.com' })
      const sas9Exec = jest
        .spyOn((sas9 as any).sas9ApiClient, 'executeScript')
        .mockResolvedValue({ log: 'ok' })
      await sas9.executeScript({
        linesOfCode: ['%put hi;'],
        authConfigSas9: { userName: 'u', password: 'p' }
      })
      expect(sas9Exec).toHaveBeenCalledWith(['%put hi;'], 'u', 'p')
      await expect(
        sas9.executeScript({ linesOfCode: ['%put hi;'] })
      ).rejects.toThrow(/Auth config for sas9/)

      const sas9Resend = jest
        .spyOn((sas9 as any).webJobExecutor, 'resendWaitingRequests')
        .mockResolvedValue(undefined)
      await (sas9 as any).resendWaitingRequests()
      expect(sas9Resend).toHaveBeenCalled()

      const server = new SASjsServer({
        serverUrl: 'https://server.example.com',
        pathSASJS: '/api'
      })
      const srvApi = (server as any).sasJSApiClient
      jest.spyOn(srvApi, 'executeScript').mockResolvedValue({ log: 'srv' })
      await server.executeScript({ linesOfCode: ['%put hi;'], runTime: 'sas' })
      jest.spyOn(srvApi, 'executeJob').mockResolvedValue({ result: {} })
      await server.executeJob({ _program: '/Public/j' }, '/Public')
      jest
        .spyOn(srvApi, 'getAccessToken')
        .mockResolvedValue({ access_token: 'a', refresh_token: 'r' })
      await server.getAccessToken('cid', 'sec', 'code')
      jest
        .spyOn(srvApi, 'refreshTokens')
        .mockResolvedValue({ access_token: 'a2', refresh_token: 'r2' })
      await server.refreshTokens('cid', 'sec', 'ref')
      jest.spyOn(srvApi, 'startComputeJob').mockResolvedValue({ job: {} })
      await server.startComputeJob(
        '/Public/j',
        null,
        {},
        undefined,
        false,
        undefined,
        false,
        undefined,
        true
      )
      await server.startComputeJob(
        '/Public/j',
        null,
        {},
        undefined,
        false,
        undefined,
        false,
        undefined,
        false
      )

      const srvResend = jest
        .spyOn((server as any).sasjsJobExecutor, 'resendWaitingRequests')
        .mockResolvedValue(undefined)
      await (server as any).resendWaitingRequests()
      expect(srvResend).toHaveBeenCalled()

      // Shared base methods exercised on facade
      expect(server.getCsrfToken()).toEqual({ headerName: '', value: '' })
      expect(server.getUserName()).toBe('')
      expect(server.Tables([{ x: 1 }], 'a')).toBeDefined()
      server.enableVerboseMode()
      server.setVerboseMode('bleached')
      server.disableVerboseMode()
      expect(server.getSasRequests()).toEqual([])
      server.clearSasRequests()
      jest
        .spyOn((server as any).requestClient, 'get')
        .mockResolvedValue({ result: { line: 'log' } })
      await expect(server.fetchLogFileContent('/log')).resolves.toBe(
        '{"line":"log"}'
      )
      jest
        .spyOn((server as any).authManager, 'checkSession')
        .mockResolvedValue({ isLoggedIn: true, userName: 'alice' })
      await expect(server.checkSession()).resolves.toEqual({
        isLoggedIn: true,
        userName: 'alice'
      })
      jest
        .spyOn((server as any).authManager, 'logIn')
        .mockResolvedValue({ isLoggedIn: true, userName: 'alice' })
      await expect(server.logIn('alice', 'secret')).resolves.toEqual({
        isLoggedIn: true,
        userName: 'alice'
      })
      await expect(server.logIn()).rejects.toThrow(/username and password/)
      await server.setSASjsConfig({ loginMechanism: LoginMechanism.Redirected })
      await expect(server.logIn()).rejects.toThrow(
        /only available for use in the browser/
      )
      jest.spyOn((server as any).authManager, 'logOut').mockResolvedValue(true)
      await expect(server.logOut()).resolves.toBe(true)
      const uploadSpy = jest
        .spyOn((server as any).fileUploader, 'execute')
        .mockResolvedValue({ ok: true })
      await expect(server.uploadFile('common/up', [], null)).resolves.toEqual({
        ok: true
      })
      expect(uploadSpy).toHaveBeenCalledTimes(1)
    })
  })
})
