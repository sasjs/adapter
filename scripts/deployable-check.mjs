// Verify the actual service packs before publishing a deployable.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.argv[2]
assert(root, 'usage: node scripts/deployable-check.mjs <package-dir>')
const config = JSON.parse(readFileSync(join(root, 'sasjs', 'sasjsconfig.json')))

// Three pack shapes exist, and each is resolved from what the pack contains:
//  - 4.x (both targets): flat. services/common and services/<webFolder> sit at
//    the root, and the Viya stream page is services/<streamServiceName>.html.
//  - 10.x Viya: flat too, but the web folder is webv/ at the root and the Viya
//    stream page is <streamServiceName>.html at the root beside services/ and webv/.
//  - 10.x SASjs Server: nested under backend/ (services/common, webv/), beside
//    web/ and sasjs.app.json at the root.
// Bodies are base64 in 4.x and in the 10.x Viya pack (flagged by `encoding`),
// and plain text in the 10.x SASjs Server pack. A tree matching none of these
// fails with the path it could not find.
const LAYOUTS = [
  {
    name: 'flat-4x',
    root: (tree) => tree,
    webBase: 'services/',
    streamPageBase: 'services/'
  },
  {
    name: 'flat-10x-viya',
    root: (tree) => tree,
    webBase: '',
    streamPageBase: ''
  },
  {
    name: 'backend-10x',
    root: (tree) => tree.members?.find((member) => member.name === 'backend'),
    webBase: '',
    streamPageBase: ''
  }
]

// flat-4x and flat-10x-viya share a root; tell them apart by where the web
// folder sits: services/<webFolder> (4.x) or <webFolder> at the root (10.x Viya).
function layoutFor(tree, target, streamConfig) {
  const webFolder = streamConfig.streamWebFolder
  const hasServices = (node) => node?.members?.some((member) => member.name === 'services')
  const hasRootWeb = (node) => node?.members?.some((member) => member.name === webFolder)
  // The layout's `root` function is not the pack tree; return the resolved tree
  // explicitly, after the layout's paths, so the function never replaces it.
  const backend = LAYOUTS[2].root(tree)
  if (hasServices(backend)) return { layoutName: LAYOUTS[2].name, webBase: LAYOUTS[2].webBase, streamPageBase: LAYOUTS[2].streamPageBase, root: backend }
  if (hasServices(tree) && hasRootWeb(tree)) return { layoutName: LAYOUTS[1].name, webBase: LAYOUTS[1].webBase, streamPageBase: LAYOUTS[1].streamPageBase, root: tree }
  if (hasServices(tree)) return { layoutName: LAYOUTS[0].name, webBase: LAYOUTS[0].webBase, streamPageBase: LAYOUTS[0].streamPageBase, root: tree }
  assert.fail(`${target}: no services folder in any known pack layout`)
}

function decodeBody(node) {
  assert.equal(typeof node.code, 'string', 'member has no code')
  if (node.encoding !== undefined) {
    assert.equal(node.encoding, 'base64', `unknown body encoding ${node.encoding}`)
    return Buffer.from(node.code, 'base64').toString('utf8')
  }
  const looksEncoded = /^[A-Za-z0-9+/]+=*$/.test(node.code)
  return looksEncoded ? Buffer.from(node.code, 'base64').toString('utf8') : node.code
}

function readMember(tree, path) {
  let node = tree
  for (const part of path.split('/')) {
    node = node.members?.find((member) => member.name === part)
    assert(node, `missing ${path}`)
  }
  assert.equal(node.type, 'file', `${path} must be a file`)
  return decodeBody(node)
}

for (const [name, serverType] of [['4gl', 'SASJS'], ['viya', 'SASVIYA']]) {
  const target = config.targets.find((entry) => entry.name === name)
  assert(target, `missing target ${name}`)
  const pack = JSON.parse(readFileSync(join(root, 'sasjsbuild', `${name}.json`)))
  const tree = pack.fileTree || pack
  const { layoutName, root: packRoot, webBase, streamPageBase } = layoutFor(tree, name, target.streamConfig)
  const common = packRoot.members?.find((member) => member.name === 'services')
    ?.members?.find((member) => member.name === 'common')
  assert(common, `${name}: missing common services`)
  // Every member is read through the same layout as the service folder.
  const treeForWeb = packRoot
  const expectedMacro = name === 'viya' ? 'mv_webout' : 'ms_webout'
  const wrongMacro = name === 'viya' ? 'ms_webout' : 'mv_webout'
  for (const serviceName of ['invalidJSON', 'makeErr', 'sendArr', 'sendMacVars', 'sendObj']) {
    const service = common.members?.find((member) => member.name === serviceName)
    assert.equal(service?.type, 'service', `${name}: missing service ${serviceName}`)
    const serviceCode = decodeBody(service)
    assert(new RegExp(`%macro\\s+${expectedMacro}\\b`, 'i').test(serviceCode),
      `${name}/${serviceName}: missing ${expectedMacro} definition`)
    assert(!new RegExp(`%macro\\s+${wrongMacro}\\b`, 'i').test(serviceCode),
      `${name}/${serviceName}: unexpected ${wrongMacro} definition`)

    // Definitions alone do not prove the service wrapper delegates to them.
    const code = serviceCode.replace(/\/\*[\s\S]*?\*\//g, '')
    const wrapper = code.match(/%macro\s+webout\s*\([^;]*;([\s\S]*?)%mend\b[^;]*;/i)?.[1]
    assert(wrapper && new RegExp(`^\\s*%${expectedMacro}\\s*\\(\\s*&action\\s*,`, 'im').test(wrapper),
      `${name}/${serviceName}: webout wrapper must call ${expectedMacro} with &action`)
    // makeErr intentionally contains invalid SAS rather than webout calls.
    const actions = {
      invalidJSON: ['OPEN', 'CLOSE'],
      makeErr: [],
      sendArr: ['FETCH', 'OPEN', 'ARR', 'CLOSE'],
      sendMacVars: ['OPEN', 'OBJ', 'CLOSE'],
      sendObj: ['FETCH', 'OPEN', 'OBJ', 'CLOSE']
    }[serviceName]
    if (actions.length) {
      const body = code.match(/\*\s*Service start\s*;([\s\S]*?)\*\s*Service end\s*;/i)?.[1]
      assert(body, `${name}/${serviceName}: missing service body`)
      for (const action of actions) {
        assert(new RegExp(`^\\s*%webout\\s*\\(\\s*${action}\\s*[,)]`, 'im').test(body),
          `${name}/${serviceName}: missing service ${action}`)
      }
    }
  }
  const folder = `${webBase}${target.streamConfig.streamWebFolder}`
  const runtime = JSON.parse(readMember(treeForWeb, `${folder}/config.json`))
  assert.equal(runtime.sasJsConfig.serverType, serverType, `${name} serverType`)
  assert.equal(runtime.sasJsConfig.appLoc, target.appLoc, `${name} appLoc`)
  const htmlPath = (name === 'viya' || layoutName === 'backend-10x')
    ? `${streamPageBase}${target.streamConfig.streamServiceName}.html`
    : `${folder}/index.html`
  const html = readMember(treeForWeb, htmlPath)
  const script = html.match(/<script[^>]+src="([^"]+\.js(?:[^"]*)?)"/i)?.[1]
  assert(script, `${name} HTML script missing`)
  const scriptName = script.split('/').at(-1).split('?')[0]
  const js = readMember(treeForWeb, `${folder}/${scriptName}`)
  const fetchPath = js.match(/fetch\s*\(\s*[`'"]([^`'"]*config\.json)[`'"]/)?.[1]
  assert(fetchPath, `${name} config fetch missing`)
  if (name === 'viya') {
    const expected = `/SASJobExecution?_FILE=${target.appLoc}/${folder}/config.json`
    assert.equal(fetchPath, expected, 'Viya config fetch must use the rewritten _FILE URL')
    assert(script.includes(`_FILE=${target.appLoc}/${folder}/`), 'Viya script must use the rewritten _FILE URL')
  } else if (layoutName === 'backend-10x') {
    // @sasjs/cli 10.x rewrites streamed SASjs Server assets under backend/ to
    // /StoredProgram?_FILE=<appLoc>/<webFolder>/..., while web/ at the pack root
    // keeps the un-rewritten App Stream bundle with a relative config.json fetch.
    const expected = `/StoredProgram?_FILE=${target.appLoc}/${folder}/config.json`
    assert.equal(fetchPath, expected, 'SASjs streamed config fetch must use /StoredProgram?_FILE URL')
    assert(script.includes(`/StoredProgram?_FILE=${target.appLoc}/${folder}/`), 'SASjs streamed script must use /StoredProgram?_FILE URL')
    assert(!script.includes('SASJobExecution'), 'SASjs streamed script must not use SASJobExecution')

    const appRuntime = JSON.parse(readMember(tree, 'web/config.json'))
    assert.equal(appRuntime.sasJsConfig.serverType, serverType, `${name} web serverType`)
    assert.equal(appRuntime.sasJsConfig.appLoc, target.appLoc, `${name} web appLoc`)
    const appHtml = readMember(tree, 'web/index.html')
    const appScript = appHtml.match(/<script[^>]+src="([^"]+\.js(?:[^"]*)?)"/i)?.[1]
    assert(appScript, `${name} web HTML script missing`)
    assert(!appScript.includes('SASJobExecution') && !appScript.includes('StoredProgram'), 'SASjs app stream script must remain relative')
    const appScriptName = appScript.split('/').at(-1).split('?')[0]
    const appJs = readMember(tree, `web/${appScriptName}`)
    const appFetchPath = appJs.match(/fetch\s*\(\s*[`'"]([^`'"]*config\.json)[`'"]/)?.[1]
    assert.equal(appFetchPath, 'config.json', 'SASjs app stream config must remain relative')
  } else {
    assert.equal(fetchPath, 'config.json', 'SASjs config must remain relative')
    assert(!script.includes('SASJobExecution'), 'SASjs script must remain relative')
  }
  console.log(`${name}: ${runtime.sasJsConfig.serverType} ${runtime.sasJsConfig.appLoc}; fetch ${fetchPath}`)
}
