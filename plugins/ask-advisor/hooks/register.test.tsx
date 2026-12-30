// 動かし方: claude plugin test plugins/ask-advisor
import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

type Engine = Parameters<TestBody>[0]

const RULES = '助言役への相談の決まり'
const HAIKU = { model: 'claude-haiku-5-5', promptModel: 'claude-haiku-5-5', surfaces: [], tools: ['Skill', 'Agent'], outputStyle: null, traits: [] } as const
const ASK = { subagentType: 'ask-advisor:advisor', description: '相談', prompt: '相談文', tool_use_id: 'call', provider: { plugin: 'ask-advisor', tier: 'user' }, parentModel: 'claude-haiku-5-5', background: true, fork: false } as const
const PANE = {
  plugin: 'ask-advisor',
  component: 'Pane',
  requestId: 'advisor-settings',
  props: { title: '', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

const settings = ($: Engine, args: string) => $.command.run({ command: 'advisor-settings', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
const submit = ($: Engine, kind: 'composer' | 'task-notification' | 'peer' | 'peer-send-message') => $.prompt.submit({ text: '', wait: false, origin: { kind } })
/** スキルの文で、本体に伝わる深さ。 */
const effortTold = async ($: Engine) => (await $.skill.prompt({ skill: 'ask-advisor:ask-advisor', text: '`effort` に `high` を渡す。' })).text.match(/`effort` に `(\w+)`/)?.[1]

/** Claude Code の代わりに、プラグインの下で答える。動き出したエージェントのモデルを、順に返す。 */
function engine(on: On, kept?: Record<string, string>) {
  const models: (string | undefined)[] = []
  mock.store(on, kept ? { settings: kept } : {})
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('fs.read', (_, e) => ({ value: /[\\/]skills[\\/]ask-advisor[\\/]auto\.md$/.test(e.path) ? RULES : '' }))
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: '本体', scope: 'shared' }] }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('skill.prompt', (_, e) => ({ text: e.text }))
  on('agent.spawn', (_, e) => {
    models.push(e.model)
    return { model: 'claude-opus-5-6', agentId: `agent-${models.length}` }
  })
  return models
}

test('画面で選ぶと、すぐに保存されて効く', async ($, on) => {
  const models = engine(on)
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    await settings($, 'manual opus')
    await settings($, '')
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ key: 'when-manual' }))?.text).toMatch(/✓/)

    await ui.press({ key: 'when-auto' })
    expect((await ui.find({ key: 'when-auto' }))?.text).toMatch(/✓/)
    expect(await ui.find({ type: 'Text', text: /次に始める会話から/ })).toBeDefined()
    expect((await $.prompt.compose(HAIKU)).sections.at(-1)?.text).toBe(RULES)

    await ui.press({ key: 'model-fable' })
    expect(await ui.find({ type: 'Text', text: /次の相談から/ })).toBeDefined()
    await ui.unmount()

    await submit($, 'composer')
    await $.agent.spawn(ASK)
    expect(models.at(-1)).toBe('fable')
  }
})

test('値を続けて書くと、画面を開かずに変わる', async ($, on) => {
  const models = engine(on)
  expect(await effortTold($)).toBe('high')
  expect((await settings($, 'fable xhigh')).text).toMatch(/Fable[^]*モデルと深さは次の相談から効きます/)
  await $.agent.spawn(ASK)
  expect([models[0], await effortTold($)]).toEqual(['fable', 'xhigh'])

  expect((await settings($, 'sonnet gpt')).text).toMatch(/「gpt」は選べません/)
  await $.agent.spawn(ASK)
  expect(models[1]).toBe('fable')

  expect((await settings($, 'auto medium')).text).toMatch(/次に始める会話から、モデルと深さは次の相談から効きます/)
})

test('自動の決まりは、自動のときに、相談先より弱い本体にだけ渡す', async ($, on) => {
  const added = async (args: string, model: string) => {
    await settings($, args)
    return (await $.prompt.compose({ ...HAIKU, model, promptModel: model })).sections.some(one => one.text === RULES)
  }
  engine(on)
  expect(await added('manual opus', 'claude-haiku-5-5')).toBe(false)
  expect(await added('auto opus', 'claude-sonnet-5-6')).toBe(true)
  expect(await added('auto opus', 'claude-opus-5-6')).toBe(false)
  expect(await added('auto fable', 'claude-opus-5-6')).toBe(true)
})

test('1つの依頼で相談できるのは2回まで。助言役の答えが届いても、回数は戻らない', async ($, on) => {
  const models = engine(on, { when: 'auto', model: 'もう無い値' })
  for (const kind of ['task-notification', 'peer', 'peer-send-message'] as const) {
    await submit($, 'composer')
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

test('ユーザーが今回だけ頼んだモデルと、ほかのエージェントには触らない', async ($, on) => {
  const models = engine(on)
  await $.agent.spawn({ ...ASK, model: 'fable' })
  for (let i = 0; i < 3; i++) await $.agent.spawn({ ...ASK, subagentType: 'Explore' })
  expect(models).toEqual(['fable', undefined, undefined, undefined])
})

test('終わった助言役に続きを聞くのも、1回と数える', async ($, on) => {
  const models = engine(on)
  await $.agent.spawn(ASK)
  await $.agent.spawn({ ...ASK, resume: { agentId: 'agent-1' } })
  expect((await $.agent.spawn(ASK)).deny).toMatch(/2回まで/)
  expect(models).toEqual(['opus', undefined])
})
