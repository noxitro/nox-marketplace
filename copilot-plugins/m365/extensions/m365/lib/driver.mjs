// Runs the UI Automation driver (m365-uia.ps1) once per action. Requests and results travel
// through UTF-8 JSON files, so no prompt text ever passes through a command line or a
// console code page.

import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'm365-uia.ps1')

export class DriverError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/**
 * Run the script. `stageFile`, when given, is where the script says that it is waiting for
 * the user to pause ("waiting") or acting ("acting"). The time limit does not run while it
 * waits: that wait lasts as long as the user keeps typing, and is ended from the canvas.
 */
export function runProcess(file, args, timeoutMs, { stageFile = '', onStage } = {}) {
  return new Promise((resolve) => {
    let used = 0
    let stage = ''
    let killed = false
    const child = execFile(file, args, { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      clearInterval(timer)
      resolve({ error: killed ? Object.assign(error ?? new Error('timeout'), { killed: true }) : error, stdout, stderr })
    })
    const STEP = 250
    const timer = setInterval(async () => {
      if (stageFile) {
        const now = await readFile(stageFile, 'utf8').then((t) => t.trim(), () => '')
        if (now && now !== stage) {
          stage = now
          try {
            onStage?.(now)
          } catch {}
        }
      }
      if (stage !== 'waiting') used += STEP
      if (used >= timeoutMs && !killed) {
        killed = true
        child.kill()
      }
    }, STEP)
  })
}

/**
 * Create the function that performs one driver action.
 *
 * `driver` replaces the PowerShell script with a Node.js module whose default export takes
 * the request and returns the result. It exists so the extension can be exercised where
 * there is no Windows desktop. (It is imported, not spawned: inside Copilot CLI
 * `process.execPath` is the CLI itself, not Node.js.)
 */
export function createDriver({ driver, platform = process.platform }) {
  let replacement
  /**
   * `onStage` hears "waiting" while the driver waits for the user to pause, and "acting" once
   * it goes on (requests with `idleMs` and `stageFile` only).
   */
  return async function call(request, timeoutMs = 60_000, { onStage } = {}) {
    let result
    if (driver) {
      replacement ??= (await import(pathToFileURL(resolve(driver)).href)).default
      result = await replacement(request, { onStage })
    } else {
      if (platform !== 'win32') throw new DriverError('unsupported_platform', 'UI Automation は Windows でしか使えません。')
      result = await runScript(request, timeoutMs, onStage)
    }
    if (!result?.ok) throw new DriverError(result?.error ?? 'driver_error', result?.message ?? '不明なエラー')
    return result
  }
}

async function runScript(request, timeoutMs, onStage) {
  const dir = await mkdtemp(join(tmpdir(), 'm365-'))
  const requestFile = join(dir, 'request.json')
  const outFile = join(dir, 'result.json')
  try {
    await writeFile(requestFile, JSON.stringify(request), 'utf8')
    const { error, stderr } = await runProcess(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-RequestFile', requestFile, '-OutFile', outFile],
      timeoutMs,
      { stageFile: request.stageFile || '', onStage }
    )
    try {
      return JSON.parse((await readFile(outFile, 'utf8')).replace(/^\ufeff/, ''))
    } catch {
      const why = error?.killed ? '時間内に終わりませんでした' : (stderr || error?.message || '結果がありません').trim()
      throw new DriverError('driver_failed', `UI Automation ドライバを実行できませんでした: ${why}`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
