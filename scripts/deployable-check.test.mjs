// Tests for scripts/deployable-check.mjs. The check must pass the packs the
// build produces and must fail the packs it exists to catch. Each case builds a
// real pack tree in a temporary folder and runs the check as a child process.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const CHECK = resolve('scripts/deployable-check.mjs')
const APPLOC = '/Public/app/adapter-tests/pr-1008'
const SERVICES = ['invalidJSON', 'makeErr', 'sendArr', 'sendMacVars', 'sendObj']
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64')

// A service body that satisfies every assertion for the given macro. makeErr
// has no webout calls, so it is only the macro definition and its wrapper.
const serviceCode = (macro, name) => {
  const actions = {
    invalidJSON: ['OPEN', 'CLOSE'],
    makeErr: [],
    sendArr: ['FETCH', 'OPEN', 'ARR', 'CLOSE'],
    sendMacVars: ['OPEN', 'OBJ', 'CLOSE'],
    sendObj: ['FETCH', 'OPEN', 'OBJ', 'CLOSE']
  }[name]
  // Same shape as the built services: '* Service start;' and '* Service end;'
  // markers, and '%webout(ACTION)' calls with no comma after the action.
  const calls = actions.map((action) => `%webout(${action})`).join('\n')
  return [
    `%macro ${macro}(action);`,
    `%mend ${macro};`,
    `%macro webout(action,ds=);`,
    `  %${macro}(&action,ds=&ds`,
    `  )`,
    `%mend;`,
    '* Service start;',
    calls,
    '* Service end;'
  ].join('\n')
}

const runtime = (serverType) => JSON.stringify({ sasJsConfig: { serverType, appLoc: APPLOC } })

// The fetch line and the script tag the check reads from the entry HTML and JS.
const entryHtml = (scriptSrc) =>
  `<html><head><script src="${scriptSrc}"></script></head></html>`
const webJs = (fetchPath) => `fetch("${fetchPath}")`

// 4.x layout: flat, base64 bodies, services/<webFolder> at the root.
const flatPack = (target, macro) => {
  const service = (name) => ({ name, type: 'service', code: b64(serviceCode(macro, name)) })
  const isViya = target === 'viya'
  const web = 'webv'
  const scriptName = 'index-test.js'
  const members = [
    { name: 'services', members: [{ name: 'common', members: SERVICES.map(service) }, {
      name: web,
      members: [
        { name: 'config.json', type: 'file', code: b64(runtime(isViya ? 'SASVIYA' : 'SASJS')) },
        { name: 'index.html', type: 'file', code: b64(entryHtml(`./${scriptName}`)) },
        { name: scriptName, type: 'file', code: b64(isViya ? webJs(`/SASJobExecution?_FILE=${APPLOC}/services/webv/config.json`) : webJs('config.json')) }
      ]
    }] }
  ]
  if (isViya) members[0].members.push({ name: 'adapter-tests-pr-1008.html', type: 'file', code: b64(entryHtml(`/SASJobExecution?_FILE=${APPLOC}/services/webv/${scriptName}`)) })
  return { appLoc: APPLOC, fileTree: { members } }
}

// 10.x layout: web/ at the root (App Stream, relative config.json) + backend/
// (services/common, webv/ and <streamServiceName>.html rewritten to /StoredProgram?_FILE=...).
const backendPack = (target, macro) => {  // 10.x SASjs Server shape: backend/ nesting
  // Plain bodies carry no encoding field in the 10.x pack; only base64 members do.
  const body = (text) => ({ code: text })
  const service = (name) => ({ name, type: 'service', ...body(serviceCode(macro, name)) })
  const runtimeCode = runtime(target === 'viya' ? 'SASVIYA' : 'SASJS')
  const members = [
    {
      name: 'web',
      members: [
        { name: 'config.json', type: 'file', code: b64(runtimeCode), encoding: 'base64' },
        { name: 'index.html', type: 'file', code: b64(entryHtml('./index-test.js')), encoding: 'base64' },
        { name: 'index-test.js', type: 'file', code: b64(webJs('config.json')), encoding: 'base64' }
      ]
    },
    {
      name: 'backend',
      members: [
        { name: 'services', members: [{ name: 'common', members: SERVICES.map(service) }] },
        {
          name: 'webv',
          members: [
            { name: 'config.json', type: 'file', code: Buffer.from(runtimeCode).toString('base64'), encoding: 'base64' },
            { name: 'index.html', type: 'file', code: b64(entryHtml(`/StoredProgram?_FILE=${APPLOC}/webv/index-test.js`)), encoding: 'base64' },
            { name: 'index-test.js', type: 'file', code: b64(webJs(`/StoredProgram?_FILE=${APPLOC}/webv/config.json`)), encoding: 'base64' }
          ]
        },
        { name: 'adapter-tests-pr-1008.html', type: 'file', code: b64(entryHtml(`/StoredProgram?_FILE=${APPLOC}/webv/index-test.js`)), encoding: 'base64' }
      ]
    }
  ]
  return { appLoc: APPLOC, fileTree: { members } }
}


// 10.x Viya shape: flat, webv/ at the root, base64 bodies with an encoding field,
// and the stream page <streamServiceName>.html at the root beside services/ and webv/.
const viyaTenPack = (macro) => {
  const service = (name) => ({ name, type: 'service', code: b64(serviceCode(macro, name)), encoding: 'base64' })
  const members = [
    { name: 'services', members: [{ name: 'common', members: SERVICES.map(service) }] },
    {
      name: 'webv',
      members: [
        { name: 'config.json', type: 'file', code: b64(runtime('SASVIYA')), encoding: 'base64' },
        { name: 'index.html', type: 'file', code: b64(entryHtml('./index-test.js')), encoding: 'base64' },
        { name: 'index-test.js', type: 'file', code: b64(webJs(`/SASJobExecution?_FILE=${APPLOC}/webv/config.json`)), encoding: 'base64' }
      ]
    },
    { name: 'adapter-tests-pr-1008.html', type: 'file', code: b64(entryHtml(`/SASJobExecution?_FILE=${APPLOC}/webv/index-test.js`)), encoding: 'base64' }
  ]
  return { appLoc: APPLOC, fileTree: { members } }
}

// Stage a package dir the way build-deployables.sh does: config, then both packs.
const stage = (dir, { packs, targets = ['4gl', 'viya'] }) => {
  mkdirSync(join(dir, 'sasjs'), { recursive: true })
  mkdirSync(join(dir, 'sasjsbuild'), { recursive: true })
  const config = {
    targets: targets.map((name) => ({
      name,
      serverType: name === 'viya' ? 'SASVIYA' : 'SASJS',
      appLoc: APPLOC,
      streamConfig: { streamWebFolder: 'webv', streamServiceName: 'adapter-tests-pr-1008' }
    }))
  }
  writeFileSync(join(dir, 'sasjs', 'sasjsconfig.json'), JSON.stringify(config))
  for (const [name, pack] of Object.entries(packs)) {
    writeFileSync(join(dir, 'sasjsbuild', `${name}.json`), JSON.stringify(pack))
  }
}

const runCheck = (dir) => spawnSync(process.execPath, [CHECK, dir], { encoding: 'utf8' })

const tmp = () => mkdtempSync(join(tmpdir(), 'deployable-check-'))

test('passes a 4.x flat pack for both targets', () => {
  const dir = tmp()
  try {
    stage(dir, { packs: { '4gl': flatPack('4gl', 'ms_webout'), viya: flatPack('viya', 'mv_webout') } })
    const r = runCheck(dir)
    assert.equal(r.status, 0, r.stderr || r.stdout)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('passes a 10.x backend pack for both targets', () => {
  const dir = tmp()
  try {
    stage(dir, { packs: { '4gl': backendPack('4gl', 'ms_webout'), viya: viyaTenPack('mv_webout') } })
    const r = runCheck(dir)
    assert.equal(r.status, 0, r.stderr || r.stdout)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('fails a SASjs pack whose runtime config says SASVIYA', () => {
  const dir = tmp()
  try {
    const bad = backendPack('4gl', 'ms_webout')
    // runtime stamped for the wrong server type: the defect the stamp step prevents
    const backend = bad.fileTree.members.find((m) => m.name === 'backend')
    const webv = backend.members.find((m) => m.name === 'webv')
    webv.members[0].code = Buffer.from(runtime('SASVIYA')).toString('base64')
    stage(dir, { packs: { '4gl': bad, viya: viyaTenPack('mv_webout') } })
    const r = runCheck(dir)
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /4gl serverType/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('fails a Viya pack that carries the SASjs macro (the reused-services defect)', () => {
  const dir = tmp()
  try {
    stage(dir, { packs: { '4gl': backendPack('4gl', 'ms_webout'), viya: viyaTenPack('ms_webout') } })
    const r = runCheck(dir)
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /viya\/invalidJSON: missing mv_webout definition/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('fails a pack with no services folder in either layout, and says so', () => {
  const dir = tmp()
  try {
    stage(dir, { packs: { '4gl': { appLoc: APPLOC, fileTree: { members: [{ name: 'other', members: [] }] } }, viya: viyaTenPack('mv_webout') } })
    const r = runCheck(dir)
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /no services folder in any known pack layout/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('decodes plain SAS text with spaces as written, not as base64', () => {
  // Stage a pack whose service bodies and web text carry NO encoding field and
  // use plain text with spaces (plus base64-alphabet tokens that are not base64).
  // decodeBody must pass them through untouched rather than base64-decoding them.
  const dir = tmp()
  try {
    const plainPack = backendPack('4gl', 'ms_webout')
    const backend = plainPack.fileTree.members.find((m) => m.name === 'backend')
    const common = backend.members.find((m) => m.name === 'services').members.find((m) => m.name === 'common')
    for (const svc of common.members) {
      assert.equal(svc.encoding, undefined)
      assert.match(svc.code, /\s/)
      // Add an unpadded base64-alphabet identifier line separated by spaces so
      // any naive base64 check on parts or stripped text would corrupt the code.
      svc.code = `* plain SAS comment with spaces abcdefghijkl;\n${svc.code}`
    }
    const webv = backend.members.find((m) => m.name === 'webv')
    const plainHtml = entryHtml(`/StoredProgram?_FILE=${APPLOC}/webv/index-test.js`)
    const plainJs = webJs(`/StoredProgram?_FILE=${APPLOC}/webv/config.json`)
    webv.members.find((m) => m.name === 'index-test.js').code = plainJs
    delete webv.members.find((m) => m.name === 'index-test.js').encoding
    backend.members.find((m) => m.name === 'adapter-tests-pr-1008.html').code = plainHtml
    delete backend.members.find((m) => m.name === 'adapter-tests-pr-1008.html').encoding
    stage(dir, { packs: { '4gl': plainPack, viya: viyaTenPack('mv_webout') } })
    const r = runCheck(dir)
    assert.equal(r.status, 0, r.stderr || r.stdout)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('fails a Viya web bundle that fetches the unrewritten config path', () => {
  // A Viya bundle must call /SASJobExecution?_FILE=<appLoc>/...; a bare config.json
  // fetch means the target was built for SASjs Server and would 404 on Viya.
  const dir = tmp()
  try {
    const bad = viyaTenPack('mv_webout')
    const webv = bad.fileTree.members.find((m) => m.name === 'webv')
    const js = webv.members.find((m) => m.name === 'index-test.js')
    js.code = b64(webJs('config.json'))
    stage(dir, { packs: { '4gl': backendPack('4gl', 'ms_webout'), viya: bad } })
    const r = runCheck(dir)
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /Viya config fetch must use the rewritten _FILE URL/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('fails a Viya service that defines BOTH macros (the wrong-macro guard alone)', () => {
  // Expected mv_webout is present, so only the wrong-macro guard can fail this.
  const dir = tmp()
  try {
    const bad = viyaTenPack('mv_webout')
    const common = bad.fileTree.members.find((m) => m.name === 'services').members.find((m) => m.name === 'common')
    const svc = common.members.find((m) => m.name === 'invalidJSON')
    const extra = `%macro ms_webout(action);\n%mend ms_webout;\n`
    svc.code = b64(extra + serviceCode('mv_webout', 'invalidJSON'))
    stage(dir, { packs: { '4gl': backendPack('4gl', 'ms_webout'), viya: bad } })
    const r = runCheck(dir)
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /viya\/invalidJSON: unexpected ms_webout definition/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('fails a 10.x SASjs App Stream web/ bundle whose config fetch was rewritten', () => {
  const dir = tmp()
  try {
    const bad = backendPack('4gl', 'ms_webout')
    const web = bad.fileTree.members.find((m) => m.name === 'web')
    const js = web.members.find((m) => m.name === 'index-test.js')
    js.code = b64(webJs(`/StoredProgram?_FILE=${APPLOC}/webv/config.json`))
    stage(dir, { packs: { '4gl': bad, viya: viyaTenPack('mv_webout') } })
    const r = runCheck(dir)
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /SASjs app stream config must remain relative/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('fails a 10.x SASjs streamed bundle that uses SASJobExecution instead of StoredProgram', () => {
  const dir = tmp()
  try {
    const bad = backendPack('4gl', 'ms_webout')
    const backend = bad.fileTree.members.find((m) => m.name === 'backend')
    const webv = backend.members.find((m) => m.name === 'webv')
    const js = webv.members.find((m) => m.name === 'index-test.js')
    js.code = b64(webJs(`/SASJobExecution?_FILE=${APPLOC}/webv/config.json`))
    stage(dir, { packs: { '4gl': bad, viya: viyaTenPack('mv_webout') } })
    const r = runCheck(dir)
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /SASjs streamed config fetch must use \/StoredProgram\?_FILE URL/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
