// 助言役の設定(/advisor-settings)と、その設定を効かせる所。
// 相談の進め方は skills/ask-advisor/SKILL.md、自動のときの決まりは skills/ask-advisor/auto.md にある(Copilot CLI と同じ文)。
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AdvisorSettings } from '../types'

const COMMAND = 'advisor-settings' // 同じ名前のスキルをプラグインに置くと、登録を断られる
const TITLE = '助言役の設定'
const ADVISOR = 'ask-advisor:advisor'
const LIMIT = 2 // 1つの依頼で相談できる回数。SKILL.md と auto.md にも同じ数を書いてある
const DEFINED = 'high' // agents/advisor.md に書いてある、考える深さ
/** エージェントや別の会話から届く文。助言役の答えは task-notification で、auto mode では peer で届く。 */
const RELAYED = ['task-notification', 'peer', 'peer-send-message']

type Name = keyof AdvisorSettings
const NAMES: Name[] = ['when', 'model', 'effort']
/** 選べる値。初めの値が既定。 */
const CHOICES: Record<Name, { title: string; options: { value: string; label: string; hint: string }[] }> = {
  when: {
    title: '相談するとき',
    options: [
      { value: 'manual', label: '頼んだときだけ', hint: '/ask-advisor と打ったときと、「advisor に相談して」と頼んだときに相談します。' },
      { value: 'auto', label: '行き詰まったら自動で', hint: '直したはずのものがまだ動かない、同じ失敗が続く、決め手が無い、のどれかに当たると、頼まれなくても相談します。1つの依頼で2回まで。相談先より弱いモデルで始めた会話でだけ働きます。Team・Enterprise のログインと、組織が設定を管理する PC では働きません。' },
    ],
  },
  model: {
    title: '相談先のモデル',
    options: [
      { value: 'opus', label: 'Opus', hint: 'ふつうはこれを使います。' },
      { value: 'fable', label: 'Fable', hint: 'いちばん強いモデルです。使用量も Opus より多くなります。' },
      { value: 'sonnet', label: 'Sonnet', hint: 'Haiku で作業していて、使用量を抑えたいときに使います。' },
    ],
  },
  effort: {
    title: '考える深さ',
    options: [
      { value: 'high', label: '標準', hint: 'effort: high' },
      { value: 'medium', label: '浅め(速い)', hint: 'effort: medium' },
      { value: 'xhigh', label: '深め(時間がかかる)', hint: 'effort: xhigh' },
    ],
  },
}

const shown = atom({ plugin: 'ask-advisor', key: 'settings' } as const, { when: 'manual', model: 'opus', effort: 'high' }, { shape: 'settings-1' })
const said = atom({ plugin: 'ask-advisor', key: 'said' } as const, '', { shape: 'said-1' })

const picked = (name: Name, value: unknown) => CHOICES[name].options.find(one => one.value === value) ?? CHOICES[name].options[0]!

/** いまの設定。保存していないものと、この版に無い値は、既定にする。 */
async function load($: EngineInterface): Promise<AdvisorSettings> {
  const kept = ((await $.store.get('settings')) ?? {}) as Partial<Record<Name, unknown>>
  return Object.fromEntries(NAMES.map(name => [name, picked(name, kept[name]).value])) as AdvisorSettings
}

async function save($: EngineInterface, change: Partial<Record<Name, string>>): Promise<AdvisorSettings> {
  const next = { ...(await load($)), ...change } as AdvisorSettings
  await $.store.set('settings', next)
  await update($, shown, () => next)
  const since = [change.when && '「相談するとき」は次に始める会話から', (change.model || change.effort) && 'モデルと深さは次の相談から'].filter(Boolean)
  await update($, said, () => `保存しました。${since.join('、')}効きます。`)
  return next
}

const summary = (now: AdvisorSettings): string => NAMES.map(name => `${CHOICES[name].title}: ${picked(name, now[name]).label}`).join(' / ')

/** 弱い順。知らないモデルは、いちばん弱いものとして扱う。 */
const strength = (model: string): number => ['haiku', 'sonnet', 'opus', 'fable'].findIndex(name => model.includes(name))

let request = { asked: 0 } // いまの依頼と、そこで相談した回数。次の依頼が届いたら、新しいものに替える
const running = new Set<string | undefined>() // 動いている助言役

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: COMMAND, description: '助言役(advisor)の設定: 自動で相談するか・相談先のモデル・考える深さ', argumentHint: '[auto | manual] [opus | fable | sonnet] [medium | high | xhigh]' })
    return next(e)
  })

  // 値を続けて書けば、画面を開かずに変えられる(例: /advisor-settings auto fable)
  on('command.run', { command: COMMAND }, async ($, e) => {
    const words = e.args.split(/\s+/).filter(Boolean)
    const change: Partial<Record<Name, string>> = {}
    for (const word of words) {
      const name = NAMES.find(one => CHOICES[one].options.some(({ value }) => value === word))
      if (!name) return { text: `「${word}」は選べません。選べる値: ${NAMES.map(one => CHOICES[one].options.map(({ value }) => value).join(' | ')).join('、')}`, isTextDisplayOnly: true }
      change[name] = word
    }
    if (words.length) {
      const lines = [summary(await save($, change)), await read($, said)]
      if (change.when === 'auto') lines.push(picked('when', 'auto').hint) // 働かない会話もあるので、画面と同じ説明を添える
      return { text: lines.join('\n'), isTextDisplayOnly: true }
    }

    const now = await load($)
    await update($, shown, () => now)
    await update($, said, () => '')
    // 開いたらすぐ、Tab・矢印・Enter で選べて、Esc で閉じるようにする。rows が無いと、端末では下が切れる
    const { isPlaced } = await $.ui.open({ id: COMMAND, title: TITLE, focus: true, closeOnEscape: true, rows: 20 })
    return { text: isPlaced ? '設定を開きました。' : `${summary(now)}\n変えるには、値を続けて書きます(例: /${COMMAND} auto)。`, isTextDisplayOnly: true }
  })

  on('ui.render', { component: 'Pane', requestId: COMMAND }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const [now, message] = [await read($, shown), await read($, said)]
    return (
      <Box flexDirection="column" gap={1}>
        {NAMES.map(name => (
          <Box flexDirection="column">
            <Text bold>{CHOICES[name].title}</Text>
            <Box gap={1} flexWrap="wrap">
              {CHOICES[name].options.map(({ value, label }) => (
                <Button key={`${name}-${value}`} variant={value === now[name] ? 'primary' : 'secondary'} onPress={() => save($, { [name]: value })}>{value === now[name] ? `✓ ${label}` : label}</Button>
              ))}
            </Box>
            <Text dimColor>{picked(name, now[name]).hint}</Text>
          </Box>
        ))}
        {message !== '' && <Text color="suggestion">{message}</Text>}
        <Text dimColor>{`この PC の Claude Code 全体に効きます。${e.surface === 'terminal' ? 'Tab と Enter で選び、Esc で閉じます。' : ''}`}</Text>
      </Box>
    )
  })

  // 自動のときの決まりを、システムプロンプトに足す。本体が助言役と同じか上のモデルなら、相談しても得が無いので足さない。
  // 会話の途中で /model を変えても、/clear か /compact をするまで、ここはやり直されない。
  // 組織が管理する Claude Code では、このフックは飛ばされる。prompt.submit で依頼に添えれば飛ばされないが、合図に気づきにくい
  // (Haiku 5.5 の試しで、最初の依頼のうちに相談したのは、システムプロンプトなら7回中6回、依頼に添えると3回中0回)
  on('prompt.compose', async ($, e, next) => {
    const made = await next(e)
    const { when, model } = await load($)
    if (when !== 'auto' || strength(e.model) >= strength(model) || !e.tools.includes('Skill')) return made
    const text = await $.fs.read(`${$.plugin.root}/skills/ask-advisor/auto.md`)
    return { sections: [...made.sections, { id: 'ask-advisor:auto', text, scope: 'session' }] }
  })

  on('prompt.submit', ($, e, next) => {
    if (!RELAYED.includes(e.origin.kind)) request = { asked: 0 }
    return next(e)
  })

  // 助言役が動き出す直前に、回数の上限を守り、モデルを設定に合わせる。本体がモデルを渡すのは、ユーザーが今回だけ別のモデルを頼んだとき
  on('agent.spawn', { subagentType: ADVISOR }, async ($, e, next) => {
    const mine = request // 答えを待つ間に次の依頼が届いても、そちらの回数を変えない
    if (mine.asked >= LIMIT) return { deny: `助言役への相談は、1つの依頼で${LIMIT}回までです。ここで止めて、分かったことと残った問題をユーザーに報告してください。` }
    mine.asked++ // 並べて呼ばれても数え漏らさないように、待つ前に数える
    const { model } = await load($)
    const started = await next({ ...e, model: e.model ?? model })
    if (started.deny !== undefined) mine.asked-- // ほかのプラグインが断って、動かなかった
    return started
  })

  // 助言役の考える深さを、設定に合わせる。定義の high のままのときだけ変えるので、環境変数や、呼び出しで指定された深さが先に効く
  // (呼び出しで high を指定されたときは、定義の high と見分けられないので、設定に合わせる)
  on('turn.step', { agentId: /./ }, async function* ($, e, next) {
    if (!(await $.agent.list()).some(one => one.id === e.agentId && one.type === ADVISOR)) return yield* next(e)
    running.add(e.agentId)
    if (e.effort !== DEFINED || (await $.env.get('CLAUDE_CODE_EFFORT_LEVEL'))) return yield* next(e)
    return yield* next({ ...e, effort: (await load($)).effort })
  })

  // 答えたモデルを、そのたびに会話に出す。選んだものと違うモデルが、何の知らせもなく答えることがあるため。
  // 終わった助言役は agent.list に残るとは限らないので、動いている間に覚えておいたもので見分ける
  on('turn.complete', { agentId: /./ }, ($, e, next) => {
    if (running.delete(e.agentId) && e.reason === 'answer' && e.usage) $.ui.log(`助言役が答えました(モデル: ${e.usage.model})`)
    return next(e)
  })
}
