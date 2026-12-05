const configs = require('./webpack.config')

test('webpack typechecks the production build, not test-only imports', () => {
  const tsRule = configs[0].module.rules.find((rule) => rule.test.test('index.ts'))
  expect(tsRule.use.options.configFile).toBe('tsconfig.build.json')
})
