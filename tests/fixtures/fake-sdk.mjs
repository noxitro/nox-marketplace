// Stand-in for the Copilot extension SDK. joinSession() records the commands and canvases the
// extension registers and, once the extension has started, runs them and prints what it saw as
// JSON on stdout: for m365 it opens the canvas, fetches the page it points at and runs /m365
// with a question; for other extensions it runs each command with --help.
// M365_TEST_NO_CANVAS=1 makes joinSession refuse canvases, as a host without them would.
import { get } from 'node:http'

// One request on a connection of its own (no keep-alive socket left behind at exit).
const fetchPage = (url) =>
  new Promise((resolve, reject) => {
    get(url, { agent: false }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (body += c))
      res.on('end', () => resolve({ status: res.statusCode, text: body }))
    }).on('error', reject)
  })

export function createCanvas(definition) {
  return { ...definition }
}

export async function joinSession(config) {
  if (config.canvases && process.env.M365_TEST_NO_CANVAS === '1') throw new Error('unknown option: canvases')
  const logs = []
  const opened = []
  const session = {
    log: async (message, options = {}) => void logs.push({ message, ...options }),
    getEvents: async () => [],
  }
  if (config.canvases) {
    session.capabilities = { ui: { canvases: true } }
    session.rpc = { canvas: { open: async (params) => void opened.push(params) } }
  }
  const commands = config.commands ?? []
  setTimeout(async () => {
    const out = { commands: commands.map((c) => ({ name: c.name, description: c.description })) }
    const m365 = commands.find((c) => c.name === 'm365')
    if (!m365) {
      // Other extensions: run each command with --help and keep its last line.
      out.help = {}
      for (const c of commands) {
        await c.handler({ sessionId: 'test', command: `/${c.name} --help`, commandName: c.name, args: '--help' })
        out.help[c.name] = logs.at(-1)?.message
      }
      process.stdout.write(JSON.stringify(out))
      return
    }
    // m365: open its canvas, fetch the page it points at, and run /m365 with a question.
    const canvases = config.canvases?.definitions ?? []
    out.interaction = (config.interaction?.commands ?? []).map((c) => c.name)
    out.canvases = canvases.map((c) => ({ id: c.id, displayName: c.displayName }))
    if (canvases[0]) {
      const { url, title } = await canvases[0].open({ input: {} })
      const page = await fetchPage(url)
      out.page = { title, status: page.status, html: page.text.includes('<textarea id="question"') }
    }
    await m365.handler({ sessionId: 'test', command: '/m365 質問', commandName: 'm365', args: '質問' })
    out.opened = opened
    out.logs = logs
    // The screen's server would keep the process alive.
    process.stdout.write(JSON.stringify(out), () => process.exit(0))
  }, 0)
  return session
}
