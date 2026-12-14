# r2-vault を Windows PC で試す

PowerShell と Node.js 22.12 以上を使います。API は `http://localhost:8787` で起動し、D1 と R2 は Wrangler のローカルシミュレーションを使います。`--remote`、デプロイ、Stripe の申込み・管理画面は使いません。

## 1. ローカル API を起動

`packages/r2-vault/api` で実行します。既に `.dev.vars` がある場合は作成コマンドを省略し、値がローカル実験用か確認してください。

```powershell
npm ci
$localJwtSecret = node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
(Get-Content .dev.vars.example -Raw).Replace('change-me-local-only', $localJwtSecret) |
  Set-Content .dev.vars -Encoding ascii
Remove-Variable localJwtSecret

$env:WRANGLER_SEND_METRICS = 'false'
$env:CLOUDFLARE_INCLUDE_PROCESS_ENV = 'false'
npx wrangler d1 migrations apply r2-vault --local
npx wrangler dev --port 8787 --log-level error
```

`.dev.vars.example` の `DOWNLOAD_MODE=worker` を使うと、Worker がローカル R2 から暗号文を返します。R2 API トークンは不要です。`OPENAI_API_KEY`、`STRIPE_SECRET_KEY`、`STRIPE_WEBHOOK_SECRET` は空欄にします。OpenAI キーが空なら AI 分類は無効になり、ルールで「迷い」となったファイルは保存されます。

## 2. 実験用フォルダーを作る

ホーム直下に実験用の入力フォルダーと空の復元先を別々に作ります。OS の一時フォルダーは、自動分類で除外されることがあります。

```powershell
$sourceDir = Join-Path $env:USERPROFILE 'r2-vault-t24-source'
$restoreDir = Join-Path $env:USERPROFILE 'r2-vault-t24-restored'
New-Item -ItemType Directory -Force $sourceDir, $restoreDir | Out-Null
'r2-vault local test' | Set-Content (Join-Path $sourceDir 'notes.txt')
```

バックアップ前に保存対象を `$sourceDir` だけに限定してください。全ドライブを選ぶと、暗号化した複製が `api/.wrangler/state` に溜まり、PC の空き容量を消費します。

## 3. デスクトップまたは CLI でサインアップ

### デスクトップ（Electron）

別の PowerShell で `packages/r2-vault` から実行します。開発用のプロファイルを分けるため、`--user-data-dir` を指定します。`R2VAULT_API_URL` は新しいプロファイルの既定値です。既存の `config.json` があれば、保存済みの `apiUrl` が優先されます。

```powershell
npm --prefix .\core ci
npm --prefix .\client ci
Set-Location .\desktop
npm ci
npm run build

$desktopData = Join-Path $env:LOCALAPPDATA 'r2-vault-t24\desktop'
New-Item -ItemType Directory -Force $desktopData | Out-Null
$env:R2VAULT_API_URL = 'http://localhost:8787'
npx electron . "--user-data-dir=$desktopData"
```

サインアップ画面で `local@example.test` を登録し、新しい鍵を作ってリカバリーフレーズの確認を完了します。設定の「バックアップの範囲」で「選んだフォルダーだけ」を選び、実験用の入力フォルダーだけを追加します。スケジュールは「しない（手動のみ）」にします。

### CLI

別の PowerShell で `packages/r2-vault` から実行します。手順 2 で別のフォルダー名を使った場合はパスを合わせてください。

```powershell
npm --prefix .\core ci
npm --prefix .\client ci
Set-Location .\cli
npm ci
npm run build

$cliData = Join-Path $env:LOCALAPPDATA 'r2-vault-t24\cli'
$sourceDir = Join-Path $env:USERPROFILE 'r2-vault-t24-source'
$restoreDir = Join-Path $env:USERPROFILE 'r2-vault-t24-restored'
$vaultOptions = @('--api-url', 'http://localhost:8787', '--data-dir', $cliData)
node .\dist\r2vault.mjs @vaultOptions signup
node .\dist\r2vault.mjs @vaultOptions config set roots "$sourceDir"
```

`signup` の対話プロンプトで `local@example.test` を登録し、鍵を作ります（`signup` は対話式のみで、メールアドレスやパスワードを引数で渡す方法はありません）。両方のクライアントを試す場合、2 台目は同じアカウントにログインして、登録時のリカバリーフレーズから鍵を復元します。

### 登録が「しばらくしてから」で断られたとき

同じ IP アドレスからの新規登録は、24 時間で 3 件までです（本番と同じ制限）。ローカルで登録をやり直していて断られたら、API を起動したまま `packages/r2-vault/api` で次を実行すると、ローカル D1 の登録回数の記録だけを消せます。

```powershell
npx wrangler d1 execute r2-vault --local --command "DELETE FROM login_attempts WHERE key >= 'register:' AND key < 'register;'"
```

## 4. テストユーザーを Ultra にする

登録後、API を起動したまま別の PowerShell で `packages/r2-vault/api` から実行します。メールアドレスは登録したものに合わせます。Ultra は月間同期回数の上限がなく、保存容量の上限は 2 TiB です。

```powershell
$env:WRANGLER_SEND_METRICS = 'false'
npx wrangler d1 execute r2-vault --local --command "UPDATE users SET plan='ultra', subscription_status='active' WHERE email='local@example.test'"
```

AI 分類はどのプランでも別オプションです。上の手順で Ultra にした後、ローカルで AI 契約ありの状態を試す場合は次も実行します。Plus・Pro でも同じ手順を使えます。

```powershell
npx wrangler d1 execute r2-vault --local --command "UPDATE users SET ai_addon=1 WHERE email='local@example.test'"
```

`wrangler dev` を動かしたまま `wrangler d1 execute --local` を実行すると、Windows ではまれに数十秒〜数分応答しないことがあります（ローカルの SQLite ファイルの取り合いと見られます）。待っても終わらないときは、`Ctrl+C` で止めて再実行するか、`wrangler dev` をいったん止めてから実行し、もう一度起動してください。

この SQL はローカル D1 だけを変更し、Stripe の課金は発生しません。月間 AI 予算は 1 ドルです。この手順では `OPENAI_API_KEY` を空欄にするため、`/v1/me` で `limits.aiAddon` が `true` でも `limits.llmEnabled` は `false` になり、AI 分類は使われません。解除するには同じ SQL の `ai_addon=1` を `ai_addon=0` に変えます。

## 5. バックアップと復元

デスクトップでプラン表示が Free のままなら、通知領域のメニューから終了して起動し直します。「内容を確認（保存はしません）」で対象を見てから「今すぐバックアップ」を押します。「復元」で空の復元先を選び、「復元する」を押します。

CLI では `whoami` で Ultra を確認し、`plan` で対象を見てからバックアップと復元を実行します。

```powershell
node .\dist\r2vault.mjs @vaultOptions whoami
node .\dist\r2vault.mjs @vaultOptions plan
node .\dist\r2vault.mjs @vaultOptions backup
node .\dist\r2vault.mjs @vaultOptions restore "$restoreDir"
```

復元先には元のフォルダー構成も作られます。復元先の配下で `notes.txt` を探し、元ファイルと内容が一致することを確認してください。

### 月間アップロード上限を試す

データ書き込みの既定値は UTC 暦月あたり Free 20,000、Plus 150,000、Pro 600,000、Ultra 3,000,000 回です。
マニフェストの書き込みには、全プラン共通でユーザーごとに別枠で月 10,000 回の既定値があります。`MANIFEST_OPS_LIMIT` で変更できます。`r2vault status` には両方の枠が表示されます。

手順 4 の Ultra アカウントで、`api/.dev.vars` に `UPLOAD_OPS_LIMIT_ULTRA=1` を追加してローカルの Wrangler を再起動します。
まだバックアップしていない小さなファイルを対象フォルダーに 2 件追加してバックアップすると、
1 件は公開され、もう 1 件は持ち越しの警告になります。`r2vault status` で使用回数と上限が 1 / 1 になったことを確認できます。
上限を 2 に上げて Wrangler を再起動し、再度バックアップすると持ち越し分を保存できます。

マニフェスト枠を試すには、データ枠に余裕がある状態で `MANIFEST_OPS_LIMIT=1` を設定し、バックアップを 1 回公開します。別のファイルを追加して再度バックアップすると、データの書き込み使用数は増えず、マニフェスト枠による持ち越しが表示されます。

### 支払いまわりのコマンドについて

この手順では Stripe を設定していないため、CLI の `billing checkout <plan> [--ai]`、`billing ai on|off`、`billing portal`（デスクトップでは「申し込む」「AIオプションを追加」など）は動きません。「支払いの受付を準備中です」と表示されれば想定どおりです。プランと AI オプションは、手順 4 の SQL で切り替えてください。

## 6. 後片付け

Electron は通知領域のメニューから終了し、Wrangler は `Ctrl+C` で停止します。実験をリセットする場合は、次の実験用パスを確認してから削除します。

- `packages/r2-vault/api/.wrangler/state`（ローカル D1 と R2。テストアカウントとバックアップも消えます）
- `packages/r2-vault/api/.wrangler/tmp`（Wrangler のビルド用の一時ファイル。消しても次回起動時に作り直されます）
- `packages/r2-vault/api/.dev.vars`（実験用の設定）
- `%LOCALAPPDATA%\r2-vault-t24\desktop` と `%LOCALAPPDATA%\r2-vault-t24\cli`（実験用クライアントの設定・ログイン状態・鍵）
- `%USERPROFILE%\r2-vault-t24-source` と `%USERPROFILE%\r2-vault-t24-restored`（実験用の入力と復元先）
