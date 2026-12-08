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
