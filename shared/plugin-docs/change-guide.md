# change-guide

> 変更の内容を自分で理解するための skill。全体像、読む順番、知っておくべき判断を説明し、深掘りと確認問題も選べます。

エージェントが書いた変更などを、読む順番に沿って案内する。変更の良し悪しは判定せず、ファイルも変更しない。

## 入れる

```bash
claude plugin install change-guide@nox-marketplace
```

```bash
copilot plugin install change-guide@nox-marketplace
```

## 使う

呼び方は Claude Code と Copilot CLI で同じ。Claude Code の正式な名前は `/change-guide:change-guide`。

```text
/change-guide                         幹との分岐点からいまの作業コピーまでを案内する
/change-guide src/store.js            対象を絞る
/change-guide HEAD~3..HEAD            コミットの範囲を案内する
/change-guide 保存の流れを知りたい    知りたいことを中心に案内する
/change-guide 問題を出して            案内のあと、続けて確認問題を出す
```

## 流れ

1. **案内**: 全体像、読む順番(変更の前と後の動作)、知っておくべき判断とその理由を説明する。
2. **深掘り**: 詳しく見たいところを選択肢で選ぶと、具体的な入力でコードの流れを追う。自由に質問も書ける。
3. **確認問題**: 選んだときだけ、動作を予想する問題を 2〜3 問まとめて出し、答えたあとに理由付きで答え合わせをする。

## 知っておくこと

- 理由は、会話・コミットメッセージ・コメント・文書にあれば出どころを添え、無ければ「推測」と書く。作業をした会話の中で
  呼ぶと、経緯も使って説明できる。
- コードを読んで説明する。動かして確かめるわけではない。
- 不具合や、頼んだことと違う点を探す skill ではない。気づいたものは 1 行で伝える。正しさは `code-review`、
  方向のずれは `direction-check` で確かめる。
- **読み取りだけの守り方**: Claude Code では、呼んだターンの間、編集のツール(`Edit`・`Write`・`NotebookEdit`)が
  拒否される。シェルからの書き込みと、Copilot CLI での編集は、skill の指示で禁じている。
- ユーザーが呼んだときだけ動く。対話画面で使う。`claude -p` では選択肢を出せないので、案内のあとに選択肢を文章で
  出して止まる。`copilot --prompt` では動かない。
