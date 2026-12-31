const path = require('path')
const webpack = require('webpack')

// Browser bundles live in dist/. The package root is compiled CommonJS from
// tsc, so the browser file is no longer the package entry: the `browser` field
// in package.json points bundlers here, and script-tag and CDN consumers load
// dist/sasjs-adapter.js directly.
//
// The Node-only platform module is replaced as a whole by the same browser
// implementation used by the browser ESM build. Replacing just its imports
// cannot work: top-level classes extend Node proxy-agent classes at load time.
// Node polyfill trees are not introduced; remaining aliases cover other guarded
// Node-only imports outside the platform module.
//
// A process stub is still needed, and webpack's ProvidePlugin puts it in every
// module: code in the bundle reads process.platform, process.nextTick and
// process.env, in @sasjs/utils and in readable-stream. browser-shims/process.js
// answers those reads in about twenty lines, where the node-stdlib polyfill
// tree answered them with bundled copies of Node internals. Its empty
// `versions` object is what keeps isNode() false in a browser.
// webpack 5 emits this helper for `__webpack_require__.g` on every build, whether or
// not `output.globalObject` is set: the setting only changes what the UMD wrapper uses
// as its root, while the helper itself stays a fixed template whose last resort is
//
//   try { return this || new Function('return this')(); } catch (e) { ... }
//
// That `new Function` is dynamic code evaluation in the shipped bundle, which makes a
// Content-Security-Policy with `unsafe-eval` mandatory for anyone loading
// dist/sasjs-adapter.js, and it is what Socket reports as `usesEval`. The config above
// cannot remove it, so the asset is rewritten here: the helper's first branch already
// answers `globalThis` on every target this bundle supports (the same `globalThis` the
// UMD wrapper is told to use), so the fallback is dead code in a browser.
//
// scripts/bundle-check.mjs fails the build if either construct comes back.
const GLOBAL_HELPER = /__webpack_require__\.g = \(function\s*\(\)\s*\{[\s\S]*?\}\)\(\);/

class NoDynamicCodeEvaluation {
  apply(compiler) {
    compiler.hooks.thisCompilation.tap('NoDynamicCodeEvaluation', (compilation) => {
      compilation.hooks.processAssets.tap(
        {
          name: 'NoDynamicCodeEvaluation',
          stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE
        },
        (assets) => {
          for (const [name, asset] of Object.entries(assets)) {
            if (!name.endsWith('.js')) continue

            const source = asset.source().toString()
            const rewritten = source.replace(
              GLOBAL_HELPER,
              '__webpack_require__.g = globalThis;'
            )

            if (rewritten === source) continue

            compilation.updateAsset(
              name,
              new compiler.webpack.sources.RawSource(rewritten)
            )
          }
        }
      )
    })
  }
}

const defaultPlugins = [
  new webpack.ContextReplacementPlugin(/moment[\/\\]locale$/, /en/),
  new webpack.ProvidePlugin({
    process: path.resolve(__dirname, 'browser-shims', 'process.js')
  })
]

const optimization = {
  minimize: false,
  minimizer: []
}

const browserConfig = {
  entry: {
    'sasjs-adapter': './src/index.ts',
    minified_sas9: './src/minified/sas9/index.ts'
  },
  output: {
    filename: '[name].js',
    path: path.resolve(__dirname, 'build', 'dist'),
    libraryTarget: 'umd',
    library: 'SASjs',
    // Without this webpack's runtime carries `new Function('return this')()`
    // as its globalThis fallback. Webpack still emits its runtime global
    // helper, which keeps that fallback in its template.
    globalObject: 'globalThis'
  },
  mode: 'production',
  optimization: optimization,
  devtool: false,
  module: {
    rules: [
      {
        test: /\.ts?$/,
        // Match tsc's production inputs; test imports can reference the app,
        // whose own dependencies are not installed when the adapter is built.
        use: {
          loader: 'ts-loader',
          options: { configFile: 'tsconfig.build.json' }
        },
        exclude: /node_modules/
      }
    ]
  },
  resolve: {
    extensions: ['.ts', '.js'],
    // Keep the existing Node-only stand-ins for any other guarded imports;
    // the platform contract itself is replaced below, before it can execute.
    // `fs` and `readline` have no browser-reachable implementation.
    fallback: { fs: false, readline: false },
    alias: {
      // Alias the resolved absolute module path, not `./platform`: the latter
      // would also match unrelated imports from different source directories.
      [path.resolve(__dirname, 'src/platform') + '$']: path.resolve(
        __dirname,
        'browser-shims/platform.browser.mjs'
      ),
      '@sasjs/utils/file': path.resolve(
        __dirname,
        'browser-shims',
        'utils-file.js'
      ),
      'form-data': path.resolve(__dirname, 'browser-shims', 'form-data.js'),
      'proxy-from-env': false,
      'http-proxy-agent': false,
      'https-proxy-agent': false,
      http: path.resolve(__dirname, 'browser-shims', 'https.js'),
      https: path.resolve(__dirname, 'browser-shims', 'https.js'),
      path: path.resolve(__dirname, 'browser-shims', 'path.js'),
      'tough-cookie': path.resolve(__dirname, 'browser-shims', 'tough-cookie.js'),
      util: path.resolve(__dirname, 'browser-shims', 'util.js'),
      zlib: path.resolve(__dirname, 'browser-shims', 'https.js')
    }
  },
  plugins: [
    ...defaultPlugins,
    new webpack.optimize.LimitChunkCountPlugin({ maxChunks: 1 }),
    new NoDynamicCodeEvaluation()
  ]
}

module.exports = [browserConfig]
