#!/usr/bin/env node
/**
 * Finish an ESM build emitted by tsc.
 *
 * tsc emits extensionless relative imports (valid for bundlers, but not for
 * native Node ESM) and keeps bare subpaths such as `@sasjs/utils/types`, whose
 * package has no `exports` map so Node cannot resolve the directory. This
 * script:
 *   - rewrites every relative import/export specifier to its `.mjs` target
 *     (or `/index.mjs` for a directory);
 *   - rewrites `@sasjs/utils/<subpath>` to the concrete file Node can load;
 *   - renames the emitted `.js` files to `.mjs` so Node treats them as ESM
 *     while the package root keeps no `"type": "module"` (the CJS build stays
 *     the `require` condition);
 *   - for the browser output, swaps in the browser platform module that the
 *     Node platform was compiled from.
 *
 * Run as: node scripts/finalize-esm.mjs <buildDir> [--browser]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
)
const outDir = path.resolve(process.cwd(), process.argv[2] || 'build/esm')
const browser = process.argv.includes('--browser')

const utilsRoot = path.join(repoRoot, 'node_modules', '@sasjs', 'utils')

if (!fs.existsSync(outDir)) {
  console.error(`ESM build directory not found: ${outDir}`)
  process.exit(1)
}

const walk = (dir) => {
  const files = []
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry)
    if (fs.statSync(full).isDirectory()) {
      files.push(...walk(full))
    } else if (entry.endsWith('.js') || entry.endsWith('.d.ts')) {
      files.push(full)
    }
  }
  return files
}

const rewriteSpecifier = (file, spec) => {
  if (spec.startsWith('.')) {
    const target = path.resolve(path.dirname(file), spec)
    if (fs.existsSync(`${target}.js`) || fs.existsSync(`${target}.d.ts`)) {
      return `${spec}.mjs`
    }
    if (
      fs.existsSync(path.join(target, 'index.js')) ||
      fs.existsSync(path.join(target, 'index.d.ts'))
    ) {
      return `${spec.replace(/\/+$/, '')}/index.mjs`
    }
    throw new Error(`Cannot resolve relative specifier '${spec}' from ${file}`)
  }

  if (spec === '@sasjs/utils' || spec.startsWith('@sasjs/utils/')) {
    const sub = spec === '@sasjs/utils' ? '' : spec.slice('@sasjs/utils/'.length)
    if (!sub) return spec
    const base = path.join(utilsRoot, sub)
    if (fs.existsSync(path.join(base, 'index.js'))) return `${spec}/index.js`
    if (fs.existsSync(`${base}.js`)) return `${spec}.js`
    throw new Error(`Cannot resolve @sasjs/utils specifier '${spec}' from ${file}`)
  }

  return null
}

let rewritten = 0
const files = walk(outDir)

for (const file of files) {
  const source = fs.readFileSync(file, 'utf8')
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.d.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS
  )
  const edits = []
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      edits.push(node.moduleSpecifier)
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      edits.push(node.argument.literal)
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      edits.push(node.arguments[0])
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)

  if (!edits.length) continue

  let updated = source
  for (const literal of edits.sort((a, b) => b.getStart() - a.getStart())) {
    const spec = literal.text
    const replacement = rewriteSpecifier(file, spec)
    if (!replacement) continue
    const start = literal.getStart() + 1
    const end = literal.getEnd() - 1
    updated = updated.slice(0, start) + replacement + updated.slice(end)
    rewritten++
  }
  if (updated !== source) fs.writeFileSync(file, updated)
}

for (const file of files) {
  if (file.endsWith('.d.ts')) {
    fs.renameSync(file, file.replace(/\.d\.ts$/, '.d.mts'))
  } else {
    fs.renameSync(file, file.replace(/\.js$/, '.mjs'))
  }
}

if (browser) {
  const browserPlatform = path.join(
    repoRoot,
    'browser-shims',
    'platform.browser.mjs'
  )
  const target = path.join(outDir, 'platform', 'index.mjs')
  if (!fs.existsSync(path.dirname(target))) {
    console.error(`Browser platform target directory missing: ${target}`)
    process.exit(1)
  }
  fs.copyFileSync(browserPlatform, target)
}

console.log(
  `finalized ${files.length} ESM modules in ${path.relative(repoRoot, outDir)} ` +
    `(${rewritten} specifiers rewritten${browser ? ', browser platform installed' : ''})`
)
