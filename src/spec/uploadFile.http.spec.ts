jest.unmock('axios')

import {
  createServer,
  IncomingHttpHeaders,
  IncomingMessage,
  Server,
  ServerResponse
} from 'http'
import { AddressInfo } from 'net'
import { RequestClient } from '../request/RequestClient'
import { SASViyaApiClient } from '../SASViyaApiClient'
import { LoginRequiredError, NotFoundError } from '../types/errors'

interface Reply {
  status: number
  body?: string
  headers?: Record<string, string>
}

interface RecordedRequest {
  method?: string
  url?: string
  headers: IncomingHttpHeaders
  body: string
}

const listen = async (server: Server): Promise<string> =>
  new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    )
  )

const close = async (server: Server) =>
  new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  )

const startServer = async (
  handle: (req: IncomingMessage, res: ServerResponse, body: string) => void
) => {
  const requests: RecordedRequest[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body
      })
      handle(req, res, body)
    })
  })
  const base = await listen(server)
  return { server, base, requests }
}

describe('RequestClient.uploadFile', () => {
  let server: Server | undefined

  afterEach(async () => {
    if (server) await close(server)
    server = undefined
  })

  const setup = async (reply: Reply) => {
    const started = await startServer((_req, res) => {
      res.statusCode = reply.status
      res.setHeader('Content-Type', 'application/json')
      for (const [name, value] of Object.entries(reply.headers ?? {}))
        res.setHeader(name, value)
      res.end(reply.body ?? '')
    })
    server = started.server
    return started
  }

  it('returns the created file when Viya answers 201 with an id', async () => {
    const { base } = await setup({
      status: 201,
      body: JSON.stringify({ id: 'abc' })
    })

    const result = await new RequestClient(base).uploadFile(
      '/files/files#rawUpload',
      'col1\n1\n'
    )

    expect(result.result).toEqual({ id: 'abc' })
  })

  it('rejects a 401 with LoginRequiredError', async () => {
    const { base } = await setup({ status: 401, body: '' })

    await expect(
      new RequestClient(base).uploadFile('/files/files#rawUpload', 'col1\n1\n')
    ).rejects.toBeInstanceOf(LoginRequiredError)
  })

  it('rejects a 400 carrying a JSON body', async () => {
    const { base } = await setup({
      status: 400,
      body: JSON.stringify({ message: 'Bad Request' })
    })

    await expect(
      new RequestClient(base).uploadFile('/files/files#rawUpload', 'col1\n1\n')
    ).rejects.toThrow('File upload failed with status 400.')
  })

  it('rejects a 200 carrying an HTML login page with LoginRequiredError', async () => {
    const { base } = await setup({
      status: 200,
      headers: { 'Content-Type': 'text/html' },
      body: '<html><body><form method="post" action="/SASLogon/login.do"><input name="username"></form></body></html>'
    })

    await expect(
      new RequestClient(base).uploadFile('/files/files#rawUpload', 'col1\n1\n')
    ).rejects.toBeInstanceOf(LoginRequiredError)
  })

  it('rejects a 200 HTML login page whose form posts to /login', async () => {
    const { base } = await setup({
      status: 200,
      headers: { 'Content-Type': 'text/html' },
      body: '<html><body><form method="post" action="/login"><input name="username"></form></body></html>'
    })

    await expect(
      new RequestClient(base).uploadFile('/files/files#rawUpload', 'col1\n1\n')
    ).rejects.toBeInstanceOf(LoginRequiredError)
  })

  it('rejects a 404 with NotFoundError', async () => {
    const { base } = await setup({ status: 404, body: '{}' })

    await expect(
      new RequestClient(base).uploadFile('/files/files#rawUpload', 'col1\n1\n')
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  it('rejects a 500', async () => {
    const { base } = await setup({ status: 500, body: '' })

    await expect(
      new RequestClient(base).uploadFile('/files/files#rawUpload', 'col1\n1\n')
    ).rejects.toThrow('Request failed with status code 500')
  })

  it('retries a 449 challenge with the returned CSRF token', async () => {
    let attempts = 0
    const started = await startServer((_req, res) => {
      attempts++
      if (attempts === 1) {
        res.statusCode = 449
        res.setHeader('x-csrf-header', 'x-csrf-token')
        res.setHeader('x-csrf-token', 'fresh-token')
        return res.end('')
      }
      res.statusCode = 201
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ id: 'abc' }))
    })
    server = started.server

    const result = await new RequestClient(started.base).uploadFile(
      '/files/files#rawUpload',
      'col1\n1\n'
    )

    expect(result.result).toEqual({ id: 'abc' })
    expect(started.requests).toHaveLength(2)
    expect(started.requests[1].headers['x-csrf-token']).toBe('fresh-token')
  })

  it('does not retry a 449 challenge that offers no new token', async () => {
    const started = await startServer((_req, res) => {
      res.statusCode = 449
      res.setHeader('x-csrf-header', 'x-csrf-token')
      res.setHeader('x-csrf-token', 'stale-token')
      res.end('')
    })
    server = started.server

    await expect(
      new RequestClient(started.base).uploadFile(
        '/files/files#rawUpload',
        'col1\n1\n'
      )
    ).rejects.toThrow('Request failed with status code 449')
    expect(started.requests).toHaveLength(2)
  })
})

describe('SASViyaApiClient.executeJob table uploads', () => {
  let server: Server | undefined

  afterEach(async () => {
    if (server) await close(server)
    server = undefined
  })

  const startViya = async (uploadReply: Reply) => {
    let uploads = 0
    const jobRequests: string[] = []
    const started = await startServer((req, res, body) => {
      const url = req.url ?? ''
      res.setHeader('Content-Type', 'application/json')
      if (req.method === 'POST' && url.startsWith('/files/files')) {
        uploads++
        res.statusCode = uploadReply.status
        for (const [name, value] of Object.entries(uploadReply.headers ?? {}))
          res.setHeader(name, value)
        return res.end(uploadReply.body ?? '')
      }
      if (url.startsWith('/folders/folders/@item'))
        return res.end(JSON.stringify({ id: 'f', memberCount: 1 }))
      if (url.startsWith('/folders/folders/f/members'))
        return res.end(
          JSON.stringify({
            items: [
              {
                name: 'job',
                links: [{ rel: 'getResource', href: '/definition' }]
              }
            ]
          })
        )
      if (url === '/definition') return res.end('{}')
      if (url.startsWith('/jobExecution/jobs?_action')) {
        jobRequests.push(body)
        return res.end(
          JSON.stringify({
            id: 'j',
            state: 'completed',
            links: [{ rel: 'state', href: '/state' }]
          })
        )
      }
      if (url.startsWith('/state')) {
        res.setHeader('Content-Type', 'text/plain')
        return res.end('completed')
      }
      if (url === '/jobExecution/jobs/j')
        return res.end(JSON.stringify({ results: {}, links: [] }))
      res.statusCode = 404
      res.end('{}')
    })
    server = started.server
    const api = new SASViyaApiClient(
      started.base,
      '/Public',
      'ctx',
      new RequestClient(started.base)
    )
    return { api, jobRequests, uploads: () => uploads }
  }

  it('sends the uploaded file id to the job', async () => {
    const { api, jobRequests } = await startViya({
      status: 201,
      body: JSON.stringify({ id: 'abc' })
    })

    await api.executeJob('job', 'ctx', false, {
      table1: [{ col1: 'value' }]
    })

    expect(jobRequests).toHaveLength(1)
    const args = JSON.parse(jobRequests[0]).arguments
    expect(args._webin_file_count).toBe('1')
    expect(args._webin_fileuri1).toBe('/files/files/abc')
  })

  it('rejects and sends no job request when the upload answers 401', async () => {
    const { api, jobRequests } = await startViya({ status: 401, body: '' })

    const error = await api
      .executeJob('job', 'ctx', false, { table1: [{ col1: 'value' }] })
      .catch((e) => e)

    expect(error).toBeInstanceOf(LoginRequiredError)
    expect(error.message).toContain('Error while uploading file.')
    expect(jobRequests).toEqual([])
  })

  it('rejects and sends no job request when the upload answers 400', async () => {
    const { api, jobRequests } = await startViya({
      status: 400,
      body: JSON.stringify({ message: 'Bad Request' })
    })

    const error = await api
      .executeJob('job', 'ctx', false, { table1: [{ col1: 'value' }] })
      .catch((e) => e)

    expect(error.message).toContain('Error while uploading file.')
    expect(error.message).toContain('File upload failed with status 400.')
    expect(jobRequests).toEqual([])
  })

  it('rejects and sends no job request when the upload returns no id', async () => {
    const { api, jobRequests } = await startViya({
      status: 201,
      body: JSON.stringify({})
    })

    const error = await api
      .executeJob('job', 'ctx', false, { table1: [{ col1: 'value' }] })
      .catch((e) => e)

    expect(error.message).toContain(
      "File upload did not return an id for table 'table1'."
    )
    expect(jobRequests).toEqual([])
  })
})
