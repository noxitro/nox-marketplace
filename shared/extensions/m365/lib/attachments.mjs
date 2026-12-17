// Text files chosen in the screen or named with @path are embedded in the prompt. Only text is accepted:
// a real upload would need the attach UI of Microsoft 365 Copilot, which this does not drive.

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'

const decoder = new TextDecoder('utf-8', { fatal: true })

/** True when `path` (relative to `base`) names an existing regular file. */
export function isFile(path, base) {
  try {
    return statSync(resolve(base, path)).isFile()
  } catch {
    return false
  }
}

/**
 * Read the files. Returns { files: [{ path, text, lines }], problems }. Nothing is sent when
 * there are problems, so a missing or oversized file is never silently dropped.
 */
export function readAttachments(paths, { base, maxChars }) {
  const files = []
  const problems = []
  let total = 0
  for (const path of paths) {
    const abs = resolve(base, path)
    const shown = isAbsolute(path) ? path : relative(base, abs) || path
    let bytes
    try {
      // Check before reading: a device or a pipe would block, a huge file would fill memory.
      const st = statSync(abs)
      if (!st.isFile()) {
        problems.push(`${shown}: 普通のファイルではありません`)
        continue
      }
      // A character is at most 4 bytes in UTF-8, so this size can never fit.
      if (st.size > maxChars * 4) {
        problems.push(`${shown}: 大きすぎます(${st.size} バイト。上限は ${maxChars} 文字)`)
        continue
      }
      bytes = readFileSync(abs)
    } catch (error) {
      problems.push(`${shown}: 読めません (${error.code ?? error.message})`)
      continue
    }
    let text
    try {
      if (bytes.subarray(0, 8192).includes(0)) throw new Error('binary')
      text = decoder.decode(bytes)
    } catch {
      problems.push(`${shown}: テキスト(UTF-8)として読めません。PDF や Office などのファイルは添付できません`)
      continue
    }
    text = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/\n+$/, '')
    total += [...text].length
    files.push({ path: shown, text, lines: text ? text.split('\n').length : 0 })
  }
  if (total > maxChars)
    problems.push(`添付の合計が ${total} 文字で、上限の ${maxChars} 文字を超えています(M365_COPILOT_FILE_MAX_CHARS で変えられます)`)
  return { files, problems }
}

/** The prompt section that carries the files. */
export function attachmentBlock(files) {
  if (!files.length) return ''
  const parts = ['添付ファイル(中身をそのまま載せています):']
  for (const f of files) parts.push(`----- ${f.path}(${f.lines} 行)-----\n${f.text}\n----- ${f.path} ここまで -----`)
  return parts.join('\n\n')
}

// Folders that hold generated or third-party files, never worth attaching.
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.next', '.nuxt', 'bin', 'obj', 'target', '.gradle', '.idea', '.vs'])
// Files that are not text (readAttachments would refuse them anyway).
const BINARY = new Set(
  'png jpg jpeg gif bmp ico webp svgz pdf doc docx xls xlsx ppt pptx zip gz tgz 7z rar exe dll so dylib class jar woff woff2 ttf otf mp3 mp4 mov wav avi db sqlite pyc lock'.split(' ').map((e) => `.${e}`)
)

/**
 * Files under `base` that could be attached, as paths relative to it with `/`, for the
 * screen's file picker. Walks at most `max` files and `depth` folders down, skipping the
 * folders of dependencies and build output.
 */
export function listTextFiles(base, { max = 3000, depth = 8 } = {}) {
  const found = []
  const walk = (dir, level) => {
    if (found.length >= max || level > depth) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      if (found.length >= max) return
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name), level + 1)
      } else if (e.isFile() && !BINARY.has(extname(e.name).toLowerCase())) {
        found.push(relative(base, join(dir, e.name)).split('\\').join('/'))
      }
    }
  }
  if (base) walk(base, 0)
  return found
}
