// 動かし方: claude plugin test plugins/ask-advisor
import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

type Engine = Parameters<TestBody>[0]

const RULES = '助言役への相談の決まり'
const HAIKU = { model: 'claude-haiku-5-5', promptModel: 'claude-haiku-5-5', surfaces: [], tools: ['Skill', 'Agent'], outputStyle: null, traits: [] } as const
const ASK = { tool: 'Agent', subagent_type: 'ask-advisor:advisor', description: '相談', prompt: '相談文' } as const
const PANE = {
  plugin: 'ask-advisor',
  component: 'Pane',
  requestId: 'advisor-settings',
  props: { title: '', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

const settings = ($: Engine, args: string) => $.command.run({ command: 'advisor-settings', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
const submit = ($: Engine, kind: 'composer' | 'task-notification') => $.prompt.submit({ text: '', wait: false, origin: { kind } })

/** Claude Code の代わりに、プラグインの下で答える。助言役に渡った引数を返す。 */
function engine(on: On, kept?: Record<string, string>) {
  const calls: { model?: string; effort?: string }[] = []
  mock.store(on, kept ? { settings: kept } : {})
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('fs.read', (_, e) => ({ value: /[\\/]skills[\\/]ask-advisor[\\/]auto\.md$/.test(e.path) ? RULES : '' }))
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: '本体', scope: 'shared' }] }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('tool.call', (_, e) => {
    calls.push(e as { model?: string; effort?: string })
    return { result: {} }
  })
  return calls
}

test('画面で選ぶと、すぐに保存されて効く', async ($, on) => {
  const calls = engine(on)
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
    await $.tool.call(ASK)
    expect(calls.at(-1)?.model).toBe('fable')
  }
})

test('値を続けて書くと、画面を開かずに変わる', async ($, on) => {
  const calls = engine(on)
  expect((await settings($, 'fable xhigh')).text).toMatch(/Fable/)
  await $.tool.call(ASK)
  expect([calls[0]?.model, calls[0]?.effort]).toEqual(['fable', 'xhigh'])

  expect((await settings($, 'sonnet gpt')).text).toMatch(/「gpt」は選べません/)
  await $.tool.call(ASK)
  expect(calls[1]?.model).toBe('fable')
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

test('1つの依頼で相談できるのは2回まで。ほかのエージェントには触らない', async ($, on) => {
  const calls = engine(on, { when: 'auto', model: 'もう無い値' })
  for (let i = 0; i < 3; i++) {
    await $.tool.call(ASK)
    await submit($, 'task-notification')
  }
  expect(calls.length).toBe(2)
  expect([calls[0]?.model, calls[0]?.effort]).toEqual(['opus', 'high'])

  await submit($, 'composer')
  await $.tool.call(ASK)
  expect(calls.length).toBe(3)

  await $.tool.call({ ...ASK, subagent_type: 'Explore' })
  expect(calls[3]?.model).toBeUndefined()
})
