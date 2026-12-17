# r2-vault API

マイグレーション履歴は、未デプロイ前提で再番号済みです。すでに旧名で D1 に適用した環境があれば、適用済み SQL と対応する新名を照合して `d1_migrations` テーブルのファイル名を更新するか、DB を作り直してください。
本番に契約者がいる状態でマイグレーションを適用するときは、新しい Worker のデプロイまで Stripe の Webhook 配信を一時停止するか、適用とデプロイを続けて行ってください。

孤児オブジェクトの定期回収は Workers Paid の実行上限を前提としています。

64 MiB 以下のマニフェストに使える staging の追加枠は、ユーザーごとに合計 64 MiB です。
単発 PUT と multipart で追加枠を共有します。64 MiB を超えるマニフェストと
データキーの新規予約にはプランの容量を使います。
マニフェストの CAS が成功した時点で、旧サイズと新サイズの差分を使用量に反映します。

アカウント削除は、Checkout Session 作成や AI オプション変更のための 5 分間のリースが有効な間は再試行を求めます。
作成結果が不明な場合や Worker が中断した場合は、リースの期限が切れた後に、
再試行で Stripe の未完了セッションを一覧して期限切れにします。
Stripe がリースの期限切れ後、かつ削除処理の一覧取得後にセッションを作成した場合、
作成側の期限切れ処理も失敗すると、セッションが残る可能性があります。

期限切れの multipart も、R2 の abort 成功または `NoSuchUpload` により行を解放するまでは
同じキーを確保します。`NoSuchUpload` が返った upload ID の完了は R2 上で後から確定しません。
R2 のオブジェクト削除は、直前の再確認後に別の書き込みが同じキーを確保する余地が残ります。

## 月間アップロード操作数

`UPLOAD_OPS_LIMIT_FREE`、`UPLOAD_OPS_LIMIT_PLUS`、`UPLOAD_OPS_LIMIT_PRO`、`UPLOAD_OPS_LIMIT_ULTRA` で
データの書き込み操作数の上限を変更できます。正の安全な整数を十進数の文字列で指定します。
未設定・不正値の既定値は順に 20,000、150,000、600,000、3,000,000 回です。
マニフェストのステージング書き込みには、全プラン共通でユーザーごとに月 10,000 回の枠があります。
毎時同期、CAS の再試行、大きなマニフェストのマルチパートを見込んだ既定値です。
`MANIFEST_OPS_LIMIT` に正の安全な整数を指定すると、この枠を変更できます。データの枠を使い切っても、マニフェストの枠に残りがあれば公開できます。マニフェストの当月枠を使い切ると、新しいデータ書き込みの確保も拒否します。

期間は UTC 暦月です。単発 PUT は 1 回、マルチパートは作成前にパート数 + 2 回を確保します。
月をまたぐ有効期間がある場合は、翌月にも作成・パート・完了の全回数を確保します。
未使用・中断分も使用済みとして扱い、同じパートや完了を再度 R2 に送るときは追加で 1 回を確保します。
枠が原因で確保を拒否すると 403 `upload_limit_exceeded` を返します。`limitScope` は `data` または `manifest` です。
`uploadOps` はデータ枠を示し、`limitScope: 'manifest'` の場合は `manifestUploadOps` も返します。
各枠には `used`、`limit`、`resetsAt`（対象月の翌月 1 日 00:00 UTC）が入ります。
マルチパートで翌月分の確保が原因で拒否された場合、応答の使用数はその翌月の値です。`GET /v1/me` は当月の両方の枠を返します。

Worker の更新前に `0017_manifest_upload_ops.sql` までのマイグレーションを適用してください。
UTC 月の途中で本番に導入すると、その月は導入前の書き込みが計上されません。
対象の書き込みが月初から計上されるのは、導入後に始まる最初の UTC 月からです。

## AI 分類オプション

Plus・Pro・Ultra では税込月額 300 円で AI 分類を追加できます。全プランの基本料金に含まれる AI 予算は 0 です。
AI オプションは追加した時点から日割りで請求します。やめても返金はありません。
AI 予算は `invoice.paid` または `invoice_payment.paid` を受けて Stripe API から取り直した、合計額が正の支払い済み円建て請求書をもとに台帳に記録します。
明細は全ページ取得し、課金期間ごとの AI オプションの正味円額を確認します。正味円額が正の期間がなければ、支払い一覧の取得や支払いの反映待ちは行いません。
付与対象の支払いは全ページ取得します。現金回収額は、円建て・`paid` の InvoicePayment のうち、Stripe が決済した
`payment_intent` と `charge` の `amount_paid` の合計です。外部支払いの記録（`payment_record`）や未知の支払い種別は集計から除外します。
`pricing.price_details` が省略または `null` で価格 ID を特定できない明細は、AI 明細の集計から除外します。
正の AI 明細の割引後の金額から、`pretax_credit_amounts` の `credit_balance_transaction` を差し引き、正味額は 0 円を下限とします。
`discount` は `discount_amounts` と重複するため追加の控除から除外します。負の AI 明細は割引反映後の額を使います。
`pretax_credit_amounts` の未知の種別は応答形式の不正として扱い、Webhook は 500 を返します。
同じ請求書・課金期間の AI 明細の正負を合算した正味円額に `min(1, 現金回収額 ÷ total)` を掛けて円未満を切り捨て、
`floor(回収円 × 1,000,000 ÷ 300)` microUSD に換算します。顧客残高の充当があっても現金で回収した割合に応じて付与します。
最低請求額未満の繰り越しなどで現金回収額が 0 円なら付与は 0 です。後続イベントでより多くの現金回収が確認できた場合に、同じユーザー・請求書・課金期間の台帳行を増額します。
台帳行には確認できた最大の付与額を保持し、同じ Stripe 課金期間に利用できる合計は 1 ドルが上限です。
取り直した請求書は `status` が `paid` かつ `amount_remaining` が 0 以下の場合に集計します。
付与の判定に進む請求書がこの条件を満たさない場合、`invoice.paid` と `invoice_payment.paid` は処理権を解放して 500 を返し、Stripe の再送時に請求書を取り直します。
部分入金で `open` のままなど、請求書が支払い済みにならず Stripe の自動再送が尽きた `invoice_payment.paid` は、配信失敗のまま残ります。
`invoice_payment.paid` で支払い一覧を使う場合は、請求書が支払い済みになった後も、`status: 'paid'` で全ページ取得した一覧にイベントの InvoicePayment ID が現れるまで処理権を解放して 500 を返します。
支払い種別や通貨で絞る前に ID を確認するため、先に届いた `invoice.paid` が古い一覧で確定しても、支払いイベントの再送で反映済みの一覧を取り直して増額できます。
`invoice_payment.paid` の `data.object` と `invoicePayments.list({ invoice })` の `data[]` の各要素は、いずれも InvoicePayment です。
同じ支払いには同じ `inpay_…` ID が入り、状態は `open`・`paid`・`canceled` のいずれかです。[イベントの型](https://docs.stripe.com/api/events/types#event_types-invoice_payment.paid)・[InvoicePayment オブジェクト](https://docs.stripe.com/api/invoice-payment/object)・[支払い一覧](https://docs.stripe.com/api/invoice-payment/list)
`invoice_payment.paid` では `void` の請求書を付与せずに 200 で受け取ります。`uncollectible` の請求書は後から支払われて `paid` に移ることがあるため（[請求書の状態遷移](https://docs.stripe.com/invoicing/integration/workflow-transitions)）、`open` と同じく 500 を返して再送を待ちます。
Stripe SDK 23.3.0 の `Invoice.customer` は `null` を取り得ます。v2 の Account を顧客に使う請求書では `customer_account` に Account ID が入り、`customer` は `null` になります。[Invoice オブジェクト](https://docs.stripe.com/api/invoices/object)
r2-vault は v1 の Customer を使います。`customer` が `null` の請求書は、`invoice.paid`・`invoice.payment_failed`・`invoice_payment.paid` のいずれでも、Subscription の有無にかかわらず 200 で受け取ります。顧客ロックの取得、契約状態の更新、AI 予算の付与は行いません。
Stripe API の取得失敗、応答形式の不正（`amount_remaining` の欠落や整数以外の値を含む）、ページ数上限の超過でも同じイベントを再送できます。
Billing credits、過払い、税込 Price とクーポンの組み合わせは、想定した Stripe 応答を使うモックテストで確認済みです。実 Stripe の応答形状は未検証です。
現行の Stripe では credit grant の適用先は Meters を使う従量課金 Price に限られるため、固定月額の AI Price では通常発生しません。[Stripe の Billing credits 仕様](https://docs.stripe.com/billing/subscriptions/usage-based/billing-credits#credit-grant-eligibility)
課金期間が終わったのに更新の支払い済み請求書がまだ届いていない間は、予算は 0 として扱います。台帳の期間と Subscription の期間が一時的にずれても、
後続の Subscription 同期で台帳を再集計します。お試し期間中は支払い済み請求書がないため、AI の追加はできません。
見込み日割り額が 60 円（Stripe の最低請求額 50 円に時計ずれと丸めの余裕 10 円を加えた額）未満の場合は、追加を 409 `ai_addon_period_ending` で拒否します。
追加時の即時決済に失敗した場合は契約を変更せず、402 `payment_method_required` を返します。
`STRIPE_SECRET_KEY` が未設定の間は、申込み・AI 変更・管理ポータルは 503 `billing_unavailable` を返します。

- `STRIPE_PRICE_AI` には本体 3 種と `STRIPE_LEGACY_PRICE_MAP` のどの Price とも異なる月額 Price ID を指定します。
- Stripe の Price（本体 3 種と AI）は、円・月額・**税込（`tax_behavior: inclusive`）**で作ってください。AI の予算は支払われた円（税込）から計算し、採算ガードも税込価格を前提にしています。
- 運用には r2-vault 専用の Stripe アカウントを使ってください。r2-vault は分割払いを使いません。
- Stripe ダッシュボードで Webhook の購読イベントに `invoice.paid`、`invoice_payment.paid`、`charge.refunded`、`charge.dispute.created`、`charge.dispute.closed`、`charge.dispute.funds_withdrawn`、`charge.dispute.funds_reinstated` を登録し、これらすべての配信失敗を監視してください。返金・異議申し立てイベントを購読しない場合、その後も AI 予算が残ることがあります。
  支払い一覧への反映待ちで自動再送が尽きた場合は、請求書が支払い済みで該当の支払いが一覧に反映されたことを確認し、ダッシュボードの失敗イベントから **Resend** を実行してください。
  同じイベントが請求書と支払いを取り直し、付与条件を満たす額を台帳に反映します。処理済みのイベント ID は再送時に処理を省略します。
  返金・異議申し立てイベントの配信が失敗した場合も、原因を直してから Stripe ダッシュボードの失敗イベントを **Resend** してください。再計算に失敗したイベントは 500 を返し、処理済みとして記録しません。
  ダッシュボードから手動再送できるのはイベント作成から 15 日以内です。[Stripe の Webhook 再送手順](https://docs.stripe.com/webhooks#manual-retries)
- AI の販売用 Price を切り替えたら、旧 Price ID を `STRIPE_LEGACY_PRICE_AI`（カンマ区切り）に残してください。既存契約者の AI アイテムを識別して、解約時に請求が残らないようにするためです。
  空欄でも本体の決済・契約同期は動作します。空欄の間、Webhook は AI の契約状態を維持し、契約終了時に解除します。
- 新規契約は `POST /v1/billing/checkout` で `aiAddon: true` を指定します。省略時は本体のみです。
  既存の有効な有料契約では `POST /v1/billing/ai-addon` に `{"enabled":true}` または `{"enabled":false}` を送ります。
  同じ契約の AI アイテムだけを日割りで変更します。更新結果が不明な場合は最大 5 分間、再操作を保留します。
- 申込時に Subscription のメタデータにも AI Price ID を記録します。設定を空欄に戻した後も解除に利用できます。
  設定・記録ともなく不明なアイテムがある場合は、誤削除を避けて 409 を返します。
- `GET /v1/me` の `limits.aiAddon` は契約状態、`limits.llmEnabled` は有効な購読・AI 予算・OpenAI キー設定を反映します。
  ローカルで契約状態を再現する手順は [LOCAL-DEV.md](../LOCAL-DEV.md) にあります。

## 既知の制限（第4回独立監査の時点）

- **2時間を超えて停止した単発 PUT**: 予約が回収された後に同じキーが再予約・確定されると、古い PUT が遅れて書き込める理論上の競合があります。Workers のリクエストに固定の継続時間上限が無いため、コードでは防げません。対策は予約世代ごとの物理 R2 キー（設計変更）で、未実装です。
- **`object_usage.object_size` が NULL の既存行**（0008 以前のマニフェスト）: CAS 入替時に旧サイズを 0 として扱い、使用量が過大計上されることがあります。未デプロイ前提のため補完処理は入れていません。既存 DB を持ち込む場合は移行時にサイズを補完してください。
- **ローカル同期ロック（core）**: 10 分超停止したプロセスはロックを奪われても再開後に処理を続けられます（fencing 無し）。古い `missingSince` が書かれると削除猶予が短くなる場合があります。
- 実 R2 / Stripe / OpenAI との結合検証は未実施です（テストはすべて fake / mock）。
- **容量満杯時の「削除→同内容で復活」**: 同一内容でも新キーで再アップロードするため、空きが足りないと復活が反映されません。既存暗号文の再利用（複数有効区間の参照）は未実装です。

