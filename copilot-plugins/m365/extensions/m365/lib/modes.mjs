// The modes the m365 screen offers without any m365.json: a fixed instruction put before the
// question, whether the changes in the working folder go with it, and the question sent when
// the box is left empty. They are profiles like those of m365.json, and a profile there with
// the same name replaces one of them.

export const BUILTIN_MODES = {
  レビュー: {
    description: '会話と作業フォルダの変更(git diff)を読んで、問題を指摘してもらう',
    instructions: [
      'あなたはコードレビューの担当です。日本語で答えてください。',
      '添えた作業フォルダの変更(git diff)を、これまでの会話で決めた目的に照らしてレビューしてください。',
      '指摘は重大なものから順に、該当するファイルと箇所、問題、直し方を書いてください。問題が無い点を長く書く必要はありません。',
      '差分が切り詰められている場合は、見えている範囲での指摘だと明記してください。',
    ],
    attach: { diff: true },
    question: 'この変更をレビューしてください。',
  },
  質問: {
    description: '会話と変更を踏まえて、質問に答えてもらう',
    instructions: ['日本語で答えてください。結論を最初に書き、根拠は箇条書きにしてください。', '添えた会話と変更は前提として読み、質問にだけ答えてください。'],
    attach: { diff: true },
  },
  要約: {
    description: 'これまでの会話と変更を要約してもらう',
    instructions: [
      '日本語で答えてください。',
      '添えた会話と作業フォルダの変更から、これまでに決めたこと、済んだ作業、残っている作業、未解決の問題を、それぞれ箇条書きで短くまとめてください。',
    ],
    attach: { diff: true },
    question: 'ここまでの作業を要約してください。',
  },
}

/** The mode used when no m365.json names a default. */
export const BUILTIN_DEFAULT = '質問'
