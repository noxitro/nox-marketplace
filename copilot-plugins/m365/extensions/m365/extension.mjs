// Copilot extension: /m365 opens a screen (a canvas in the GitHub Copilot app and the Copilot
// CLI, a browser page where the host has none) from which questions go to the Microsoft 365 Copilot desktop window through UI
// Automation, with a summary of the session's conversation, and the replies come back. The
// window is brought to the front only once the user has paused at the keyboard and mouse.
// Sent by hand instead, a question is copied for the user to paste into Microsoft 365 Copilot
// in a browser, and the reply comes back the same way: no window is touched.
// Everything runs in this process; the Copilot model is called only when the user hands a reply
// to it with the button for that.

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CANVAS_TITLE, COMMAND_DESCRIPTION, canvasDeclaration, createOpenCommand } from './lib/command.mjs'
import { createDriver } from './lib/driver.mjs'
import { createEngine } from './lib/engine.mjs'
import { canvasOptions, hideToken, joinOptions, joinWithCanvas, loadSdk, openBrowser } from './lib/host.mjs'
import { loadConfig } from './lib/options.mjs'
import { createScreen } from './lib/screen.mjs'

const sdk = await loadSdk((name) => import(name))
const config = loadConfig(process.env)
const uiDir = join(dirname(fileURLToPath(import.meta.url)), 'ui')

let session
let declared = false
// The engine reads the session lazily, so it can exist before joinSession returns.
const sessionView = {
  log: (...args) => session.log(...args),
  getEvents: () => session.getEvents(),
  send: (options) => session.send(options),
}
let screen
const engine = createEngine({
  session: sessionView,
  call: createDriver({ driver: config.driver }),
  config,
  onChange: (entry) => screen?.entryChanged(entry),
})
screen = createScreen({ engine, config, uiDir })

const commands = [
  {
    name: 'm365',
    description: COMMAND_DESCRIPTION,
    handler: createOpenCommand({ getSession: () => session, screen, declared: () => declared, browser: config.browser, openBrowser }),
  },
]

// The canvas is declared only where the SDK can (createCanvas is experimental).
let canvas = null
if (typeof sdk.createCanvas === 'function') {
  try {
    canvas = sdk.createCanvas({
      ...canvasDeclaration(),
      open: async (ctx) => {
        const { url } = await screen.ensureServer()
        if (typeof ctx?.input?.q === 'string' && ctx.input.q.trim()) screen.prefill(ctx.input.q.trim())
        return { title: CANVAS_TITLE, url }
      },
    })
  } catch {
    canvas = null
  }
}

const joined = await joinWithCanvas(sdk.joinSession, joinOptions(commands), canvas ? canvasOptions(canvas) : null)
session = joined.session
declared = joined.canvases
if (joined.error) {
  session
    .log(`m365: 画面のパネル(canvas)を用意できませんでした(${hideToken(String(joined.error?.message ?? joined.error).split('\n')[0])})。/m365 はブラウザーで開きます。`, { level: 'warning' })
    .catch(() => {})
}

