import { readFileSync } from 'fs'
import { join } from 'path'
import { transpileModule, ModuleKind } from 'typescript'

// Transpile the app source without installing the app's separate dependencies.
const source = readFileSync(
  join(__dirname, '../../sasjs-tests/src/testSuites/FileUpload.ts'),
  'utf8'
)
const { outputText } = transpileModule(source, {
  compilerOptions: { module: ModuleKind.CommonJS }
})
const appModule = {
  exports: {} as {
    fileUploadTests: (adapter: object) => {
      tests: { assertion: (response: object) => boolean }[]
    }
  }
}
new Function('exports', 'module', outputText)(appModule.exports, appModule)
const assertion = appModule.exports.fileUploadTests({}).tests[0].assertion
const response = (filename: string, count = '1') => ({
  macvars: [
    { NAME: '_WEBIN_FILE_COUNT', VALUE: count },
    { NAME: '_WEBIN_FILENAME', VALUE: filename }
  ]
})

describe('file upload app assertion', () => {
  it('accepts the macro-quoted filename returned by SASjs Server', () => {
    expect(assertion(response('\u0001macvars_testfile\u0002'))).toBe(true)
  })

  it('accepts the plain filename', () => {
    expect(assertion(response('macvars_testfile'))).toBe(true)
  })

  it.each([
    '\u0001macvars_testfile',
    'macvars_testfile\u0002',
    '\u0001wrong_file\u0002',
    'macvars_\u0001testfile',
    '\u0001macvars_testfile\u0002extra',
    'macvars_testfile\u0000'
  ])('rejects a mismatched filename %j', (filename) => {
    expect(assertion(response(filename))).toBe(false)
  })

  it('rejects a wrong or missing file count', () => {
    expect(assertion(response('macvars_testfile', '2'))).toBe(false)
    expect(
      assertion({
        macvars: [{ NAME: '_WEBIN_FILENAME', VALUE: 'macvars_testfile' }]
      })
    ).toBe(false)
  })

  it('rejects a missing filename', () => {
    expect(
      assertion({ macvars: [{ NAME: '_WEBIN_FILE_COUNT', VALUE: '1' }] })
    ).toBe(false)
  })
})
