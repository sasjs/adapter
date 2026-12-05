import { fileUploadTests } from '../../sasjs-tests/src/testSuites/FileUpload'

const uploadFile = jest.fn().mockResolvedValue({})
const uploadCase = fileUploadTests({ uploadFile } as any).tests[0]
const assertion = uploadCase.assertion
let filename: string

beforeAll(async () => {
  await uploadCase.test(undefined)
  filename = uploadFile.mock.calls[0][1][0].fileName
})
const response = (filename: string, count = '1') => ({
  macvars: [
    { NAME: '_WEBIN_FILE_COUNT', VALUE: count },
    { NAME: '_WEBIN_FILENAME', VALUE: filename }
  ]
})

describe('file upload app assertion', () => {
  it('accepts the macro-quoted filename returned by SASjs Server', () => {
    expect(assertion(response(`\u0001${filename}\u0002`))).toBe(true)
  })

  it('accepts the plain filename', () => {
    expect(assertion(response(filename))).toBe(true)
  })

  it.each([
    (name: string) => `\u0001${name}`,
    (name: string) => `${name}\u0002`,
    () => '\u0001wrong_file\u0002',
    (name: string) => `\u0001${name}\u0002extra`,
    (name: string) => `${name}\u0000`,
    (name: string) => `${name.slice(0, 3)}\u0001${name.slice(3)}`
  ])('rejects a mismatched filename', (makeFilename) => {
    expect(assertion(response(makeFilename(filename)))).toBe(false)
  })

  it('rejects a wrong or missing file count', () => {
    expect(assertion(response(filename, '2'))).toBe(false)
    expect(
      assertion({
        macvars: [{ NAME: '_WEBIN_FILENAME', VALUE: filename }]
      })
    ).toBe(false)
  })

  it('rejects a missing filename', () => {
    expect(
      assertion({ macvars: [{ NAME: '_WEBIN_FILE_COUNT', VALUE: '1' }] })
    ).toBe(false)
  })
})
