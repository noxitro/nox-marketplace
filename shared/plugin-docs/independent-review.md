# independent-review

> 実装セッションとは別の文脈で差分を読み直し、ビルドとテストを実行して、根拠付きで問題を報告するレビューエージェントです。コードは変更しません。

```bash
copilot plugin install independent-review@nox-marketplace
```

カスタムエージェント `independent-reviewer` が入る。変更を実装したセッションの中から名指しで頼むと、サブエージェントとして
別の文脈で動くので、実装中のやり取りを知らない目で差分を読み直す。頼まれていないときに本体が自分から呼ぶことは想定していない。

```text
independent-reviewer エージェントで、未コミットの変更を独立レビューして
independent-reviewer エージェントで、main から分かれた後の差分をレビューして
```

対話モードの `/agent` で選んで使うときは、`/new` で新しい会話を始めてから選ぶ。実装した会話のまま `/agent` で
切り替えると、そのセッションの会話が見えたまま動くので、別の文脈にならない。

レビューだけを 1 回走らせるときは、次のように起動する(`npm test` はリポジトリのテストのコマンドに置き換える)。

```bash
copilot --agent independent-review:independent-reviewer --allow-tool="shell(npm test)" --deny-tool="shell(git push:*)" --deny-tool="shell(git commit:*)" --deny-tool="shell(git reset:*)" --deny-tool="shell(git checkout:*)" --deny-tool="shell(git switch:*)" --deny-tool="shell(git restore:*)" --deny-tool="shell(git clean:*)" --deny-tool="shell(git stash:*)" --prompt "独立レビューして"
```

- `--agent` には、プラグイン名を前に付けた名前を渡す。付けないと `No such agent` で止まる(Copilot CLI 1.0.129 で確認)。
- `--prompt` での実行は許可を尋ねられないので、許可していないツールの要求は拒否される。`git status` や `git diff` の
  ような読み取りだけのコマンドは許可なしで動くが、テストのコマンドは `--allow-tool` で許可しておく。
- `--allow-tool="shell(git:*)"` や `--allow-all-tools` のように広く許可すると、`git reset` なども確認なしで動く。
  `--deny-tool` は `--allow-*` より強いので、書き換える git のコマンドは上のように拒否しておく。
- PR を指定してレビューさせるときに使う `gh pr view` と `gh pr diff` も、読み取りだけなので許可なしで動く。
- 引用符は二重引用符にしてある(PowerShell・bash・cmd のどれでも同じに読まれる)。

対象の決め方と、返ってくる結果:

- 範囲を言わなければ、既定のブランチから分かれた後の変更を、コミット済みと未コミット(未追跡のファイルを含む)を
  まとめて対象にする。既定のブランチにいるときは、push していないコミットと未コミットの変更になる。
- 報告は、判定、対象、変更の意図、必須の指摘(場所・条件・確度・根拠・直し方の案)、参考の所見、確かめたこと、
  確かめられなかったことの順に返る。
- 判定は `要修正`(確かめた必須の指摘がある)/ `判定できない`(対象が決まらない、テストがあるのに 1 つも走らない)/
  `要確認`(推測の必須の指摘だけがある、または一部を確かめられなかった)/ `問題なし` のどれか。
- 渡すツールは `read`・`search`・`execute` で、編集のツールは渡さない。ただしテストを走らせるためにシェルを
  使えるので、「書き込まない」はエージェントへの指示であって、仕組みによる保証ではない。
- モデルは定義で固定していない。実装したセッションの中から呼ぶと、そのセッションのモデルを引き継ぐ。
  レビューだけを 1 回走らせるときは、`--model` で実装に使ったのとは別のモデルを選ぶと、同じ見落としが重なりにくい。
- 同じ名前(ファイル名 `independent-reviewer`)のエージェントが個人やプロジェクトの側にあると、そちらが優先され、
  プラグインのものは読まれない。
