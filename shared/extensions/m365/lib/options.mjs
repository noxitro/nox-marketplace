// Settings read from environment variables, and the request the canvas sends for a question.

/** How the conversation goes with a question: only what is new, all of it, or none. */
export const CONTEXT_MODES = ['delta', 'full', 'none']

/**
 * A request from the canvas (or a test), made safe to use: unknown fields are dropped and
 * every field has the type the sender expects.
 *
 *   question    the question
 *   plain       send the question and the conversation only: no m365.json, no files
 *               (what /m365-raw used to do)
 *   profile     profile name; undefined for the default profile, '' for none
 *   files       paths of text files to embed, relative to the session's working directory
 *   newChat     start a new chat in Microsoft 365 Copilot
 *   context     CONTEXT_MODES; 'delta' leaves it to the profile, if that says something else
 *   history     true: the conversation goes also where the profile leaves it out
 *   historyFile attach the conversation as a file instead of putting it in the prompt
 *   diff        put the changes in the working folder (git diff) in the prompt; undefined
 *               leaves it to the mode
 *   noLog       keep the question and the reply out of the session record
 */
export function normalizeRequest(input = {}) {
  const text = (v) => (typeof v === 'string' ? v : '')
  return {
    question: text(input.question).trim(),
    plain: input.plain === true,
    profile: typeof input.profile === 'string' ? input.profile : undefined,
    files: Array.isArray(input.files) ? input.files.filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim()) : [],
    newChat: input.newChat === true,
    context: CONTEXT_MODES.includes(input.context) ? input.context : 'delta',
    history: input.history === true,
    historyFile: input.historyFile === true,
    // undefined: as the mode says
    diff: typeof input.diff === 'boolean' ? input.diff : undefined,
    noLog: input.noLog === true,
  }
}

function positiveInt(value, fallback) {
  const n = Number.parseInt(value ?? '', 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function nonNegativeInt(value, fallback) {
  const n = Number.parseInt(value ?? '', 10)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

/**
 * Settings. The patterns are regular expressions matched against the names UI Automation
 * reports; they depend on the app version and display language, so each can be replaced.
 */
export function loadConfig(env) {
  return {
    patterns: {
      // The desktop app titles its window just "Copilot". Anchored, so that a browser tab or
      // the "GitHub Copilot" window does not match.
      window: env.M365_COPILOT_WINDOW || '^(Microsoft 365 Copilot|M365 Copilot|Copilot)$',
      input: env.M365_COPILOT_INPUT || 'メッセージ|Message|チャット|Chat|質問|Ask|Copilot',
      send: env.M365_COPILOT_SEND || '^(送信|Send)',
      stop: env.M365_COPILOT_STOP || '停止|Stop',
      newChat: env.M365_COPILOT_NEWCHAT || '新しいチャット|New chat',
      // AutomationId of each reply in the chat. When no element matches, the reply is found
      // by comparing the window text before and after the send.
      reply: env.M365_COPILOT_REPLY || '^copilot-message-.*_$',
      // AutomationId of each message the user sent. A reply counts only when it comes after
      // the message just sent; without such elements, the reply ids alone decide.
      user: env.M365_COPILOT_USER || '^user-message-.*_$',
      // Citations inside a reply: buttons whose label (the source's short name) is left out of the text.
      citation: env.M365_COPILOT_CITATION || '^bebop-citation-',
      // Process name of the target window. Empty: any process whose window title matches.
      process: env.M365_COPILOT_PROCESS || '',
      // AutomationId that marks the Microsoft 365 Copilot page (its message box and containers
      // carry ids that start like this). A window without one is not sent to: another app
      // can have a window with the same title.
      // `off` turns the check off (an empty value would fall back to the default).
      app: env.M365_COPILOT_APP_ID === 'off' ? '' : env.M365_COPILOT_APP_ID || '^m365-',
      // Names of the parts of a check that a person is there (a "not a robot" box, a
      // verification page). When one shows, nothing is sent and the wait for a reply ends:
      // the person deals with it in the app. `off` turns the check off.
      block:
        env.M365_COPILOT_BLOCK === 'off'
          ? ''
          : env.M365_COPILOT_BLOCK || 'ロボットではありません|ロボットでないこと|人間であることを確認|[Nn]ot a robot|[Vv]erify (that )?you(\'re| are) (a )?human|CAPTCHA|hCaptcha|Turnstile',
      // The button that opens the model menu.
      modelButton: env.M365_COPILOT_MODEL_BUTTON || 'モデル ?セレクター|[Mm]odel ?(selector|picker)',
    },
    budget: positiveInt(env.M365_COPILOT_MAX_CHARS, 30000),
    fileBudget: positiveInt(env.M365_COPILOT_FILE_MAX_CHARS, 20000),
    // How much of the changes in the working folder (git diff) goes in the prompt.
    diffBudget: positiveInt(env.M365_COPILOT_DIFF_MAX_CHARS, 20000),
    // The conversation is attached as a file instead of being part of the prompt (--history-file),
    // which has room for far more than the message box takes.
    historyFile: env.M365_COPILOT_HISTORY_FILE === '1',
    historyFileBudget: positiveInt(env.M365_COPILOT_HISTORY_FILE_MAX_CHARS, 150000),
    timeoutMs: positiveInt(env.M365_COPILOT_TIMEOUT_SEC, 180) * 1000,
    stableMs: positiveInt(env.M365_COPILOT_STABLE_MS, 3000),
    pollMs: positiveInt(env.M365_COPILOT_POLL_MS, 1500),
    driver: env.M365_COPILOT_DRIVER || '',
    // Keep the window on top (without the keyboard focus) while the reply is written: a
    // window covered by others stops rendering, and the reply never shows up.
    keepVisible: env.M365_COPILOT_KEEP_VISIBLE !== '0',
    // "Keep out of the session record" starts switched on in the canvas.
    noLog: env.M365_COPILOT_NO_LOG === '1',
    // How long the keyboard and mouse must have been left alone before the window is brought
    // to the front. 0 sends at once.
    idleMs: nonNegativeInt(env.M365_COPILOT_IDLE_SEC, 3) * 1000,
    // Where no canvas can be shown, the screen opens in the default browser; 0 only says where it is.
    browser: env.M365_COPILOT_BROWSER !== '0',
    // The model picked in Microsoft 365 Copilot before each send. Patterns in order of
    // preference, separated by `||`, compared case sensitively with the names in its model menu.
    // `off` leaves the menu alone.
    model: env.M365_COPILOT_MODEL === 'off' ? '' : env.M365_COPILOT_MODEL || 'GPT-5\\.6.*(Think|Deep)||Think Deeper',
    // How long the window text is not trusted as a reply after a send, when the window shows
    // neither a reply element nor a reply being generated yet.
    fallbackGraceMs: 15_000,
  }
}
