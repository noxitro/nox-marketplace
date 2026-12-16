// What can be done with a reply once it is on the screen: write it to a file in the working
// folder (no model involved), or hand it to GitHub Copilot as a message of the session (which
// is a normal request to the Copilot model, made only when the user presses the button).

import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Why a path is refused, or a write failed, in words for the user. */
export class SaveError extends Error {}

const OPEN = '----- Microsoft 365 Copilot の返答(参考資料) -----'
const CLOSE = '----- 返答ここまで -----'
const HANDOFF_RE = new RegExp(`^([\\s\\S]*?)\\n\\n${escape(OPEN)}\\n([\\s\\S]*)\\n${escape(CLOSE)}$`)
/** What Copilot is asked to do when the user writes nothing. */
export const DEFAULT_INSTRUCTION = '次の内容を踏まえて、作業を進めてください。'

function escape(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** The message that hands `text` to GitHub Copilot. */
export function composeHandoff(instruction, text) {
  return `${instruction.trim() || DEFAULT_INSTRUCTION}\n\n${OPEN}\n${text.trim()}\n${CLOSE}`
}

/** The parts of a message composeHandoff() made, or null for any other message. */
export function parseHandoff(message) {
  const m = HANDOFF_RE.exec(message.trim())
  return m ? { instruction: m[1], text: m[2] } : null
}

/** A reply as file content: a reply that is one fenced block as a whole loses its fence. */
export function fileContent(reply) {
  const text = reply.replace(/\r\n?/g, '\n').trim()
  const m = /^(`{3,})[^\n`]*\n([\s\S]*)\n\1$/.exec(text)
  const body = m && !m[2].split('\n').some((line) => line.startsWith(m[1])) ? m[2] : text
  return `${body}\n`
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i

const inside = (base, path) => {
  const rel = relative(base, path)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * Where `path` points inside `base`. Throws SaveError for anything outside it, for git's own
 * folder, and for names Windows reads as something else (streams, devices, trailing dots).
 */
async function target(base, path) {
  const name = String(path ?? '').trim()
  if (!name) throw new SaveError('保存先のファイル名を入力してください。')
  if (isAbsolute(name) || /^[\\/]/.test(name) || /[<>:"|?*\u0000-\u001f]/.test(name))
    throw new SaveError('保存先は、作業フォルダからの相対パスで指定してください(< > : " | ? * は使えません)。')
  const parts = name.split(/[\\/]+/)
  if (!parts.at(-1)) throw new SaveError('ファイル名まで指定してください。')
  if (parts.some((p) => p !== '.' && p !== '..' && (/[. ]$/.test(p) || RESERVED.test(p))))
    throw new SaveError('その名前は使えません(末尾の点や空白、Windows の予約名)。')
  const root = await realpath(base).catch(() => {
    throw new SaveError('作業フォルダが見つかりません。')
  })
  const full = resolve(root, parts.join(sep))
  if (!inside(root, full)) throw new SaveError('作業フォルダの外には保存できません。')

  // A link on the way could lead out of the folder: judge the nearest folder that exists.
  let parent = dirname(full)
  const missing = []
  for (;;) {
    const real = await realpath(parent).catch(() => null)
    if (real) {
      parent = join(real, ...missing)
      break
    }
    missing.unshift(relative(dirname(parent), parent))
    parent = dirname(parent)
  }
  if (parent !== root && !inside(root, parent)) throw new SaveError('作業フォルダの外には保存できません。')
  const real = join(parent, relative(dirname(full), full))
  const shown = relative(root, real).split(sep)
  if (shown.some((p) => p.toLowerCase() === '.git')) throw new SaveError('.git の中には保存できません。')
  return { file: real, shown: shown.join('/') }
}

/**
 * Write `reply` to `path` under `base`. Returns { saved: true, path }, or { exists: true, path }
 * with nothing written when the file is there and `overwrite` is not set.
 */
export async function saveReply({ base, path, reply, overwrite = false }) {
  const { file, shown } = await target(base, path)
  const there = await lstat(file).catch(() => null)
  if (there && !there.isFile()) throw new SaveError(`${shown} は普通のファイルではないため、保存できません。`)
  if (there && !overwrite) return { exists: true, path: shown }
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, fileContent(reply), { encoding: 'utf8', flag: overwrite ? 'w' : 'wx' })
  } catch (error) {
    if (error?.code === 'EEXIST' && !overwrite) return { exists: true, path: shown }
    throw new SaveError(`${shown} に保存できませんでした(${error?.code ?? error?.message})。`)
  }
  return { saved: true, path: shown }
}
