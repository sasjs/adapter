import axios from 'axios'
import NodeFormData from 'form-data'
import * as fs from 'fs'
import * as https from 'https'
import * as os from 'os'
import * as path from 'path'
import * as util from 'util'
import * as IsNodeModule from '../../utils/isNode'
import {
  attachCookieJar,
  createCookieJar,
  createFormData,
  createHttpsAgent,
  createNodeFormData,
  createReadStream,
  createWriteStream,
  getFormDataContentType,
  inspect,
  isFolder,
  isNodeFormData,
  joinPath
} from '..'

describe('platform', () => {
  it('creates Node form data and recognises it', () => {
    const formData = createFormData()

    expect(formData).toBeInstanceOf(NodeFormData)
    expect(isNodeFormData(formData)).toBe(true)
    expect(isNodeFormData(new FormData())).toBe(false)

    const nodeFormData = createNodeFormData()
    nodeFormData.append('table', 'a,b\n1,2', {
      filename: 'table.csv',
      contentType: 'application/csv'
    })
    expect(nodeFormData).toBeInstanceOf(NodeFormData)
  })

  it('falls back to the native FormData and refuses Node form data outside Node', () => {
    const isNodeSpy = jest.spyOn(IsNodeModule, 'isNode').mockReturnValue(false)

    try {
      expect(createFormData()).toBeInstanceOf(FormData)
      expect(() => createNodeFormData()).toThrow(
        'The Node form-data implementation is only available in Node.js.'
      )
    } finally {
      isNodeSpy.mockRestore()
    }
  })

  it('returns the Node form-data content type with a boundary when global FormData is absent', () => {
    const formData = createNodeFormData()
    formData.append('table', 'a,b\n1,2', {
      filename: 'table.csv',
      contentType: 'application/csv'
    })

    const originalFormData = globalThis.FormData
    ;(globalThis as any).FormData = undefined

    try {
      expect(getFormDataContentType(formData)).toContain('multipart/form-data')
    } finally {
      ;(globalThis as any).FormData = originalFormData
    }

    expect(getFormDataContentType(formData)).toBe('multipart/form-data')
  })

  it('attaches and creates a cookie jar', () => {
    expect(attachCookieJar(axios.create())).toBe(true)

    const jar = createCookieJar()

    expect(() => jar.removeAllCookiesSync()).not.toThrow()
    expect(typeof jar.removeAllCookies).toBe('function')
  })

  it('creates an HTTPS agent', () => {
    expect(createHttpsAgent({ keepAlive: true })).toBeInstanceOf(https.Agent)
  })

  it('inspects and joins values', () => {
    expect(inspect({ a: 1 }, false)).toBe(
      util.inspect({ a: 1 }, { colors: false })
    )
    expect(joinPath('one', 'two', 'three')).toBe(
      path.join('one', 'two', 'three')
    )
  })

  it('delegates file helpers to @sasjs/utils/file', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-platform-'))
    const file = path.join(folder, 'log.txt')

    try {
      fs.writeFileSync(file, 'line\n')

      await expect(isFolder(folder)).resolves.toBe(true)

      const readStream = await createReadStream(file)
      expect(typeof readStream.pipe).toBe('function')
      readStream.destroy()

      const writeStream = await createWriteStream(path.join(folder, 'out.txt'))
      await new Promise<void>((resolve, reject) => {
        writeStream.on('error', reject)
        writeStream.end('line\n', () => resolve())
      })
    } finally {
      fs.rmSync(folder, { recursive: true, force: true })
    }
  })
})
