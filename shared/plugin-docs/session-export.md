# session-export

> Copilot セッションを Markdown に書き出す拡張です。返答ごとのトークンや AI クレジットを含む使用量レポートも出力できます。

```bash
copilot plugin install session-export@nox-marketplace
```

m365 と同じく拡張なので、`copilot --experimental` で起動するか、セッションで `/settings experimental on` を実行しておく。

```text
/export [file] [パス]       Copilot CLI の /export file と同じ Markdown に書き出す
/export-usage [パス]        上に、返答ごとのトークンと AI クレジット、役 × モデルごとの合計を足して書き出す
```

パスなしは作業フォルダの `copilot-session-<セッション ID>.md`(`/export-usage` は `-usage.md`)。フォルダを渡すとその中に、
`.md` のパスを渡すとそのファイルに書く。`/export usage [パス]` は `/export-usage [パス]` と同じ。

どちらも拡張のプロセスで動くスラッシュコマンドで、モデルを呼ばない。Copilot CLI(ターミナル)では組み込みの `/export` が
優先されるので、この拡張の `/export` は組み込みの `/export` が無いホスト(SDK でランタイムを動かすアプリなど)で使う。
`/export-usage` はどこでも使える。仕組みと注意点は [shared/extensions/session-export/EXTENSION.md](../../shared/extensions/session-export/EXTENSION.md) にある。
