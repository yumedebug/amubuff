# amubuff

## コマンドで使う（OpenCodeみたいにどこでも `amubuff`）

### 1. インストール

```bash
git clone https://github.com/yumedebug/amubuff.git
cd amubuff
npm link
```

`npm link` すると、このフォルダの `bin/amubuff.js` がグローバルコマンド `amubuff` として登録されます。
以降はどのフォルダでも `amubuff` と打つだけで起動できます（作業フォルダは起動した場所になります）。

確認:

```bash
which amubuff
amubuff --version
amubuff --help
```

### 2. APIキーを設定する（毎回打たなくて済む形）

bash の場合、`~/.bashrc` の末尾に追記:

```bash
export AMUBUFF_API_KEY=自分のAPIキー
export AMUBUFF_BASE_URL=https://api.tokenrouter.com/v1
export AMUBUFF_MODEL=deepseek/deepseek-v4.1-flash-1214-free
```

反映:

```bash
source ~/.bashrc
```

zsh の場合は `~/.zshrc`、fish の場合は `set -Ux AMUBUFF_API_KEY 自分のAPIキー` の形で設定してください。
APIキーはコードやGitHubに書かず、環境変数だけで渡してください。

Malibu を使う場合:

```bash
export AMUBUFF_API_KEY=自分のMalibuキー
export AMUBUFF_BASE_URL=https://api.malibu.tech/v1
export AMUBUFF_MODEL=glm-5.3-flash-uncensored
```

### 3. 起動

```bash
# 作業したいプロジェクトのフォルダで
cd ~/my-project
amubuff
```

よく使う起動オプション:

```bash
amubuff --mock              # APIキー不要のモックモード
amubuff --continue          # 直前のセッションを再開
amubuff --resume            # セッション一覧から再開
amubuff -m モデルID          # モデルを指定して起動
amubuff -p "テストを直して"   # 1回だけ実行して終了
amubuff --plain             # TUIなしのプレーンモード
```

### 4. アップデート

```bash
cd amubuffをcloneしたフォルダ
git pull
```

amubuff の中から `/update` と打っても同じことができます（インストール先で `git pull --ff-only` を実行し、結果を表示します。更新があった場合は再起動してください。会話は `--continue` で再開できます）。

`npm link` 済みなら、pull するだけで `amubuff` コマンドの中身も新しくなります。

### 5. アンインストール

```bash
npm unlink -g amubuff
```

### トラブル時

- `amubuff: command not found` → `npm link` をやり直す。npm のグローバルbinが PATH に入っているか `npm bin -g` で確認
- モデルが見つからない（404）→ `AMUBUFF_MODEL` は `deepseek/` のような接頭辞まで含めた正式IDにする。山括弧 `<>` は付けない
- 認証エラー（401/403）→ APIキーと、キー側のIP許可リストを確認


ゼロ依存・ビルド不要の Node.js 製ターミナル TUI コーディングエージェントです。
OpenAI 互換の Chat Completions API（TokenRouter / Malibu / その他の互換エンドポイント）で動作します。

- Node.js **18 以上**（追加の npm パッケージは不要、`npm install` も不要）
- 実行ファイルは `bin/amubuff.js` のみ。TUI は raw mode + ANSI エスケープで描画
- API キーがなくても `--mock` で全機能（ツール権限・差分・サブエージェント・圧縮など）を試せます

> 本リポジトリには API キーやトークンを含みません。キーは必ず環境変数（または各自のシェル設定）で渡してください。

## 起動方法

```bash
git clone https://github.com/yumedebug/amubuff.git
cd amubuff

# モックモード（APIキー不要・ネットワークなし）
node bin/amubuff.js --mock

# 実モデル（例: TokenRouter。モデルIDは利用可能なものに置き換え / 省略で自動選択）
AMUBUFF_API_KEY=sk-xxxxxxxx \
AMUBUFF_BASE_URL=https://api.tokenrouter.com/v1 \
AMUBUFF_MODEL=your-model-id \
node bin/amubuff.js
```

`package.json` の `bin` を登録しているので、`npm link` 後は `amubuff` コマンドとしても起動できます。

```bash
npm link
amubuff --mock
```

TUI は stdin / stdout が TTY のときに起動します。パイプや CI など非 TTY では自動的にプレーンモード（行単位）になります。`--plain` で明示的にプレーンモードを強制できます。

## API プロバイダ設定

### 環境変数

| 変数 | 説明 |
| --- | --- |
| `AMUBUFF_API_KEY` | API キー。最優先で使われます |
| `AMUBUFF_BASE_URL` | OpenAI 互換 API のベース URL。例: `https://api.tokenrouter.com/v1`。末尾の `/chat/completions` は自動で除去、パスがルートのみなら `/v1` を補完 |
| `AMUBUFF_MODEL` | モデル ID。未指定時はプロバイダの `/models` から自動選択、または `/model` で変更 |
| `TOKENROUTER_API_KEY` | `AMUBUFF_API_KEY` 未指定時のフォールバック（`tr_` で始まる場合は `https://api.tokenrouter.io/v1`、それ以外は `https://api.tokenrouter.com/v1`） |
| `MALIBU_API_KEY` | 同上（Malibu: `https://api.malibu.tech/v1`） |
| `OPENAI_API_KEY` | 最後のフォールバック |

- `AMUBUFF_BASE_URL` が指定されていれば常に最優先です。
- キーのみ指定した場合の推論:
  - `mp_...` → Malibu (`https://api.malibu.tech/v1`)
  - `tr_...` → TokenRouter (`https://api.tokenrouter.io/v1`)
  - その他のキー → TokenRouter (`https://api.tokenrouter.com/v1`)
- モデル ID の優先順位: `-m/--model` > `AMUBUFF_MODEL` > `.amubuff/settings.json` に保存されたモデル（`/model` で保存） > 自動選択。

### TokenRouter の例

```bash
# tr_ キー（api.tokenrouter.io）。AMUBUFF_MODEL を省略すると自動選択されます
AMUBUFF_API_KEY=tr_xxxxxxxx \
node bin/amubuff.js

# sk- キーや明示指定（api.tokenrouter.com）
AMUBUFF_API_KEY=sk-xxxxxxxx \
AMUBUFF_BASE_URL=https://api.tokenrouter.com/v1 \
AMUBUFF_MODEL=gpt-4o-mini \
node bin/amubuff.js
```

### Malibu の例

```bash
AMUBUFF_API_KEY=mp_xxxxxxxx \
AMUBUFF_BASE_URL=https://api.malibu.tech/v1 \
AMUBUFF_MODEL=Solstice-AI/GLM-5.3-Flash-UNCENSORED-mlx-oQ4e-DFlash2 \
node bin/amubuff.js
```

Malibu では `/v1/status` から空きのあるモデルを確認し、自動選択にも利用します。料金は公開の `/v1/rate-card` から取得できた場合に反映します。

### その他の環境変数

| 変数 | 既定値 | 説明 |
| --- | --- | --- |
| `AMUBUFF_CONTEXT_WINDOW` | `128000` | コンテキスト上限（トークン概算）。4096〜4000000 |
| `AMUBUFF_MAX_OUTPUT_TOKENS` | `4096` | 1 回の応答の最大出力トークン数（256〜200000） |
| `AMUBUFF_MAX_TURNS` | `50` | 1 回のユーザー入力に対するツールループ上限（1〜200） |
| `AMUBUFF_SUBAGENT_MAX_TURNS` | `16` | サブエージェントのツールループ上限（1〜60） |
| `AMUBUFF_COMPACT_THRESHOLD` | `0.74` | 自動圧縮を始めるコンテキスト使用率（0.4〜0.8） |
| `AMUBUFF_REQUEST_TIMEOUT_MS` | `300000` | API リクエストのタイムアウト（ms） |
| `AMUBUFF_MAX_RETRIES` | `2` | 一時的な API エラー時のリトライ回数（0〜5） |
| `AMUBUFF_BASH_TIMEOUT_MS` | `120000` | `bash` ツールのタイムアウト（ms） |
| `AMUBUFF_TOOL_OUTPUT_CHARS` | `24000` | ツール結果をモデルへ返す最大文字数（中央省略） |
| `AMUBUFF_MCP_TIMEOUT_MS` | `60000` | MCP ツール呼び出しのタイムアウト（ms） |
| `AMUBUFF_INPUT_PRICE` | なし | 入力 100 万トークンあたりの USD 単価（コスト概算の上書き） |
| `AMUBUFF_OUTPUT_PRICE` | なし | 出力 100 万トークンあたりの USD 単価 |
| `AMUBUFF_CACHE_READ_PRICE` | 入力単価と同じ | キャッシュヒット入力 100 万トークンあたりの USD 単価 |
| `AMUBUFF_MOCK` | なし | `1` / `true` でモックモード |
| `AMUBUFF_MOCK_DELAY_MS` | `9` | モック応答の演出ウェイト（0〜200）。テスト用途では `0` |
| `AMUBUFF_NO_MCP` | なし | `1` / `true` で MCP サーバーを起動しない（`--no-mcp` と同じ） |
| `AMUBUFF_TRUST_WORKSPACE` | なし | `1` / `true` で `.amubuff/plugins/*.js` と `.amubuff/mcp.json` の実行を許可（`--trust-workspace` と同じ）。既定は無効で、未信頼リポジトリを開いてもコードは実行されません |
| `AMUBUFF_ALLOW_OUTSIDE_WORKSPACE` | なし | `1` / `true` でワークスペース外のファイル読み書きを許可。既定は境界外・シンボリックリンク経由・`.env` 等の秘密ファイルを拒否 |
| `AMUBUFF_DEBUG` | なし | デバッグログを有効化 |
| `NO_COLOR` | なし | 色なしで描画 |

`.env` は自動では読み込みません。必要なら `set -a; source .env; set +a` のようにシェルから環境変数として読み込んでください（`.env.example` に変数名の雛形があります。`.env` は `.gitignore` 済み）。

### 料金表示について

`/cost` とヘッダーのコストは **概算** です。単価の優先順位は次のとおりです。

1. 環境変数 `AMUBUFF_*_PRICE`
2. モデルカタログ（`/v1/models` の価格フィールド）
3. Malibu の `/v1/rate-card`
4. 組み込みの概算単価（既知のモデル名のみ）

料金情報が不明なモデルは「算出できません」と正直に表示します。実際の請求額はプロバイダの料金ページ・請求書で確認してください。
トークン数はプロバイダが `usage` を返した場合はその値（キャッシュヒット内訳を含む）、返さない場合は文字数ベースの概算を使用し、概算であることを表示します。

## コマンドラインオプション

```
amubuff [options] [prompt]

  -m, --model <id>       使用するモデルを指定（AMUBUFF_MODEL より優先）
  -c, --continue         直前のセッションを再開
  -r, --resume [id]      セッションを再開（id 省略時は最新。番号・ID・IDの先頭一致）
      --mock             モックモード（APIキー不要・ネットワークなし）
      --no-mcp           .amubuff/mcp.json の MCP サーバーを起動しない
      --plain            行単位のプレーンモードで実行
  -p, --print <prompt>   1 プロンプトだけ実行して終了（非対話向け）
  -h, --help             ヘルプ
  -V, --version          バージョン
```

位置引数の `prompt` は TUI では入力欄にプリフィルされ、プレーンモードでは最初の入力として扱われます。

## TUI の操作

| キー | 動作 |
| --- | --- |
| `Enter` | 送信 |
| `Shift+Enter` | 改行（CSI-u 対応端末）。未対応端末では `Ctrl+J` または `Alt+Enter` でも改行可 |
| `Ctrl+C` | 実行中の処理を中断。待機中または中断後 3 秒以内にもう一度押すと終了 |
| `↑` / `↓` | 入力履歴の呼び出し（複数行入力中は履歴が優先。行移動は左右キーなど） |
| `PageUp` / `PageDown` | ログをスクロール（スクロール中はステータスに表示） |
| マウスホイール | ログをスクロール（1ノッチ3行。権限確認中も可。テキスト選択したい場合は Shift を押しながらドラッグ） |
| `←` / `→` / `Home` / `End` | 入力欄のカーソル移動 |
| `Alt+Backspace` | 直前の単語を削除 |
| `Ctrl+T` | 新規タブ（新しいセッション）。タブバー末尾の `+` クリックでも可 |
| `Ctrl+W` | タブを閉じる（最後の1つ・実行中のタブは閉じられない） |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | 次/前のタブへ切替（端末が対応していない場合は `Alt+←` / `Alt+→` でも可） |
| `Alt+1`〜`Alt+9` | 番号でタブ切替。タブバーのクリックでも切替可 |
| モデルピッカー中 | 文字入力で検索（部分一致）/ `↑` `↓`・ホイール・マウスホバーで選択（選択行は背景色でハイライト）/ `Enter`・クリックで確定 / `Esc` で取消 |
| 権限確認中 | `y` = 今回だけ許可 / `n` = 拒否 / `a` = このカテゴリを以降ずっと許可 |

- 起動時と空セッション時はログ先頭に AMUBUFF のASCIIアートロゴを表示します（狭い端末では縮小・省略）。
- ヘッダーの下にブラウザ風のタブバーを表示します。タブごとに会話・入力履歴・入力途中の文章を保持し、実行中のタブにはスピナーが付きます。実行中でも別タブへ切り替えて眺められます（同時実行は1タブのみ）。
- ヘッダーにモデル・作業ディレクトリ・累計トークン・推定コストを表示します（狭い端末ではトークン表示を省略し、入力欄とステータスを優先）。
- 実行中はスピナーと経過時間、権限待ち時は「権限待ち」をステータス行に表示します。
- ブラケットペースト（複数行貼り付け）に対応しています。
- 代替スクリーンバッファとカーソル表示を終了時に復元します。

## スラッシュコマンド

入力欄で `/` を打つとコマンドパレットがポップアップ表示されます。続けて文字を打つとコマンド名・説明で絞り込み（日本語可）、↑↓キー・マウスホイール・ホバーで選択（選択行ハイライト）、Enter・クリックで確定、Escで閉じます。引数が要るコマンド（`/model`、`/profile`、`/resume` 等）は入力欄に `/model ` のように残るので、続けて引数を打ってEnterで実行できます。設定系（`/model` モデル設定、`/profile` プロファイル設定）も一覧から選べます。カスタムコマンドとプラグインコマンドも一覧に含まれます。

| コマンド | 動作 |
| --- | --- |
| `/help` | コマンド・キー操作・モック例のヘルプ |
| `/model` | モデル選択ピッカーを開く（検索欄付きオーバーレイ。↑↓・ホイール・マウスホバーで選択（選択行ハイライト）、Enter・クリックで確定、Esc取消。現在のモデルに ●。プレーンモードでは一覧表示） |
| `/model <model-id>` | モデルを変更し `.amubuff/settings.json` に保存 |
| `/clear` | 会話をクリアして新しいセッションを開始 |
| `/resume` | 保存済みセッションの一覧を表示 |
| `/resume <番号\|ID\|IDの先頭\|latest>` | セッションを再開 |
| `/cost` | トークン使用量・推定コスト・圧縮回数・セッション情報を表示 |
| `/todos` | 現在の Todo リストを表示 |
| `/compact` | 会話履歴を今すぐ要約して圧縮 |
| `/update` | amubuff 本体を最新版に更新（インストール先で `git pull --ff-only`。更新後は再起動が必要） |
| `/plan [on\|off\|approve]` | プランモード切替・承認 |
| `/memory [検索語]` | 永続メモリ表示・検索（`add <文>` で保存） |
| `/skills` | スキル一覧・有効化/無効化 |
| `/profile [名前]` | プロファイル表示・切替 |
| `/export [path]` | セッションをpi形式JSONLで書き出し |
| `/exit` / `/quit` | 終了 |
| `/<カスタムコマンド>` | `.amubuff/commands/*.md` のテンプレートを展開して送信 |

## ツールと権限

| ツール | 説明 | 権限 |
| --- | --- | --- |
| `read` | ファイルを行番号付きで読み取り（`offset` / `limit` 対応） | 不要 |
| `write` | ファイルを作成・上書き（親ディレクトリ自動作成） | 必要（`write` カテゴリ） |
| `edit` | 一意な文字列置換（`replace_all` 対応、`oldString`/`newString` エイリアス可） | 必要（`write` カテゴリ） |
| `bash` | 非対話シェルコマンドを実行し、終了コード・stdout・stderr を返す | 必要（`bash` カテゴリ） |
| `grep` | 正規表現で検索（`include` / `path` 対応、`node_modules` 等は既定で除外） | 不要 |
| `glob` | glob パターンでファイル列挙（`**` / `*` / `?` / `{a,b}` 対応） | 不要 |
| `todowrite` / `todoread` | セッションの Todo リストを更新・取得 | 不要 |
| `task` | サブエージェント（`explore` / `review` / `general`）を実行 | 不要 |
| `mcp__<server>__<tool>` | `.amubuff/mcp.json` の MCP ツール | 必要（`mcp` カテゴリ） |

- `write` / `edit` / `mcp` の実行前には **必ず差分プレビューまたは引数の要約を表示** し、確認後に実行します。権限確認前にファイルを変更することはありません。
- `edit` は差分（`-` / `+`）をプレビューし、一致箇所が 0 件または複数件（`replace_all` 未指定時）ならエラーにします。
- `write` は既存ファイルの場合も上書き差分をプレビューします。
- `a` を選ぶと、そのカテゴリ（`write` は write/edit 共通、`bash`、`mcp`）をセッション中ずっと許可します。`/clear` や再起動でリセットされます。
- 拒否されたツールは実行されず、その旨がモデルへのツール結果として返ります。
- シェルコマンドはプロジェクトの権限でそのまま実行されます（サンドボックスではありません）。内容を確認してから許可してください。

## セッション

- セッションはプロジェクト配下の `.amubuff/sessions/<id>.json` に保存されます（`.gitignore` 済み）。
- `--continue` で直前のセッション、`--resume <id>` で指定セッション（番号・ID・ID の先頭一致）を再開します。
- 会話履歴・Todo・使用トークン・圧縮回数・モデルを保存し、再開時は TUI のログにも履歴を再構成します。
- `.amubuff/sessions/` には会話内容が含まれるため、共有・コミットしないでください。

## プロジェクト指示ファイル

作業ディレクトリ直下の次のファイルをシステムプロンプトに読み込みます（両方ある場合は両方、各 64KB まで）。

1. `AGENTS.md`
2. `AMUBUFF.md`

## カスタムコマンド

`.amubuff/commands/<name>.md` に Markdown を置くと `/<name>` として呼び出せます。

```markdown
---
description: PR をレビューする
argument-hint: <number>
---
次の PR #$1 をレビューしてください。追加の指示: $ARGUMENTS
```

- プレースホルダ: `$ARGUMENTS`（引数全体）、`$1`〜`$9`（クォートを考慮して分割した各引数）
- プレースホルダがないテンプレートに引数を渡すと、末尾に引数が追記されます。
- フロントマターの `description` は `/help` の一覧に、`argument-hint` は引数ヒントに使われます。

## MCP（stdio）

`.amubuff/mcp.json` で stdio の MCP サーバーを設定できます。次のいずれの形式も受け付けます。

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/dir"],
      "env": { "SOME_VAR": "value" }
    }
  }
}
```

```json
{
  "mcp": {
    "local": {
      "type": "local",
      "command": ["node", "path/to/server.js"],
      "environment": { "SOME_VAR": "value" }
    }
  }
}
```

- 対応トランスポートは **stdio のみ** です（HTTP/SSE は未対応としてエラー表示）。
- 起動時に `initialize` → `notifications/initialized` → `tools/list`（ページング対応）を行い、各ツールを `mcp__<server>__<tool>` として登録します（64 文字超はハッシュで短縮、重複も回避）。
- `tools/call` の結果はテキスト/リソースを連結して返します。`isError: true` やタイムアウトはエラーとして扱います。
- MCP ツールの実行は毎回権限確認（カテゴリ `mcp`、`a` で以降自動許可）が必要です。
- サーバーの起動失敗や設定エラーは TUI/プレーンのログに表示され、他の機能は継続します。
- 設定を共有する場合は、`env` に秘密情報を直接書かず、必要に応じて `.amubuff/mcp.json` 自体をコミット対象外にしてください。
- `--no-mcp` または `AMUBUFF_NO_MCP=1` で MCP を無効化できます。
- MCPとプラグインは既定で無効になりました。使う場合は `--trust-workspace` を付けて起動してください。信頼したワークスペース（`--trust-workspace` / `AMUBUFF_TRUST_WORKSPACE=1`）でのみ起動・読み込みされます。MCP サーバーへは環境変数の最小限のみ渡し、API キー等は継承しません。

## サブエージェント

`task` ツールでサブエージェントを実行できます。サブエージェントは独立した短い会話履歴と制限されたツールセットで動き、結果だけを親エージェントに返します。

| 種類 | ツール |
| --- | --- |
| `explore` | `read`, `grep`, `glob` |
| `review` | `read`, `grep`, `glob` |
| `general` | 組み込みツール一式（`task` を除く） |

- 権限確認はサブエージェント内のツール実行時にも発生します（`write` / `bash` / `mcp`）。サブエージェントは `task` を再帰的に呼びません。
- モックモードでは `explore` / `review` が `glob **/*` を実際に呼び出してファイル一覧を返すため、サブエージェントのツールループを確認できます。

## Todo 管理

- モデルは `todowrite` で Todo を更新し、`todoread` で取得できます。
- ステータスは `pending` / `in_progress` / `completed`、優先度は `high` / `medium` / `low`。
- 現在の Todo はセッションに保存され、システムプロンプトに含まれます。`/todos` で表示できます。
- モックモードでは `todos [x] done; [~] doing; [ ] todo` の形式で入力できます。

## コンテキスト圧縮

- コンテキスト使用量の概算が `AMUBUFF_COMPACT_THRESHOLD`（既定 0.74）を超えると、古い会話をモデルで要約して置き換えます。
- 要約は入力が長い場合チャンクに分割して段階的に統合します。
- `/compact` で手動実行することもできます。
- 圧縮後は `[Conversation summary — earlier messages were compacted to save context]` を先頭にした要約メッセージと直近の履歴を保持します。
- 要約に失敗した場合は履歴を保持したまま続行し、警告を表示します。
- 圧縮の要約 API 呼び出し分もトークン使用量・コストに加算されます。

## モックモード

`--mock`（または `AMUBUFF_MOCK=1`）では API キー・ネットワークなしで動作します。入力パターンの例:

```
read package.json
write hello.txt こんにちは
edit hello.txt こんにちは => hello
bash echo hi
!pwd
grep TODO in **/*.js
glob **/*.js
todos [~] 調査; [ ] 修正
explore
review
general テストを書いて
```

TUI で `write` / `edit` / `bash` を実行すると実際に権限確認と差分プレビューが発生し、許可した場合のみファイル変更・コマンド実行が行われます。

## 拡張機能（mochibuff相当）

### BYOK: Ollama / llama.cpp（APIキー不要のローカルサーバー）

OpenAI互換なら何でも使えます。ローカルサーバーはキーなしで起動できます
（`localhost` / `127.0.0.1` のURLは自動でキー不要扱い。それ以外でキーを省く場合は `AMUBUFF_NO_KEY=1`）。

```bash
# Ollama
ollama serve
AMUBUFF_BASE_URL=http://localhost:11434/v1 AMUBUFF_MODEL=qwen3:8b amubuff

# llama.cpp (llama-server)
llama-server -m model.gguf --port 8080
AMUBUFF_BASE_URL=http://127.0.0.1:8080/v1 AMUBUFF_MODEL=local amubuff
```

### 常駐デーモン（heartbeat / cron / キュー / inbox / Webhook / UI）

```bash
amubuff daemon start     # バックグラウンド起動
amubuff daemon status
amubuff daemon stop
amubuff daemon run       # フォアグラウンド（systemd等向け）
```

- HTTP APIは `127.0.0.1:18790`（`AMUBUFF_DAEMON_PORT` で変更）。`GET /` がコントロールUI（チャット/状態/ログ）、
  `GET /status`、`POST /api/chat {text}` 同期実行、`POST /message {text}` キュー投入、
  `POST /webhook` 任意JSONをタスク化、`GET /api/tasks`、`GET /api/logs`
- `AMUBUFF_GATEWAY_TOKEN` を設定すると POST に `Authorization: Bearer <token>` が必須になります
- heartbeat: `~/.config/amubuff/workspace/HEARTBEAT.md` の内容を定期実行（結果に `HEARTBEAT_OK` を含めば静かにログのみ）
- cron: `amubuff cron add "daily 07:00" "朝の確認"` / `amubuff cron list` / `amubuff cron remove <id>`。
  スケジュールは5フィールドcron（`0 7 * * *`）と簡易形式（`every 30m`、`daily 07:00`、`weekly mon 09:00`）対応
- キュー/inbox: `amubuff queue add "タスク"`、`~/.config/amubuff/inbox/*.md` にファイルを置くと自動投入され `inbox/done/` へ移動
- デーモン経由の書き込み・bashは既定で拒否されます。許可するには `AMUBUFF_DAEMON_AUTO_APPROVE=1`
  （またはプロファイルの `autoApprove: true`）。信頼できる環境でのみ有効化してください
- データ置き場は `AMUBUFF_HOME`（既定 `~/.config/amubuff`）
- `daemon start` は既に稼働中なら二重起動せず「既に稼働中です」と表示し、起動後は `/status` で実際に
  応答するか確認してから成功を表示します（失敗時はログ末尾を出してpidファイルを残しません）。
  `daemon status` / `stop` はpidファイルだけでなくポートの所有プロセスと実プロセスも確認するので、
  pidファイルが古くても稼働中のデーモンを見失いません。環境変数を変えたら `daemon stop` → `daemon start`
  で入れ替えてください（古いデーモンがTelegram pollingを掴んだままになります）

### チャネル連携（Telegram / Discord / Slack / LINE）

> 既存利用者へ: Slack/Discordは署名検証が必須になり、`webhookSecret`だけの設定では401になります。Slackは `SLACK_SIGNING_SECRET`、Discordは `DISCORD_PUBLIC_KEY` を設定してください。

未設定チャネルは無効のままです。設定は環境変数か `.amubuff/channels.json`（秘密情報は環境変数推奨）。

```bash
export TELEGRAM_BOT_TOKEN=...        # Bot API long-polling で受信し返信
export DISCORD_WEBHOOK_URL=...       # incoming webhook へ送信（任意）
export DISCORD_PUBLIC_KEY=...        # Discord受信（Interactions）の署名検証用公開鍵
export SLACK_WEBHOOK_URL=...         # incoming webhook へ送信（返信に必要）
export SLACK_SIGNING_SECRET=...      # Slack受信（Events API）の署名検証用
export LINE_CHANNEL_ACCESS_TOKEN=...
export LINE_CHANNEL_SECRET=...       # 署名検証に使用
amubuff daemon start
```

受信はデーモンの `POST /channels/<channel>` で受け、キュー経由で実行して同じチャネルへ返信します。
認証は実サービスが実際に送る方式だけを認めます: LINEはチャネルシークレットのHMAC署名、
Slackは Events API / スラッシュコマンドの Signing Secret（HMAC、`url_verification` 応答付き。受信URLに
`/channels/slack` を指定）、Discordは Interactions Endpoint URL に `/channels/discord` を指定し
Ed25519署名を検証（PING応答・deferred ack付き。スラッシュコマンドの `text` オプションが依頼文になり、
回答は deferred 応答を編集して返ります）、Telegramは polling か `setWebhook` の `secret_token`
（`.amubuff/channels.json` の `telegram.webhookSecret`）。
Discord/Slackの旧 `webhookSecret`（カスタムヘッダ）は実サービスが送れないため認証として扱いません。
署名用の設定がないチャネルへの受信は、ゲートウェイ（`AMUBUFF_GATEWAY_TOKEN` / localhost判定）を
通らない限り拒否されます（fail-closed）。Discord / Slack の署名は5分以内のタイムスタンプのみ有効で、受信済みIDはデーモンホームに永続化されるため、再起動後の再送でも二重実行されません。返信先もキューに永続化され、再起動をまたいでも回答が返ります。実サービスとの接続は未検証です（コードとフェイクでのテストまで）。

### 永続メモリとスキル

- `~/.config/amubuff/workspace/MEMORY.md`（長期メモリ、システムプロンプトに自動注入）と
  `memory/YYYY-MM-DD.md`（日次ノート）。検索はキーワード＋BM25風スコア＋新しさのハイブリッド
- ツール: `memory_search` / `memory_write`、`skill_save` / `skill_list` / `skill_load`
  （スキルは `workspace/skills/<名前>/SKILL.md`）
- CLI: `amubuff memory [検索語]`、`amubuff memory add "文"`、`amubuff skills [enable|disable <名前>]`
- TUI: `/memory`、`/skills`

### プロファイル分離と送信者ルーティング

`.amubuff/profiles.json`:

```json
{
  "profiles": {
    "work":  { "model": "deepseek/deepseek-v4.1-flash-1214-free", "autoApprove": false },
    "guest": { "readOnly": true, "denyTools": ["web_fetch"] }
  },
  "routes": [
    { "channel": "telegram", "sender": "12345", "profile": "guest" }
  ]
}
```

`amubuff --profile guest`、TUIでは `/profile guest` で切替。デーモン経由のメッセージは
チャネル＋送信者IDで自動ルーティングされます。`routes` の形式不正や存在しないプロファイルへのルーティングは fail-closed（読み込みエラー／全ツール無効）になります。未信頼ワークスペースでは制限系（`readOnly` / `tools` / `denyTools`）のみ有効で、`autoApprove` と `workspace` は `--trust-workspace` 時のみ有効です。`tools` で許可リスト、`readOnly` で書き込み系を全て禁止できます。`readOnly` で使えるのは `read`、`grep`、`glob`、`repo_map`、`code_search`、`memory_search`、`skill_list`、`skill_load`、`web_search`、`todoread`、`view_image` の11ツールだけで、`web_fetch`・browser系・MCP・プラグイン・書き込み系は使えません。

### リポジトリマップ / BM25検索 / 自己検証 / プランモード

- `repo_map` ツール: ファイル一覧＋主要シンボルの地図。`code_search` ツール: BM25で関連コード検索
- 編集後自己検証: write/edit のたびに構文チェック（JSは `node --check`、JSONはパース）を自動実行し結果を返します。
  `AMUBUFF_VERIFY_CMD="npm test"` で任意コマンドも実行。無効化は `AMUBUFF_NO_VERIFY=1`
- プランモード: `/plan on` で読み取り専用調査＋計画提示、`/plan approve` で承認して実行、`/plan off` で終了

### ブラウザ制御 / 画像認識 / Web検索 / サンドボックス

- ブラウザ: Chromeを `--remote-debugging-port=9222` で起動しておくと、`browser_navigate` /
  `browser_eval` / `browser_text` ツールがCDP経由で操作します（接続先は `AMUBUFF_BROWSER_ENDPOINT`）。
  WebSocketは自前実装。実ブラウザでの動作は未検証です
- 画像: `view_image` ツールで画像を添付（vision対応モデルが必要）
- Web: `web_search` / `web_fetch`。`web_fetch`とbrowser系ツールは `bash` カテゴリで確認されます。bashをセッション中ずっと許可すると、これらも自動許可になります。`BRAVE_API_KEY` / `TAVILY_API_KEY` があればそちら、無ければDuckDuckGo Lite
- サンドボックス: bashツールの実行先を切り替えられます

```bash
AMUBUFF_SANDBOX=docker AMUBUFF_SANDBOX_IMAGE=node:20-slim amubuff   # podmanも可
AMUBUFF_SANDBOX=ssh AMUBUFF_SANDBOX_SSH=user@host amubuff
```

### プラグインとスキルハブ、pi相互運用

- プラグイン: `.amubuff/plugins/*.js` に `{name, tools:[{name,description,parameters,execute}], commands:{名前: テンプレート}}`
  をexportすると、ツールとスラッシュコマンドが追加されます（プラグインツールは権限確認あり）
- スキルハブ: 保存済みスキルは `/skills` / `amubuff skills` で一覧・有効化・無効化できます
- pi相互運用: `/export [path]` または `amubuff pi export [path]` でセッションをJSONL書き出し、
  `amubuff pi import <path>` で取り込み。pi実機の形式とは未照合です

## テスト

```bash
npm test
```

Node.js 標準の `node --test` を使用し、設定・料金・diff/glob・ツール・セッション・LLM クライアント（ローカル HTTP サーバー）・MCP（フェイク stdio サーバー）・エージェントループ/権限/サブエージェント/圧縮・App のスラッシュ/カスタムコマンド・TUI ヘルパー/key 解析・プレーンモードの E2E を検証します。追加の依存パッケージはありません。

## 既知の制限・注意

- OpenAI 互換の `/chat/completions`（ストリーミング SSE、非対応プロバイダでは非ストリーミング JSON にフォールバック）のみ対応です。Responses API 等は未対応です。
- プロバイダが `stream_options.include_usage` を拒否した場合は、それを外して再送し、usage が返らなければ概算トークン数を使用します。
- MCP は stdio トランスポートと `ping` / `roots/list` のサーバー要求のみ対応です。リソース・プロンプト・サンプリング等は未対応です。
- 自動モデル選択は `/v1/models` の一覧と Malibu の `/v1/status` に依存します。プロバイダによっては `/model <id>` で明示指定してください。
- 極端に小さいコンテキスト設定で短い履歴を圧縮すると、要約メッセージの固定ヘッダー分などで概算トークン数が一時的に増えることがあります。
- 料金・トークン数は概算であり、プロバイダの実際の請求を保証しません。
- `bash` と MCP サーバーはローカルプロセスとして動作します。権限確認の内容を確認し、信頼できるコマンド・設定のみを使用してください。
- チャネル連携（実Telegram/Discord/Slack/LINE）、CDPブラウザ制御（実Chrome）、pi実機形式、docker/podman/sshサンドボックスの実機実行は未検証です。コードとモック/フェイクでのテストまで用意してあります。
- デーモンのHTTP APIは127.0.0.1バインド前提です。外部公開する場合は `AMUBUFF_GATEWAY_TOKEN` を必ず設定してください。

## ライセンス

MIT（`LICENSE` を参照）
