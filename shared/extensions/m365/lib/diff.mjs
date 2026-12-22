// The changes in the session's working folder, as `git diff` shows them, for a question about
// them (a review, a summary of the work). Everything here reads the repository: nothing is
// staged, committed or written.
//
// What goes in:
//   - every change to a tracked file since the last commit (staged or not), one section per file;
//   - files git does not track yet and does not ignore, shown as new files;
//   - nothing from files whose names say they hold secrets (.env, keys, certificates): those
//     are listed by name only, also when the change renames such a file;
//   - nothing from outside the repository: links are named, not followed.
// When the whole does not fit in `maxChars`, files are taken in order until it is full; the
// file that crosses the line is cut, and the rest are named without their content.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

/** Names of files whose content never goes out. Compared with the path from the repository root. */
const SECRET = /(^|\/)(\.env(\..*)?|\.npmrc|\.pypirc|\.netrc|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets?\.(json|ya?ml|toml))$|\.(pem|key|pfx|p12|keystore|jks)$/i
/** Untracked files above this size are named, not shown. */
const UNTRACKED_MAX_BYTES = 200_000
/** How many names of files left out are written out; the rest are only counted. */
export const MAX_NAMES = 30

const decoder = new TextDecoder('utf-8', { fatal: true })

// Said on the command line, whatever the user's or the repository's git configuration says:
// splitDiff() reads the names from the "a/" and "b/" headers.
const DIFF_OPTIONS = ['--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '--submodule=short', '-M']

/**
 * Run git in `cwd`. Resolves to stdout; rejects when git fails or is missing. Looking must not
 * write the index: that takes its lock, and a `git add` elsewhere would fail meanwhile.
 */
export function runGit(args, cwd) {
  return new Promise((resolve, reject) => {
    const options = { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 15_000, env: { ...process.env, LC_ALL: 'C' } }
    execFile('git', ['-c', 'core.quotepath=off', '-c', 'diff.autoRefreshIndex=false', ...args], options, (error, stdout) =>
      error ? reject(error) : resolve(stdout)
    )
  })
}

/** Why git gave nothing, in words for the user. */
function gitProblem(error, cwd) {
  const message = String(error?.message ?? error)
  if (/not a git repository/i.test(message)) return '作業フォルダが git のリポジトリではありません'
  if (error?.code === 'ENOENT') return existsSync(cwd) ? 'git が見つかりません(インストールと PATH を確かめてください)' : '作業フォルダが見つかりません'
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return '変更が大きすぎて読めません'
  if (error?.killed) return 'git の処理が時間内に終わりませんでした'
  const lines = message.split('\n').filter(Boolean)
  return `git で変更を読めませんでした: ${lines.find((l) => /^(fatal|error):/.test(l)) ?? lines[0] ?? ''}`
}

const ESCAPES = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\' }

/** A name as a diff header writes it: quoted when it holds special characters. null: unreadable. */
function headerName(line) {
  const text = line.replace(/\t$/, '') // git ends a name with a space in it with a tab, quoted or not
  if (!text.startsWith('"')) return text
  if (!/^"(?:[^"\\]|\\.)*"$/su.test(text)) return null
  const bytes = []
  for (const m of text.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/gsu)) {
    if (m[1]) bytes.push(Buffer.from([Number.parseInt(m[1], 8)]))
    else bytes.push(Buffer.from(m[2] ? (ESCAPES[m[2]] ?? m[2]) : m[3]))
  }
  return Buffer.concat(bytes).toString('utf8')
}

/** The two names in "diff --git a/x b/x", which are the same wherever no other header line names them. */
function gitLineName(rest) {
  if (rest.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*") /.exec(rest)
    return m ? headerName(m[1]).slice(2) : null
  }
  const half = (rest.length - 1) / 2
  const name = rest.slice(2, half)
  return Number.isInteger(half) && rest === `a/${name} b/${name}` ? name : null
}

/**
 * `git diff` output -> [{ path, oldPath, text }], one per file. `path` is null when the
 * header cannot be read; `oldPath` differs from it only for a renamed (or copied) file.
 */
export function splitDiff(text) {
  const out = []
  // Only a line feed starts a header: a lone carriage return can be part of a file's line.
  for (const part of text.split(/\n(?=diff --)/)) {
    if (!part.startsWith('diff --git ')) continue
    const lines = part.split('\n')
    const end = lines.findIndex((l) => l.startsWith('@@'))
    const header = end === -1 ? lines : lines.slice(0, end)
    // A file that was only touched: nothing in it changed.
    if (header.filter(Boolean).length === 1) continue
    const named = (...starts) => {
      for (const start of starts) {
        const line = header.find((l) => l.startsWith(start))
        if (line === undefined) continue
        const name = headerName(line.slice(start.length))
        if (name === null) return null
        if (/^(---|\+\+\+) /.test(start)) {
          if (name === '/dev/null') continue
          return /^[ab]\//.test(name) ? name.slice(2) : null
        }
        return name
      }
      return undefined
    }
    const from = named('rename from ', 'copy from ', '--- ')
    const to = named('rename to ', 'copy to ', '+++ ')
    // Added, deleted: one name. Neither line (a binary file, a mode): the first line has it.
    const both = from === undefined && to === undefined ? gitLineName(lines[0].slice('diff --git '.length)) : undefined
    const readable = from !== null && to !== null && both !== null
    const path = readable ? (to ?? from ?? both) : null
    out.push({ path, oldPath: readable ? (from ?? path) : null, text: part.replace(/\n+$/, '') })
  }
  return out
}

const PLAIN_KEY = /^(api_?version|kind|name|namespace|app|type|version|image|env|environment)$/i
const PLAIN_VALUE = /^(|[{[|>&]\S*|true|false|null|none|yes|no|on|off|\d{1,5}|v\d\w*|localhost|dev|development|test|staging|prod|production)$/i

/**
 * The lines of `text` that say something of their own. Not what any configuration file can
 * hold: a brace, a key without a value, `version: 1`, a comment in words.
 */
function tellingLines(text) {
  return text.split('\n').map((l) => l.trim()).filter((line) => {
    if (line.length < 4 || !/[\p{L}\p{N}]/u.test(line) || /^\[[^\]]*\]$/.test(line)) return false
    const bare = line.replace(/^(#|\/\/|;|--\s)\s*/, '')
    const pair = /^(?:-\s+|export\s+)?["']?([\w.-]+)["']?\s*[:=]\s*(.*)$/.exec(bare)
    if (!pair) return bare === line
    return !PLAIN_KEY.test(pair[1]) && !PLAIN_VALUE.test(pair[2].replace(/,$/, '').replace(/^(["'])(.*)\1$/, '$2').trim())
  })
}

/** The lines a section adds. */
function addedText(section) {
  const lines = section.split('\n')
  const start = lines.findIndex((l) => l.startsWith('@@'))
  return start === -1 ? '' : lines.slice(start).filter((l) => l.startsWith('+')).map((l) => l.slice(1)).join('\n')
}

/** An untracked file as the section `git diff` would give it. */
function newFileSection(path, text) {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n')
  return `diff --git a/${path} b/${path}\nnew file (git にまだ追加されていないファイル)\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}`
}

/**
 * What a path is, without opening it: its size, whether it is a file at all, and where it
 * really is, relative to the repository (null: outside; a folder on the way can be a link that
 * git does not see as one, and reads through). Rejects when there is nothing at the path.
 */
async function lookAt(root, path) {
  const abs = join(root, path)
  const s = await lstat(abs)
  const kind = s.isSymbolicLink() ? 'link' : s.isFile() ? 'file' : 'other'
  if (kind !== 'file') return { kind, size: 0, real: null }
  const rel = relative(await realpath(root), await realpath(abs))
  const outside = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
  return { kind, size: s.size, real: outside ? null : rel.split(sep).join('/') }
}

/**
 * Collect the changes under `cwd`. Returns
 *   { available: false, reason }                         not a repository, or git is missing
 *   { available: true, root, files, text, chars, totalChars, atLeast, truncated, omitted, held }
 * `files` lists what is in `text`: { path, chars, cut, untracked }. `omitted` names the files
 * left out for room, `held` those left out because their names say they hold secrets. Once
 * the room is used up, new files are not read any more: `totalChars` is then a lower bound
 * (`atLeast`).
 */
export async function collectDiff(cwd, { maxChars, git = runGit, read = readFile, look = lookAt } = {}) {
  let root
  const sections = []
  const held = []
  const named = [] // files named without content (binary, too large, a link, unreadable)
  let totalChars = 0
  let atLeast = false
  // What was in the files held back that are gone: it may have moved to another file, and git
  // does not always say so (not staged, too little the same, split over two files).
  const gone = new Map() // line -> the name it was under
  const wasIn = async (path, object) => {
    const text = await git(['cat-file', 'blob', object], root).catch(() => '')
    for (const line of tellingLines(text)) gone.set(line, path)
  }
  const len = (t) => [...t].length
  const add = (path, text, untracked) => {
    const from = gone.size ? tellingLines(addedText(text)).map((l) => gone.get(l)).find(Boolean) : undefined
    if (from) return void held.push(`${path}(${from} と同じ行を含む)`)
    const chars = len(text)
    totalChars += chars
    sections.push({ path, text, chars, untracked })
  }
  try {
    root = (await git(['rev-parse', '--show-toplevel'], cwd)).trim()
    let tracked
    const hasHead = await git(['rev-parse', '--verify', '--quiet', 'HEAD'], root).then(() => true, () => false)
    if (hasHead) tracked = await git(['diff', 'HEAD', ...DIFF_OPTIONS], root)
    // A repository without a commit yet: what is staged, then what is not.
    else tracked = `${await git(['diff', '--cached', ...DIFF_OPTIONS], root)}\n${await git(['diff', ...DIFF_OPTIONS], root)}`
    const shown = []
    for (const s of splitDiff(tracked)) {
      // Without its name there is no telling what a file holds: keep it back.
      if (s.path === null) held.push('(名前を読み取れないファイル)')
      else if (SECRET.test(s.path) || SECRET.test(s.oldPath)) {
        held.push(s.oldPath === s.path ? s.path : `${s.oldPath} → ${s.path}`)
        if (SECRET.test(s.oldPath) && /^(deleted file mode|rename from) /m.test(s.text.split('\n@@')[0])) await wasIn(s.oldPath, `HEAD:${s.oldPath}`)
      } else shown.push(s)
    }
    // Gone from the folder but not from the index, which can hold what was never committed.
    for (const path of (await git(['ls-files', '--deleted', '-z'], root)).split('\0')) if (SECRET.test(path)) await wasIn(path, `:0:${path}`)
    for (const s of shown) {
      // Past the limit only names go, so there is nothing to look at.
      const at = totalChars > maxChars ? null : await look(root, s.path).catch((error) => (/^ENO(ENT|TDIR)$/.test(error?.code) ? null : { kind: 'file', real: null }))
      if (at?.kind === 'file' && at.real === null) named.push(`${s.path}(リポジトリの外にあるため中身は省略)`)
      else if (at?.kind === 'file' && SECRET.test(at.real)) held.push(s.path)
      else add(s.path, s.text, false)
    }
    const others = (await git(['ls-files', '--others', '--exclude-standard', '-z'], root)).split('\0').filter(Boolean)
    for (const path of others) {
      if (SECRET.test(path)) {
        held.push(path)
        continue
      }
      // Nothing more fits: the rest is named without being read.
      if (totalChars > maxChars) {
        atLeast = true
        sections.push({ path, text: null, chars: 0, untracked: true })
        continue
      }
      try {
        const { kind, size, real } = await look(root, path)
        if (kind === 'link') named.push(`${path}(リンクのため中身は省略)`)
        else if (kind !== 'file') named.push(`${path}(ファイルでないため中身は省略)`)
        else if (real === null) named.push(`${path}(リポジトリの外にあるため中身は省略)`)
        else if (SECRET.test(real)) held.push(path)
        else if (size > UNTRACKED_MAX_BYTES) named.push(`${path}(大きいため中身は省略)`)
        else {
          const bytes = await read(join(root, path))
          if (bytes.subarray(0, 8192).includes(0)) throw new Error('binary')
          add(path, newFileSection(path, decoder.decode(bytes)), true)
        }
      } catch {
        named.push(`${path}(テキストとして読めないため中身は省略)`)
      }
    }
  } catch (error) {
    return { available: false, reason: gitProblem(error, root ?? cwd) }
  }

  const files = []
  const omitted = []
  const parts = []
  let used = 0
  for (const s of sections) {
    const { chars } = s
    if (s.text !== null && !omitted.length && used + chars <= maxChars) {
      parts.push(s.text)
      files.push({ path: s.path, chars, cut: false, untracked: s.untracked })
      used += chars
      continue
    }
    // Cut the file that crosses the line, if a useful part of it fits; name the rest.
    const room = maxChars - used
    if (s.text !== null && !omitted.length && room >= 400) {
      const kept = [...s.text].slice(0, room - 60).join('').replace(/\n[^\n]*$/, '')
      parts.push(`${kept}\n…(このファイルの残り ${chars - len(kept)} 文字は省略)`)
      files.push({ path: s.path, chars: len(kept), cut: true, untracked: s.untracked })
      used = maxChars
      omitted.push(null)
      continue
    }
    omitted.push(s.path)
  }
  const left = omitted.filter(Boolean)
  return {
    available: true,
    root,
    files,
    text: parts.join('\n\n'),
    chars: len(parts.join('\n\n')),
    totalChars,
    atLeast,
    truncated: files.some((f) => f.cut) || left.length > 0,
    omitted: [...left, ...named],
    held,
  }
}

/** A fence that no run of backticks in `text` can close. */
function fence(text) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length))
  return '`'.repeat(longest + 1)
}

/** The first names of a list that can be thousands long, and how many more there are. */
export function nameList(names) {
  const more = names.length - MAX_NAMES
  return `${names.slice(0, MAX_NAMES).join('、')}${more > 0 ? `、ほか ${more} ファイル` : ''}`
}

/** The prompt section that carries the changes. '' when there is nothing to show. */
export function diffBlock(diff) {
  if (!diff?.available) return ''
  const notes = []
  if (diff.truncated) notes.push(`長いため切り詰めています(全体 ${diff.totalChars} 文字${diff.atLeast ? '以上' : ''}のうち ${diff.chars} 文字)`)
  if (diff.omitted.length) notes.push(`中身を載せていないファイル: ${nameList(diff.omitted)}`)
  if (diff.held.length) notes.push(`機密を含みうるため載せていないファイル: ${nameList(diff.held)}`)
  if (!diff.files.length) return notes.length ? `作業フォルダの変更(git diff):\n${notes.map((n) => `- ${n}`).join('\n')}` : ''
  const f = fence(diff.text)
  const head = `作業フォルダの変更(git diff。最後のコミットからの差分と、git にまだ追加されていないファイル。${diff.files.length} ファイル):`
  return [head, ...notes.map((n) => `- ${n}`), `${f}diff\n${diff.text}\n${f}`].join('\n')
}
