/* r2-vault デスクトップ画面。window.r2vault（preload が公開）だけを通して動く。
   外部通信・eval・動的コード生成は使わない（CSP: default-src 'self'）。 */
(() => {
  'use strict';
  const api = window.r2vault;
  const $main = document.getElementById('main');
  const $shell = document.getElementById('shell');

  const state = {
    ready: false,
    // この端末に登録済みの手元ディスクの保管庫（ログインしていなくても取り出せる）
    diskVaults: [],
    diskRestoreResult: null,
    session: null,
    hasKey: false,
    account: null,
    config: null,
    status: null,
    plan: null, // 最後の PlanReport
    progress: null, // { operation, phase, done, total, path }
    busy: false, // 画面側の二重操作防止
    keyStep: 'choose', // choose | show | confirm | restore
    phrase: null, // 表示中のリカバリーフレーズ（画面を離れたら消す）
    authMode: 'signin', // signin | signup
    restoreResult: null,
    appInfo: null,
    route: 'home',
    error: '',
  };

  // ───────── 小物 ─────────
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const GIB = 1024 ** 3;
  function fmtSize(b) {
    if (!Number.isFinite(b) || b <= 0) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = b;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
    return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
  }
  const fmtNum = (n) => new Intl.NumberFormat('ja-JP').format(n ?? 0);
  function fmtDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return new Intl.DateTimeFormat('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);
  }
  const ERR = {
    not_signed_in: 'ログインが必要です。',
    no_key: 'この端末に暗号鍵がありません。リカバリーフレーズで鍵を設定してください。',
    bad_credentials: 'メールアドレスかパスワードが違います。',
    subscription_inactive: 'プランが有効ではありません。アカウントからプランを選んでください。',
    quota_exceeded: '容量の上限に達しました。プランを上げるか、保存対象を減らしてください。',
    destination_unavailable: '保存先のディスクにアクセスできません。ディスクがつながっているか、フォルダーがあるかを確かめてください。',
    destination_full: '保存先のディスクの空きが足りません（安全のため 1 GiB は空けておきます）。いらないファイルを消すか、大きいディスクに変えてください。',
    destination_state_corrupt: '保管庫の状態を確認できません。保管庫のフォルダーはそのまま残し、復旧の手順を確認してください（中のファイルを消したり動かしたりしないでください）。',
    sync_limit_exceeded: 'Free プランの同期は月1回までです。今月分は使い切りました。プランを上げるか、来月までお待ちください。',
    upload_limit_exceeded: '今月のアップロード回数の上限に達しました。残りのファイルは来月のバックアップで保存します。急ぐ場合は、プランを上げると上限が増えます。',
    payment_method_required: '支払い方法を確認してください。決済できなかったため、契約は変わっていません（バックアップはこれまでどおり使えます）。「支払い・プランの変更・解約」から支払い方法を更新できます。',
    ai_addon_period_ending: '今の課金期間の終わりが近いため、AIオプションは次の期間が始まってから追加してください。',
    billing_unavailable: '支払いの受付を準備中です。しばらくしてからお試しください（保存済みのデータはそのまま使えます）。',
    plan_not_allowed: 'AI分類は別オプションです（月 ¥300。Plus 以上のプランで追加できます）。',
    network: 'サーバーに接続できません。通信状況を確認してください。',
    cancelled: '中断しました。',
    busy: '別の処理が実行中です。終わってからやり直してください。',
    invalid_input: '入力内容を確認してください。',
    internal: '予期しないエラーが起きました。',
  };
  function errText(e) {
    const code = e && typeof e === 'object' ? e.code : undefined;
    if (code === 'invalid_input' && e.message) return e.message;
    // バックアップ回数の上限はプランでは増えないので、プランの案内は出さない
    if (code === 'upload_limit_exceeded' && e.limitScope === 'manifest') return MANIFEST_LIMIT_MESSAGE;
    // plan_not_allowed は AI オプションとディスク保存の両方で使う。ディスク側はメッセージで見分ける
    if (code === 'plan_not_allowed' && e.message && String(e.message).includes('ディスク')) return DISK_PLAN_MESSAGE;
    return ERR[code] ?? (e && e.message ? String(e.message) : '失敗しました。');
  }
  const DISK_PLAN_MESSAGE = '手元のディスクへのバックアップは、Plus 以上のプランで使えます。保存済みのファイルは、プランに関係なく取り出せます。';
  const MANIFEST_LIMIT_MESSAGE = '今月のバックアップ回数の上限に達しました。来月になるとバックアップを再開できます。保存済みのファイルはそのまま取り出せます。';
  // 自動バックアップを止めている人には「自動で再開」と言わない
  const autoBackupOn = () => !!(state.config && state.config.schedule && state.config.schedule.mode !== 'off');
  const REASON = {
    'personal-file': '個人ファイル',
    secret: '機密ファイル',
    'rule-db': 'ルール（ゲーム・アプリ）',
    heuristic: '再入手できる場所',
    llm: 'AI判定',
    'low-confidence': '判断に迷った',
    'user-rule': 'あなたの設定',
  };
  const reasonLabel = (r) => REASON[r] ?? r;

  let toastTimer;
  function toast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 4200);
  }

  // 通信を伴う操作の共通ラッパー。失敗はトーストで見せる。
  async function guard(fn) {
    try { return { ok: true, value: await fn() }; } catch (e) { return { ok: false, error: e }; }
  }

  // ───────── データ取得 ─────────
  async function refreshAccount() {
    if (!state.session) { state.account = null; return; }
    const r = await guard(() => api.getAccount());
    state.account = r.ok ? r.value : null;
    renderNavFoot();
  }
  async function refreshDiskVaults() { state.diskVaults = (await guard(() => api.listDiskVaults())).value ?? []; }
  async function refreshStatus() { state.status = (await guard(() => api.getStatus())).value ?? null; }
  async function refreshCore() {
    const [session, config] = await Promise.all([api.getSession(), api.getConfig()]);
    // 鍵はアカウントごと。未ログインで hasKey() を呼ぶと not_signed_in で失敗するので、セッションがあるときだけ問い合わせる
    const hasKey = session ? await api.hasKey() : false;
    state.session = session;
    state.hasKey = hasKey;
    state.config = config;
    await Promise.all([refreshStatus(), refreshAccount(), refreshDiskVaults()]);
  }

  // ───────── ルーティング ─────────
  function gate() {
    if (!state.session) return location.hash === '#/diskrestore' ? 'diskrestore' : 'auth';
    if (!state.hasKey) return 'keysetup';
    return null;
  }
  function currentRoute() {
    const g = gate();
    if (g) return g;
    const r = (location.hash || '#/home').replace('#/', '');
    return ['home', 'review', 'restore', 'settings', 'account'].includes(r) ? r : 'home';
  }
  function go(route) {
    if (location.hash === `#/${route}`) render(); else location.hash = `#/${route}`;
  }
  window.addEventListener('hashchange', render);
  // 外部ブラウザで支払いを済ませて戻ってきたら、契約状態を取り直す（取り直さないとホームが旧状態のまま）
  window.addEventListener('focus', async () => {
    if (!state.session) return;
    const before = JSON.stringify(state.account);
    await refreshAccount();
    // 入力途中のフォームを消さないよう、契約状態が変わったときだけ描画し直す
    if (JSON.stringify(state.account) !== before) render();
  });

  function renderNavFoot() {
    const a = state.account;
    document.getElementById('navPlan').textContent = a ? (a.plan ? `${planName(a.plan)} プラン` : 'プラン未契約') : '—';
    document.getElementById('navQuota').textContent = a && a.usage.quotaBytes ? fmtSize(a.usage.quotaBytes) : '';
    document.getElementById('navVersion').textContent = state.appInfo ? `バージョン ${state.appInfo.version}` : '';
  }
  // 価格・容量・アップロード回数は packages/r2-vault/contracts の PLAN_PRICE_JPY / PLAN_QUOTA_BYTES / PLAN_MONTHLY_UPLOAD_OPS と一致させること（レンダラーは契約を import できないため表示用に複製）
  const PLANS = [
    { id: 'free', name: 'Free', price: 0, cap: '5 GB', feats: ['同期は月1回まで', 'アップロード月2万回まで'] },
    { id: 'plus', name: 'Plus', price: 500, cap: '100 GB', feats: ['同期は無制限', 'アップロード月15万回まで', '手元のディスクにも保存', '容量が足りなくなったら上位プランへ'] },
    { id: 'pro', name: 'Pro', price: 2480, cap: '500 GB', feats: ['同期は無制限', 'アップロード月60万回まで', '手元のディスクにも保存'], pick: true },
    { id: 'ultra', name: 'Ultra', price: 9800, cap: '2 TB', feats: ['同期は無制限', 'アップロード月300万回まで', '手元のディスクにも保存'] },
  ];
  // AI分類オプションの価格は contracts の AI_ADDON_PRICE_JPY と一致させること（表示用に複製）
  const AI_ADDON_JPY = 300;
  const planName = (p) => (PLANS.find((x) => x.id === p) || {}).name ?? String(p);
  const fmtYen = (n) => (n === 0 ? '無料' : `¥${n.toLocaleString('ja-JP')}`);
  // Stripe の有料契約を持っているか（Free は Stripe を通さない）
  const hasPaidPlan = () => !!state.account && !!state.account.plan && state.account.plan !== 'free'
    && ['active', 'trialing', 'past_due'].includes(state.account.subscriptionStatus);
  // Free の今月の同期を使い切ったか
  const freeSyncUsedUp = () => {
    const a = state.account;
    const l = a && a.limits;
    // plan が free のときだけ判定する（plan が null や旧サーバーの応答で 0 >= 0 と誤判定しない）
    return !!a && a.plan === 'free' && !!l && typeof l.monthlySyncLimit === 'number' && l.monthlySyncLimit > 0
      && l.syncsUsedThisMonth >= l.monthlySyncLimit;
  };
  const subscriptionOk = () => !!state.account && ['active', 'trialing'].includes(state.account.subscriptionStatus);
  // 手元のディスクへの保存は、支払いが確認できている Plus 以上だけ（client の checkDiskPlan と同じ条件）
  const diskAllowed = () => !!state.account && !!state.account.plan && state.account.plan !== 'free'
    && state.account.legacyPlan !== 'basic' && subscriptionOk();
  const destination = () => (state.config && state.config.destination) || { kind: 'cloud' };
  const backupAllowed = () => (onDisk() ? !state.account || diskAllowed() : subscriptionOk());
  const onDisk = () => destination().kind === 'disk';
  // 保存先ディスクの今の様子（つながっているか・空き・同じディスクか）。取れないときは null
  const diskStatus = () => {
    const d = state.status && state.status.destination;
    return d && d.kind === 'disk' ? d : null;
  };
  // 今月のアップロード回数を使い切ったか（上限導入前のサーバーでは uploadOps が無い）
  const uploadOpsUsedUp = () => {
    const u = state.account && state.account.uploadOps;
    return !!u && typeof u.limit === 'number' && u.limit > 0 && u.used >= u.limit;
  };
  // 今月のバックアップ回数（マニフェストの書き込み）を使い切ったか。古いサーバーでは manifestUploadOps が無い
  const manifestOps = () => {
    const m = state.account && state.account.manifestUploadOps;
    return m && typeof m.limit === 'number' && m.limit > 0 ? m : null;
  };
  const manifestOpsUsedUp = () => { const m = manifestOps(); return !!m && m.used >= m.limit; };

  function render() {
    state.route = currentRoute();
    const bare = state.route === 'auth' || state.route === 'keysetup' || state.route === 'diskrestore';
    $shell.classList.toggle('bare', bare);
    if (state.route !== 'keysetup') state.phrase = null;
    document.querySelectorAll('[data-route]').forEach((a) => {
      if (a.dataset.route === state.route) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    const views = { auth: viewAuth, keysetup: viewKeySetup, diskrestore: viewDiskRestore, home: viewHome, review: viewReview, restore: viewRestore, settings: viewSettings, account: viewAccount };
    $main.innerHTML = state.ready ? views[state.route]() : '<div class="empty">読み込み中…</div>';
    renderNavFoot();
    afterRender();
  }
  function afterRender() { paintProgress(); }

  // ───────── 認証 ─────────
  function authShell(inner) {
    return `<div class="auth-wrap"><div class="card auth-card">
      <div class="brand"><svg class="brand-mark" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" stroke-width="1.8"/></svg><span>r2-vault</span></div>
      ${inner}</div></div>`;
  }
  function viewAuth() {
    const up = state.authMode === 'signup';
    return authShell(`
      <h1>${up ? 'アカウントを作成' : 'ログイン'}</h1>
      <p class="lead">${up ? '大事なファイルを自動で選んで、暗号化してから保存します。' : 'アカウントにログインして、バックアップを続けましょう。'}</p>
      <form id="authForm" novalidate>
        <div class="field"><label for="email">メールアドレス</label><input id="email" type="email" autocomplete="username" required></div>
        <div class="field"><label for="pw">パスワード</label><input id="pw" type="password" autocomplete="${up ? 'new-password' : 'current-password'}" required></div>
        ${up ? '<div class="field"><label for="pw2">パスワード（確認）</label><input id="pw2" type="password" autocomplete="new-password" required></div>' : ''}
        <p class="error-text" id="authErr" role="alert">${esc(state.error)}</p>
        <button class="btn primary block" type="submit" ${state.busy ? 'disabled' : ''}>${up ? '作成して続ける' : 'ログイン'}</button>
      </form>
      <p class="switch">${up ? 'アカウントをお持ちの方は' : 'はじめての方は'} <button type="button" data-action="auth-switch">${up ? 'ログイン' : 'アカウントを作成'}</button></p>
      ${state.diskVaults.length ? '<p class="switch"><a href="#/diskrestore">ログインせずに、手元のディスクから取り出す</a></p>' : ''}`);
  }
  async function submitAuth(form) {
    const email = form.querySelector('#email').value.trim();
    const pw = form.querySelector('#pw').value;
    const up = state.authMode === 'signup';
    state.error = '';
    if (!email || !pw) { state.error = 'メールアドレスとパスワードを入力してください。'; return render(); }
    if (up && pw !== form.querySelector('#pw2').value) { state.error = 'パスワードが一致しません。'; return render(); }
    if (up && pw.length < 10) { state.error = 'パスワードは10文字以上にしてください。'; return render(); }
    state.busy = true;
    const r = await guard(() => (up ? api.signUp({ email, password: pw }) : api.signIn({ email, password: pw })));
    state.busy = false;
    if (!r.ok) { state.error = errText(r.error); return render(); }
    form.querySelector('#pw').value = '';
    await refreshCore();
    state.keyStep = 'choose';
    go(state.hasKey ? 'home' : 'keysetup');
    render();
  }

  // 同期エンジンの警告コード（client が文字列のまま渡すもの）を利用者向けの文に直す。知らないコードはそのまま出す。
  const WARN = {
    'pending-delete-limit': '削除待ちが上限（5,000 件）に達したため、古い版の整理を見合わせています。バックアップは続けています。',
    'deletion-paused-untrusted-clock': '時刻を確かめられなかったため、古いバックアップの削除を見合わせました。次に確かめられたときに再開します。',
    'state-recovered-invalid-json': 'この端末の同期の記録が読めなかったため、作り直しました。バックアップは続けています。',
    'state-recovered-invalid-schema': 'この端末の同期の記録が読めなかったため、作り直しました。バックアップは続けています。',
  };
  const warnText = (w) => {
    const failed = /^pending-delete-failed:(\d+)$/.exec(w);
    if (failed) return `削除待ちのバックアップを ${fmtNum(Number(failed[1]))} 件削除できませんでした。次回の同期でもう一度試します。`;
    const kept = /^pending-delete-protected:(\d+)$/.exec(w);
    if (kept) return `安全に消せると確かめられなかった古いバックアップが ${fmtNum(Number(kept[1]))} 件あります。消さずに残しています（外したドライブをつなぐと整理が進みます）。`;
    return WARN[w] || w;
  };

  // ───────── ログインなしでディスクから取り出す ─────────
  const vaultLabel = (v) => `${v.path}${v.account ? `（${v.account}）` : ''}${!v.connected ? ' — 見つかりません' : !v.hasKey ? ' — 鍵がありません' : ''}`;
  function viewDiskRestore() {
    const rr = state.diskRestoreResult;
    const usable = state.diskVaults.filter((v) => v.hasKey);
    const running = state.busy || (state.status && state.status.running);
    return `<div class="auth-wrap"><div class="card auth-card wide">
      <h1>手元のディスクから取り出す</h1>
      <p class="lead">この端末で使っていたディスクの保管庫から、ログインせずにファイルを取り出せます。プランや通信の状態は関係ありません。</p>
      <form class="form" id="diskRestoreForm">
        <div class="field"><label for="drVault">保管庫</label><select id="drVault">${state.diskVaults.map((v, i) => `<option value="${i}" ${v.hasKey ? '' : 'disabled'}>${esc(vaultLabel(v))}</option>`).join('')}</select>
          ${usable.length ? '' : '<span class="help">使える保管庫がありません。この端末で鍵を設定した保管庫だけを取り出せます。</span>'}</div>
        <div class="field"><label for="drMoved">ディスクの場所が変わったとき</label>
          <div class="row"><input id="drMoved" type="text" placeholder="例: F:\\Backups" autocomplete="off"><button class="btn" type="button" data-action="pick-drmoved">選ぶ…</button></div>
          <span class="help">ドライブ文字が変わった、フォルダーを移したなどで「見つかりません」と出るときは、いまの保存先フォルダーを選んでください。同じ保管庫か確かめてから取り出します。</span></div>
        <div class="field"><label for="drDest">取り出し先フォルダー</label>
          <div class="row"><input id="drDest" type="text" placeholder="例: D:\\restore" autocomplete="off"><button class="btn" type="button" data-action="pick-drdest">選ぶ…</button></div>
          <span class="help">空のフォルダーを推奨します。既存のファイルは上書きしません。</span></div>
        <div class="field"><label for="drAsof">どの時点に戻しますか</label><select id="drAsof"><option value="">最新の状態</option><option value="1">1日前</option><option value="3">3日前</option><option value="7">7日前</option></select><span class="help">過去の時点に戻せるのは、その時点の版が保管庫に残っているファイルだけです（旧版を7日間残す設定のとき）。残っていないファイルは取り出さず、件数を結果に出します。</span></div>
        <div id="progressHost"></div>
        <div class="row"><button class="btn primary" type="submit" ${running || !usable.length ? 'disabled' : ''}>取り出す</button>${running ? '<button class="btn" type="button" data-action="cancel">中断する</button>' : ''}<a class="btn" href="#/auth">ログイン画面に戻る</a></div>
      </form>
      ${rr ? `<p style="margin-top:14px">${fmtNum(rr.restored)} 件を取り出しました。${rr.skipped.length ? `スキップ ${fmtNum(rr.skipped.length)} 件。` : ''}${rr.errors.length ? `失敗 ${fmtNum(rr.errors.length)} 件。` : ''}</p>` : ''}
    </div></div>`;
  }

  // ───────── 鍵の設定 ─────────
  function viewKeySetup() {
    const step = state.keyStep;
    let inner = '';
    if (step === 'choose') {
      inner = `<h1>暗号鍵を設定</h1>
        <p class="lead">ファイルはこの端末で暗号化してから送られます。鍵は<b>リカバリーフレーズ（24個の英単語）</b>から作られ、サービス側は持ちません。</p>
        <div class="choice">
          <button type="button" data-action="key-new"><b>はじめて使う</b><span>新しいリカバリーフレーズを作ります</span></button>
          <button type="button" data-action="key-existing"><b>別の端末で使っていた</b><span>控えてあるリカバリーフレーズを入力します</span></button>
        </div>
        <p class="switch"><button type="button" data-action="signout">別のアカウントでログインする</button></p>`;
    } else if (step === 'show') {
      inner = `<h1>リカバリーフレーズを控えてください</h1>
        <p class="lead">紙に書くなど、<b>この端末以外</b>に保管してください。<b>失うとバックアップは二度と復元できません</b>。サービス側でも復元できません。</p>
        <ol class="phrase" aria-label="リカバリーフレーズ">${(state.phrase ?? '').split(/\s+/).filter(Boolean).map((w) => `<li>${esc(w)}</li>`).join('')}</ol>
        <label class="check"><input type="checkbox" id="noted"><span><span class="t">控えました</span><br><span class="d">次の画面で入力して確認します</span></span></label>
        <div class="row" style="margin-top:16px"><button class="btn primary" type="button" data-action="key-next" id="keyNext" disabled>次へ</button><button class="btn quiet" type="button" data-action="key-back">戻る</button></div>`;
    } else if (step === 'confirm') {
      inner = `<h1>フレーズを確認</h1>
        <p class="lead">控えたフレーズを、空白で区切って入力してください。</p>
        <form id="phraseForm"><textarea id="phraseIn" spellcheck="false" autocomplete="off" aria-label="リカバリーフレーズ"></textarea>
        <p class="error-text" role="alert">${esc(state.error)}</p>
        <div class="row"><button class="btn primary" type="submit">確認して設定</button><button class="btn quiet" type="button" data-action="key-back">戻る</button></div></form>`;
    } else {
      inner = `<h1>リカバリーフレーズを入力</h1>
        <p class="lead">以前の端末で控えた24個の英単語を、空白で区切って入力してください。</p>
        <form id="restorePhraseForm"><textarea id="phraseIn" spellcheck="false" autocomplete="off" aria-label="リカバリーフレーズ"></textarea>
        <p class="error-text" role="alert">${esc(state.error)}</p>
        <div class="row"><button class="btn primary" type="submit">鍵を復元</button><button class="btn quiet" type="button" data-action="key-back">戻る</button></div></form>`;
    }
    return authShell(inner);
  }

  // ───────── ホーム ─────────
  function viewHome() {
    const a = state.account;
    const st = state.status;
    const running = st && st.running;
    const last = st && st.lastBackup;
    const used = a ? a.usage.bytesUsed : 0;
    const quota = a ? a.usage.quotaBytes : 0;
    const pct = quota > 0 ? Math.min(100, (used / quota) * 100) : 0;
    const disk = onDisk() ? destination() : null;
    const ds = diskStatus();
    const diskBanner = !disk ? ''
      : ds && !ds.connected ? `<div class="banner"><div class="grow"><b>保存先のディスクが見つかりません。</b> ${esc(disk.path)} のディスクをつなぐと、バックアップを続けます。</div><a class="btn" href="#/settings">保存先を見る</a></div>`
      : !a ? '<div class="banner"><div class="grow"><b>サーバーに接続できません。</b> 最後に契約を確認してから7日以内なら、手元のディスクへのバックアップを続けられます。取り出しはいつでもできます。</div></div>'
      : a && !diskAllowed() ? `<div class="banner"><div class="grow"><b>手元のディスクへのバックアップは止まっています。</b> Plus 以上のプランで使えます。保存先をクラウドに戻すか、プランを選んでください。保存済みのファイルは取り出せます。</div><a class="btn primary" href="#/account">プランを見る</a><a class="btn" href="#/settings">保存先を変える</a></div>`
      : ds && ds.connected && ds.sameVolume ? `<div class="banner"><div class="grow"><b>保存先が、バックアップするファイルと同じディスクです。</b> 同じディスクだと、ディスクが壊れたときに一緒に失われます。外付けのディスクをおすすめします。</div><a class="btn" href="#/settings">保存先を見る</a></div>`
      : '';
    const banner = disk ? diskBanner : !a ? ''
      : !subscriptionOk() ? `<div class="banner"><div class="grow"><b>プランが有効ではありません。</b> バックアップを始めるには、プランを選んでください。</div><a class="btn primary" href="#/account">プランを選ぶ</a></div>`
      : freeSyncUsedUp() ? `<div class="banner"><div class="grow"><b>今月の同期は使い切りました。</b> Free プランは月1回までです。続けて保存するには、プランを上げてください（Plus は月 ¥500 から）。</div><a class="btn primary" href="#/account">プランを見る</a></div>`
      : manifestOpsUsedUp() ? `<div class="banner"><div class="grow"><b>今月のバックアップ回数の上限に達しました。</b> ${esc(fmtDate(manifestOps().resetsAt))} 以降${autoBackupOn() ? 'の自動バックアップで再開します' : 'にバックアップすると再開できます'}。保存済みのファイルはそのまま取り出せます。</div></div>`
      : uploadOpsUsedUp() ? `<div class="banner"><div class="grow"><b>今月のアップロード回数の上限に達しました。</b> 残りのファイルは、${esc(fmtDate(a.uploadOps.resetsAt))} 以降のバックアップで保存します。保存済みのファイルはそのまま取り出せます。</div><a class="btn" href="#/account">プランを見る</a></div>`
      : '';
    const lastLine = last
      ? `${fmtDate(last.finishedAt)} に完了（${fmtNum(last.uploaded)} 件を保存${last.deferredUploads ? `、来月に持ち越し ${fmtNum(last.deferredUploads)} 件` : ''}${last.failed.length ? `、失敗 ${fmtNum(last.failed.length)} 件` : ''}）`
      : 'まだバックアップしていません';
    return `
      <div class="page-head"><div><h1>ホーム</h1><p class="sub">${esc(state.session.email)}</p></div></div>
      ${banner}
      ${disk ? `<section class="card hero-store" aria-label="保存先">
        <div class="big num">${ds && ds.connected && typeof ds.freeBytes === 'number' ? fmtSize(ds.freeBytes) : '—'}<small>空き</small></div>
        <p class="sub">保存先: 手元のディスク <span class="path">${esc(disk.path)}</span>${ds && !ds.connected ? '（見つかりません）' : ''}</p>
      </section>` : `<section class="card hero-store" aria-label="使用量">
        <div class="big num">${fmtSize(used)}<small>${quota ? `/ ${fmtSize(quota)}` : ''}</small></div>
        <p class="sub">${quota ? `${pct.toFixed(1)}% を使用中` : '容量はプラン契約後に決まります'}</p>
        <div class="meter" role="img" aria-label="使用量 ${pct.toFixed(0)}%"><span class="c1" style="width:${pct}%"></span></div>
      </section>`}
      <section class="card card-pad" aria-label="バックアップ">
        <div class="card-head"><h2>バックアップ</h2><span class="hint">${running ? (running === 'backup' ? '実行中' : '処理中') : (st && st.nextRunAt ? `次回: ${fmtDate(st.nextRunAt)}` : 'スケジュール: オフ')}</span></div>
        <p>${esc(lastLine)}</p>
        ${last && last.warnings && last.warnings.length ? `<p class="sub" style="color:var(--review)">注意: ${esc(last.warnings.map(warnText).join(' '))}</p>` : ''}
        <div id="progressHost"></div>
        <div class="hero-actions">
          ${running
            ? '<button class="btn" type="button" data-action="cancel">中断する</button>'
            : `<button class="btn primary" type="button" data-action="backup" ${state.busy || !backupAllowed() ? 'disabled' : ''}>今すぐバックアップ</button>
               <button class="btn" type="button" data-action="plan" ${state.busy ? 'disabled' : ''}>内容を確認（保存はしません）</button>`}
        </div>
      </section>
      ${last && last.failed.length ? `<section class="card card-pad" style="margin-top:14px"><div class="card-head"><h2>保存できなかったファイル</h2><span class="hint">${fmtNum(last.failed.length)} 件</span></div>
        <div class="list-rows">${last.failed.slice(0, 20).map((f) => `<div class="r"><span class="path">${esc(f.path)}</span><span class="reason">${esc(f.error)}</span><span></span></div>`).join('')}</div>
        ${last.failed.length > 20 ? `<p class="sub">ほか ${fmtNum(last.failed.length - 20)} 件</p>` : ''}</section>` : ''}`;
  }
  const PHASE = { scan: 'ファイルを探しています', classify: '保存するか判断しています', upload: '暗号化して保存しています', commit: '仕上げています', done: '完了' };
  function paintProgress() {
    const host = document.getElementById('progressHost');
    if (!host) return;
    const p = state.progress;
    if (!p || !(state.status && state.status.running) && p.phase !== 'done') { host.innerHTML = ''; return; }
    const determinate = p.total > 0;
    const pct = determinate ? Math.min(100, (p.done / p.total) * 100) : 0;
    host.innerHTML = `<div class="progress"><div class="bar ${determinate ? '' : 'indeterminate'}" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${determinate ? pct.toFixed(0) : ''}"><span style="width:${pct}%"></span></div>
      <div class="meta"><span>${esc(PHASE[p.phase] ?? '')}${determinate ? `（${fmtNum(p.done)} / ${fmtNum(p.total)}）` : p.done ? `（${fmtNum(p.done)} 件）` : ''}</span><span class="p path" title="${esc(p.path ?? '')}">${esc(p.path ?? '')}</span></div></div>`;
  }

  // ───────── 保存対象の確認 ─────────
  function viewReview() {
    const r = state.plan;
    const running = state.status && state.status.running;
    const head = `<div class="page-head"><div><h1>保存対象の確認</h1><p class="sub">何を保存して何を保存しないか、実行前に確認できます。</p></div>
      <button class="btn primary" type="button" data-action="plan" ${state.busy || running ? 'disabled' : ''}>${r ? '再スキャン' : 'スキャンして確認'}</button></div>`;
    if (!r) return `${head}<section class="card card-pad"><div id="progressHost"></div><p class="empty">まだ確認していません。「スキャンして確認」を押すと、PC内のファイルを調べて結果をここに表示します（ファイルは保存されません）。</p></section>`;
    const s = r.summary;
    return `${head}
      <div id="progressHost"></div>
      <div class="tiles">
        <div class="card tile"><span class="label">保存する</span><span class="value num">${fmtNum(s.verdicts.keep)}<small>件</small></span><span class="foot">個人ファイルなど</span></div>
        <div class="card tile"><span class="label">保存しない（再入手できる）</span><span class="value num">${fmtNum(s.verdicts.skip)}<small>件</small></span><span class="foot">ゲーム本体・開発の依存物など</span></div>
        <div class="card tile ${s.verdicts.review ? 'attn' : ''}"><span class="label">迷い（保存扱い）</span><span class="value num">${fmtNum(s.verdicts.review)}<small>件</small></span><span class="foot">不要なら下で除外できます</span></div>
        <div class="card tile"><span class="label">今回送る量</span><span class="value num">${fmtSize(s.uploadBytes)}</span><span class="foot">${fmtNum(s.uploadFiles)} 件（変更なし ${fmtNum(s.unchangedFiles)} 件）</span></div>
      </div>
      <div class="grid-2">
        <section class="card card-pad"><div class="card-head"><h2>迷いのある大きなファイル</h2><span class="hint">保存扱いになっています</span></div>
          ${r.largestReview.length ? `<div class="list-rows">${r.largestReview.map((f, i) => `<div class="r"><span class="path">${esc(f.path)}</span><span class="num">${fmtSize(f.size)}</span><button class="btn quiet" type="button" data-action="exclude" data-i="${i}">除外する</button></div>`).join('')}</div>` : '<p class="empty">迷いのあるファイルはありません。</p>'}
        </section>
        <section class="card card-pad"><div class="card-head"><h2>保存しない主な理由</h2></div>
          ${r.topSkipReasons.length ? `<div class="chips">${r.topSkipReasons.map((x) => `<span class="chip">${esc(reasonLabel(x.reason))}<b class="num">${fmtNum(x.count)}</b></span>`).join('')}</div>` : '<p class="empty">なし</p>'}
          <p class="sub" style="margin-top:14px">調べたファイル: ${fmtNum(s.scannedFiles)} 件${s.markMissingFiles || s.deleteExpiredFiles ? ` ／ 消えたファイル: ${fmtNum(s.markMissingFiles)} 件（猶予後に削除 ${fmtNum(s.deleteExpiredFiles)} 件）` : ''}</p>
        </section>
      </div>`;
  }

  // ───────── 復元 ─────────
  function viewRestore() {
    const ret = state.config.retentionDays === 7;
    const rr = state.restoreResult;
    const row = (path, text) => `<div class="r"><span class="path">${esc(path)}</span><span class="reason">${esc(text)}</span><span></span></div>`;
    const resultRows = rr ? [...rr.skipped.slice(0, 10).map((x) => row(x.path, skipText(x.reason))), ...rr.errors.slice(0, 10).map((x) => row(x.path, x.error))].join('') : '';
    return `<div class="page-head"><div><h1>復元</h1><p class="sub">保存したファイルを、元のフォルダー構成のまま指定した場所に書き出します。既存のファイルは上書きしません。</p></div></div>
      <section class="card card-pad"><form class="form" id="restoreForm">
        <div class="field"><label for="src">復元元</label><select id="src">
          <option value="">${onDisk() ? `今の保存先（手元のディスク ${esc(destination().path)}）` : '今の保存先（クラウド）'}</option>
          <option value="disk">ほかのディスクのバックアップ…</option></select>
          <div id="srcDiskRow" hidden>
            ${state.diskVaults.length ? `<select id="srcVault" aria-label="保管庫">${state.diskVaults.map((v, i) => `<option value="${i}" ${v.connected && v.hasKey ? '' : 'disabled'}>${esc(vaultLabel(v))}</option>`).join('')}<option value="manual">フォルダーを指定…</option></select>` : ''}
            <div class="row" id="srcManualRow" ${state.diskVaults.length ? 'hidden' : ''}><input id="srcDisk" type="text" placeholder="例: E:\\r2-vault" autocomplete="off"><button class="btn" type="button" data-action="pick-src">選ぶ…</button></div>
          </div>
          <span class="help">${onDisk() ? 'クラウドの分を取り出すときは、設定で保存先をクラウドに戻してください。' : ''}この端末で前に使ったディスクなら、プランに関係なく取り出せます。</span></div>
        <div class="field"><label for="dest">復元先フォルダー</label>
          <div class="row"><input id="dest" type="text" placeholder="例: D:\\restore" autocomplete="off"><button class="btn" type="button" data-action="pick-dest">選ぶ…</button></div>
          <span class="help">空のフォルダーを推奨します。</span></div>
        <div class="field"><label for="asof">どの時点に戻しますか</label><select id="asof"><option value="">最新の状態</option><option value="1">1日前</option><option value="3">3日前</option><option value="7">7日前</option></select><span class="help">${ret ? '旧版を残す設定（7日間）が有効なので、過去の状態にも戻せます。' : '旧版は、7日間保持が有効なアカウントでのみ残っています（別のパソコンで設定した場合も含みます）。残っていなければ復元されません。'}</span></div>
        <div class="field"><label for="prefix">一部だけ復元（任意）</label><input id="prefix" type="text" placeholder="例: C:/Users/~/Documents" autocomplete="off"><span class="help">このパスで始まるファイルだけを復元します。空なら全部。</span></div>
        <div id="progressHost"></div>
        <div class="row"><button class="btn primary" type="submit" ${state.busy || (state.status && state.status.running) ? 'disabled' : ''}>復元する</button>${state.status && state.status.running ? '<button class="btn" type="button" data-action="cancel">中断する</button>' : ''}</div>
      </form></section>
      ${rr ? `<section class="card card-pad" style="margin-top:14px"><div class="card-head"><h2>結果</h2></div>
        <p>${fmtNum(rr.restored)} 件を復元しました。${rr.skipped.length ? `スキップ ${fmtNum(rr.skipped.length)} 件。` : ''}${rr.errors.length ? `失敗 ${fmtNum(rr.errors.length)} 件。` : ''}</p>
        ${resultRows ? `<div class="list-rows" style="margin-top:10px">${resultRows}</div>` : ''}
      </section>` : ''}`;
  }
  const skipText = (r) => ({ conflict: '同名のファイルが既にあるため作りませんでした', 'deleted-at-that-time': 'その時点では削除済み', 'before-history': 'その時点より前の履歴は無い', 'outside-retention': '保持期間外', 'unsafe-name': '安全でない名前のためスキップ' }[r] ?? r);

  // ───────── 設定 ─────────
  function destinationSection() {
    const disk = onDisk() ? destination() : null;
    const ds = diskStatus();
    // 契約が読めないとき（オフラインなど）は選択を止めない。可否は保存時にサービス側が確かめる
    const allowed = !state.account || diskAllowed();
    const diskInfo = !disk ? '' : `<div class="dest-disk">
        <div class="r"><span class="path">${esc(disk.path)}</span><button class="inline-link" type="button" data-action="dest-pick">変更…</button></div>
        <p class="help">${!ds ? '' : ds.connected ? `つながっています。空き ${esc(typeof ds.freeBytes === 'number' ? fmtSize(ds.freeBytes) : '—')}（安全のため 1 GiB は空けておきます）` : '<b>ディスクが見つかりません。</b> ディスクをつなぐと、バックアップを続けます。'}</p>
        ${ds && ds.connected && ds.sameVolume ? '<div class="warn-box"><div><b>バックアップするファイルと同じディスクです。</b> 同じディスクだと、ディスクが壊れたときに一緒に失われます。外付けのディスクをおすすめします。</div></div>' : ''}
        ${!allowed ? '<div class="warn-box"><div><b>今のプランでは、ディスクへのバックアップは止まっています。</b> Plus 以上のプランで使えます。保存済みのファイルは取り出せます。</div></div>' : ''}
      </div>`;
    return `<section class="card card-pad"><div class="card-head"><h2>保存先</h2><span class="hint">${disk ? '手元のディスク' : 'クラウド'}</span></div><div class="form">
        <label class="check"><input type="radio" name="destkind" value="cloud" ${disk ? '' : 'checked'}><span><span class="t">クラウド（おすすめ）</span><br><span class="d">暗号化して r2-vault のサーバーに保存します。PCが壊れても、別のPCから取り出せます。</span></span></label>
        <label class="check${allowed || disk ? '' : ' disabled'}"><input type="radio" name="destkind" value="disk" ${disk ? 'checked' : ''} ${allowed || disk ? '' : 'disabled'}><span><span class="t">手元のディスク${allowed ? '' : '（Plus 以上）'}</span><br><span class="d">暗号化して、選んだディスクのフォルダーだけに保存します。バックアップのデータはクラウドに送りません（AI分類を使う場合は、判定に必要な拡張子・サイズ・フォルダーの場所だけをこれまでどおり送ります）。使える容量はディスクの空きの分です。</span></span></label>
        ${!allowed && !disk ? '<p class="help">手元のディスクへの保存は、Plus 以上のプランで使えます。<a class="inline-link" href="#/account">プランを見る</a></p>' : ''}
        ${diskInfo}
        <p class="help">保存先を変えると、次のバックアップから新しい保存先に保存します。前の保存先のバックアップは消えません。</p>
      </div></section>`;
  }
  async function chooseDiskDestination() {
    const p = await guard(() => api.pickDirectory());
    if (!p.ok || !p.value) return render();
    state.busy = true; render();
    const r = await guard(() => api.updateConfig({ destination: { kind: 'disk', path: p.value } }));
    state.busy = false;
    if (!r.ok) { toast(errText(r.error)); return render(); }
    state.config = r.value;
    await refreshStatus();
    const ds = diskStatus();
    toast(ds && ds.sameVolume ? '保存先を設定しました。同じディスクなので、外付けのディスクをおすすめします' : '保存先を手元のディスクにしました');
    render();
  }

  function viewSettings() {
    const c = state.config;
    const sch = c.schedule;
    const roots = c.roots === 'all' ? null : c.roots;
    return `<div class="page-head"><div><h1>設定</h1><p class="sub">保存先、自動バックアップのタイミング、保存の範囲を決めます。</p></div></div>
      ${destinationSection()}
      <section class="card card-pad" style="margin-top:14px"><div class="card-head"><h2>スケジュール</h2></div><form class="form" id="scheduleForm">
        <div class="field"><label for="smode">自動バックアップ</label><select id="smode">
          <option value="off"${sch.mode === 'off' ? ' selected' : ''}>しない（手動のみ）</option>
          <option value="hourly"${sch.mode === 'hourly' ? ' selected' : ''}>1時間ごと（電源接続中のみ）</option>
          <option value="daily"${sch.mode === 'daily' ? ' selected' : ''}>毎日</option>
          <option value="weekly"${sch.mode === 'weekly' ? ' selected' : ''}>毎週</option></select></div>
        <div class="row" id="timeRow" ${sch.mode === 'daily' || sch.mode === 'weekly' ? '' : 'hidden'}>
          <div class="field"><label for="stime">時刻</label><input id="stime" type="time" value="${esc(sch.time ?? '03:00')}"></div>
          <div class="field" id="wdayField" ${sch.mode === 'weekly' ? '' : 'hidden'}><label for="swday">曜日</label><select id="swday">${['日', '月', '火', '水', '木', '金', '土'].map((d, i) => `<option value="${i}"${(sch.weekday ?? 1) === i ? ' selected' : ''}>${d}曜日</option>`).join('')}</select></div>
        </div>
        <p class="help">アプリを終了しても、通知領域（トレイ）に残って実行します。PCがスリープ中だった場合は、復帰後に1回だけ実行します。</p>
        <div><button class="btn primary" type="submit">保存</button></div>
      </form></section>
      <section class="card card-pad" style="margin-top:14px"><div class="card-head"><h2>変更・削除したファイルの旧版</h2></div><form class="form" id="retentionForm">
        <div class="field"><select id="retention" aria-label="旧版の保持"><option value="0"${c.retentionDays === 0 ? ' selected' : ''}>残さない（最新版のみ）</option><option value="7"${c.retentionDays === 7 ? ' selected' : ''}>7日間残す</option></select>
        <span class="help">「7日間残す」と、間違って上書き・削除したファイルを最大7日前まで戻せます。残した旧版も容量に含まれます。</span></div>
        <div><button class="btn primary" type="submit">保存</button></div>
      </form></section>
      <section class="card card-pad" style="margin-top:14px"><div class="card-head"><h2>バックアップの範囲</h2></div><div class="form">
        <label class="check"><input type="radio" name="rootmode" value="all" ${roots ? '' : 'checked'}><span><span class="t">すべてのドライブ（おすすめ）</span><br><span class="d">不要なもの（再入手できるもの）は自動で外します</span></span></label>
        <label class="check"><input type="radio" name="rootmode" value="custom" ${roots ? 'checked' : ''}><span><span class="t">選んだフォルダーだけ</span></span></label>
        <div class="roots" id="rootList">${roots && !roots.length ? '<p class="help" style="margin:6px 0">フォルダーが選ばれていません。このままではバックアップされません。フォルダーを追加するか、「すべてのドライブ」に切り替えてください。</p>' : ''}${(roots ?? []).map((p, i) => `<div class="r"><span class="path">${esc(p)}</span><button class="inline-link" type="button" data-action="root-del" data-i="${i}">削除</button></div>`).join('')}</div>
        <div class="row" ${roots ? '' : 'hidden'} id="rootAdd"><button class="btn" type="button" data-action="root-add">フォルダーを追加…</button></div>
      </div></section>
      <section class="card card-pad" style="margin-top:14px"><div class="card-head"><h2>除外・必ず保存のルール</h2></div><form class="form" id="rulesForm">
        <div class="field"><label for="excl">必ず除外（1行に1つ、* などのパターン可）</label><textarea id="excl" spellcheck="false" placeholder="例: **/Downloads/**">${esc(c.exclude.join('\n'))}</textarea></div>
        <div class="field"><label for="incl">必ず保存（除外より優先）</label><textarea id="incl" spellcheck="false">${esc(c.include.join('\n'))}</textarea></div>
        <div><button class="btn primary" type="submit">保存</button></div>
      </form></section>
      ${state.appInfo ? `<section class="card card-pad" style="margin-top:14px"><div class="card-head"><h2>アプリ</h2></div><label class="check"><input type="checkbox" id="login" ${state.appInfo.launchAtLogin ? 'checked' : ''}><span><span class="t">PCを起動したら自動で開始する</span><br><span class="d">ウィンドウは出さず、トレイに常駐します</span></span></label></section>` : ''}`;
  }

  // ───────── アカウント ─────────
  function planCard(p, cur) {
    const isCur = cur === p.id;
    const paid = hasPaidPlan();
    // 契約中の有料プランの変更・解約はブラウザの管理画面（Stripe）で行う。Free／未契約／解約済みの人だけここから申し込める
    let action;
    if (isCur) action = '<span class="plan-tag">現在のプラン</span>';
    else if (p.id === 'free') action = '';
    else if (paid) action = '';
    else action = `<button class="btn ${p.pick ? 'primary' : ''}" type="button" data-action="billing-checkout" data-plan="${p.id}">${esc(p.name)} にする</button>`;
    return `<article class="plan-card${isCur ? ' current' : ''}${p.pick ? ' featured' : ''}" aria-label="${esc(p.name)} プラン">
      ${p.pick && !isCur ? '<span class="plan-flag">おすすめ</span>' : ''}
      <h3>${esc(p.name)}</h3>
      <p class="plan-price"><span class="num">${esc(fmtYen(p.price))}</span>${p.price ? '<small> /月</small>' : ''}</p>
      <p class="plan-cap">${esc(p.cap)}</p>
      <ul>${p.feats.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
      <div class="plan-action">${action}</div>
    </article>`;
  }

  // AI分類は有料プランに含まれない別オプション。契約中の有料プラン(Plus以上)の人だけ追加・解約でき、
  // まだ有料プランが無い人はプランの申し込みと一緒に申し込める。
  function aiAddonCard() {
    const a = state.account;
    const l = a && a.limits;
    const on = !!(l && l.aiAddon);
    const canToggle = !!a && a.plan && a.plan !== 'free' && subscriptionOk();
    let body;
    if (canToggle) {
      body = on
        ? `<p>契約中です（月 ¥${AI_ADDON_JPY}）。</p><div class="row" style="margin-top:10px"><button class="btn" type="button" data-action="ai-addon" data-enabled="0">AIオプションをやめる</button></div>`
        : `<div class="row"><button class="btn primary" type="button" data-action="ai-addon" data-enabled="1">AIオプションを追加（月 ¥${AI_ADDON_JPY}）</button></div>`;
    } else if ((a && a.plan === 'free') || !hasPaidPlan()) {
      body = `<label class="check"><input type="checkbox" id="aiWith"><span><span class="t">プランを申し込むときに、AIオプションも一緒に申し込む（月 +¥${AI_ADDON_JPY}）</span><br><span class="d">Plus 以上のプランが必要です。あとから追加・やめることもできます。</span></span></label>`;
    } else {
      body = '<p class="sub">支払いが確認できるまで、オプションは変更できません。</p>';
    }
    return `<section class="card card-pad" style="margin-top:14px"><div class="card-head"><h2>AI分類オプション</h2><span class="hint">月 ¥${AI_ADDON_JPY}（税込）</span></div>
      <p class="sub" style="margin-bottom:12px">ゲームのデータか不要なキャッシュか、判断がつきにくいファイルをAIが仕分けて、保存しすぎ・取りこぼしを減らします。AIに送るのは拡張子・サイズ・フォルダーの場所だけで、<b>ファイルの中身もファイル名も送りません</b>。使わなくても、迷ったファイルは安全のため保存されます。追加した日から日割りで請求し、月の途中でやめても返金はありません（AIの月間枠も、払った日数分だけ付きます）。</p>
      ${body}</section>`;
  }

  function viewAccount() {
    const a = state.account;
    const st = a ? a.subscriptionStatus : 'none';
    const stLabel = { none: '未契約', trialing: 'お試し中', active: '有効', past_due: '支払いに問題があります', canceled: '解約済み' }[st] ?? st;
    const l = a && a.limits;
    const syncLine = l && a.plan ? (l.monthlySyncLimit === null ? '無制限' : `今月 ${fmtNum(l.syncsUsedThisMonth)} / ${fmtNum(l.monthlySyncLimit)} 回`) : '—';
    const u = a && a.uploadOps;
    const uploadLine = u && u.limit > 0 ? `今月 ${fmtNum(u.used)} / ${fmtNum(u.limit)} 回（${fmtDate(u.resetsAt)} にリセット）` : '—';
    // ふだんは届かない上限なので、8割を超えたときだけ表示する
    const m = manifestOps();
    const manifestRow = m && m.used >= m.limit * 0.8
      ? `<dt>バックアップ回数</dt><dd>${esc(`今月 ${fmtNum(m.used)} / ${fmtNum(m.limit)} 回（${fmtDate(m.resetsAt)} にリセット）`)}</dd>` : '';
    const quota = a ? a.usage.quotaBytes : 0;
    const pct = a && quota > 0 ? Math.min(100, (a.usage.bytesUsed / quota) * 100) : 0;
    const curId = a && a.plan && ['active', 'trialing', 'past_due'].includes(st) ? a.plan : null;
    return `<div class="page-head"><div><h1>アカウント</h1></div></div>
      <section class="card card-pad"><dl class="kv"><dt>メール</dt><dd>${esc(state.session.email)}</dd><dt>プラン</dt><dd>${a && a.plan ? esc(planName(a.plan)) : '未契約'}</dd><dt>状態</dt><dd>${esc(stLabel)}</dd><dt>使用量</dt><dd>${a ? `${fmtSize(a.usage.bytesUsed)}${quota ? ` / ${fmtSize(quota)}（${pct.toFixed(1)}%）` : ''}` : '—'}</dd><dt>同期</dt><dd>${esc(syncLine)}</dd><dt>アップロード</dt><dd>${esc(uploadLine)}</dd>${manifestRow}<dt>AI分類</dt><dd>${l ? (l.aiAddon ? 'オプション契約中' : '未契約（月 ¥' + AI_ADDON_JPY + ' のオプション）') : '—'}</dd></dl></section>
      <section class="card card-pad" style="margin-top:14px"><div class="card-head"><h2>プラン</h2></div>
        <div class="plan-grid">${PLANS.map((p) => planCard(p, curId)).join('')}</div>
        <p class="sub" style="margin-top:10px">アップロード回数は、ふつうはファイル1個につき1回と数えます（大きいファイルは分割した数＋2回）。失敗して送り直した分も数えます。上限に達した月は、残りのファイルを翌月に保存します。</p>
        ${st === 'past_due' ? '<p class="sub" style="margin-top:12px;color:var(--review)">支払いが確認できていません。支払い方法を更新すると、バックアップを再開できます（保存済みのデータは今も取り出せます）。</p>' : ''}
        ${hasPaidPlan()
          ? '<div class="row" style="margin-top:14px"><button class="btn" type="button" data-action="billing-portal">支払い・プランの変更・解約（ブラウザ）</button></div>'
          : (a && a.billing && a.billing.portalAvailable
            ? '<div class="row" style="margin-top:14px;align-items:center;gap:10px;flex-wrap:wrap"><button class="btn" type="button" data-action="billing-portal">支払いと契約の確認（ブラウザ）</button><span class="sub">申し込みの途中でやめた、表示と契約が違う、などのときはこちらから確認できます。</span></div>'
            : '')}
        <p class="sub" style="margin-top:10px">金額は税込。容量がいっぱいになると、それ以上は保存できません（既存のデータは消えません）。有料プランを解約すると Free に戻ります。支払いの画面はブラウザで開きます。</p></section>
      ${aiAddonCard()}
      <section class="card card-pad" style="margin-top:14px"><div class="card-head"><h2>ログアウト</h2></div>
        <p class="sub" style="margin-bottom:10px">この端末の鍵は残ります。再ログインするとすぐ使えます。</p><button class="btn" type="button" data-action="signout">ログアウト</button></section>
      <section class="card card-pad" style="margin-top:14px"><div class="card-head"><h2>退会（全データを削除）</h2></div>
        <form class="form" id="deleteForm"><p class="sub">保存したデータとアカウントをすべて削除します。<b>元に戻せません。</b></p>
        <div class="field"><label for="dpw">パスワード</label><input id="dpw" type="password" autocomplete="current-password"></div>
        <div class="field"><label for="dmail">確認のため、メールアドレスを入力</label><input id="dmail" type="text" autocomplete="off" placeholder="${esc(state.session.email)}"></div>
        <p class="error-text" id="delErr" role="alert"></p>
        <div><button class="btn danger" type="submit">退会する</button></div></form></section>`;
  }

  // ───────── 操作 ─────────
  async function runOp(name, fn, after) {
    if (state.busy) return;
    state.busy = true;
    state.progress = null;
    await refreshStatus();
    render();
    const r = await guard(fn);
    state.busy = false;
    if (!r.ok) toast(errText(r.error)); else if (after) after(r.value);
    state.progress = null;
    await Promise.all([refreshStatus(), refreshAccount()]);
    render();
  }

  document.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-action]');
    if (!t) return;
    const act = t.dataset.action;
    if (act === 'auth-switch') { state.authMode = state.authMode === 'signup' ? 'signin' : 'signup'; state.error = ''; render(); }
    else if (act === 'signout') {
      await guard(() => api.signOut());
      state.plan = null; state.account = null; state.authMode = 'signin'; state.error = '';
      await refreshCore(); go('home'); render();
    }
    else if (act === 'key-new') {
      const r = await guard(() => api.beginKeySetup());
      if (!r.ok) return toast(errText(r.error));
      state.phrase = r.value.recoveryPhrase; state.keyStep = 'show'; state.error = ''; render();
    }
    else if (act === 'key-existing') { state.keyStep = 'restore'; state.error = ''; render(); }
    else if (act === 'key-back') { state.keyStep = 'choose'; state.phrase = null; state.error = ''; render(); }
    else if (act === 'key-next') { state.keyStep = 'confirm'; state.error = ''; render(); }
    else if (act === 'backup') {
      runOp('backup', () => api.backup(), (res) => toast(`${fmtNum(res.uploaded)} 件を保存しました${res.failed.length ? `（失敗 ${res.failed.length} 件）` : ''}`));
    }
    else if (act === 'plan') {
      runOp('plan', () => api.plan(), (rep) => { state.plan = rep; if (state.route === 'home') go('review'); });
    }
    else if (act === 'cancel') { await guard(() => api.cancel()); }
    else if (act === 'exclude') {
      const item = state.plan && state.plan.largestReview[Number(t.dataset.i)];
      if (!item) return;
      const r = await guard(() => api.updateConfig({ exclude: [...state.config.exclude, item.path] }));
      if (!r.ok) return toast(errText(r.error));
      state.config = r.value;
      state.plan.largestReview = state.plan.largestReview.filter((x) => x.path !== item.path);
      toast('除外に追加しました。次回から保存されません。'); render();
    }
    else if (act === 'dest-pick') await chooseDiskDestination();
    else if (act === 'pick-drdest') {
      const p = await guard(() => api.pickDirectory());
      if (p.ok && p.value) document.getElementById('drDest').value = p.value;
    }
    else if (act === 'pick-drmoved') {
      const p = await guard(() => api.pickDirectory());
      if (p.ok && p.value) document.getElementById('drMoved').value = p.value;
    }
    else if (act === 'pick-src') {
      const p = await guard(() => api.pickDirectory());
      if (p.ok && p.value) document.getElementById('srcDisk').value = p.value;
    }
    else if (act === 'pick-dest') {
      const p = await guard(() => api.pickDirectory());
      if (p.ok && p.value) document.getElementById('dest').value = p.value;
    }
    else if (act === 'root-add') {
      const p = await guard(() => api.pickDirectory());
      if (!p.ok || !p.value) return;
      const cur = state.config.roots === 'all' ? [] : state.config.roots;
      if (cur.includes(p.value)) return;
      await saveConfig({ roots: [...cur, p.value] });
    }
    else if (act === 'root-del') {
      const cur = state.config.roots === 'all' ? [] : state.config.roots;
      const next = cur.filter((_, i) => i !== Number(t.dataset.i));
      // 最後の1つを外しても「すべてのドライブ」へ勝手に広げない（対象が広がるのは意図しないアップロードになる）
      await saveConfig({ roots: next });
    }
    else if (act === 'ai-addon') {
      const enabled = t.dataset.enabled === '1';
      t.disabled = true; // 課金に関わる操作なので二重送信を避ける
      const r = await guard(() => api.setAiAddon(enabled));
      if (!r.ok) { t.disabled = false; return toast(errText(r.error)); }
      await refreshAccount(); render();
      toast(enabled ? 'AIオプションを追加しました。' : 'AIオプションをやめました。');
    }
    else if (act === 'billing-checkout' || act === 'billing-portal') {
      const withAi = act === 'billing-checkout' && !!(document.getElementById('aiWith') || {}).checked;
      const r = await guard(() => (act === 'billing-checkout'
        ? api.getBillingUrl('checkout', t.dataset.plan, { aiAddon: withAi })
        : api.getBillingUrl('portal')));
      if (!r.ok) return toast(errText(r.error));
      const o = await guard(() => api.openExternal(r.value));
      toast(o.ok ? 'ブラウザで支払い画面を開きました。完了したらこの画面に戻ってください。' : errText(o.error));
    }
  });

  async function saveConfig(patch, msg = '保存しました') {
    const r = await guard(() => api.updateConfig(patch));
    if (!r.ok) return toast(errText(r.error));
    state.config = r.value;
    await refreshStatus();
    toast(msg); render();
  }

  document.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    if (f.id === 'authForm') return submitAuth(f);
    if (f.id === 'phraseForm') {
      const r = await guard(() => api.confirmRecoveryPhrase(f.querySelector('#phraseIn').value));
      if (!r.ok) { state.error = errText(r.error); return render(); }
      state.hasKey = true; state.phrase = null; state.error = ''; toast('鍵を設定しました'); await refreshCore(); go('home'); render();
    } else if (f.id === 'restorePhraseForm') {
      const r = await guard(() => api.restoreKeyFromPhrase(f.querySelector('#phraseIn').value));
      if (!r.ok) { state.error = errText(r.error); return render(); }
      state.hasKey = true; state.error = ''; toast('鍵を復元しました'); await refreshCore(); go('home'); render();
    } else if (f.id === 'scheduleForm') {
      const mode = f.querySelector('#smode').value;
      const time = f.querySelector('#stime').value || '03:00';
      const weekday = Number(f.querySelector('#swday').value);
      const schedule = mode === 'daily' ? { mode, time } : mode === 'weekly' ? { mode, time, weekday } : { mode };
      await saveConfig({ schedule });
    } else if (f.id === 'retentionForm') {
      await saveConfig({ retentionDays: Number(f.querySelector('#retention').value) === 7 ? 7 : 0 });
    } else if (f.id === 'rulesForm') {
      const lines = (id) => f.querySelector(id).value.split('\n').map((s) => s.trim()).filter(Boolean);
      await saveConfig({ exclude: lines('#excl'), include: lines('#incl') });
    } else if (f.id === 'restoreForm') {
      const destDir = f.querySelector('#dest').value.trim();
      if (!destDir) return toast('復元先フォルダーを入力してください。');
      const days = f.querySelector('#asof') ? Number(f.querySelector('#asof').value) : 0;
      const prefix = f.querySelector('#prefix').value.trim();
      const fromDisk = f.querySelector('#src').value === 'disk';
      const picked = fromDisk && f.querySelector('#srcVault') && f.querySelector('#srcVault').value !== 'manual'
        ? state.diskVaults[Number(f.querySelector('#srcVault').value)] : null;
      const diskPath = picked ? picked.path : fromDisk ? f.querySelector('#srcDisk').value.trim() : '';
      if (fromDisk && !diskPath) return toast('復元元のディスクのフォルダーを選んでください。');
      const req = { destDir, ...(days > 0 ? { asOf: new Date(Date.now() - days * 86400000).toISOString() } : {}), ...(prefix ? { pathPrefix: prefix } : {}),
        ...(diskPath ? { diskPath } : {}), ...(picked ? { vaultId: picked.vaultId } : {}) };
      state.restoreResult = null;
      runOp('restore', () => api.restore(req), (res) => { state.restoreResult = res; toast(res.cancelled ? `中断しました（${fmtNum(res.restored)} 件は復元済み）` : `${fmtNum(res.restored)} 件を復元しました`); });
    } else if (f.id === 'diskRestoreForm') {
      const v = state.diskVaults[Number(f.querySelector('#drVault').value)];
      const destDir = f.querySelector('#drDest').value.trim();
      if (!v) return toast('保管庫を選んでください。');
      if (!destDir) return toast('取り出し先フォルダーを入力してください。');
      const moved = f.querySelector('#drMoved').value.trim();
      if (!v.connected && !moved) return toast('保管庫が見つかりません。ディスクをつなぐか、「ディスクの場所が変わったとき」でいまの保存先フォルダーを選んでください。');
      const days = Number(f.querySelector('#drAsof').value);
      const req = { destDir, diskPath: moved || v.path, vaultId: v.vaultId, ...(days > 0 ? { asOf: new Date(Date.now() - days * 86400000).toISOString() } : {}) };
      state.diskRestoreResult = null;
      runOp('restore', () => api.restore(req), (res) => { state.diskRestoreResult = res; toast(res.cancelled ? `中断しました（${fmtNum(res.restored)} 件は取り出し済み）` : `${fmtNum(res.restored)} 件を取り出しました`); });
    } else if (f.id === 'deleteForm') {
      const pw = f.querySelector('#dpw').value;
      const mail = f.querySelector('#dmail').value.trim();
      const err = document.getElementById('delErr');
      if (!pw || mail.toLowerCase() !== state.session.email.toLowerCase()) { err.textContent = 'パスワードと、確認用のメールアドレスを正しく入力してください。'; return; }
      const r = await guard(() => api.deleteAccount(pw));
      f.querySelector('#dpw').value = '';
      if (!r.ok) { err.textContent = errText(r.error); return; }
      state.plan = null; state.account = null; await refreshCore(); toast('退会しました。'); go('home'); render();
    }
  });

  document.addEventListener('change', async (e) => {
    const t = e.target;
    if (t.id === 'noted') document.getElementById('keyNext').disabled = !t.checked;
    else if (t.id === 'smode') {
      document.getElementById('timeRow').hidden = !(t.value === 'daily' || t.value === 'weekly');
      document.getElementById('wdayField').hidden = t.value !== 'weekly';
    } else if (t.id === 'src') {
      document.getElementById('srcDiskRow').hidden = t.value !== 'disk';
    } else if (t.id === 'srcVault') {
      document.getElementById('srcManualRow').hidden = t.value !== 'manual';
    } else if (t.name === 'destkind') {
      if (t.value === 'cloud' && onDisk()) await saveConfig({ destination: { kind: 'cloud' } }, '保存先をクラウドに戻しました');
      else if (t.value === 'disk' && !onDisk()) await chooseDiskDestination();
    } else if (t.name === 'rootmode') {
      if (t.value === 'all') await saveConfig({ roots: 'all' });
      else {
        // 「選んだフォルダーだけ」を選んだ時点で保存する。保存しないまま閉じると、設定は「すべて」のまま定期バックアップが走ってしまう
        if (state.config.roots === 'all') await saveConfig({ roots: [] });
        const add = document.getElementById('rootAdd'); if (add) add.hidden = false;
      }
    } else if (t.id === 'login') {
      const r = await guard(() => api.setLaunchAtLogin(t.checked));
      if (!r.ok) { t.checked = !t.checked; toast(errText(r.error)); } else state.appInfo.launchAtLogin = t.checked;
    }
  });

  // ───────── イベント（メインプロセスから） ─────────
  function onEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'progress') {
      state.progress = { operation: ev.operation, ...ev.progress };
      paintProgress();
    } else if (ev.type === 'status') {
      const was = state.status && state.status.running;
      state.status = ev.status;
      if (was !== (ev.status && ev.status.running) && (state.route === 'home' || state.route === 'restore' || state.route === 'review')) render();
    } else if (ev.type === 'backup-finished') {
      state.status = { ...(state.status || {}), lastBackup: ev.result, running: null };
      if (ev.trigger === 'schedule') toast(`自動バックアップが完了しました（${fmtNum(ev.result.uploaded)} 件）`);
      refreshAccount().then(() => { if (state.route === 'home') render(); });
    } else if (ev.type === 'backup-failed') {
      toast(`バックアップに失敗しました: ${errText(ev)}`);
    }
  }

  // ───────── 起動 ─────────
  (async function boot() {
    if (!api) { $main.innerHTML = '<div class="empty">アプリの内部エラー: ブリッジが見つかりません。</div>'; return; }
    api.onEvent(onEvent);
    try {
      state.appInfo = await api.getAppInfo();
      await refreshCore();
    } catch (e) {
      $main.innerHTML = `<div class="empty">起動に失敗しました: ${esc(errText(e))}</div>`;
      return;
    }
    state.ready = true;
    render();
  })();
})();
