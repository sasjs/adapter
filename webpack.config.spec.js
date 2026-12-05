const configs = require('./webpack.config')

test('webpack typechecks the production build, not test-only imports', () => {
  const tsRule = configs[0].module.rules.find((rule) =>
    rule.test.test('index.ts')
  )
  expect(tsRule.use.options.configFile).toBe('tsconfig.build.json')
  const path = require('path')
  const ts = require('typescript')
  const configPath = path.resolve(__dirname, tsRule.use.options.configFile)
  const config = ts.readConfigFile(configPath, ts.sys.readFile)
  expect(config.error).toBeUndefined()
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, __dirname)
  expect(parsed.errors).toEqual([])
  const files = parsed.fileNames.map((file) =>
    path.relative(__dirname, file).replace(/\\/g, '/')
  )
  expect(files).toContain('src/index.ts')
  expect(files).not.toContain('src/SASViyaApiClient.spec.ts')
  expect(files).not.toContain('src/test/FileUploadAssertion.spec.ts')
  expect(
    files.filter(
      (file) => file.endsWith('.spec.ts') || file.startsWith('src/test/')
    )
  ).toEqual([])
})

test('the bundle plugin replaces the dynamic global helper in JavaScript only', () => {
  const webpack = require('webpack')
  const plugin = configs[0].plugins.find(
    (item) => item.constructor.name === 'NoDynamicCodeEvaluation'
  )
  expect(plugin).toBeDefined()
  let onCompilation
  let onAssets
  const compiler = {
    webpack,
    hooks: {
      thisCompilation: {
        tap: (_name, callback) => {
          onCompilation = callback
        }
      }
    }
  }
  const updateAsset = jest.fn()
  plugin.apply(compiler)
  onCompilation({
    hooks: {
      processAssets: {
        tap: (_options, callback) => {
          onAssets = callback
        }
      }
    },
    updateAsset
  })
  const helper =
    "__webpack_require__.g = (function() { return new Function('return this')(); })();"
  onAssets({
    'bundle.js': new webpack.sources.RawSource(`before;${helper}after;`),
    'unchanged.js': new webpack.sources.RawSource('const safe = globalThis;'),
    'notes.txt': new webpack.sources.RawSource(helper)
  })
  expect(updateAsset).toHaveBeenCalledTimes(1)
  expect(updateAsset.mock.calls[0][0]).toBe('bundle.js')
  expect(updateAsset.mock.calls[0][1].source().toString()).toBe(
    'before;__webpack_require__.g = globalThis;after;'
  )
})
