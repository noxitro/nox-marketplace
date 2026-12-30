---
name: advisor-settings
description: /advisor-settings コマンドと、それで開く設定の画面(canvas)。助言役に自動で相談するか、相談先のモデル、考える深さを選ぶ。モデルは呼ばない。
targets: [copilot]
harness:
  copilot:
    plugin: ask-advisor
---

# advisor-settings

Copilot CLI と GitHub Copilot app のセッションに、`/advisor-settings` を足す拡張。設定の画面を canvas で開く。
canvas を出せないホストでは、同じ画面をブラウザで開くための URL を出す。

Claude Code の同じ画面は `plugins/ask-advisor/hooks/register.tsx` にある。設定の項目と言葉を変えるときは、両方をそろえる。

## 仕組み

設定は、Copilot が自分で読むファイルに書く。拡張は、画面を開いたときにだけ動く。

| 設定 | 置き場所(`$COPILOT_HOME` か `~/.copilot` の中) |
| --- | --- |
| 相談先のモデル、考える深さ | `settings.json` の `subagents.agents["ask-advisor:advisor"]`。組み込みの `/subagents` と同じ場所 |
| 自動で相談するか | `instructions/ask-advisor.instructions.md` があれば自動。中身は `skills/ask-advisor/auto.md` に、Copilot だけの文(助言役のモデルと、同じモデルのときは相談しないこと、スキルが無い所では従わないこと)を足したもの |

- 画面は、拡張のプロセスが `127.0.0.1` で出す。URL に、起動するたびに変わる合い言葉が入る。
- モデルの一覧は、セッションから取る。自分の API キーで足したモデル(`providers.json`)も出る。
- 考える深さは、選んだモデルが対応するものだけを出す。対応していない深さを書くと、Copilot は黙って別の深さで動かす。
- `modelPolicy: required` を一緒に書く。選んだモデルが使えないときに、本体のモデルで代わりをさせず、エラーで止めるため。
- 助言役の定義(`shared/agents/advisor.md`)には `model-policy: required` を付けない。付けると、ここで選んだモデルが
  使われない。設定が無いときに本体のモデルで動いてしまうのは、スキルが `model` を渡すことで防ぐ。
- `settings.json` がリンクなら、組み込みの `/settings` と同じく、リンク先を書き換える。
- `settings.json` は、コメントや末尾のカンマが入っていても読む。コメントがあるときは、書き戻すと消えるので、モデルと
  深さは保存せずに、そのことを画面に出す。自動か手動かは、別のファイルなので切り替えられる。組み込みの `/subagents` は、
  コメントを消して書く。
- 画面を開いたときに自動なら、決まりの文も書き直す。プラグインが新しくなって文が変わっても、開けばそろう。

どれも Copilot CLI 1.0.130-6 で確かめた動き。

テストは `tests/ask-advisor.test.mjs`。
