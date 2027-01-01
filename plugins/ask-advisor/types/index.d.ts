/** 助言役の設定。when は、頼まれたときだけ相談するか(manual)、決めた合図でも相談するか(auto)。 */
export type AdvisorSettings = {
  when: 'manual' | 'auto'
  model: 'opus' | 'fable' | 'sonnet'
  effort: 'medium' | 'high' | 'xhigh'
}

declare module 'claude-code' {
  interface PluginState {
    'ask-advisor': { settings: Shaped<AdvisorSettings>; said: Shaped<string> }
  }
}
