# nox-marketplace

Claude Code と GitHub Copilot CLI のプラグインのマーケットプレイス。skill・command・agent・extension を
1 つのソース(`shared/`)から各ハーネスの形に生成して配る。OpenCode 向けの生成物も同じソースから作る。

## プラグイン

[プラグイン一覧と使い方](docs/plugins/README.md)

## 使う

### Claude Code

```bash
claude plugin marketplace add noxitro/nox-marketplace
```

```bash
claude plugin install <プラグイン名>@nox-marketplace
```

Claude Code では、プラグインの skill は名前の前にプラグイン名が付く(`/<プラグイン名>:<skill 名>`)。

入れたプラグインを新しくするときは、先にマーケットプレイスの情報を取り直す。次に始めたセッションから効く。

```bash
claude plugin marketplace update nox-marketplace
```

```bash
claude plugin update <プラグイン名>@nox-marketplace
```

### GitHub Copilot CLI

```bash
copilot plugin marketplace add noxitro/nox-marketplace
```

```bash
copilot plugin install <プラグイン名>@nox-marketplace
```

Copilot CLI は `.github/plugin/marketplace.json` を `.claude-plugin/marketplace.json` より先に探すので、
Copilot 向けに生成したプラグイン(`copilot-plugins/`)だけが見える。

入れたプラグインを新しくする。

```bash
copilot plugin update <プラグイン名>@nox-marketplace
```

### OpenCode

OpenCode にはマーケットプレイスが無い。この clone の `dist/opencode` をユーザー環境変数 `OPENCODE_CONFIG_DIR` に
指定すると、OpenCode はそのフォルダの `agent/`・`command/` をグローバルの設定に足して読む。

```powershell
[Environment]::SetEnvironmentVariable('OPENCODE_CONFIG_DIR', '<この clone のパス>\dist\opencode', 'User')
```

## 構成

```text
shared/                 資産とプラグインの使い方の単一ソース
  plugin-docs/<name>.md プラグインごとの使い方
  skills/<name>/SKILL.md
  commands/<name>.md
  agents/<name>.md
  extensions/<name>/    Copilot CLI の拡張。EXTENSION.md(frontmatter と説明)と extension.mjs、その他のファイル
plugins/<name>/         Claude Code のプラグイン(skills・commands・agents は生成物、.claude-plugin/plugin.json は手書き)
  hooks/ types/         Claude Code の mod(画面とフック)がある場合。手書き
copilot-plugins/<name>/ Copilot CLI のプラグイン(skills・agents・extensions は生成物、plugin.json は手書き)
dist/opencode/          OpenCode 向けの生成物(agent/・command/)
docs/plugins/           マーケットプレイス定義と shared/plugin-docs/ から生成する使い方
.claude-plugin/marketplace.json   Claude Code のマーケットプレイス定義
.github/plugin/marketplace.json   Copilot CLI のマーケットプレイス定義
scripts/                build.mjs(生成)・validate.mjs(契約と定義の検査)
tests/                  拡張のコードのテスト(node --test)
toolkit.config.json     既定の出力先プラグイン(claudePlugin)。無ければ toolkit-core
```

生成物もコミットする(ビルドなしで入れられるように)。CI が `shared/` との食い違いを落とす。

## 資産の書き方

`shared/` の各ファイルは YAML の frontmatter を持つ。

```yaml
---
name: example-skill          # ファイル名(skill はフォルダ名)と一致させる。小文字英数字とハイフン、64 字まで
description: いつ使うか      # 1024 字まで
targets: [claude, opencode, copilot]
harness:                     # 任意。ハーネスごとの上書き
  claude:
    plugin: example          # 出力先のプラグイン。plugins/example/.claude-plugin/plugin.json が先に要る
    frontmatter: { model: opus }
  opencode:
    frontmatter: { mode: subagent }
  copilot:
    skip: true               # このハーネスには出さない
---
```

- `targets` に `copilot` を含む資産は、同じ名前の Copilot プラグイン(`copilot-plugins/<plugin>/plugin.json` が要る)にも出る。
  Copilot 向けの command は出せない(プラグインのコマンド形式が公式文書に無いため)。
  モデルを通さずに動かしたいコマンドは、extension がスラッシュコマンドとして登録する。
- extension は Copilot CLI だけのもの(`targets: [copilot]`)。フォルダの中身を、`EXTENSION.md` を除いてそのまま
  `copilot-plugins/<plugin>/extensions/<name>/` へ写す。Claude Code 側に同じ名前のプラグインが無いときは、
  出力先を `harness.copilot.plugin` で指定する。
- OpenCode では、skill は command として出る(command の `agent:` で実行するエージェントを固定できるため)。
- 本文の `{{ARGS}}` は、各ハーネスの引数の書き方に置き換わる。
- 本文にマシン固有の絶対パスを書かない(validate が落とす)。パスは設定や引数で渡す。

プラグインを足したら、定義(`plugin.json`)と両方の `marketplace.json`、使い方の原稿(`shared/plugin-docs/<name>.md`)を同じ変更で直す。
定義があるのにマーケットプレイスに載っていないプラグインは、validate が落とす。

版の番号(`version`)は、Copilot CLI 用の定義にだけ書き、`package.json` とそろえる。Claude Code 用の定義
(`plugins/*/.claude-plugin/plugin.json` と、`.claude-plugin/marketplace.json` のプラグインの項目)には書かない。
Claude Code は、番号が変わるまで、入れてある写しを使い続ける。番号が無ければコミットを版とみなすので、
マージした変更が次の更新で届く。どちらも validate が確かめる。

## 開発

必要なもの: Node.js 22 以上。

```bash
npm install
```

```bash
npm run build
```

```bash
npm run check
```

`build` は `plugins/*/{skills,commands,agents}`・`copilot-plugins/*/{skills,agents,extensions}`・`dist/`・`docs/plugins/` を消して作り直す。
`check` は frontmatter の契約とマーケットプレイスの定義を検査し、生成物が最新かを確かめ、テストを走らせる。

Claude Code の mod(`plugins/<name>/hooks/`)は、Claude Code のコマンドで確かめる。CI では走らない。

```bash
claude plugin validate plugins/<name>
```

```bash
claude plugin test plugins/<name>
```

```bash
npm run smoke
```

`smoke` は、本物の Copilot CLI(`copilot` か `COPILOT_BIN`)にこのマーケットプレイスからプラグインを入れ、
対話画面でコマンドに応答があることと、モデルを使っていないこと(使用量がゼロ)を確かめる。tmux が要る。
ログインは不要で、一時的な `COPILOT_HOME` を使うので、普段の設定には触れない。

CI(`.github/workflows/ci.yml`)では次を確かめる。

| ジョブ | いつ | 内容 |
| --- | --- | --- |
| Validate and check generated output | 毎回 | 定義の検査と、生成物が `shared/` と一致するか |
| Test | 毎回 | テストを Linux と Windows、Node 22 と 24 で |
| Copilot CLI smoke test | `main`・毎週・手動 | `npm run smoke` を最新の Copilot CLI で |
| Markdown lint | 毎回 | Markdown の書式 |

## 変更の流れ

`main` は直接変更しない。ブランチを切って PR を作り、持ち主がマージする(→ [AGENTS.md](AGENTS.md))。

## License

[MIT](LICENSE)
