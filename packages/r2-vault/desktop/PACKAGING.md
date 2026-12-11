# デスクトップ版の配布

## ビルド対象と出力

- Windows は x64 の NSIS インストーラーを作ります。利用者がインストール先を選べ、デスクトップとスタートメニューにショートカットを作ります。アンインストールしてもユーザーデータは削除しません。
- macOS は x64 と arm64 を別々にビルドし、DMG と ZIP を作ります。universal binary の結合設定を使わず、CPU ごとの Electron を個別に配る方式です。自動更新用の ZIP も必要です。
- macOS の Hardened Runtime entitlement は Electron の V8 JIT 用 `com.apple.security.cs.allow-jit` だけを付けています。`allow-unsigned-executable-memory` は Electron の版によって要否が異なるため、採用する Electron で実機確認できるまで追加していません。
- `release/` に成果物を置きます。ファイル名は `r2-vault-<version>-<os>-<arch>.<ext>` です。
- `build/make-icon.mjs` は自作の図形から PNG、ICO、ICNS を生成します。差し替える場合は `build/icon.png` を 1024×1024 にし、Windows 用 `icon.ico` と macOS 用 `icon.icns` も用意してください。

## ローカルで未署名ビルド

Node.js 22 以降が必要です。PowerShell ではリポジトリのルートから次を実行します。

```powershell
cd packages/r2-vault/core
npm ci
cd ../client
npm ci --ignore-scripts
cd ../desktop
npm ci
npm run build
npm run dist:win
```

macOS では同じ依存関係を準備してから `npm run dist:mac` を実行します。`npm run dist` は現在のOS向けに作ります。各 `npm ci` はそのパッケージの lockfile に固定された依存を使います。`client` と `desktop` は `contracts` と `core` をローカル `file:` 依存として lockfile から導入します。`contracts` 自体には lockfile や外部依存がないため、単独の `npm ci` は実行しません。`desktop` の `npm ci` は Electron の install script を実行して、electron-builder が使う実行バイナリを取得します。

署名用の変数が設定されていなければ、Windows は署名なしでビルドします。macOS も署名・公証を省略して成果物を作れますが、Gatekeeper の警告が出る場合があります。配布前に実機で起動確認してください。

## 署名と公証

### Windows

次のいずれかを用意します。

1. コード署名認証局から Authenticode 証明書を取得し、CI 用に PFX/P12 と証明書パスワードを登録します。electron-builder は `CSC_LINK` / `CSC_KEY_PASSWORD`、Windows 専用の `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD` を読み取ります。Windows と macOS で証明書が異なる場合は、Windows 用の `WIN_CSC_*` を使ってください。
2. Azure Trusted Signing（Microsoft の現行名称は Azure Artifact Signing）を設定します。Trusted Signing Account と Certificate Profile を作成し、アプリ登録に署名権限を付けます。CI には認証用の `AZURE_TENANT_ID`、`AZURE_CLIENT_ID`、`AZURE_CLIENT_SECRET` と、アカウント設定用の `AZURE_SIGN_PUBLISHER_NAME`、`AZURE_SIGN_ENDPOINT`、`AZURE_SIGN_ACCOUNT_NAME`、`AZURE_SIGN_PROFILE_NAME` を渡します。アカウント設定値は GitHub Actions Variables、認証情報は Secrets に置きます。ラッパーは全項目がそろった場合だけ electron-builder の Azure 署名設定を有効にします。

コード署名証明書の選択肢と現在の提供地域などは変わる可能性があるため、取得前に Microsoft の案内を確認してください。Windows の未署名インストーラーは SmartScreen 警告の対象になります。

### macOS

Apple Developer Program に参加し、Certificates, Identifiers & Profiles から **Developer ID Application** 証明書を作成します。アプリを署名して Gatekeeper で確認可能にするには Developer ID が使われます。CI 用に証明書を書き出して `CSC_LINK` と `CSC_KEY_PASSWORD` を設定します。

公証には次のいずれかを使います。

- Apple ID 方式: `APPLE_ID`、Apple の **app-specific password**、`APPLE_TEAM_ID`。
- App Store Connect API キー方式: `.p8` キーまたはその base64 内容を `APPLE_API_KEY` に、`APPLE_API_KEY_ID` と `APPLE_API_ISSUER` を設定します。API キー方式では `APPLE_TEAM_ID` は不要です。

認証変数がそろうと electron-builder が公証を試みます。公証には Developer ID 署名が必要です。未署名 macOS ビルドは作れますが、electron-updater の macOS 自動更新にはコード署名が必要です。

## GitHub Actions の Secrets / Variables

Workflow は値をソースに書かず、GitHub Actions の `secrets.*` と `vars.*` から受け取ります。Windows 署名・Azure 署名・macOS 署名は、それぞれ必要な方式だけ登録してください。

ビルドと公開は別ジョブです。Windows / macOS のビルドジョブだけが署名用 Secrets を受け取り、`--publish never` でインストーラー、`latest*.yml`、ブロックマップを Actions artifact に保存します。core / client / desktop は lockfile に対して `npm ci` で依存を導入します。client と desktop の local `file:` dependencies を通じて contracts も導入されます。公開ジョブはタグ push のときだけ動き、artifact をダウンロードして通常ファイルのうち `.exe`、`.dmg`、`.zip`、`.blockmap`、`latest*.yml` だけを draft release に添付します。対象ファイルがなければ失敗します。公開ジョブはリポジトリを checkout せず、npm スクリプトも実行しません。トップレベルとビルドジョブの権限は `contents: read`、公開ジョブだけ `contents: write` です。

| 用途 | GitHub 登録名 |
| --- | --- |
| GitHub Releases へのアップロード | `GITHUB_TOKEN`（Actions が提供） |
| Windows PFX/P12 署名 | `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` |
| Azure 署名の認証 | Secrets: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` |
| Azure 署名のアカウント設定 | Variables: `AZURE_SIGN_PUBLISHER_NAME`, `AZURE_SIGN_ENDPOINT`, `AZURE_SIGN_ACCOUNT_NAME`, `AZURE_SIGN_PROFILE_NAME` |
| macOS Developer ID 署名 | `CSC_LINK`, `CSC_KEY_PASSWORD` |
| Apple ID 公証 | `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` |
| App Store Connect API 公証（代替方式） | `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` |

## リリース手順

1. `packages/r2-vault/desktop/package.json` の version を更新し、変更をコミットします。
2. 同じバージョン番号で `r2vault-v<version>` タグを作成して push します。例: `r2vault-v0.1.0`。
3. `r2-vault desktop release` Workflow の build ジョブが Windows / macOS の成果物と updater metadata を Actions artifact に保存し、release ジョブがそれらを GitHub の draft release に添付します。
4. 署名・公証、インストーラー、`latest*.yml`、ブロックマップを確認し、GitHub 上で draft を公開します。draft release は自動更新の利用者には見えないため、公開後に更新確認が可能になります。

`workflow_dispatch` での実行はビルドと artifact の保存までです。release ジョブはタグ push 以外では動かず、Releases には公開しません。

### Action の SHA を更新する

この Workflow の `uses:` は可変タグではなく、40 桁の完全なコミット SHA に固定しています。更新時は各 Action の公式リポジトリで使うリリースのコミット SHA を確認し、`uses:` の SHA と隣の `# vX.Y.Z` コメントを同じ版にそろえてください。`test/packaging.test.ts` で SHA 形式、権限、公開条件、シェルへの式展開がないことを確認し、変更後に desktop の `npx tsc --noEmit`、`npx vitest run`、`npm run build` を実行します。指定バージョン以外の Action SHA を使う場合は、更新理由とリリース版をレビューに記載してください。

## 自動アップデート

パッケージ済みアプリは起動30秒後に最初の確認を行い、その後6時間ごとに確認します。新しい版は自動ダウンロードされ、アプリ終了時に適用されます。アプリを更新のために強制終了・再起動する処理は呼びません。画面の「今すぐ適用」操作は `installUpdateNow` を経由し、バックアップ中は拒否してください。バックアップ中のアプリ終了もメインプロセス側で止める必要があります。

electron-updater の HTTPS フィード、SHA-512 検証、および Windows/macOS の署名検証を使います。検証を無効にする設定は置いていません。GitHub Releases を更新元として固定し、タグ付き CI だけが draft を作ります。証明書なしの Windows ビルドは利用者が署名を検証できず、署名なし macOS は自動更新できません。

electron-builder は production dependencies の `node_modules` を自動でアプリに含めます。最終統合では、esbuild に含めた client/contracts/core を runtime dependency に残さず、`electron-updater` とその runtime 依存だけが production dependencies になるよう package.json を整えてください。この T4 変更では、指定された既存依存の移動・削除はしていません。

## appId を変更する場合

`electron-builder.yml` の `appId` は仮の `app.r2vault.desktop` です。最初の公開前に所有ドメインに合わせた一意の識別子へ変更してください。electron-builder の資料では、公開後に変えると既存ユーザーのデータパスが変わるとされています。移行が必要な場合は、更新互換性と既存データの引き継ぎを先に設計してください。

## 公式資料

- electron-builder [Windows コード署名](https://www.electron.build/v26/docs/features/code-signing/code-signing-win/) / [コード署名の環境変数](https://www.electron.build/v26/docs/features/code-signing/)
- electron-builder [macOS 配布と entitlements](https://www.electron.build/v26/docs/mac/) / [公証](https://www.electron.build/v26/docs/notarization/)
- electron-builder [自動更新](https://www.electron.build/v26/docs/features/auto-update/) / [GitHub Releases 設定](https://www.electron.build/v26/docs/publish/) / [NSIS 設定](https://www.electron.build/v26/docs/nsis/) / [同梱ファイルと production dependencies](https://www.electron.build/v26/docs/contents/)
- Microsoft [Windows アプリのコード署名方法](https://learn.microsoft.com/windows/apps/package-and-deploy/code-signing-options)
- Apple [Developer ID 証明書を作成する](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/) / [公証ワークフロー](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)
