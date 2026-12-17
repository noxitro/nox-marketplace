// /m365: open the screen, as a canvas where the host has them (a panel in the GitHub Copilot
// app, a window of its own in the Copilot CLI; the same one comes to the front when it is open), else in the default browser. `/m365 <question>` puts the
// question in the screen's question box; it is sent from there. The command itself sends
// nothing and calls no model.

import { canOpenCanvas, hideToken } from './host.mjs'

export const CANVAS_ID = 'm365'
export const CANVAS_TITLE = 'M365 Copilot'

export const COMMAND_DESCRIPTION =
  'Microsoft 365 Copilot に質問する画面を開く(canvas。使えないホストではブラウザー)。/m365 <質問> で質問欄に入れて開く。送信は画面から(モデルは呼ばない)'

/** The canvas the extension declares (the host adds nothing; `open` is added by the caller). */
export const canvasDeclaration = () => ({
  id: CANVAS_ID,
  displayName: CANVAS_TITLE,
  description: '利用者が /m365 で開く、Microsoft 365 Copilot に質問を送り返答を見る画面。',
  inputSchema: { type: 'object', properties: { q: { type: 'string', description: '質問欄に入れておく文' } } },
})

// Options of the old command line. They are switches in the screen now.
const OLD_OPTION = /^--[a-z][a-z-]*/

/**
 * @param getSession   () => the joined session
 * @param screen       createScreen() result
 * @param declared     () => whether the canvas was declared
 * @param browser      whether the default browser may be opened
 * @param openBrowser  (url) => Promise<boolean>
 */
export function createOpenCommand({ getSession, screen, declared, browser, openBrowser }) {
  return async function handler(context) {
    const session = getSession()
    const say = (message, level = 'info') => session.log(message, { level }).catch(() => {})
    try {
      const question = String(context?.args ?? '').trim()
      if (question) {
        const notice = OLD_OPTION.test(question)
          ? 'オプション(--new など)は画面の切り替えになりました。質問欄から取り除いてから送ってください。'
          : ''
        screen.prefill(question, notice)
      }
      const { url } = await screen.ensureServer()
      if (canOpenCanvas(session, declared())) {
        try {
          // Always the same instance: an open panel comes to the front instead of a second one.
          await session.rpc.canvas.open({ canvasId: CANVAS_ID, instanceId: CANVAS_ID, input: {} })
          return
        } catch (error) {
          await say(`m365: パネルに開けませんでした(${hideToken(String(error?.message ?? error).split('\n')[0])})。ブラウザーで開きます。`)
        }
      }
      if (browser && (await openBrowser(url))) {
        await say('m365: Microsoft 365 Copilot に質問する画面をブラウザーで開きました。')
        return
      }
      // Without this line nobody can reach the screen. It carries the token, so it goes out
      // only here, and as an error so that the GitHub Copilot app shows it too.
      await say(`m365: 画面を自動で開けませんでした。次の URL をブラウザーで開いてください(Copilot を終えるまで使えます): ${url}`, 'error')
    } catch (error) {
      await say(`m365: 画面を開けませんでした: ${hideToken(error?.message ?? error)}`, 'error')
    }
  }
}
