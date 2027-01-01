#!/usr/bin/env node
/**
 * Verify per-platform facade isolation in both the browser ESM module graph
 * and real production webpack browser consumer bundles, and print size stats.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { gzipSync } from 'node:zlib'

const require = createRequire(import.meta.url)
const webpack = require('webpack')

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
)
const buildRoot = path.join(repoRoot, 'build')
const esmBrowserRoot = path.join(buildRoot, 'esm-browser')

if (!fs.existsSync(esmBrowserRoot)) {
  console.error('build/esm-browser not found - run `npm run build` first')
  process.exit(1)
}

const SPECIFIER_RE =
  /(?:import|export)\s+[^'"]*?from\s+['"]([^'"]+)['"]|import\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g

const resolveRelative = (fromFile, spec) => {
  if (!spec.startsWith('.')) return null
  const base = path.resolve(path.dirname(fromFile), spec)
  for (const candidate of [
    base,
    `${base}.mjs`,
    path.join(base, 'index.mjs')
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate
    }
  }
  throw new Error(`Cannot resolve relative ESM import '${spec}' from ${fromFile}`)
}

const crawlEsmGraph = (entryRel) => {
  const entry = path.join(esmBrowserRoot, entryRel)
  assert.ok(fs.existsSync(entry), `Missing ESM browser entry: ${entryRel}`)
  const seen = new Set()
  const stack = [entry]
  const externals = new Set()

  while (stack.length) {
    const file = stack.pop()
    if (seen.has(file)) continue
    seen.add(file)
    const src = fs.readFileSync(file, 'utf8')
    for (const match of src.matchAll(SPECIFIER_RE)) {
      const spec = match[1] || match[2] || match[3]
      if (spec.startsWith('.')) {
        stack.push(resolveRelative(file, spec))
      } else {
        externals.add(spec)
      }
    }
  }

  const modules = Array.from(seen)
    .map((f) => path.relative(esmBrowserRoot, f).replace(/\\/g, '/'))
    .sort()
  const bytes = Array.from(seen).reduce(
    (sum, f) => sum + fs.statSync(f).size,
    0
  )
  return { modules, bytes, externals: Array.from(externals).sort() }
}

const FORBIDDEN_GRAPH = {
  'SASjsBase.mjs': [
    'SASViyaApiClient',
    'SAS9ApiClient',
    'SASjsApiClient',
    'SasjsRequestClient',
    'Sas9RequestClient',
    'WebJobExecutor',
    'ComputeJobExecutor',
    'JesJobExecutor',
    'Sas9JobExecutor',
    'SasjsJobExecutor',
    'validateForcedServicePack',
    'viyaPlatform',
    'sas9Platform',
    'serverPlatform'
  ],
  'entries/viya.mjs': [
    'SAS9ApiClient',
    'Sas9JobExecutor',
    'Sas9RequestClient',
    'SASjsApiClient',
    'SasjsJobExecutor',
    'SasjsRequestClient',
    'sas9Platform',
    'serverPlatform'
  ],
  'entries/sas9.mjs': [
    'SASViyaApiClient',
    'ComputeJobExecutor',
    'JesJobExecutor',
    'SASjsApiClient',
    'SasjsJobExecutor',
    'SasjsRequestClient',
    'validateForcedServicePack',
    'viyaPlatform',
    'serverPlatform'
  ],
  'entries/server.mjs': [
    'SASViyaApiClient',
    'WebJobExecutor',
    'ComputeJobExecutor',
    'JesJobExecutor',
    'SAS9ApiClient',
    'Sas9JobExecutor',
    'Sas9RequestClient',
    'validateForcedServicePack',
    'viyaPlatform',
    'sas9Platform'
  ]
}

const graphs = {}
for (const entryRel of [
  'SASjsBase.mjs',
  'index.mjs',
  'entries/viya.mjs',
  'entries/sas9.mjs',
  'entries/server.mjs'
]) {
  const graph = crawlEsmGraph(entryRel)
  graphs[entryRel] = graph
  const forbidden = FORBIDDEN_GRAPH[entryRel] || []
  for (const name of forbidden) {
    const hits = graph.modules.filter((m) => m.includes(name))
    assert.equal(
      hits.length,
      0,
      `${entryRel} ESM browser graph must not include ${name}, found: ${hits.join(', ')}`
    )
  }
}

// Bundle real browser consumers using webpack against the built package.
const tempPackageJson = path.join(buildRoot, 'package.json')
const packageJsonExisted = fs.existsSync(tempPackageJson)
if (!packageJsonExisted) {
  fs.copyFileSync(path.join(repoRoot, 'package.json'), tempPackageJson)
}

const work = fs.mkdtempSync(path.join(repoRoot, '.facade-bundle-check-'))
const cleanup = () => {
  fs.rmSync(work, { recursive: true, force: true })
  if (!packageJsonExisted) fs.rmSync(tempPackageJson, { force: true })
}

const runWebpack = (config) =>
  new Promise((resolve, reject) => {
    webpack(config, (err, stats) => {
      if (err) return reject(err)
      const info = stats.toJson({
        modules: true,
        chunks: true,
        assets: true,
        source: false
      })
      if (stats.hasErrors()) {
        return reject(new Error(JSON.stringify(info.errors, null, 2)))
      }
      resolve(info)
    })
  })

try {
  fs.writeFileSync(
    path.join(work, 'package.json'),
    JSON.stringify({ name: 'facade-bundle-consumer', private: true, type: 'module' })
  )
  const scope = path.join(work, 'node_modules', '@sasjs')
  fs.mkdirSync(scope, { recursive: true })
  fs.cpSync(buildRoot, path.join(scope, 'adapter'), { recursive: true })

  // Link third-party deps so webpack resolves @sasjs/utils from repoRoot
  for (const dep of ['@sasjs/utils']) {
    const srcDep = path.join(repoRoot, 'node_modules', dep)
    const dstDep = path.join(work, 'node_modules', dep)
    fs.mkdirSync(path.dirname(dstDep), { recursive: true })
    if (!fs.existsSync(dstDep)) fs.symlinkSync(srcDep, dstDep, 'dir')
  }

  const entries = {
    root: `import SASjs from '@sasjs/adapter'\nexport default function create(cfg) { return new SASjs(cfg) }\n`,
    viya: `import SASjsViya from '@sasjs/adapter/viya'\nexport default function create(cfg) { return new SASjsViya(cfg) }\n`,
    sas9: `import SASjsSas9 from '@sasjs/adapter/sas9'\nexport default function create(cfg) { return new SASjsSas9(cfg) }\n`,
    server: `import SASjsServer from '@sasjs/adapter/server'\nexport default function create(cfg) { return new SASjsServer(cfg) }\n`,
    dynamic: `export async function loadAdapter(serverType, cfg) {\n  if (serverType === 'SAS9') {\n    const { default: S } = await import('@sasjs/adapter/sas9')\n    return new S(cfg)\n  }\n  if (serverType === 'SASJS') {\n    const { default: S } = await import('@sasjs/adapter/server')\n    return new S(cfg)\n  }\n  const { default: S } = await import('@sasjs/adapter/viya')\n  return new S(cfg)\n}\n`
  }

  const entryPaths = {}
  for (const [name, code] of Object.entries(entries)) {
    const p = path.join(work, `${name}.mjs`)
    fs.writeFileSync(p, code)
    entryPaths[name] = p
  }

  const outDir = path.join(work, 'dist')
  const commonConfig = (entryMap) => ({
    mode: 'production',
    devtool: false,
    entry: entryMap,
    output: {
      path: outDir,
      filename: '[name].js',
      chunkFilename: '[name].chunk.js',
      library: { type: 'module' }
    },
    experiments: { outputModule: true },
    resolve: {
      conditionNames: ['browser', 'import', 'module', 'default'],
      extensions: ['.mjs', '.js']
    },
    optimization: {
      minimize: true,
      usedExports: true
    }
  })

  // Build each single-entry consumer separately for exact standalone bundle bytes
  const singleResults = {}
  for (const name of ['root', 'viya', 'sas9', 'server']) {
    const subOut = path.join(outDir, name)
    const info = await runWebpack({
      ...commonConfig({ [name]: entryPaths[name] }),
      output: {
        path: subOut,
        filename: `${name}.js`,
        library: { type: 'module' }
      }
    })

    const bundleFile = path.join(subOut, `${name}.js`)
    const bundleBytes = fs.readFileSync(bundleFile)
    const bundleText = bundleBytes.toString('utf8')
    const gzipBytes = gzipSync(bundleBytes).length
    const asyncFiles = fs.readdirSync(subOut)
      .filter((file) => file.endsWith('.js') && file !== `${name}.js`)
    const asyncBytes = asyncFiles.reduce(
      (sum, file) => sum + fs.statSync(path.join(subOut, file)).size, 0
    )

    const rawModules = (info.modules || []).flatMap((m) =>
      m.modules ? m.modules : [m]
    )
    const uniqueModules = Array.from(
      new Map(
        rawModules
          .map((m) => [m.nameForCondition || m.name || '', m])
          .filter(([k]) => Boolean(k))
      ).values()
    )
    const moduleNames = uniqueModules.map((m) => m.nameForCondition || m.name)

    const sumPrefix = (re) =>
      uniqueModules
        .filter((m) => re.test(m.nameForCondition || m.name || ''))
        .reduce((s, m) => s + (m.size || 0), 0)

    const adapterRaw = sumPrefix(/@sasjs[/\\]adapter[/\\]/)
    const utilsRaw = sumPrefix(/@sasjs[/\\]utils[/\\]/)

    // Assert forbidden platform modules & class/error markers are absent from bundle
    const FORBIDDEN_MARKERS = {
      viya: [
        'SAS9ApiClient',
        'Sas9JobExecutor',
        'Sas9RequestClient',
        'SASjsApiClient',
        'SasjsJobExecutor',
        'SasjsRequestClient',
        'Auth config for sas9 is not provided'
      ],
      sas9: [
        'SASViyaApiClient',
        'ComputeJobExecutor',
        'JesJobExecutor',
        'SASjsApiClient',
        'SasjsJobExecutor',
        'SasjsRequestClient',
        'validateForcedServicePack',
        'File name is required in case of SAS VIYA'
      ],
      server: [
        'SASViyaApiClient',
        'WebJobExecutor',
        'ComputeJobExecutor',
        'JesJobExecutor',
        'SAS9ApiClient',
        'Sas9JobExecutor',
        'Sas9RequestClient',
        'validateForcedServicePack',
        'Auth config for sas9 is not provided'
      ]
    }

    for (const marker of FORBIDDEN_MARKERS[name] || []) {
      assert.equal(
        moduleNames.some((n) => n.includes(marker)),
        false,
        `webpack ${name} bundle module list must not contain ${marker}`
      )
      assert.equal(
        bundleText.includes(marker),
        false,
        `webpack ${name} minified output must not contain '${marker}'`
      )
    }

    singleResults[name] = {
      emitted: bundleBytes.length,
      gzip: gzipBytes,
      asyncFiles: asyncFiles.length,
      asyncBytes,
      adapterRaw,
      utilsRaw
    }
  }

  // Also verify dynamic import() splits into separate async chunks in webpack
  const dynOut = path.join(outDir, 'dynamic')
  const dynInfo = await runWebpack({
    ...commonConfig({ dynamic: entryPaths.dynamic }),
    output: {
      path: dynOut,
      filename: 'dynamic.js',
      chunkFilename: '[id].chunk.js',
      library: { type: 'module' }
    }
  })
  const dynAssets = (dynInfo.assets || [])
    .filter((a) => a.name.endsWith('.js'))
    .map((a) => ({ name: a.name, size: a.size }))
  assert.ok(
    dynAssets.length >= 4,
    `Expected dynamic loader to emit entry + per-platform chunks, got: ${JSON.stringify(dynAssets)}`
  )

  console.log('\nESM-browser reachable graph:')
  for (const [entryRel, g] of Object.entries(graphs)) {
    console.log(
      `  ${entryRel.padEnd(20)} ${String(g.modules.length).padStart(3)} modules, ${String(g.bytes).padStart(7)} bytes`
    )
  }

  console.log('\nWebpack production consumer bundles (browser condition, minified):')
  console.log(
    '  entry    | initial B | gzip B  | async files | async total B | adapter raw B | utils raw B'
  )
  for (const name of ['root', 'viya', 'sas9', 'server']) {
    const r = singleResults[name]
    console.log(
      `  ${name.padEnd(8)} | ${String(r.emitted).padStart(9)} | ${String(r.gzip).padStart(7)} | ${String(r.asyncFiles).padStart(11)} | ${String(r.asyncBytes).padStart(13)} | ${String(r.adapterRaw).padStart(13)} | ${String(r.utilsRaw).padStart(11)}`
    )
  }

  console.log('\nDynamic loader split chunks:', dynAssets)
  console.log('\nfacade bundle isolation ok')
} finally {
  cleanup()
}
