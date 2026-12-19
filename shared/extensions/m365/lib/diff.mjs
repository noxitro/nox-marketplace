// The changes in the session's working folder, as `git diff` shows them, for a question about
// them (a review, a summary of the work). Everything here reads the repository: nothing is
// staged, committed or written.
//
// What goes in:
//   - every change to a tracked file since the last commit (staged or not), one section per file;
//   - files git does not track yet and does not ignore, shown as new files;
//   - nothing from files whose names say they hold secrets (.env, keys, certificates): those
//     are listed by name only.
// When the whole does not fit in `maxChars`, files are taken in order until it is full; the
// file that crosses the line is cut, and the rest are named without their content.

import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** Names of files whose content never goes out. Compared with the path from the repository root. */
const SECRET = /(^|\/)(\.env(\..*)?|\.npmrc|\.pypirc|\.netrc|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets?\.(json|ya?ml|toml))$|\.(pem|key|pfx|p12|keystore|jks)$/i
/** Untracked files above this size are named, not shown. */
const UNTRACKED_MAX_BYTES = 200_000

const decoder = new TextDecoder('utf-8', { fatal: true })

/** Run git in `cwd`. Resolves to stdout; rejects when git fails or is missing. */
export function runGit(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.quotepath=off', ...args], { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 15_000 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout)
    )
  })
}

/** `git diff` output -> [{ path, text }], one per file. */
export function splitDiff(text) {
  const out = []
  for (const part of text.split(/^(?=diff --git )/m)) {
    if (!part.startsWith('diff --git ')) continue
    // "diff --git a/x b/x"; a rename names the new path last.
    const head = part.slice(0, part.indexOf('\n') === -1 ? undefined : part.indexOf('\n'))
    const plus = part.match(/^\+\+\+ b\/(.*)$/m)
    const path = plus ? plus[1] : (head.match(/ b\/(.*)$/)?.[1] ?? head.slice(11))
    out.push({ path, text: part.replace(/\n+$/, '') })
  }
  return out
}

/** An untracked file as the section `git diff` would give it. */
function newFileSection(path, text) {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n')
  return `diff --git a/${path} b/${path}\nnew file (git にまだ追加されていないファイル)\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}`
}

/**
 * Collect the changes under `cwd`. Returns
 *   { available: false, reason }                         not a repository, or git is missing
 *   { available: true, root, files, text, chars, totalChars, truncated, omitted, held }
 * `files` lists what is in `text`: { path, chars, cut, untracked }. `omitted` names the files
 * left out for room, `held` those left out because their names say they hold secrets.
 */
export async function collectDiff(cwd, { maxChars, git = runGit, read = readFile, size = async (p) => (await stat(p)).size } = {}) {
  let root
  try {
    root = (await git(['rev-parse', '--show-toplevel'], cwd)).trim()
  } catch {
    return { available: false, reason: '作業フォルダが git のリポジトリではありません' }
  }
  const sections = []
  const held = []
  const named = [] // untracked files named without content (binary, too large, unreadable)
  try {
    let tracked
    const hasHead = await git(['rev-parse', '--verify', '--quiet', 'HEAD'], root).then(() => true, () => false)
    const opts = ['--no-color', '--no-ext-diff', '--no-textconv', '-M']
    if (hasHead) tracked = await git(['diff', 'HEAD', ...opts], root)
    // A repository without a commit yet: what is staged, then what is not.
    else tracked = (await git(['diff', '--cached', ...opts], root)) + (await git(['diff', ...opts], root))
    for (const s of splitDiff(tracked)) {
      if (SECRET.test(s.path)) held.push(s.path)
      else sections.push({ ...s, untracked: false })
    }
    const others = (await git(['ls-files', '--others', '--exclude-standard', '-z'], root)).split('\0').filter(Boolean)
    for (const path of others) {
      if (SECRET.test(path)) {
        held.push(path)
        continue
      }
      const abs = join(root, path)
      try {
        if ((await size(abs)) > UNTRACKED_MAX_BYTES) {
          named.push(`${path}(大きいため中身は省略)`)
          continue
        }
        const bytes = await read(abs)
        if (bytes.subarray(0, 8192).includes(0)) throw new Error('binary')
        sections.push({ path, text: newFileSection(path, decoder.decode(bytes)), untracked: true })
      } catch {
        named.push(`${path}(テキストでないため中身は省略)`)
      }
    }
  } catch (error) {
    return { available: false, reason: `git diff を読めませんでした: ${String(error?.message ?? error).split('\n')[0]}` }
  }

  const len = (t) => [...t].length
  const totalChars = sections.reduce((n, s) => n + len(s.text), 0)
  const files = []
  const omitted = []
  const parts = []
  let used = 0
  for (const s of sections) {
    const chars = len(s.text)
    if (!omitted.length && used + chars <= maxChars) {
      parts.push(s.text)
      files.push({ path: s.path, chars, cut: false, untracked: s.untracked })
      used += chars
      continue
    }
    // Cut the file that crosses the line, if a useful part of it fits; name the rest.
    const room = maxChars - used
    if (!omitted.length && room >= 400) {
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

/** The prompt section that carries the changes. '' when there is nothing to show. */
export function diffBlock(diff) {
  if (!diff?.available) return ''
  const notes = []
  if (diff.truncated) notes.push(`長いため切り詰めています(全体 ${diff.totalChars} 文字のうち ${diff.chars} 文字)`)
  if (diff.omitted.length) notes.push(`中身を載せていないファイル: ${diff.omitted.join('、')}`)
  if (diff.held.length) notes.push(`機密を含みうるため載せていないファイル: ${diff.held.join('、')}`)
  if (!diff.files.length) return notes.length ? `作業フォルダの変更(git diff):\n${notes.map((n) => `- ${n}`).join('\n')}` : ''
  const f = fence(diff.text)
  const head = `作業フォルダの変更(git diff。最後のコミットからの差分と、git にまだ追加されていないファイル。${diff.files.length} ファイル):`
  return [head, ...notes.map((n) => `- ${n}`), `${f}diff\n${diff.text}\n${f}`].join('\n')
}
