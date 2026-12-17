// What differs between the hosts the extension runs in: the name of the SDK, whether canvases
// can be declared and opened, and how to open the screen where they cannot.

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

// The SDK's import name. Copilot CLI 1.0.113 and later hand it out as @microsoft/copilot-sdk;
// earlier versions and some GitHub Copilot app runtimes as @github/copilot-sdk. A host
// redirects only one of the two, so the newer name is tried first.
export const SDK_NAMES = ['@microsoft/copilot-sdk/extension', '@github/copilot-sdk/extension']

/** Import the first SDK name that resolves. Only a missing package moves on to the next. */
export async function loadSdk(load, names = SDK_NAMES) {
  const missing = []
  for (const name of names) {
    try {
      return await load(name)
    } catch (error) {
      const pkg = name.split('/').slice(0, 2).join('/')
      if (error?.code !== 'ERR_MODULE_NOT_FOUND' || !String(error?.message ?? '').includes(pkg)) throw error
      missing.push(name)
    }
  }
  throw new Error(`Copilot の拡張の SDK が見つかりません(${missing.join('、')})。`)
}

// Slash commands live in `commands` for @github/copilot-sdk and in `interaction.commands` for
// @microsoft/copilot-sdk; each ignores the other, so both get them.
export const joinOptions = (commands) => ({ commands, interaction: { commands } })

// The canvases option is typed as { definitions: [...] } but documented as an array: an array
// that also has `definitions` reads the same either way.
export const canvasOptions = (...canvases) => Object.assign([...canvases], { definitions: [...canvases] })

/**
 * joinSession with the canvas declared; when the host refuses that, join again without it so
 * that the command still works. Returns { session, canvases: whether declared, error }.
 */
export async function joinWithCanvas(join, options, canvases) {
  if (!canvases) return { session: await join(options), canvases: false, error: null }
  try {
    return { session: await join({ ...options, canvases }), canvases: true, error: null }
  } catch (error) {
    return { session: await join(options), canvases: false, error }
  }
}

/** Whether the screen can open as a canvas of the host. */
export const canOpenCanvas = (session, declared) =>
  Boolean(declared && session?.capabilities?.ui?.canvases === true && typeof session?.rpc?.canvas?.open === 'function')

const system32 = (exe, env) => join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', exe)

/** The command that opens `url` (this screen's own, nothing else) in the default browser. */
export function browserCommand(url, platform = process.platform, env = process.env) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(url ?? '')) return null
  if (platform === 'win32') return { cmd: system32('rundll32.exe', env), args: ['url.dll,FileProtocolHandler', url] }
  if (platform === 'darwin') return { cmd: '/usr/bin/open', args: [url] }
  if (platform === 'linux' || platform.endsWith('bsd')) return { cmd: 'xdg-open', args: [url] }
  return null
}

/** Microsoft 365 Copilot on the web: the one page the extension opens besides its own. */
export const M365_URL = 'https://m365.cloud.microsoft/chat'

/**
 * The command that opens Microsoft 365 Copilot on the web: in Microsoft Edge where it is
 * installed, else in the default browser. Only M365_URL, never anything the question holds.
 * `edge` says which.
 */
export function m365Command(platform = process.platform, env = process.env, exists = existsSync) {
  if (platform === 'win32') {
    const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean)
    const edge = roots.map((root) => join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find((path) => exists(path))
    if (edge) return { cmd: edge, args: [M365_URL], edge: true }
    return { cmd: system32('rundll32.exe', env), args: ['url.dll,FileProtocolHandler', M365_URL], edge: false }
  }
  if (platform === 'darwin') {
    if (exists('/Applications/Microsoft Edge.app')) return { cmd: '/usr/bin/open', args: ['-a', 'Microsoft Edge', M365_URL], edge: true }
    return { cmd: '/usr/bin/open', args: [M365_URL], edge: false }
  }
  if (platform === 'linux' || platform.endsWith('bsd')) return { cmd: 'xdg-open', args: [M365_URL], edge: false }
  return null
}

/** Open Microsoft 365 Copilot on the web. Resolves { opened, edge }. */
export async function openM365() {
  const c = m365Command()
  return { opened: await launch(c), edge: Boolean(c?.edge) }
}

/** Open `url` in the default browser, without a shell. Resolves true once it started. */
export function openBrowser(url) {
  return launch(browserCommand(url))
}

/** Start `c` ({ cmd, args }) without a shell and without waiting for it. Resolves true once it started. */
function launch(c) {
  if (!c) return Promise.resolve(false)
  return new Promise((done) => {
    let child
    try {
      child = spawn(c.cmd, c.args, { stdio: 'ignore', detached: true, windowsHide: true })
    } catch {
      return done(false)
    }
    child.once('spawn', () => {
      child.unref()
      done(true)
    })
    child.once('error', () => done(false))
  })
}

/** The screen's URL carries its token; take it out of text that goes to the timeline. */
export const hideToken = (text) => String(text ?? '').replace(/(\/m365\/)[A-Za-z0-9_-]+/g, '$1…')
