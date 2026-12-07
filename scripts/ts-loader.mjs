import fs from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

let cachedTs
async function loadTypeScript() {
  if (cachedTs !== undefined) return cachedTs
  try {
    const mod = await import('typescript')
    cachedTs = mod.default ?? mod
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' || err?.code === 'MODULE_NOT_FOUND') {
      cachedTs = null
    } else {
      throw err
    }
  }
  return cachedTs
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.mjs', '.js', '.cjs']

function tryResolveFile(basePath) {
  if (fs.existsSync(basePath) && fs.statSync(basePath).isFile()) {
    return basePath
  }
  for (const ext of EXTENSIONS) {
    const candidate = basePath + ext
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate
    }
  }
  if (fs.existsSync(basePath) && fs.statSync(basePath).isDirectory()) {
    for (const ext of EXTENSIONS) {
      const idx = path.join(basePath, 'index' + ext)
      if (fs.existsSync(idx) && fs.statSync(idx).isFile()) {
        return idx
      }
    }
  }
  return null
}

export async function resolve(specifier, context, nextResolve) {
  // Handle @/ path alias
  if (specifier.startsWith('@/')) {
    const target = path.join(repoRoot, specifier.slice(2))
    const resolved = tryResolveFile(target)
    if (resolved) {
      return {
        url: pathToFileURL(resolved).href,
        shortCircuit: true,
      }
    }
  }

  // Handle relative extensionless TS/JS imports
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL))
    const target = path.resolve(parentDir, specifier)
    const resolved = tryResolveFile(target)
    if (resolved) {
      return {
        url: pathToFileURL(resolved).href,
        shortCircuit: true,
      }
    }
  }

  try {
    return await nextResolve(specifier, context)
  } catch (err) {
    if (err && err.code === 'ERR_MODULE_NOT_FOUND' && !specifier.endsWith('.js')) {
      return nextResolve(specifier + '.js', context)
    }
    throw err
  }
}

export async function load(url, context, nextLoad) {
  if (
    url.startsWith('file:') &&
    (url.endsWith('.ts') || url.endsWith('.tsx')) &&
    !url.includes('/node_modules/')
  ) {
    const filePath = fileURLToPath(url)
    const source = fs.readFileSync(filePath, 'utf8')
    const ts = await loadTypeScript()
    let outputText
    if (ts) {
      outputText = ts.transpileModule(source, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      }).outputText
    } else if (!url.endsWith('.tsx')) {
      outputText = stripTypeScriptTypes(source, { mode: 'transform', sourceUrl: url })
    } else {
      throw new Error(
        `Cannot transpile TSX module ${filePath} without the 'typescript' package installed`
      )
    }
    return {
      format: 'module',
      source: outputText,
      shortCircuit: true,
    }
  }

  try {
    return await nextLoad(url, context)
  } catch (err) {
    if (
      url.startsWith('file:') &&
      url.endsWith('.json') &&
      err?.code === 'ERR_IMPORT_ATTRIBUTE_MISSING'
    ) {
      return nextLoad(url, {
        ...context,
        importAttributes: { ...(context.importAttributes || {}), type: 'json' },
      })
    }
    throw err
  }
}
