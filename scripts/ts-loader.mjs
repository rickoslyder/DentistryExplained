import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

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
