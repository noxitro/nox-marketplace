# direction-check

> 作業の途中で、実装が合意した方向からずれていないかを選択肢の質問で確かめる skill。確認だけの `direction-check` と、答えに沿って直す `direction-fix` があります。

エージェントに任せた作業は、頼んだこととの小さなずれに気づかないまま進むことがある。好きなときに呼んで、
会話・計画・いまの差分を突き合わせ、方向に関わる食い違いを選択肢で確かめる。

## 入れる

```bash
claude plugin install direction-check@nox-marketplace
```

```bash
copilot plugin install direction-check@nox-marketplace
```

## 使う

| やりたいこと | 呼び方(Claude Code と Copilot CLI で同じ) |
| --- | --- |
| 確認だけ(読み取りだけ) | `/direction-check` |
| 確認して、ずれを直す | `/direction-check:direction-fix` |

Claude Code の正式な名前は `/direction-check:direction-check` で、短い `/direction-check` でも呼べる。Copilot CLI では、
プラグインと同じ名前の `direction-check` は短い名前だけ、`direction-fix` はプラグイン名を付けた名前で呼ぶ。

どちらも、後ろに気になっていることを書ける。書いたことを優先して見る。

```text
/direction-check 保存形式を変えていないか
/direction-check:direction-fix 設定画面は頼んでいない
```

作業をしている会話の中で呼ぶ。何を頼んだかを会話から読むので、新しい会話で呼ぶと、計画や仕様の文書と差分だけが
手がかりになる。どちらの skill も、エージェントが自分の判断で呼ぶことはない。

## 流れ

1. 合意した方向(目的、やること、やらないこと、守る条件)を、ユーザーの発言、承認した計画、リポジトリの指示から拾う。
   エージェントが自分で書いた説明は、合意の根拠にしない。
2. 幹との分岐点からいまの作業コピーまでの変更を読む。未コミットと未追跡のファイルも含む。
3. 目的のすり替わり、範囲の広がり、抜け、黙って決めたこと、条件の破り、前提の変化を探す。
4. 食い違いを、根拠の場所を添えた選択肢で尋ねる。1 回に 4 問まで、答えに応じて 3 回まで。
5. `direction-check` は、決まった方向をまとめて終わる。`direction-fix` は、答えの範囲だけを直して確かめる。

`direction-check` のあとに同じ会話で `direction-fix` を呼ぶと、答えを引き継ぐので、同じ質問には答え直さなくてよい。
その間に自分で編集した内容は、直す前に読み直して残す。

## 知っておくこと

- **読み取りだけの守り方**: Claude Code では、`direction-check` を呼んだターンの間、編集のツール(`Edit`・`Write`・
  `NotebookEdit`)が拒否される。シェルからの書き込みは、skill の指示で禁じている。Copilot CLI にはツールを拒否する
  設定が skill に無いので、どちらも指示だけで守る。
- **`direction-fix` がしないこと**: 答えの無い論点の修正、コミット、push、ファイル全体の巻き戻し。元に戻せない削除は、
  選択肢にそう書いて尋ねる。答えたときの想像を超えそうな大きな作り直しの前には、もう一度尋ねる。
- **対話画面で使う。** `claude -p` では選択肢を出せないので、質問を文章で出して止まる。`copilot --prompt` では動かない
  (エージェントの判断では呼べない設定にしているため、skill が読み込まれない)。
- バグは探さない。コードの正しさを見るなら、`code-review` や `independent-review` を使う。
