import { join, basename, dirname } from 'path'
import { promises as fs } from 'fs'
import { existsSync, statSync } from 'fs'
import { createHash, randomBytes } from 'crypto'
import { tmpdir } from 'os'
import { extractAll, createPackage, uncache } from '@electron/asar'
import hook from './hook'

// Injection engine. Framework-agnostic: all app-specific paths are supplied by
// the caller through createInjector, so the Electron GUI, the CLI and the MCP
// server share one implementation.

function generateToken() {
  return randomBytes(24).toString('hex')
}

function templatePayload(template, variables) {
  return template.replace(/\{\{\s*([\w_]+)\s*\}\}/g, (match, key) => {
    return Object.prototype.hasOwnProperty.call(variables, key) ? variables[key] : match
  })
}

async function ensureDirectory(dirPath) {
  if (!existsSync(dirPath)) {
    await fs.mkdir(dirPath, { recursive: true })
  }
}

function hashPath(filePath) {
  return createHash('md5').update(filePath).digest('hex').substring(0, 8)
}

async function extractAsar(asarPath) {
  const extractDir = join(
    tmpdir(),
    `asar_extract_${Date.now()}_${Math.random().toString(36).substring(7)}`
  )

  try {
    await fs.mkdir(extractDir, { recursive: true })
    console.log(`📂 Extracting ASAR file: ${asarPath}`)
    await extractAll(asarPath, extractDir)

    const files = await fs.readdir(extractDir)
    if (files.length === 0) {
      throw new Error('ASAR extraction failed - no files found')
    }

    console.log(`✅ Extraction completed, found ${files.length} items`)
    return extractDir
  } catch (error) {
    try {
      await fs.rm(extractDir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failure
    }
    throw new Error(`Failed to extract ASAR: ${error.message}`)
  }
}

async function repackAsar(extractDir, outputPath) {
  try {
    console.log(`📦 Repacking ASAR file: ${outputPath}`)
    await createPackage(extractDir, outputPath)
    // Invalidate @electron/asar's path-keyed header cache so a later read of
    // this rewritten archive in the same process sees the new contents.
    uncache(outputPath)
    console.log(`✅ ASAR repacked successfully`)
  } catch (error) {
    throw new Error(`Failed to repack ASAR: ${error.message}`)
  }
}

async function findJavaScriptFiles(dir, relativePath = '') {
  const jsFiles = []

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })

    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      const relativeFilePath = join(relativePath, entry.name)

      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'build') {
          continue
        }
        const subDirFiles = await findJavaScriptFiles(fullPath, relativeFilePath)
        jsFiles.push(...subDirFiles)
      } else if (entry.name.endsWith('.js') || entry.name.endsWith('.cjs')) {
        jsFiles.push(relativeFilePath)
      }
    }
  } catch (error) {
    console.warn(`Failed to read directory ${dir}:`, error.message)
  }

  return jsFiles
}

// Is the injection target an ES module? (.mjs, or a non-.cjs file in a
// "type":"module" package.) The hook is CommonJS, so ESM targets get a small
// shim prepended that makes require() available; see ESM_REQUIRE_SHIM.
function isEsmTarget(pkg, relPath) {
  if (relPath.endsWith('.mjs')) return true
  if (relPath.endsWith('.cjs')) return false
  return !!(pkg && pkg.type === 'module')
}

// Prepended to an ESM entry so the CommonJS hook's bare require() resolves.
const ESM_REQUIRE_SHIM =
  "import { createRequire as __spektrosCreateRequire } from 'node:module';\n" +
  'globalThis.require = globalThis.require || __spektrosCreateRequire(import.meta.url);\n'

async function readPackageJson(extractDir) {
  const packagePath = join(extractDir, 'package.json')
  if (!existsSync(packagePath)) return null
  try {
    return JSON.parse(await fs.readFile(packagePath, 'utf8'))
  } catch (error) {
    console.warn('Failed to parse package.json:', error.message)
    return null
  }
}

async function findMainScript(extractDir) {
  const pkg = await readPackageJson(extractDir)

  // package.json "main" is the authoritative Electron entry point; prefer it
  // over guessing by filename, so we never inject into a decoy index.js/app.js.
  if (pkg && pkg.main) {
    const mainPath = join(extractDir, pkg.main)
    if (existsSync(mainPath)) {
      console.log(`✅ Found main script from package.json: ${pkg.main}`)
      return pkg.main
    }
    console.warn(`package.json "main" (${pkg.main}) is not present in the archive; falling back`)
  }

  const commonMainFiles = [
    'main.js',
    'index.js',
    'app.js',
    'electron.js',
    'main.cjs',
    'index.cjs',
    'main.bundle.js',
    'main.bundle.cjs',
    'dist/main/index.js',
    'src/main/index.js'
  ]
  for (const file of commonMainFiles) {
    if (existsSync(join(extractDir, file))) {
      console.log(`✅ Found main script: ${file}`)
      return file
    }
  }

  const jsFiles = await findJavaScriptFiles(extractDir)
  if (jsFiles.length > 0) {
    console.log(`✅ Found JavaScript file (last resort): ${jsFiles[0]}`)
    return jsFiles[0]
  }

  throw new Error(
    'No suitable main script found in ASAR (checked package.json main, common names, and a file scan)'
  )
}

async function injectPayloadIntoScript(scriptPath, payload) {
  try {
    const originalContent = await fs.readFile(scriptPath, 'utf8')
    const cleanPayload = payload.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    const injectedContent = `${cleanPayload}\n\n${originalContent}`
    await fs.writeFile(scriptPath, injectedContent, 'utf8')
  } catch (error) {
    throw new Error(`Failed to inject payload: ${error.message}`)
  }
}

export function createInjector({ payloadsPath, backupsPath }) {
  if (!payloadsPath || !backupsPath) {
    throw new Error('createInjector requires payloadsPath and backupsPath')
  }

  async function createBackup(asarPath) {
    console.log(`📦 Creating backup for: ${asarPath}`)

    if (!existsSync(asarPath)) {
      throw new Error(`Cannot create backup: ASAR file not found at ${asarPath}`)
    }

    await ensureDirectory(backupsPath)

    const hash = hashPath(asarPath)
    const timestamp = Date.now()
    const backupName = `${basename(asarPath)}_${hash}_${timestamp}.backup`
    const backupPath = join(backupsPath, backupName)

    await fs.copyFile(asarPath, backupPath)
    console.log(`✅ Created backup at: ${backupPath}`)

    return backupPath
  }

  async function getPassthroughPayload() {
    const passthroughPath = join(payloadsPath, 'passthrough.js')
    if (!existsSync(passthroughPath)) {
      throw new Error(
        'Passthrough payload not found. Please ensure passthrough.js exists in the payloads directory.'
      )
    }
    return fs.readFile(passthroughPath, 'utf8')
  }

  // Core injection step shared by every entry point: extract, prepend the
  // payload to the target script, back up the original ASAR, then repack.
  async function injectContent(payloadContent, targetPath, customTarget = null) {
    if (!targetPath || !existsSync(targetPath)) {
      throw new Error(`Injection target not found: ${targetPath}`)
    }
    if (!payloadContent || !payloadContent.trim()) {
      throw new Error('Payload content is empty')
    }

    // Unpacked apps (a directory with no app.asar, or a bare main script) are
    // injected directly on disk with no extract/repack.
    const stat = statSync(targetPath)
    if (stat.isDirectory()) {
      return injectUnpacked(payloadContent, targetPath, customTarget)
    }
    if (!targetPath.endsWith('.asar')) {
      return injectUnpacked(payloadContent, dirname(targetPath), basename(targetPath))
    }

    let extractDir = null
    try {
      extractDir = await extractAsar(targetPath)
      console.log(`📂 Extracted ASAR to: ${extractDir}`)

      const pkg = await readPackageJson(extractDir)
      let mainScript
      if (customTarget) {
        mainScript = customTarget
        console.log(`🔍 Using custom target path: ${mainScript}`)
      } else {
        mainScript = await findMainScript(extractDir)
        console.log(`🎯 Found main script: ${mainScript}`)
      }

      const esm = isEsmTarget(pkg, mainScript)
      const content = esm ? ESM_REQUIRE_SHIM + '\n' + payloadContent : payloadContent

      const scriptPath = join(extractDir, mainScript)
      await injectPayloadIntoScript(scriptPath, content)
      console.log(`💉 Injected payload into: ${mainScript}${esm ? ' (ESM shim added)' : ''}`)

      const backupPath = await createBackup(targetPath)

      await repackAsar(extractDir, targetPath)
      console.log(`📦 Repacked ASAR: ${targetPath}`)

      return {
        success: true,
        mode: 'asar',
        injectedFile: mainScript,
        injectedPath: targetPath,
        esm,
        backupPath,
        message: 'Payload injected successfully'
      }
    } catch (error) {
      console.error(`❌ Injection failed: ${error.message}`)
      throw error
    } finally {
      if (extractDir) {
        try {
          await fs.rm(extractDir, { recursive: true, force: true })
        } catch {
          console.warn(`Warning: Could not cleanup temp directory: ${extractDir}`)
        }
      }
    }
  }

  // Inject into an unpacked app: prepend the payload to its main script on disk,
  // backing up just that file. No asar involved.
  async function injectUnpacked(payloadContent, appRoot, customTarget = null) {
    const pkg = await readPackageJson(appRoot)
    const mainScript = customTarget || (await findMainScript(appRoot))
    const scriptPath = join(appRoot, mainScript)
    if (!existsSync(scriptPath)) {
      throw new Error(`Main script not found in unpacked app: ${mainScript}`)
    }

    const esm = isEsmTarget(pkg, mainScript)
    const content = esm ? ESM_REQUIRE_SHIM + '\n' + payloadContent : payloadContent

    // Back up the entry file itself, keyed by its own path, so restoreBackup
    // validates and restores it exactly as it does for an asar.
    const backupPath = await createBackup(scriptPath)
    await injectPayloadIntoScript(scriptPath, content)
    console.log(`💉 Injected into unpacked app: ${mainScript}${esm ? ' (ESM shim added)' : ''}`)

    return {
      success: true,
      mode: 'unpacked',
      injectedFile: mainScript,
      injectedPath: scriptPath,
      esm,
      backupPath,
      message: 'Payload injected into unpacked app successfully'
    }
  }

  async function injectPayload(payloadPath, asarPath, customTarget = null) {
    if (!existsSync(payloadPath)) {
      throw new Error(`Payload file not found: ${payloadPath}`)
    }
    const payloadContent = await fs.readFile(payloadPath, 'utf8')
    return injectContent(payloadContent, asarPath, customTarget)
  }

  // Template the hook with a fresh control token and inject it. The token is
  // returned so the caller can authenticate to the target's control server.
  async function injectHook(config = {}) {
    const {
      asarPath,
      uuid,
      token = generateToken(),
      debugPort = 10100,
      debugHost = '127.0.0.1',
      callHomeHost = '127.0.0.1',
      callHomePort = 5666,
      callHomeInterval = 60000,
      jobTimeout = 10000,
      enableCallHome = true,
      enableFleet = false,
      fleetHost = callHomeHost,
      fleetPort = callHomePort,
      inspectChildren = false,
      inspectBase = 9500,
      customTarget = null
    } = config

    if (!asarPath || !uuid) {
      throw new Error('asarPath and uuid are required')
    }

    const templateVars = {
      APP_UUID: uuid,
      AUTH_TOKEN: token,
      DEBUG_PORT: debugPort,
      DEBUG_HOST: debugHost,
      CALL_HOME_HOST: callHomeHost,
      CALL_HOME_PORT: callHomePort,
      CALL_HOME_INTERVAL: callHomeInterval,
      JOB_TIMEOUT: jobTimeout,
      ENABLE_CALL_HOME: enableCallHome ? 'true' : 'false',
      ENABLE_FLEET: enableFleet ? 'true' : 'false',
      FLEET_HOST: fleetHost,
      FLEET_PORT: fleetPort,
      INSPECT_CHILDREN: inspectChildren ? 'true' : 'false',
      INSPECT_BASE: inspectBase
    }

    const code = templatePayload(hook.code, templateVars)
    const result = await injectContent(code, asarPath, customTarget)
    return { ...result, uuid, token }
  }

  async function setupInjection(asarPath) {
    const payload = await getPassthroughPayload()
    const result = await injectContent(payload, asarPath)
    return { ...result, asarPath, message: 'ASAR extracted and payload injected successfully' }
  }

  async function createPayload(name, content, category = 'custom') {
    await ensureDirectory(payloadsPath)

    const categoryDir = join(payloadsPath, category)
    await ensureDirectory(categoryDir)

    const fileName = name.endsWith('.js') ? name : `${name}.js`
    const payloadPath = join(categoryDir, fileName)

    if (existsSync(payloadPath)) {
      throw new Error(`Payload already exists: ${fileName}`)
    }

    await fs.writeFile(payloadPath, content, 'utf8')

    return {
      success: true,
      path: payloadPath,
      relativePath: join(category, fileName),
      message: 'Payload created successfully'
    }
  }

  async function listPayloads() {
    if (!existsSync(payloadsPath)) {
      return { payloads: [], count: 0 }
    }

    const payloads = []

    async function scanDirectory(dir, relativePath = '') {
      const entries = await fs.readdir(dir, { withFileTypes: true })

      for (const entry of entries) {
        const fullPath = join(dir, entry.name)
        const relativeFilePath = relativePath ? join(relativePath, entry.name) : entry.name

        if (entry.isDirectory()) {
          await scanDirectory(fullPath, relativeFilePath)
        } else {
          const stats = await fs.stat(fullPath)
          payloads.push({
            name: entry.name,
            path: fullPath,
            relativePath: relativeFilePath,
            category: relativePath || 'root',
            size: stats.size,
            modified: stats.mtime,
            isJavaScript: entry.name.endsWith('.js')
          })
        }
      }
    }

    await scanDirectory(payloadsPath)

    payloads.sort((a, b) => {
      if (a.category !== b.category) {
        return a.category.localeCompare(b.category)
      }
      return a.name.localeCompare(b.name)
    })

    return { success: true, payloads, count: payloads.length }
  }

  async function listBackups(asarPath = null) {
    if (!existsSync(backupsPath)) {
      return { backups: [], count: 0 }
    }

    const entries = await fs.readdir(backupsPath)
    const backups = []

    for (const entry of entries) {
      if (!entry.endsWith('.backup')) continue

      const fullPath = join(backupsPath, entry)
      const stats = await fs.stat(fullPath)

      const parts = entry.replace('.backup', '').split('_')
      if (parts.length >= 3) {
        const timestamp = parseInt(parts[parts.length - 1])
        const hash = parts[parts.length - 2]
        const originalName = parts.slice(0, -2).join('_')

        const backup = {
          name: entry,
          path: fullPath,
          originalName,
          hash,
          timestamp,
          created: new Date(timestamp),
          size: stats.size
        }

        if (!asarPath || hash === hashPath(asarPath)) {
          backups.push(backup)
        }
      }
    }

    backups.sort((a, b) => b.timestamp - a.timestamp)

    return { success: true, backups, count: backups.length }
  }

  async function restoreBackup(backupPath, asarPath) {
    if (!existsSync(backupPath)) {
      throw new Error(`Backup file not found: ${backupPath}`)
    }

    const backupName = basename(backupPath)
    const parts = backupName.replace('.backup', '').split('_')
    if (parts.length >= 3) {
      const backupHash = parts[parts.length - 2]
      const asarHash = hashPath(asarPath)

      if (backupHash !== asarHash) {
        throw new Error('Backup does not match target ASAR file')
      }
    } else {
      throw new Error('Invalid backup file format')
    }

    await fs.copyFile(backupPath, asarPath)
    // The archive at this path has changed on disk; drop any cached header.
    uncache(asarPath)

    return { success: true, message: 'ASAR restored from backup successfully' }
  }

  async function deleteBackup(backupPath) {
    if (!existsSync(backupPath)) {
      throw new Error(`Backup file not found: ${backupPath}`)
    }

    await fs.unlink(backupPath)

    return { success: true, message: 'Backup deleted successfully' }
  }

  return {
    injectContent,
    injectPayload,
    injectHook,
    setupInjection,
    createPayload,
    listPayloads,
    listBackups,
    restoreBackup,
    deleteBackup,
    createBackup
  }
}

export { templatePayload, generateToken }
