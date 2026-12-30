// node --test tests/ask-advisor.test.mjs
// 設定の画面(canvas)の拡張を、偽の SDK で動かす。生成した側(copilot-plugins)を使うのは、助言役とスキルのファイルを隣から読むため。
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'ask-advisor-'))
after(() => rmSync(home, { recursive: true, force: true }))
process.env.COPILOT_HOME = home

const js = (code) => `data:text/javascript,${encodeURIComponent(code)}`
register(js(`export const resolve = (name, context, next) => name === '@microsoft/copilot-sdk/extension'
  ? { url: ${JSON.stringify(js('export const createCanvas = (it) => it; export const joinSession = async (it) => (globalThis.offered = it, globalThis.session)'))}, shortCircuit: true }
  : next(name, context)`))

const logs = []
globalThis.session = {
  capabilities: {},
  log: async (message) => void logs.push(message),
  rpc: { model: { list: async () => ({ list: [
    { id: 'gpt-6-luna', name: 'GPT-6 Luna', capabilities: { supports: { reasoning_effort: ['low', 'medium'] } } },
    { id: 'my-ai/big', name: 'Big', supportedReasoningEfforts: ['medium', 'high', 'xhigh'] },
  ] }) } },
}

const plugin = new URL('../copilot-plugins/ask-advisor/', import.meta.url)
const read = (path) => readFileSync(new URL(path, plugin), 'utf8')
await import(new URL('extensions/advisor-settings/extension.mjs', plugin))
const { url } = await globalThis.offered.canvases.definitions[0].open({})
const save = (change) => fetch(new URL('state', url), { method: 'POST', body: JSON.stringify(change) })
const settingsFile = join(home, 'settings.json')
const autoFile = join(home, 'instructions', 'ask-advisor.instructions.md')

test('何も選んでいなければ、助言役の定義の値と「頼んだときだけ」が出る', async () => {
  const page = await fetch(url)
  assert.match(page.headers.get('content-type'), /text\/html/)
  const state = await (await fetch(new URL('state', url))).json()
  assert.deepEqual([state.when, state.model, state.effort], ['manual', 'gpt-6.2-sol', 'high'])
  assert.deepEqual(state.models.map((one) => [one.id, one.efforts.at(-1)]), [['gpt-6-luna', 'medium'], ['my-ai/big', 'xhigh']])
})

test('選んだモデルと深さが settings.json に入り、ほかの設定は残る', async () => {
  writeFileSync(settingsFile, JSON.stringify({ theme: 'dim', subagents: { maxDepth: 2, agents: { explore: { model: 'a' }, 'ask-advisor:advisor': { model: 'b', providerId: 'old', contextTier: 'default' } } } }))
  const state = await (await save({ model: 'my-ai/big', effort: 'xhigh' })).json()
  assert.deepEqual([state.model, state.effort], ['my-ai/big', 'xhigh'])
  assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')), {
    theme: 'dim',
    subagents: { maxDepth: 2, agents: { explore: { model: 'a' }, 'ask-advisor:advisor': { contextTier: 'default', model: 'my-ai/big', modelPolicy: 'required', effortLevel: 'xhigh' } } },
  })
})

test('settings.json がリンクなら、リンクのまま、リンク先を書き換える', async (t) => {
  const real = join(home, 'dotfiles.json')
  renameSync(settingsFile, real)
  try {
    symlinkSync(real, settingsFile)
  } catch {
    renameSync(real, settingsFile)
    return t.skip('この環境ではリンクを作れない')
  }
  await save({ model: 'gpt-6-luna', effort: 'low' })
  assert.ok(lstatSync(settingsFile).isSymbolicLink())
  assert.equal(JSON.parse(readFileSync(real, 'utf8')).subagents.agents['ask-advisor:advisor'].model, 'gpt-6-luna')
})

test('「自動」で決まりのファイルができ、「頼んだときだけ」で無くなる', async () => {
  assert.equal((await (await save({ when: 'auto' })).json()).when, 'auto')
  const text = readFileSync(autoFile, 'utf8')
  assert.match(text, /^---\napplyTo: "\*\*"\n---\n/)
  assert.ok(text.includes(read('skills/ask-advisor/auto.md')))
  writeFileSync(autoFile, '前の版の決まり')
  await fetch(new URL('state', url))
  assert.equal(readFileSync(autoFile, 'utf8'), text)
  assert.equal((await (await save({ when: 'manual' })).json()).when, 'manual')
  assert.equal(existsSync(autoFile), false)
})

test('読めない settings.json は、そのまま残して知らせる', async () => {
  const text = '{\n  // メモ\n  "theme": "dim"\n}\n'
  writeFileSync(settingsFile, text)
  const answer = await save({ model: 'my-ai/big', effort: 'high' })
  assert.equal(answer.status, 500)
  assert.match(await answer.text(), /何も変えていません/)
  assert.equal(readFileSync(settingsFile, 'utf8'), text)
  assert.equal((await save({ when: 'auto' })).status, 500)
  assert.equal(existsSync(autoFile), false)
})

test('合い言葉の無い URL には答えない', async () => {
  assert.equal((await fetch(new URL('/state', url))).status, 404)
  assert.equal((await fetch(new URL('/', url))).status, 404)
})

test('canvas を出せない所では、ブラウザで開く URL を出す', async () => {
  await globalThis.offered.interaction.commands[0].handler({ args: '' })
  assert.ok(logs.at(-1).includes(url))
})

test('スキルが渡す既定のモデルは、助言役の定義と同じ', () => {
  const [, model] = read('agents/advisor.agent.md').match(/^model: (\S+)/m)
  assert.ok(read('skills/ask-advisor/SKILL.md').includes(`\`model\` に \`${model}\` を渡す`))
})
