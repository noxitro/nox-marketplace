// GitHub Copilot の拡張。/advisor-settings で、助言役の設定の画面(canvas)を開く。モデルは呼ばない。
//
// 設定は、Copilot が自分で読むファイルに書く。だから、この拡張が動いていない会話でも効く。
//   相談先のモデルと考える深さ  settings.json の subagents.agents(組み込みの /subagents と同じ場所)
//   自動で相談するか            instructions/ask-advisor.instructions.md があれば自動。中身は skills/ask-advisor/auto.md
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

// 名前の変わる前の Copilot では、古い名前と、古い渡し方だけが使える
const sdk = await import('@microsoft/copilot-sdk/extension').then(
  (it) => ({ ...it, offer: (definitions, commands) => ({ canvases: { definitions }, interaction: { commands } }) }),
  () => import('@github/copilot-sdk/extension').then((it) => ({ ...it, offer: (canvases, commands) => ({ canvases, commands }) })),
)

const mine = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')
// 起動する前の Copilot は、この宣言だけを読んで、コマンドと canvas を一覧に出す
const { canvases: [canvas], commands: [command] } = JSON.parse(mine('./extension.json'))

const ADVISOR = 'ask-advisor:advisor'
const inDefinition = (key) => mine('../../agents/advisor.agent.md').match(new RegExp(`^${key}: (\\S+)`, 'm'))[1]
const home = process.env.COPILOT_HOME || join(homedir(), '.copilot')
const settingsFile = join(home, 'settings.json')
const autoFile = join(home, 'instructions', 'ask-advisor.instructions.md')

function write(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const target = existsSync(file) ? realpathSync(file) : file // リンクなら、組み込みの /settings と同じく、リンク先を書き換える
  writeFileSync(`${target}.tmp`, text)
  renameSync(`${target}.tmp`, target)
}

const settingsText = () => (existsSync(settingsFile) ? readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/, '') : '{}')
// Copilot は、コメントと末尾のカンマが入った settings.json も読む。文字列の中は変えずに、それを取り除く
const noComments = (text) => text.replace(/("(?:\\.|[^"\\])*")|\/\/.*|\/\*[^]*?\*\//g, (_, string = '') => string)
const noLastCommas = (text) => text.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[\]}])/g, (_, string = '') => string)

function readSettings() {
  try {
    return JSON.parse(noLastCommas(noComments(settingsText())))
  } catch {
    throw new Error(`${settingsFile} を読めないので、何も変えていません。JSON の書き方を確かめてください。`)
  }
}

function saveAdvisor({ model, effort }) {
  const all = readSettings()
  if (noComments(settingsText()) !== settingsText()) throw new Error(`${settingsFile} にコメントがあります。書き戻すと消えるので、何も変えていません。消えてもよければ、/subagents で変えられます。`)
  const agents = all.subagents?.agents ?? {}
  // required: 選んだモデルが使えないときに、本体のモデルで代わりをさせない
  const entry = { contextTier: agents[ADVISOR]?.contextTier, model, modelPolicy: 'required', effortLevel: effort }
  write(settingsFile, `${JSON.stringify({ ...all, subagents: { ...all.subagents, agents: { ...agents, [ADVISOR]: entry } } }, null, 2)}\n`)
}

function saveWhen(when) {
  if (when === 'auto') write(autoFile, `---\napplyTo: "**"\n---\n\n${mine('../../skills/ask-advisor/auto.md')}助言役のモデルは、<subagent_model_preferences> に ${ADVISOR} があればそのモデル、無ければ ${inDefinition('model')}。いま動いているモデルがそれと同じときも、相談しない。\nask-advisor スキルが使えない所では、この決まりに従わない。\n`)
  else rmSync(autoFile, { force: true })
}

async function state() {
  const kept = readSettings().subagents?.agents?.[ADVISOR]
  const isAuto = existsSync(autoFile)
  if (isAuto) saveWhen('auto') // プラグインが新しくなっていたら、決まりの文もそろえる
  const { list } = await (await joining).rpc.model.list({})
  return {
    when: isAuto ? 'auto' : 'manual',
    model: kept?.model ?? inDefinition('model'),
    effort: kept?.effortLevel ?? inDefinition('reasoning-effort'),
    models: list.filter(({ id }) => id !== 'auto').map(({ id, name, capabilities, supportedReasoningEfforts }) => ({ id, name, efforts: capabilities?.supports?.reasoning_effort ?? supportedReasoningEfforts ?? [] })),
  }
}

// 画面と、その読み書きだけに答える。合い言葉の入った URL を知らないと、何も返さない
const root = `/${randomUUID()}/`
const server = createServer(async (request, response) => {
  const answer = (status, type, body) => response.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' }).end(body)
  try {
    if (request.url === root) return answer(200, 'text/html', mine('./page.html'))
    if (request.url !== `${root}state`) return answer(404, 'text/plain', '')
    if (request.method === 'POST') {
      const change = JSON.parse(Buffer.concat(await request.toArray()).toString())
      readSettings() // 読めないときは、ここで止めて、何も変えない
      change.when ? saveWhen(change.when) : saveAdvisor(change)
    }
    answer(200, 'application/json', JSON.stringify(await state()))
  } catch (error) {
    answer(500, 'text/plain', error.message)
  }
})
server.unref() // 会話が終わったら、このサーバーだけで拡張が残り続けないようにする
const url = new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${server.address().port}${root}`)))

/** 打つたびに canvas を増やさないように、いつも同じ番号で開く。canvas を出せない所では、ブラウザで開く URL を出す。 */
async function show() {
  const session = await joining
  const shown = session.capabilities?.ui?.canvases && await session.rpc.canvas.open({ canvasId: canvas.id, instanceId: canvas.id, input: {} }).catch(() => null)
  if (!shown) await session.log(`助言役の設定は、ブラウザで開けます: ${await url}`, { ephemeral: true })
}

const joining = sdk.joinSession(sdk.offer(
  [sdk.createCanvas({ ...canvas, open: async () => ({ title: canvas.displayName, url: await url }) })],
  [{ ...command, handler: show }],
))
await joining
