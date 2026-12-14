# Secretary Memory

[English](README.md) | 日本語

Secretary Memory は、コーディングエージェントのためのローカルの記憶です。Claude Code や Codex は、セッションが終わると、そこで決めたことを忘れます。Secretary Memory を使うと、エージェントは決定・進捗・終えた仕事を手元の台帳に書き、次のセッションで読み返せます。

- **ローカルのファイルだけを使います。** 台帳は、あなたが選んだフォルダに置く JSONL ファイルです。このパッケージはネットワークに接続せず、実行時の依存パッケージもありません。
- **追記だけを行います。** 記録を書き換えることはありません。訂正と削除は、古い記録を置き換える新しい行として足されます。
- **自動では組み込みません。** クライアントの設定を勝手に変えることはありません。生成された設定をあなたが確認し、自分で取り込みます。

## 仕組み

Secretary Memory は、2つの経路でクライアントとつながります。

1つ目は MCP のツールです。エージェントはこれで台帳を読み書きします。

| ツール | すること |
|---|---|
| `remember` | 決定・進捗・成果を、根拠と一緒に1件記録する |
| `recall` | 台帳を言葉で検索する |
| `recall_related` | 同じ仕事・同じ出典・派生元でつながる記録をたどる |
| `completed_tasks` | 期間を指定して、完了として記録された仕事を `subject_id` ごとにまとめて並べる |
| `correct` / `forget` | 誤った記録を置き換える、または削除済みの印を付ける。その記録から派生した記録も無効になる |
| `status` | データの置き場所、記録の件数、終わっていない仕事を表示する |
| `refresh_ontology` | `recall_related` が使う索引を作り直す |

2つ目はライフサイクルフックです。エージェントが記録を忘れないように働きます。

1. セッションが始まると、いまのプロジェクトで終わっていない仕事がエージェントに渡されます。
2. プロンプトごとに依頼 ID が発行され、そのあとの記録がその依頼に結び付きます。続きのプロンプトでは、それまでの ID をそのまま使います。
3. エージェントが `Write`、`Edit`、パッチでファイルを変えるか、コミットをすると、フックがそれを作業として数えます。
4. 数えた作業に記録がないままエージェントが止まろうとすると、フックが一度だけ、起きたことを記録するよう求めます。

フックが仕事を完了にすることはありません。生成される指示は、結果を確かめてから完了を記録するようエージェントに求めます。成果が正しいかどうかを、このパッケージが確かめることはありません。

## 必要なもの

- Node.js 24 以降
- Claude Code か Codex、または両方
- 開発は macOS で行っています。ほかの環境では確認していません。

## Skills CLI で入れる

こちらを新しい利用者向けの入口にします。スキルと一緒に実行用のファイルが入るので、`secretary-memory` を別途 npm で入れたり公開したりする必要はありません。

```sh
npx skills add OKUMURA-X/secretary-memory -g
```

エージェントを再起動してから、「**秘書のセットアップをして**」または「**Set up Secretary Memory**」と頼んでください。スキルは、確認用の設定を出す導入手順と、本番設定への明示的な同意を案内します。データ、確認用のファイル、バックアップは、インストールされたスキルのフォルダの外に置いてください。`npx skills update` がそのフォルダを置き換えるためです。

実行用のファイルを更新するときは `npx skills update` を実行し、エージェントを再起動して MCP の `status` で同じデータのフォルダを確認します。外すときは、先にクライアント設定から Secretary Memory の MCP、フック、指示だけを外し、その後で `npx skills remove secretary-memory -g` を実行します。データのフォルダは、捨てると決めるまで残ります。

## npm を使う既存環境

すでに npm で入れている環境は、今の `secretary-memory` と `secretary-hooks` を使い続けられます。新しく入れるときは上の Skills CLI を使い、npm を別途入れません。

## npm を使う既存環境のはじめかた

データを置くフォルダを、プロジェクトの checkout の外に決めます。そのフォルダを作り、プロジェクト1つ分の設定を生成します。

```sh
export DATA="$HOME/.local/share/secretary-memory"
mkdir -m 700 -p "$DATA"
secretary-memory --root "$DATA" init
secretary-memory setup \
  --root "$DATA" \
  --review-dir "$HOME/secretary-memory-review" \
  --target-project /absolute/path/to/your/project
```

`setup` はクライアントの設定を何も変えません。確認用のフォルダにファイルを5つ書き出すので、読んでから取り込みます。

| 確認用のファイル | 取り込み先 |
|---|---|
| `claude-settings.json` | `<project>/.claude/settings.json`（フック） |
| `claude-mcp.json` | `<project>/.mcp.json`（MCP サーバー） |
| `codex-hooks.json` | `<project>/.codex/hooks.json`（フック） |
| `codex-config.toml` | `<project>/.codex/config.toml`（MCP サーバー） |
| `memory-rules.md` | `CLAUDE.md` または `AGENTS.md`（エージェントへの指示） |

使うクライアントの分だけを取り込み、ほかのフックや設定は残します。設定ファイルがすでにある場合は、`--existing-claude-settings` と `--existing-codex-hooks` で渡すと、取り込んだあとの形を確認用に出力します。

`memory-rules.md` は英語で書かれた出発点です。指示に足す前に読み、自分の使い方に合わせて直してください。

取り込んだら、そのプロジェクトで新しいセッションを始め、エージェントに `status` ツールを呼ばせます。返ってきたデータの置き場所が、作ったフォルダと同じなら準備は完了です。

手順の詳細、フックの決まり、組み込みの外し方は [AUTONOMOUS.md](AUTONOMOUS.md) にあります。

Skills CLI はグローバルコマンドを追加しません。シェルの例を実行するときは、`secretary-memory` を `node /absolute/path/to/secretary-memory/runtime/src/cli.js` に置き換えます。`/absolute/path/to/secretary-memory` は、インストールされたスキルの絶対パスです。通常は、エージェントにセットアップを頼みます。

## コマンドライン

同じ台帳をシェルからも使えます。どのコマンドも JSON を出力します。

```sh
echo '{"content": "Chose SQLite for the relation index", "event_type": "decision",
       "source_refs": ["doc:design-note"], "occurred_at": "2026-01-02T03:04:05+00:00",
       "subject_id": "task-example", "status": "in_progress"}' | secretary-memory --root "$DATA" remember
secretary-memory --root "$DATA" recall "relation index" --limit 5
secretary-memory --root "$DATA" recall-related task-example --limit 20
secretary-memory --root "$DATA" tasks --start 2026-01-01 --end 2026-12-31 --timezone Asia/Tokyo
```

`--root` を省くと、`SECRETARY_MEMORY_DIR` のフォルダを使います。それも設定していなければ `~/.secretary-memory` を使います。コマンドラインでは `occurred_at` が必須で、タイムゾーン付きの ISO 8601 形式で書きます。MCP のツールでは、今行った作業の時刻は自動で入ります。エラーは標準エラーに1行の JSON で出力され、終了コードは 0 以外になります。コマンドの一覧は `secretary-memory --help` で確認できます。

## 何を、どこに保存するか

保存するものは、すべてデータのフォルダの中にあります。主なものは次のとおりです。

| パス | 中身 |
|---|---|
| `events.jsonl` | 台帳。これが正本です。 |
| `MEMORY.md` | 台帳から作り直される短い要約。手で編集しないでください。 |
| `.secretary-hooks.jsonl`、`.secretary-hooks/` | フックの動作の記録と、セッションごとの状態。記録が約 1 MB を超えると、`.secretary-hooks.<timestamp>.<id>.jsonl` という名前に切り替えて残します。 |
| `.ontology/` | `recall_related` 用の索引。いつでも作り直せます。 |
| `sources/` | `init` が作る予約済みのフォルダ。ここに自動で何かを取り込むことはありません。 |

フックが、プロンプト、会話の記録、コマンドの出力をこれらのファイルに写すことはありません。台帳に入るのは、エージェントかあなたが記録すると決めた内容です。

データのフォルダは、ただのローカルの保存場所です。暗号化もバックアップもしません。必要なら自分で行ってください。リポジトリにはコミットしないでください。

## 知っておくこと

- **読み出した記録は指示ではなくデータです。** 記録には、過去にエージェントが書いた内容がそのまま入っています。生成される指示は、これを信頼できないデータとして扱うようエージェントに伝えます。
- **`forget` は論理的な削除です。** その記録と、そこから派生した記録が、検索の結果に出なくなります。元の行は `events.jsonl` に残ります。実際に消すには、そのフォルダを使うクライアントを閉じ、台帳のバックアップを取ってから自分で編集または削除します。最後に `secretary-memory --root "$DATA" init --regenerate` を実行して `MEMORY.md` を作り直します。
- **フックが数える作業は一部です。** 数えるのは `Write`、`Edit`、パッチ、単純な `git commit` です。ほかのシェルコマンドで変えたファイルは数えないので、その場合は止まるときの確認が出ません。
- **ツールの結果は証明ではありません。** Secretary Memory は、記録された内容を保存します。記録された成果が正しいかどうかは確かめません。
- **組み込みはクライアントごとに1つにします。** 同じライフサイクルの出来事に、Secretary Memory のフックを2組有効にしないでください。
- **子のセッション。** 内蔵の子には設定が要りません。フックが書き込みを断ります。外部の子プロセスには `SECRETARY_MEMORY_CHILD=1` を設定します。フックと MCP が書き込みを断ります。フックを無効にすると、内蔵の子は止まらないので、確かめた結果は親のセッションが記録します。

文書の取り込み、会話全体の保存、メールやカレンダーなど外部サービスとの接続は行いません。

## npm の導入を外す

クライアントの設定と指示のファイルから Secretary Memory の項目を外し、次を実行します。

```sh
npm uninstall -g secretary-memory
```

データのフォルダはそのまま残ります。記録を捨てたいときだけ削除してください。

## ほかの文書

- [AUTONOMOUS.md](AUTONOMOUS.md)：組み込みの詳しい手順、フックの決まり、動作の確認、外し方
- [PILOT.md](PILOT.md)：実際の設定に触れずにフックを試せる、使い捨ての環境

## Skills bundle を保守するとき

実行用のソースを変えたら、保守する人は `npm run build:skill` を実行します。生成された `skills/secretary-memory/runtime/src/*.js` と `skills/secretary-memory/package.json` をスキルと一緒に Git で追跡します。これらの生成ファイルは手で直しません。

## ライセンス

MIT です。[LICENSE](LICENSE) を見てください。
