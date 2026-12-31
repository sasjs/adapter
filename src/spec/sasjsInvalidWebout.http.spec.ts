import { createServer, Server } from 'http'
import { AddressInfo } from 'net'
import { ServerType } from '@sasjs/utils/types'
import SASjs from '../SASjs'
import { SASJS_LOGS_SEPARATOR } from '../request/SasjsRequestClient'

describe('SASjs Server request history', () => {
  let server: Server
  let base: string
  let webout: string
  const log = 'NOTE: diagnostic log\nERROR: bad webout\n'

  beforeEach(async () => {
    server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end(`${webout}${SASJS_LOGS_SEPARATOR}${log}${SASJS_LOGS_SEPARATOR}`)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    )
  })

  it('records a successful request only once and returns its parsed result', async () => {
    webout = '{"WORK":"/tmp/work","ok":true}'
    const adapter = new SASjs({
      serverUrl: base,
      serverType: ServerType.Sasjs,
      appLoc: '/Public/app',
      debug: true
    })

    await expect(adapter.request('services/test', null)).resolves.toEqual({
      WORK: '/tmp/work',
      ok: true
    })
    expect(adapter.getSasRequests()).toEqual([
      expect.objectContaining({
        serviceLink: 'services/test',
        logFile: log,
        SASWORK: '/tmp/work'
      })
    ])
  })

  it('preserves history order and limit across successful and invalid requests', async () => {
    const adapter = new SASjs({
      serverUrl: base,
      serverType: ServerType.Sasjs,
      appLoc: '/Public/app',
      debug: true,
      requestHistoryLimit: 2
    })

    webout = '{"ok":true}'
    await adapter.request('services/first', null)
    webout = '{"broken":'
    await expect(adapter.request('services/broken', null)).rejects.toBeDefined()
    webout = '{"ok":true}'
    await adapter.request('services/last', null)

    expect(adapter.getSasRequests()).toEqual([
      expect.objectContaining({ serviceLink: 'services/last', logFile: log }),
      expect.objectContaining({ serviceLink: 'services/broken', logFile: log })
    ])
  })

  it('orders newer requests first even when timestamps fall in the same millisecond', async () => {
    const fixed = new Date('2026-12-31T00:00:00.000Z')
    const nowSpy = jest
      .spyOn(globalThis, 'Date')
      .mockImplementation(() => fixed as any)
    try {
      const adapter = new SASjs({
        serverUrl: base,
        serverType: ServerType.Sasjs,
        appLoc: '/Public/app',
        debug: true,
        requestHistoryLimit: 2
      })
      webout = '{"ok":true}'
      await adapter.request('services/first', null)
      webout = '{"broken":'
      await expect(
        adapter.request('services/broken', null)
      ).rejects.toBeDefined()
      webout = '{"ok":true}'
      await adapter.request('services/last', null)

      expect(adapter.getSasRequests()).toEqual([
        expect.objectContaining({ serviceLink: 'services/last', logFile: log }),
        expect.objectContaining({
          serviceLink: 'services/broken',
          logFile: log
        })
      ])
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('records the log from an empty webout once while rejecting the job', async () => {
    webout = ''
    const adapter = new SASjs({
      serverUrl: base,
      serverType: ServerType.Sasjs,
      appLoc: '/Public/app',
      debug: true
    })

    await expect(adapter.request('services/empty', null)).rejects.toEqual(
      expect.objectContaining({
        error: expect.objectContaining({
          message: expect.stringContaining('No webout was returned by job')
        })
      })
    )
    expect(adapter.getSasRequests()).toEqual([
      expect.objectContaining({ serviceLink: 'services/empty', logFile: log })
    ])
  })

  it('records a log returned with invalid webout even when debug is disabled', async () => {
    webout = '{"broken":'
    const adapter = new SASjs({
      serverUrl: base,
      serverType: ServerType.Sasjs,
      appLoc: '/Public/app',
      debug: false
    })

    await expect(adapter.request('services/test', null)).rejects.toBeDefined()
    expect(adapter.getSasRequests()).toEqual([
      expect.objectContaining({ serviceLink: 'services/test', logFile: log })
    ])
  })

  it('keeps the log in request history when the webout is invalid JSON', async () => {
    webout = '{"broken":'
    const adapter = new SASjs({
      serverUrl: base,
      serverType: ServerType.Sasjs,
      appLoc: '/Public/app',
      debug: true
    })

    await expect(adapter.request('services/test', null)).rejects.toEqual(
      expect.objectContaining({
        error: expect.objectContaining({
          details: expect.objectContaining({ name: 'InvalidJsonError' })
        })
      })
    )
    expect(adapter.getSasRequests()).toEqual([
      expect.objectContaining({ serviceLink: 'services/test', logFile: log })
    ])
  })
})
