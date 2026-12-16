// The m365 screen: a small HTTP server on 127.0.0.1 that serves the page shown in the canvas
// (or a browser), takes its requests (fetch), and streams the progress of questions back
// (server-sent events).
//
// Other pages in the same browser and other local programs must not be able to read the
// replies or send questions, so:
// - every path starts with a token drawn anew each start (`/m365/<token>/`), which only the
//   canvas URL carries;
// - the Host header must name this server (a DNS name pointed at 127.0.0.1 does not pass);
// - requests that change something are POST with a JSON body, and an Origin header, when
//   there is one, must be this server's own.

import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize, sep } from 'node:path'

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
}

export const HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'",
}

const MAX_BODY = 1024 * 1024

/** Read a JSON body of at most MAX_BODY bytes. */
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('too large'), { status: 413 }))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
      } catch {
        reject(Object.assign(new Error('bad json'), { status: 400 }))
      }
    })
    req.on('error', reject)
  })
}

/**
 * @param uiDir   folder with index.html, app.js and style.css
 * @param routes  { [name]: async (body) => result } for POST /api/<name>; a thrown error with
 *                `userMessage` comes back as { error } with status 400 (409 with `busy`)
 * @param snapshot () => the state a page starts from (sent first on every event stream)
 * @param token   fixed only in tests
 */
export async function startServer({ uiDir, routes, snapshot, port = 0, token = randomBytes(18).toString('base64url') }) {
  const prefix = `/m365/${token}/`
  const clients = new Set()
  let actualPort = 0

  const send = (res, kind, payload) => res.write(`event: ${kind}\ndata: ${JSON.stringify(payload)}\n\n`)
  const json = (res, status, body) => {
    res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(body))
  }

  const server = createServer(async (req, res) => {
    const host = req.headers.host ?? ''
    const own = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]
    if (!own.includes(host)) return res.writeHead(421).end()
    const url = new URL(req.url ?? '/', `http://${host}`)
    if (!url.pathname.startsWith(prefix)) return res.writeHead(404).end()
    const rest = url.pathname.slice(prefix.length)

    if (rest.startsWith('api/')) {
      if (req.method !== 'POST') return res.writeHead(405).end()
      const origin = req.headers.origin
      if (origin !== undefined && !own.some((h) => origin === `http://${h}`)) return res.writeHead(403).end()
      if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return res.writeHead(415).end()
      const route = Object.hasOwn(routes, rest.slice(4)) ? routes[rest.slice(4)] : null
      if (!route) return res.writeHead(404).end()
      try {
        const body = await readJson(req)
        return json(res, 200, (await route(body)) ?? {})
      } catch (error) {
        if (error?.status) return res.writeHead(error.status).end()
        if (error?.userMessage) return json(res, error.busy ? 409 : 400, { error: error.userMessage })
        return json(res, 500, { error: String(error?.message ?? error) })
      }
    }

    if (req.method !== 'GET') return res.writeHead(405).end()
    if (rest === 'events') {
      res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' })
      res.write('retry: 2000\n\n')
      send(res, 'snapshot', snapshot())
      clients.add(res)
      req.on('close', () => clients.delete(res))
      return
    }

    const file = rest === '' ? 'index.html' : rest
    const full = normalize(join(uiDir, file))
    if (!full.startsWith(normalize(uiDir + sep)) || !TYPES[extname(full)]) return res.writeHead(404).end()
    try {
      const body = await readFile(full)
      res.writeHead(200, { ...HEADERS, 'Content-Type': TYPES[extname(full)] })
      res.end(body)
    } catch {
      res.writeHead(404).end()
    }
  })

  const heartbeat = setInterval(() => {
    for (const res of clients) res.write(': keep-alive\n\n')
  }, 15_000)
  heartbeat.unref()

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  actualPort = server.address().port

  return {
    url: `http://127.0.0.1:${actualPort}${prefix}`,
    /** Send an event to every open page. Returns how many there were. */
    broadcast: (kind, payload) => {
      for (const res of clients) send(res, kind, payload)
      return clients.size
    },
    close: () => {
      clearInterval(heartbeat)
      for (const res of clients) res.end()
      server.close()
    },
  }
}
