// The m365 screen as the extension sees it: the server behind the page, what the page may ask
// the engine for, and the question /m365 <question> hands over to the page.

import { Busy, STAGES, Stop } from './engine.mjs'
import { openM365 as defaultOpenM365 } from './host.mjs'
import { startServer as defaultStartServer } from './server.mjs'

/**
 * @param engine       createEngine() result
 * @param config       loadConfig() result (defaults the page starts with)
 * @param uiDir        folder of the page
 * @param startServer  injectable for tests
 * @param openM365     opens Microsoft 365 Copilot on the web (injectable for tests)
 */
export function createScreen({ engine, config, uiDir, startServer = defaultStartServer, openM365 = defaultOpenM365 }) {
  let server = null
  let starting = null
  // A question from /m365 <question> that no page has taken yet.
  let pending = null
  let prefillSeq = 0

  // The page shows Stop messages as they are; anything else is a fault of ours.
  const guard = (fn) => async (body) => {
    try {
      return await fn(body ?? {})
    } catch (error) {
      if (error instanceof Stop) throw Object.assign(new Error(error.message), { userMessage: error.message, busy: error instanceof Busy })
      throw error
    }
  }

  const routes = {
    ask: guard(async (body) => {
      const { entry } = engine.ask(body)
      return { entry }
    }),
    // Sending by hand: the prompt for the clipboard, the reply the user brings back, calling it
    // off, and opening Microsoft 365 Copilot in the browser (always the same page).
    copy: guard((body) => engine.copy(body)),
    paste: guard((body) => engine.paste(body)),
    withdraw: guard((body) => engine.withdraw(body)),
    open: guard(() => openM365()),
    preview: guard((body) => engine.preview(body)),
    profiles: guard(() => engine.profiles()),
    files: guard(() => engine.files()),
    save: guard((body) => engine.save(body)),
    handoff: guard((body) => engine.handOff(body)),
    inspect: guard(() => engine.inspect()),
    now: guard(async () => ({ ok: await engine.sendNow() })),
    cancel: guard(async () => ({ ok: await engine.cancel() })),
  }

  const snapshot = () => {
    const prefill = pending
    pending = null
    return {
      entries: engine.entries(),
      busy: engine.busy(),
      stages: STAGES,
      defaults: {
        noLog: Boolean(config.noLog),
        historyFile: Boolean(config.historyFile),
        idleSec: Math.round(config.idleMs / 1000),
        method: config.method === 'manual' ? 'manual' : 'auto',
      },
      prefill,
    }
  }

  async function ensureServer() {
    if (server) return server
    starting ??= startServer({ uiDir, routes, snapshot }).then(
      (s) => (server = s),
      (error) => {
        starting = null
        throw error
      }
    )
    return starting
  }

  return {
    ensureServer,
    /** Report a change to a question's entry to every open page. */
    entryChanged: (entry) => server?.broadcast('entry', entry),
    /**
     * Put `text` in the page's question box: now if a page is open, else when one opens.
     * `notice` is shown beside it.
     */
    prefill(text, notice = '') {
      const value = { seq: ++prefillSeq, text, notice }
      pending = value
      if (server && server.broadcast('prefill', value) > 0) pending = null
    },
    close: () => server?.close(),
  }
}
