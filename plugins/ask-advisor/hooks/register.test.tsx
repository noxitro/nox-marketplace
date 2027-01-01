// 動かし方: claude plugin test plugins/ask-advisor
import type { On, PromptOrigin, TurnCompleteReason, TurnStepInput } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

type Engine = Parameters<TestBody>[0]

const RULES = '助言役への相談の決まり'
const HAIKU = { model: 'claude-haiku-5-5', promptModel: 'claude-haiku-5-5', surfaces: [], tools: ['Skill', 'Agent'], outputStyle: null, traits: [] } as const
const ASK = { subagentType: 'ask-advisor:advisor', description: '相談', prompt: '相談文', tool_use_id: 'call', provider: { plugin: 'ask-advisor', tier: 'user' }, parentModel: 'claude-haiku-5-5', background: true, fork: false } as const
const STEP = { turnId: 'turn', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 1, agentId: 'advisor' } as const
const AGENTS = [{ id: 'advisor', type: ASK.subagentType }, { id: 'explorer', type: 'Explore' }]
const PANE = {
  plugin: 'ask-advisor',
  component: 'Pane',
  requestId: 'advisor-settings',
  props: { title: '', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

const settings = ($: Engine, args: string) => $.command.run({ command: 'advisor-settings', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
const submit = ($: Engine, kind: 'composer' | 'task-notification' | 'peer' | 'peer-send-message' = 'composer') => $.prompt.submit({ text: '', wait: false, origin: { kind } as PromptOrigin })
/** 新しく始めた会話の、システムプロンプト。 */
const system = async ($: Engine, model = 'claude-haiku-5-5', tools: readonly string[] = HAIKU.tools) => (await $.prompt.compose({ ...HAIKU, model, promptModel: model, tools })).sections.map(one => one.text)
/** モデルへのリクエストを1つ送る。返すのは、送られた深さ。 */
const step = async ($: Engine, change: Partial<TurnStepInput> = {}) => {
  const sent = await $.turn.step({ ...STEP, ...change }).next()
  return sent.done ? sent.value.answer : '答えが続いている'
}

/** Claude Code の代わりに、プラグインの下で答える。動き出したエージェントのモデルを、順に返す。agents は、いま動いているもの。 */
function engine(on: On, { kept, env = {}, refused = 0, beforeRefusing, agents = AGENTS }: { kept?: Record<string, string>; env?: Record<string, string>; refused?: number; beforeRefusing?: () => Promise<void>; agents?: readonly { id: string; type: string }[] } = {}) {
  const models: (string | undefined)[] = []
  mock.store(on, kept ? { settings: kept } : {})
  mock.env(on, env)
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('fs.read', (_, e) => ({ value: /[\\/]skills[\\/]ask-advisor[\\/]auto\.md$/.test(e.path) ? RULES : '' }))
  on('agent.list', () => ({ value: [...agents] as never }))
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: '元の文', scope: 'shared' }] }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('agent.spawn', async (_, e) => {
    if (refused-- > 0) {
      await beforeRefusing?.()
      return { deny: 'ほかのプラグインが断った' }
    }
    models.push(e.model)
    return { model: 'claude-opus-5-6', agentId: `agent-${models.length}` }
  })
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: String(e.effort), toolUses: [], stopReason: 'end_turn', usage: null }
  })
  return models
}

test('画面で選ぶと、すぐに保存されて効く', async ($, on) => {
  const models = engine(on)
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    await settings($, 'manual opus high')
    await settings($, '')
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ key: 'when-manual' }))?.text).toMatch(/✓/)

    for (const key of ['when-auto', 'model-fable', 'effort-xhigh']) {
      await ui.press({ key })
      expect((await ui.find({ key }))?.text).toMatch(/✓/)
      expect(await ui.find({ type: 'Text', text: /保存しました/ })).toBeDefined()
    }
    await ui.unmount()

    await submit($)
    await $.agent.spawn(ASK)
    expect([await system($), models.at(-1), await step($)]).toEqual([['元の文', RULES], 'fable', 'xhigh'])
  }
})

test('値を続けて書くと、画面を開かずに変わる', async ($, on) => {
  const models = engine(on)
  await $.agent.spawn(ASK)
  expect([models[0], await step($)]).toEqual(['opus', 'high'])

  expect((await settings($, 'fable medium')).text).toMatch(/Fable[^]*浅め[^]*保存しました。モデルと深さは次の相談から効きます。$/)
  await $.agent.spawn(ASK)
  expect([models[1], await step($)]).toEqual(['fable', 'medium'])

  expect((await settings($, 'sonnet gpt')).text).toMatch(/「gpt」は選べません/)
  await submit($)
  await $.agent.spawn(ASK)
  expect(models[2]).toBe('fable')
})

test('自動の決まりは、自動のときに、相談先より弱い本体にだけ渡す', async ($, on) => {
  engine(on)
  expect((await settings($, 'manual opus')).text).toMatch(/「相談するとき」は次に始める会話から、モデルと深さは次の相談から効きます。$/)
  expect(await system($)).toEqual(['元の文'])

  expect((await settings($, 'auto')).text).toMatch(/保存しました。「相談するとき」は次に始める会話から[^]*Team・Enterprise のログイン[^]*働きません/)
  expect(await system($, 'claude-sonnet-5-6')).toEqual(['元の文', RULES])
  expect(await system($, 'claude-opus-5-6')).toEqual(['元の文'])
  expect(await system($, 'claude-sonnet-5-6', [])).toEqual(['元の文']) // スキルを呼べない会話

  await settings($, 'fable')
  expect(await system($, 'claude-opus-5-6')).toEqual(['元の文', RULES])
})

test('1つの依頼で相談できるのは2回まで。助言役の答えが届いても、回数は戻らない', async ($, on) => {
  const models = engine(on, { kept: { when: 'auto', model: 'もう無い値' } })
  for (const kind of ['task-notification', 'peer', 'peer-send-message'] as const) {
    await submit($)
    const before = models.length
    for (let i = 0; i < 2; i++) {
      await $.agent.spawn(ASK)
      await submit($, kind)
    }
    expect((await $.agent.spawn(ASK)).deny).toMatch(/2回まで/)
    expect(models.length - before).toBe(2)
  }
  expect(models[0]).toBe('opus')
})

test('並べて呼んでも、動くのは2回まで', async ($, on) => {
  const models = engine(on)
  await Promise.all([1, 2, 3, 4].map(() => $.agent.spawn(ASK)))
  expect(models.length).toBe(2)
})

test('ほかのプラグインが断って動かなかった相談は、数えない', async ($, on) => {
  const models = engine(on, { refused: 2 })
  for (let i = 0; i < 4; i++) await $.agent.spawn(ASK)
  expect(models.length).toBe(2)
  expect((await $.agent.spawn(ASK)).deny).toMatch(/2回まで/)
})

test('断られる前に次の依頼が届いても、次の依頼で動くのは2回まで', async ($, on) => {
  let refuse = () => {}
  let waiting = () => {}
  const reached = new Promise<void>(done => { waiting = done })
  const models = engine(on, { refused: 1, beforeRefusing: () => new Promise(done => { refuse = done; waiting() }) })
  const first = $.agent.spawn(ASK)
  await reached
  await submit($)
  refuse()
  expect((await first).deny).toMatch(/断った/)
  for (let i = 0; i < 4; i++) await $.agent.spawn(ASK)
  expect(models.length).toBe(2)
})

test('終わった助言役に続きを聞くのも、1回と数える', async ($, on) => {
  const models = engine(on)
  await $.agent.spawn(ASK)
  await $.agent.spawn({ ...ASK, resume: { agentId: 'agent-1' } })
  expect((await $.agent.spawn(ASK)).deny).toMatch(/2回まで/)
  expect(models).toEqual(['opus', undefined])
})

test('今回だけの指定、ほかの設定で決まった深さ、ほかのエージェントには触らない', async ($, on) => {
  const models = engine(on, { kept: { effort: 'xhigh' } })
  await $.agent.spawn({ ...ASK, model: 'fable' })
  for (let i = 0; i < 3; i++) await $.agent.spawn({ ...ASK, subagentType: 'Explore' })
  expect(models).toEqual(['fable', undefined, undefined, undefined])

  expect(await step($)).toBe('xhigh')
  for (const effort of ['low', 'max', undefined] as const) expect(await step($, { effort })).toBe(String(effort))
  for (const agentId of ['explorer', undefined]) expect(await step($, { agentId })).toBe('high')
})

test('環境変数で決めた深さが先に効く', async ($, on) => {
  engine(on, { kept: { effort: 'xhigh' }, env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' } })
  expect(await step($)).toBe('high')
})

test('助言役が答えるたびに、答えたモデルを会話に出す', async ($, on) => {
  const agents = [...AGENTS, { id: 'second', type: ASK.subagentType }]
  const lines: string[] = []
  engine(on, { agents, env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' } })
  on('ui.log', (_, e) => {
    if (e.to === 'transcript') lines.push(e.text)
    return { value: undefined }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  const usage = { model: 'claude-opus-4-8', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  const start = (id: string) => step($, { agentId: id })
  /** 動いているエージェントを終わらせる。終わったものは、一覧に残るとは限らないので、消しておく。 */
  const finish = async (id: string, reason: TurnCompleteReason = 'answer') => {
    const gone = agents.splice(agents.findIndex(one => one.id === id), 1)
    const end = reason === 'refusal' ? { reason, refusal: { category: null, explanation: null } } : { reason }
    await $.turn.complete({ turnId: 'turn', agentId: id, ...end, answer: '', durationMs: 0, isAborted: reason === 'aborted', usage })
    agents.push(...gone)
  }

  for (const id of ['advisor', 'second', 'explorer', 'advisor']) await start(id) // 並べて動かす。1つは、リクエストを2回送る
  await finish('explorer')
  expect(lines).toEqual([])
  await finish('second')
  expect(lines).toEqual(['助言役が答えました(モデル: claude-opus-4-8)'])
  await finish('advisor')
  expect(lines.length).toBe(2)

  for (const reason of ['aborted', 'error', 'refusal'] as const) {
    await start('advisor')
    await finish('advisor', reason)
  }
  expect(lines.length).toBe(2)

  await start('advisor')
  await finish('advisor')
  expect(lines.length).toBe(3)
})
