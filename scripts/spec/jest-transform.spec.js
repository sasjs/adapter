const { mkdtempSync, writeFileSync, rmSync, symlinkSync } = require('fs')
const { tmpdir } = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const projectRoot = path.resolve(__dirname, '../..')

// Run an isolated Jest process so its first transformer is always the JS one.
test('TypeScript aliases work when a JavaScript suite runs first', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'adapter-jest-'))
  try {
    symlinkSync(
      path.join(projectRoot, 'node_modules'),
      path.join(root, 'node_modules'),
      'junction'
    )
    const config = require('../../jest.config')
    const fixtureConfig = {
      ...config,
      rootDir: root,
      ...(config.preset
        ? { preset: require.resolve(`${config.preset}/jest-preset.js`) }
        : {}),
      transform: Object.fromEntries(
        Object.entries(config.transform).map(([pattern, value]) => [
          pattern,
          Array.isArray(value)
            ? [require.resolve(value[0]), value[1]]
            : require.resolve(value)
        ])
      ),
      testSequencer: path.join(root, 'sequencer.cjs')
    }
    writeFileSync(
      path.join(root, 'jest.config.json'),
      JSON.stringify(fixtureConfig)
    )
    writeFileSync(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true } })
    )
    writeFileSync(
      path.join(root, 'tsconfig.jest.json'),
      JSON.stringify({
        extends: './tsconfig.json',
        compilerOptions: {
          baseUrl: '.',
          paths: { '@fixture/alias': ['./alias.d.ts'] }
        }
      })
    )
    writeFileSync(path.join(root, 'alias.d.ts'), 'export type Value = string\n')
    writeFileSync(
      path.join(root, 'a.spec.js'),
      "test('js', () => expect(true).toBe(true))\n"
    )
    writeFileSync(
      path.join(root, 'b.spec.ts'),
      "import type { Value } from '@fixture/alias'\ntest('ts', () => { const x: Value = 'ok'; expect(x).toBe('ok') })\n"
    )
    writeFileSync(
      path.join(root, 'sequencer.cjs'),
      `const Sequencer = require(${JSON.stringify(require.resolve('@jest/test-sequencer'))}).default\nmodule.exports = class extends Sequencer { sort(tests) { return tests.sort((a, b) => a.path.localeCompare(b.path)) } }\n`
    )
    const runJest = () =>
      spawnSync(
        process.execPath,
        [
          require.resolve('jest/bin/jest'),
          '--config',
          path.join(root, 'jest.config.json'),
          '--runInBand',
          '--no-cache'
        ],
        { encoding: 'utf8', timeout: 30000, cwd: root }
      )
    const result = runJest()
    expect({
      status: result.status,
      output: result.stdout + result.stderr
    }).toEqual(expect.objectContaining({ status: 0 }))
    expect(result.stderr).toMatch(/Test Suites: 2 passed/)

    // Prove the child actually type-checks; disabling transforms must not pass.
    writeFileSync(
      path.join(root, 'b.spec.ts'),
      "import type { Value } from '@fixture/missing'\ntest('ts', () => { const x: Value = 'ok'; expect(x).toBe('ok') })\n"
    )
    const invalid = runJest()
    expect(invalid.status).toBe(1)
    expect(invalid.stderr).toContain('TS2307')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 40000)
