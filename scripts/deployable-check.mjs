// Verify the actual service packs before publishing a deployable.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.argv[2]
assert(root, 'usage: node scripts/deployable-check.mjs <package-dir>')
const config = JSON.parse(readFileSync(join(root, 'sasjs', 'sasjsconfig.json')))

function readMember(tree, path) {
  let node = tree
  for (const part of path.split('/')) {
    node = node.members?.find((member) => member.name === part)
    assert(node, `missing ${path}`)
  }
  assert.equal(node.type, 'file', `${path} must be a file`)
  return Buffer.from(node.code, 'base64').toString('utf8')
}

for (const [name, serverType] of [['4gl', 'SASJS'], ['viya', 'SASVIYA']]) {
  const target = config.targets.find((entry) => entry.name === name)
  assert(target, `missing target ${name}`)
  const pack = JSON.parse(readFileSync(join(root, 'sasjsbuild', `${name}.json`)))
  const tree = pack.fileTree || pack
  const common = tree.members?.find((member) => member.name === 'services')
    ?.members?.find((member) => member.name === 'common')
  assert(common, `${name}: missing common services`)
  const expectedMacro = name === 'viya' ? 'mv_webout' : 'ms_webout'
  const wrongMacro = name === 'viya' ? 'ms_webout' : 'mv_webout'
  for (const serviceName of ['invalidJSON', 'makeErr', 'sendArr', 'sendMacVars', 'sendObj']) {
    const service = common.members?.find((member) => member.name === serviceName)
    assert.equal(service?.type, 'service', `${name}: missing service ${serviceName}`)
    assert(new RegExp(`%macro\\s+${expectedMacro}\\b`, 'i').test(service.code),
      `${name}/${serviceName}: missing ${expectedMacro} definition`)
    assert(!new RegExp(`%macro\\s+${wrongMacro}\\b`, 'i').test(service.code),
      `${name}/${serviceName}: unexpected ${wrongMacro} definition`)

    // Definitions alone do not prove the service wrapper delegates to them.
    const code = service.code.replace(/\/\*[\s\S]*?\*\//g, '')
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
  const folder = `services/${target.streamConfig.streamWebFolder}`
  const runtime = JSON.parse(readMember(tree, `${folder}/config.json`))
  assert.equal(runtime.sasJsConfig.serverType, serverType, `${name} serverType`)
  assert.equal(runtime.sasJsConfig.appLoc, target.appLoc, `${name} appLoc`)
  const html = readMember(tree, name === 'viya' ? `services/${target.streamConfig.streamServiceName}.html` : `${folder}/index.html`)
  const script = html.match(/<script[^>]+src="([^"]+\.js(?:[^"]*)?)"/i)?.[1]
  assert(script, `${name} HTML script missing`)
  const scriptName = script.split('/').at(-1).split('?')[0]
  const js = readMember(tree, `${folder}/${scriptName}`)
  const fetchPath = js.match(/fetch\s*\(\s*[`'"]([^`'"]*config\.json)[`'"]/)?.[1]
  assert(fetchPath, `${name} config fetch missing`)
  if (name === 'viya') {
    const expected = `/SASJobExecution?_FILE=${target.appLoc}/${folder}/config.json`
    assert.equal(fetchPath, expected, 'Viya config fetch must use the rewritten _FILE URL')
    assert(script.includes(`_FILE=${target.appLoc}/${folder}/`), 'Viya script must use the rewritten _FILE URL')
  } else {
    assert.equal(fetchPath, 'config.json', 'SASjs config must remain relative')
    assert(!script.includes('SASJobExecution'), 'SASjs script must remain relative')
  }
  console.log(`${name}: ${runtime.sasJsConfig.serverType} ${runtime.sasJsConfig.appLoc}; fetch ${fetchPath}`)
}
