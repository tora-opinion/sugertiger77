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
    setup: null, // 初回設定の途中経過 { step, scope, folders, dest, diskPath, schedule, time, weekday }
    settingsTab: 'scope',
    cancelling: false, // 「中断する」を押してから止まるまで
    pendingRootAll: false, // 設定で「PC全体」を選び、まだ確定していない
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

  // action = { label, run } を渡すと、トーストの中に「元に戻す」などのボタンを出す（その場で取り消せるように）
  let toastTimer;
  let toastAction = null;
  function toast(msg, action) {
    const el = document.getElementById('toast');
    toastAction = action ? action.run : null;
    el.innerHTML = action
      ? `<span>${esc(msg)}</span><button type="button" class="toast-act" data-action="toast-act">${esc(action.label)}</button>`
      : esc(msg);
    el.classList.toggle('has-action', !!action);
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, action ? 8000 : 4200);
  }
  function hideToast() {
    const el = document.getElementById('toast');
    el.classList.remove('show', 'has-action');
    toastAction = null;
  }
  // 押した瞬間に「中断しています…」に変える。止まったら status イベントで消える
  const cancelBtn = () => `<button class="btn" type="button" data-action="cancel" ${state.cancelling ? 'disabled' : ''}>${state.cancelling ? '中断しています…' : '中断する'}</button>`;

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

  // ───────── 初回設定の記録 ─────────
  // 初回設定を済ませたかは、この端末・このアカウントごとに覚える（設定ファイル自体は端末ごとなので、別のPCではもう一度聞く）
  const FOLDER_LABEL = { documents: 'ドキュメント', pictures: 'ピクチャ（写真）', desktop: 'デスクトップ', videos: 'ビデオ', music: 'ミュージック' };
  const RECOMMENDED_FOLDERS = ['documents', 'pictures', 'desktop'];
  const knownFolders = () => (state.appInfo && Array.isArray(state.appInfo.knownFolders) ? state.appInfo.knownFolders : []);
  const recommendedFolders = () => knownFolders().filter((f) => RECOMMENDED_FOLDERS.includes(f.id)).map((f) => f.path);
  // Windows のパスは大文字小文字を区別しない。macOS などは区別するボリュームがあるので、そのまま比べる
  const samePath = (a, b) => (state.appInfo && state.appInfo.platform === 'win32'
    ? String(a).toLowerCase() === String(b).toLowerCase() : String(a) === String(b));
  const baseName = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() || String(p);
  function folderName(p) {
    const k = knownFolders().find((f) => samePath(f.path, p));
    return k ? FOLDER_LABEL[k.id] ?? baseName(p) : baseName(p);
  }
  const setupKey = () => (state.session ? `r2vault.setupDone.${state.session.userId || state.session.email}` : '');
  function setupDone() {
    try { return !!setupKey() && localStorage.getItem(setupKey()) === '1'; } catch { return true; }
  }
  function markSetupDone() {
    try { if (setupKey()) localStorage.setItem(setupKey(), '1'); } catch { /* 保存できなくても使える */ }
  }
  // まだ一度もバックアップしていない端末で、初回設定を済ませていなければ案内する
  const needsSetup = () => !setupDone() && !(state.status && state.status.lastBackup);

  // ───────── ルーティング ─────────
  function gate() {
    if (!state.session) return location.hash === '#/diskrestore' ? 'diskrestore' : 'auth';
    if (!state.hasKey) return 'keysetup';
    if (needsSetup()) return 'setup';
    return null;
  }
  function currentRoute() {
    const g = gate();
    if (g) return g;
    const r = (location.hash || '#/home').replace('#/', '');
    // 設定画面から「初回の案内をもう一度見る」を選んだときは、バックアップ済みでも案内を出す
    if (r === 'setup') return state.setup ? 'setup' : 'home';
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

  let lastViewKey = '';
  let enterTimer;
  function render() {
    state.route = currentRoute();
    const bare = state.route === 'auth' || state.route === 'keysetup' || state.route === 'diskrestore' || state.route === 'setup';
    $shell.classList.toggle('bare', bare);
    if (state.route !== 'keysetup') state.phrase = null;
    if (state.route !== 'settings') state.pendingRootAll = false;
    if (state.route === 'setup' && !state.setup && state.ready) initSetup();
    document.querySelectorAll('[data-route]').forEach((a) => {
      if (a.dataset.route === state.route) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    const views = { auth: viewAuth, keysetup: viewKeySetup, diskrestore: viewDiskRestore, setup: viewSetup, home: viewHome, review: viewReview, restore: viewRestore, settings: viewSettings, account: viewAccount };
    $main.innerHTML = state.ready ? views[state.route]() : '<div class="empty">読み込み中…</div>';
    // 画面（と初回設定の手順）が変わったときだけ、ふわっと出す。状態の更新で描き直すときは動かさない
    const viewKey = `${state.route}:${state.route === 'setup' && state.setup ? state.setup.step : ''}`;
    if (state.ready && viewKey !== lastViewKey) {
      lastViewKey = viewKey;
      $main.classList.remove('enter'); void $main.offsetWidth; $main.classList.add('enter');
      clearTimeout(enterTimer); enterTimer = setTimeout(() => $main.classList.remove('enter'), 500);
    }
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
        <div class="field"><label for="pw">パスワード</label><input id="pw" type="password" autocomplete="${up ? 'new-password' : 'current-password'}" required${up ? ' aria-describedby="pwHelp"' : ''}>${up ? '<span class="help" id="pwHelp">10文字以上にしてください。</span>' : ''}</div>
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
        <div class="row"><button class="btn primary" type="submit" ${running || !usable.length ? 'disabled' : ''}>取り出す</button>${running ? cancelBtn() : ''}<a class="btn" href="#/auth">ログイン画面に戻る</a></div>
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
        <label class="check"><input type="checkbox" autocomplete="off" id="noted"><span><span class="t">控えました</span><br><span class="d">次の画面で入力して確認します</span></span></label>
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

  // ───────── 初回設定（守るもの → 保存先 → 自動バックアップ → 確認） ─────────
  const SETUP_STEPS = ['守るもの', '保存先', '自動バックアップ', '確認'];
  const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];
  // keepScope: 設定から案内をもう一度開いたときは、今の「PC全体」の設定を勝手に狭めない
  function initSetup(keepScope = false) {
    const c = state.config;
    const custom = c.roots === 'all' ? [] : c.roots;
    state.setup = {
      step: 0,
      // おすすめは「大事なフォルダーだけ」。PC全体は初回の調査に時間がかかるので、選んだ人だけにする
      scope: keepScope && c.roots === 'all' ? 'all' : 'folders',
      folders: custom.length ? [...custom] : recommendedFolders(),
      dest: onDisk() ? 'disk' : 'cloud',
      diskPath: onDisk() ? destination().path : '',
      // 開き直したときは、手動だけにしている人の設定をそのまま見せる（勝手に自動バックアップをオンにしない）
      schedule: !keepScope && c.schedule.mode === 'off' ? 'daily' : c.schedule.mode,
      time: c.schedule.time ?? '03:00',
      weekday: c.schedule.weekday ?? 1,
    };
  }
  function scheduleLabel(mode, time, weekday) {
    if (mode === 'daily') return `毎日 ${time}`;
    if (mode === 'weekly') return `毎週${WEEKDAYS[weekday] ?? '月'}曜日 ${time}`;
    if (mode === 'hourly') return '1時間ごと（電源接続中のみ）';
    return 'しない（手動のみ）';
  }
  function scopeLabel(roots) {
    if (roots === 'all') return 'すべてのドライブ';
    if (!roots.length) return 'フォルダーが選ばれていません';
    const names = roots.map(folderName);
    return names.length <= 3 ? names.join('、') : `${names.slice(0, 2).join('、')} ほか ${fmtNum(names.length - 2)} 個`;
  }
  function setupStepValid(s) {
    if (s.step === 0) return s.scope === 'all' || s.folders.length > 0;
    if (s.step === 1) return s.dest === 'cloud' || !!s.diskPath;
    return true;
  }
  function viewSetup() {
    const s = state.setup;
    if (!s) return '<div class="empty">読み込み中…</div>';
    const stepper = `<ol class="stepper" aria-label="手順">${SETUP_STEPS.map((t, i) => `<li class="${i < s.step ? 'done' : i === s.step ? 'cur' : ''}"${i === s.step ? ' aria-current="step"' : ''}><span>${i + 1}. ${t}</span></li>`).join('')}</ol>`;
    let body = '';
    if (s.step === 0) {
      const kf = knownFolders();
      const extra = s.folders.filter((p) => !kf.some((f) => samePath(f.path, p)));
      const folderRows = [
        ...kf.map((f) => `<label class="fp-row"><input type="checkbox" autocomplete="off" data-setup-folder="${esc(f.path)}" ${s.folders.some((p) => samePath(p, f.path)) ? 'checked' : ''}><span class="fp-name">${esc(FOLDER_LABEL[f.id] ?? baseName(f.path))}</span><span class="fp-path path">${esc(f.path)}</span></label>`),
        ...extra.map((p) => `<div class="fp-row"><span class="fp-mark" aria-hidden="true">✓</span><span class="fp-name">${esc(baseName(p))}</span><span class="fp-path path">${esc(p)}</span><button class="inline-link" type="button" data-action="setup-folder-del" data-path="${esc(p)}">外す</button></div>`),
      ].join('');
      body = `<h1>何を守りますか？</h1>
        <p class="lead">選んだ範囲の中から、写真や書類など大事なファイルを自動で見分けて保存します。ゲーム本体やアプリのように、もう一度ダウンロードできるものは保存しません。</p>
        <div class="opt-list" role="radiogroup" aria-label="守るもの">
          <label class="check opt"><input type="radio" autocomplete="off" name="setupScope" value="folders" ${s.scope === 'folders' ? 'checked' : ''}><span class="grow"><span class="t">大事なフォルダーだけ<span class="tag">おすすめ</span></span><br><span class="d">ドキュメントや写真など、選んだフォルダーの中だけを調べます。初回のバックアップも早く終わります。</span></span></label>
          ${s.scope === 'folders' ? `<div class="folder-pick">${folderRows || '<p class="help">フォルダーを追加してください。</p>'}
            <div><button class="btn" type="button" data-action="setup-folder-add">フォルダーを追加…</button></div>
            ${s.folders.length ? '' : '<p class="error-text">フォルダーを1つ以上選んでください。</p>'}</div>` : ''}
          <label class="check opt"><input type="radio" autocomplete="off" name="setupScope" value="all" ${s.scope === 'all' ? 'checked' : ''}><span class="grow"><span class="t">PC全体（すべてのドライブ）</span><br><span class="d">すべてのドライブを調べて、ゲームのセーブデータなども拾います。ファイルが多いと、初回は数時間かかることがあります。</span></span></label>
        </div>`;
    } else if (s.step === 1) {
      const allowed = !state.account || diskAllowed();
      body = `<h1>どこに保存しますか？</h1>
        <p class="lead">どちらに保存しても、ファイルはこのPCで暗号化してから書き出します。鍵はあなたのリカバリーフレーズだけが持っています。</p>
        <div class="opt-list" role="radiogroup" aria-label="保存先">
          <label class="check opt"><input type="radio" autocomplete="off" name="setupDest" value="cloud" ${s.dest === 'cloud' ? 'checked' : ''}><span class="grow"><span class="t">クラウド<span class="tag">おすすめ</span></span><br><span class="d">PCが壊れたり盗まれたりしても、別のPCから取り出せます。</span></span></label>
          <label class="check opt${allowed ? '' : ' disabled'}"><input type="radio" autocomplete="off" name="setupDest" value="disk" ${s.dest === 'disk' ? 'checked' : ''} ${allowed ? '' : 'disabled'}><span class="grow"><span class="t">手元のディスク${allowed ? '' : '<span class="tag muted">Plus 以上</span>'}</span><br><span class="d">外付けのディスクなど、選んだフォルダーに保存します。データはクラウドに送りません。</span></span></label>
          ${s.dest === 'disk' ? `<div class="folder-pick"><div class="fp-row"><span class="fp-name">保存先</span><span class="fp-path path">${s.diskPath ? esc(s.diskPath) : '未選択'}</span><button class="inline-link" type="button" data-action="setup-disk-pick">${s.diskPath ? '変更…' : '選ぶ…'}</button></div></div>` : ''}
        </div>
        ${s.dest === 'disk' ? '<p class="help" style="margin-top:10px">AI分類を使うときだけ、判定用の拡張子・サイズ・フォルダーの場所をクラウドに送ります（ファイルの中身は送りません）。</p>' : ''}
        ${allowed ? '' : '<p class="help" style="margin-top:10px">手元のディスクへの保存は、Plus 以上のプランで使えます。あとから設定で変えられます。</p>'}`;
    } else if (s.step === 2) {
      const timeField = `<input id="setupTime" type="time" value="${esc(s.time)}" aria-label="時刻">`;
      const opt = (v, title, desc, extra = '') => `<label class="check opt"><input type="radio" autocomplete="off" name="setupSchedule" value="${v}" ${s.schedule === v ? 'checked' : ''}><span class="grow"><span class="t">${title}</span><br><span class="d">${desc}</span>${s.schedule === v && extra ? `<span class="opt-extra">${extra}</span>` : ''}</span></label>`;
      body = `<h1>自動でバックアップしますか？</h1>
        <p class="lead">変わったファイルだけを保存するので、2回目からは短時間で終わります。アプリを閉じても通知領域（トレイ）で動きます。</p>
        <div class="opt-list" role="radiogroup" aria-label="自動バックアップ">
          ${opt('daily', '毎日<span class="tag">おすすめ</span>', 'PCがスリープ中だったときは、起きたあとに1回だけ実行します。', timeField)}
          ${opt('weekly', '毎週', '週に1回、決まった曜日に実行します。', `<select id="setupWeekday" aria-label="曜日">${WEEKDAYS.map((d, i) => `<option value="${i}"${s.weekday === i ? ' selected' : ''}>${d}曜日</option>`).join('')}</select>${timeField}`)}
          ${opt('hourly', '1時間ごと', 'こまめに保存します。電源につないでいるときだけ動きます。')}
          ${opt('off', 'しない', '「今すぐバックアップ」を押したときだけ保存します。')}
        </div>`;
    } else {
      const roots = s.scope === 'all' ? 'all' : s.folders;
      const canBackup = s.dest === 'disk' ? !state.account || diskAllowed() : subscriptionOk();
      body = `<h1>この内容で始めます</h1>
        <p class="lead">あとから「設定」でいつでも変えられます。</p>
        <dl class="kv summary">
          <dt>守るもの</dt><dd>${esc(scopeLabel(roots))}${s.scope === 'all' ? '' : `<span class="sub-line">${s.folders.map((p) => esc(p)).join('<br>')}</span>`}</dd>
          <dt>保存先</dt><dd>${s.dest === 'disk' ? `手元のディスク<span class="sub-line path">${esc(s.diskPath)}</span>` : 'クラウド'}</dd>
          <dt>自動バックアップ</dt><dd>${esc(scheduleLabel(s.schedule, s.time, s.weekday))}</dd>
        </dl>
        ${canBackup ? '' : '<div class="warn-box" style="margin-top:16px"><div><b>バックアップを始めるには、プランが必要です。</b> 設定を保存したあと、プランを選ぶ画面に進みます。</div></div>'}`;
      const actions = canBackup
        ? `<button class="btn primary" type="button" data-action="setup-finish" data-then="backup" ${state.busy ? 'disabled' : ''}>保存してバックアップを始める</button>
           <button class="btn" type="button" data-action="setup-finish" data-then="plan" ${state.busy ? 'disabled' : ''}>先に中身を確認する</button>`
        : `<button class="btn primary" type="button" data-action="setup-finish" data-then="account" ${state.busy ? 'disabled' : ''}>保存してプランを選ぶ</button>`;
      return setupShell(stepper, body, `<button class="btn quiet" type="button" data-action="setup-back">戻る</button><div class="row">${actions}</div>`);
    }
    const nav = `${s.step > 0 ? '<button class="btn quiet" type="button" data-action="setup-back">戻る</button>' : '<button class="inline-link quiet" type="button" data-action="setup-skip">あとで設定する</button>'}
      <button class="btn primary" type="button" data-action="setup-next" ${setupStepValid(s) ? '' : 'disabled'}>次へ</button>`;
    return setupShell(stepper, body, nav);
  }
  function setupShell(stepper, body, foot) {
    return `<div class="auth-wrap"><div class="card auth-card setup-card">
      <div class="brand"><svg class="brand-mark" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" stroke-width="1.8"/></svg><span>r2-vault</span></div>
      ${stepper}<div class="setup-body">${body}</div><div class="setup-foot">${foot}</div></div></div>`;
  }
  async function finishSetup(then) {
    const s = state.setup;
    if (!s || state.busy) return;
    if (s.scope === 'folders' && !s.folders.length) { s.step = 0; return render(); }
    if (s.dest === 'disk' && !s.diskPath) { s.step = 1; return render(); }
    const schedule = s.schedule === 'daily' ? { mode: 'daily', time: s.time || '03:00' }
      : s.schedule === 'weekly' ? { mode: 'weekly', time: s.time || '03:00', weekday: s.weekday }
        : { mode: s.schedule };
    const patch = { roots: s.scope === 'all' ? 'all' : [...s.folders], schedule };
    if (s.dest === 'disk' && !(onDisk() && samePath(destination().path, s.diskPath))) patch.destination = { kind: 'disk', path: s.diskPath };
    else if (s.dest === 'cloud' && onDisk()) patch.destination = { kind: 'cloud' };
    state.busy = true; render();
    const r = await guard(() => api.updateConfig(patch));
    state.busy = false;
    if (!r.ok) { toast(errText(r.error)); return render(); }
    state.config = r.value;
    markSetupDone();
    state.setup = null;
    await refreshStatus();
    if (then === 'backup') { go('home'); startBackup(); }
    else if (then === 'plan') { go('review'); startPlan(); }
    else if (then === 'account') { toast('設定を保存しました。プランを選ぶと、バックアップを始められます。'); go('account'); }
    else go('home');
  }

  // ───────── ホーム ─────────
  // 最後のバックアップからこの日数を過ぎたら、注意として出す
  const STALE_DAYS = 8;
  const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const STATUS_ICON = {
    ok: svg('<path d="M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>'),
    warn: svg('<path d="M12 4l9 16H3L12 4z"/><path d="M12 10v4.5"/><path d="M12 17.5v.01"/>'),
    idle: svg('<path d="M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z"/><path d="M12 8.5v4l2.5 1.5"/>'),
    busy: svg('<path class="spin" d="M20 12a8 8 0 1 1-8-8"/>'),
  };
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
    // 注意だけで、バックアップ自体は続けられるもの（オフラインの猶予中・同じディスク）
    const advisory = !!disk && (ds ? ds.connected : true) && (!a || (diskAllowed() && !!ds && ds.sameVolume));
    const diskBanner = !disk ? ''
      : ds && !ds.connected ? diskMissingBanner('バックアップを続けます')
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
    const warnings = last && last.warnings && last.warnings.length ? last.warnings.map(warnText) : [];
    const stale = last && Date.now() - new Date(last.finishedAt).getTime() > STALE_DAYS * 86400000;
    // 状態の見出し。いちばん大事な「守られているか」を最初に答える
    const hs = running
      ? { tone: 'busy', title: running === 'backup' ? 'バックアップしています' : running === 'restore' ? '復元しています' : 'ファイルを調べています', sub: '終わるまで、このままお待ちください。アプリを閉じても続きます。' }
      : banner && !advisory ? { tone: 'warn', title: '確認が必要です', sub: 'バックアップが止まっているか、続けられない状態です。上の案内を確認してください。' }
        : !last ? { tone: 'idle', title: 'まだバックアップしていません', sub: '「今すぐバックアップ」で、最初の保存を始めましょう。' }
          : last.failed.length ? { tone: 'warn', title: '一部のファイルを保存できませんでした', sub: `${fmtDate(last.finishedAt)} のバックアップで ${fmtNum(last.failed.length)} 件を保存できませんでした。ほかのファイルは保存済みです。` }
            : stale ? { tone: 'warn', title: 'しばらくバックアップしていません', sub: `最後のバックアップは ${fmtDate(last.finishedAt)} です。最近のファイルはまだ守られていません。` }
              : { tone: 'ok', title: '守られています', sub: `${fmtDate(last.finishedAt)} にバックアップしました（${fmtNum(last.uploaded)} 件を保存${last.deferredUploads ? `、来月に持ち越し ${fmtNum(last.deferredUploads)} 件` : ''}）。` };
    const lastFact = last ? fmtDate(last.finishedAt) : 'まだありません';
    const nextFact = running ? '実行中' : st && st.nextRunAt ? fmtDate(st.nextRunAt) : '自動バックアップ: オフ';
    const destFact = disk ? `手元のディスク（${baseName(disk.path)}）` : 'クラウド';
    const storage = disk
      ? `<section class="card card-pad" aria-label="保存先の空き"><div class="card-head"><h2>保存先の空き</h2><a class="hint inline-link" href="#/settings">保存先を変える</a></div>
          <div class="big num">${ds && ds.connected && typeof ds.freeBytes === 'number' ? fmtSize(ds.freeBytes) : '—'}</div>
          <p class="sub"><span class="path">${esc(disk.path)}</span>${ds && !ds.connected ? '（見つかりません）' : ''}</p></section>`
      : `<section class="card card-pad" aria-label="使用量"><div class="card-head"><h2>使用量</h2>${a && a.plan ? `<a class="hint inline-link" href="#/account">${esc(planName(a.plan))} プラン</a>` : ''}</div>
          <div class="big num">${fmtSize(used)}<small>${quota ? ` / ${fmtSize(quota)}` : ''}</small></div>
          <div class="meter" role="img" aria-label="使用量 ${pct.toFixed(0)}%"><span class="c1" style="width:${pct}%"></span></div>
          <p class="sub">${quota ? `${pct.toFixed(1)}% を使用中` : '容量はプラン契約後に決まります'}</p></section>`;
    const u = a && a.uploadOps;
    const uPct = u && u.limit > 0 ? Math.min(100, (u.used / u.limit) * 100) : 0;
    const monthly = `<section class="card card-pad" aria-label="今月の利用"><div class="card-head"><h2>今月の利用</h2>${u && u.resetsAt ? `<span class="hint">${esc(fmtDate(u.resetsAt))} にリセット</span>` : ''}</div>
        ${u && u.limit > 0 ? `<div class="usage-line"><span>アップロード</span><span class="num">${fmtNum(u.used)} / ${fmtNum(u.limit)} 回</span></div>
          <div class="meter thin" role="img" aria-label="アップロード回数 ${uPct.toFixed(0)}%"><span class="${uPct >= 90 ? 'c3' : 'c1'}" style="width:${uPct}%"></span></div>` : ''}
        ${a && a.limits && typeof a.limits.monthlySyncLimit === 'number' ? `<div class="usage-line"><span>同期</span><span class="num">${fmtNum(a.limits.syncsUsedThisMonth)} / ${fmtNum(a.limits.monthlySyncLimit)} 回</span></div>` : ''}
        ${!u && !(a && a.limits) ? '<p class="sub">サーバーに接続すると表示します。</p>' : '<p class="sub">ふだんは上限まで届きません。届いた月は、残りを翌月に保存します。</p>'}</section>`;
    return `
      <div class="page-head"><div><h1>ホーム</h1><p class="sub">${esc(state.session.email)}</p></div></div>
      ${banner}
      <section class="card status-hero ${hs.tone}" aria-label="バックアップの状態">
        <div class="sh-top">
          <span class="sh-icon" aria-hidden="true">${STATUS_ICON[hs.tone]}</span>
          <div class="sh-text"><h2 class="sh-title">${esc(hs.title)}</h2><p class="sh-sub">${esc(hs.sub)}</p></div>
          <div class="sh-actions">
            ${running
              ? cancelBtn()
              : `<button class="btn primary" type="button" data-action="backup" ${state.busy || !backupAllowed() ? 'disabled' : ''}>今すぐバックアップ</button>
                 <button class="btn" type="button" data-action="plan" ${state.busy ? 'disabled' : ''}>中身を確認</button>`}
          </div>
        </div>
        <div id="progressHost"></div>
        ${warnings.length ? `<ul class="sh-notes">${warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
        <dl class="facts">
          <div class="fact"><dt>最後のバックアップ</dt><dd>${esc(lastFact)}</dd></div>
          <div class="fact"><dt>次回</dt><dd>${esc(nextFact)}</dd></div>
          <div class="fact"><dt>守るもの</dt><dd><a class="inline-link" href="#/settings">${esc(scopeLabel(state.config.roots))}</a></dd></div>
          <div class="fact"><dt>保存先</dt><dd>${esc(destFact)}</dd></div>
        </dl>
      </section>
      <div class="grid-2 even">${storage}${monthly}</div>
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
      <div class="row">${running ? cancelBtn() : ''}<button class="btn primary" type="button" data-action="plan" ${state.busy || running ? 'disabled' : ''}>${r ? '再スキャン' : 'スキャンして確認'}</button></div></div>`;
    if (!r) return `${head}<section class="card card-pad empty-state"><div id="progressHost"></div>
      <h2>まだ確認していません</h2>
      <p class="sub">「スキャンして確認」を押すと、守る範囲（${esc(scopeLabel(state.config.roots))}）のファイルを調べて、保存するもの・しないものをここに表示します。ファイルは保存しません。</p></section>`;
    const s = r.summary;
    return `${head}
      <div id="progressHost"></div>
      <div class="tiles four">
        <div class="card tile keep"><span class="label">保存する</span><span class="value num">${fmtNum(s.verdicts.keep)}<small>件</small></span><span class="foot">個人ファイルなど</span></div>
        <div class="card tile skip"><span class="label">保存しない（再入手できる）</span><span class="value num">${fmtNum(s.verdicts.skip)}<small>件</small></span><span class="foot">ゲーム本体・開発の依存物など</span></div>
        <div class="card tile ${s.verdicts.review ? 'attn' : ''}"><span class="label">迷い（保存扱い）</span><span class="value num">${fmtNum(s.verdicts.review)}<small>件</small></span><span class="foot">大きいものは下で決められます</span></div>
        <div class="card tile send"><span class="label">今回送る量</span><span class="value num">${fmtSize(s.uploadBytes)}</span><span class="foot">${fmtNum(s.uploadFiles)} 件（変更なし ${fmtNum(s.unchangedFiles)} 件）</span></div>
      </div>
      <div class="grid-2">
        <section class="card card-pad"><div class="card-head"><h2>迷いのある大きなファイル</h2><span class="hint">保存扱い。決めておくと次から迷いません</span></div>
          ${r.largestReview.length ? `<div class="list-rows">${r.largestReview.map((f, i) => `<div class="r acts"><span class="path">${esc(f.path)}</span><span class="num">${fmtSize(f.size)}</span><span class="r-acts">${ruleSafePath(f.path) ? `<button class="btn quiet small" type="button" data-action="include-force" data-i="${i}">必ず保存</button><button class="btn quiet small" type="button" data-action="exclude" data-i="${i}">除外する</button>` : '<span class="sub">設定の除外ルールで指定</span>'}</span></div>`).join('')}</div>` : '<p class="empty">迷いのあるファイルはありません。</p>'}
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
    const ds = onDisk() ? diskStatus() : null;
    const missing = !!ds && !ds.connected;
    return `<div class="page-head"><div><h1>復元</h1><p class="sub">保存したファイルを、元のフォルダー構成のまま指定した場所に書き出します。既存のファイルは上書きしません。</p></div></div>
      ${missing ? diskMissingBanner('このバックアップから復元できます') : ''}
      <section class="card card-pad"><form class="form" id="restoreForm">
        <div class="field"><label for="src">復元元</label><select id="src">
          <option value="">${onDisk() ? `今の保存先（手元のディスク ${esc(destination().path)}）${missing ? '・見つかりません' : ''}` : '今の保存先（クラウド）'}</option>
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
        <div class="row"><button class="btn primary" type="submit" ${state.busy || (state.status && state.status.running) ? 'disabled' : ''}>復元する</button>${state.status && state.status.running ? cancelBtn() : ''}</div>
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
        <label class="check opt"><input type="radio" autocomplete="off" name="destkind" value="cloud" ${disk ? '' : 'checked'}><span><span class="t">クラウド<span class="tag">おすすめ</span></span><br><span class="d">暗号化してサーバーに保存します。PCが壊れても、別のPCから取り出せます。</span></span></label>
        <label class="check opt${allowed || disk ? '' : ' disabled'}"><input type="radio" autocomplete="off" name="destkind" value="disk" ${disk ? 'checked' : ''} ${allowed || disk ? '' : 'disabled'}><span><span class="t">手元のディスク${allowed ? '' : '<span class="tag muted">Plus 以上</span>'}</span><br><span class="d">外付けのディスクなど、選んだフォルダーに暗号化して保存します。データはクラウドに送りません。使える容量はディスクの空きの分です。</span></span></label>
        ${!allowed && !disk ? '<p class="help">手元のディスクへの保存は、Plus 以上のプランで使えます。<a class="inline-link" href="#/account">プランを見る</a></p>' : ''}
        ${diskInfo}
        <p class="help">保存先を変えると、次のバックアップから新しい保存先に保存します。前の保存先のバックアップは消えません。AI分類を使うときは、手元のディスクでも判定用の拡張子・サイズ・フォルダーの場所だけを送ります。</p>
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

  const SETTINGS_TABS = [
    { id: 'scope', label: '守るもの' },
    { id: 'dest', label: '保存先' },
    { id: 'schedule', label: '自動バックアップ' },
    { id: 'versions', label: '旧版' },
    { id: 'rules', label: '除外ルール' },
    { id: 'app', label: 'アプリ' },
  ];
  function scopeSection() {
    const roots = state.config.roots === 'all' ? null : state.config.roots;
    const pendingAll = !!roots && state.pendingRootAll;
    // まだ入っていない OS の既定フォルダーは、ワンクリックで足せるようにする
    const quick = roots ? knownFolders().filter((f) => !roots.some((p) => samePath(p, f.path))) : [];
    return `<section class="card card-pad"><div class="card-head"><h2>守るもの</h2><span class="hint">${esc(scopeLabel(state.config.roots))}</span></div><div class="form">
        <div class="opt-list" role="radiogroup" aria-label="守るもの">
          <label class="check opt"><input type="radio" autocomplete="off" name="rootmode" value="custom" ${roots && !pendingAll ? 'checked' : ''}><span class="grow"><span class="t">選んだフォルダーだけ</span><br><span class="d">選んだフォルダーの中から、大事なファイルを自動で見分けて保存します。</span></span></label>
          ${roots ? `<div class="folder-pick">
            ${roots.length ? roots.map((p, i) => `<div class="fp-row"><span class="fp-name">${esc(folderName(p))}</span><span class="fp-path path">${esc(p)}</span><button class="inline-link" type="button" data-action="root-del" data-i="${i}">外す</button></div>`).join('')
              : '<p class="error-text">フォルダーが選ばれていません。このままではバックアップされません。フォルダーを追加するか、「PC全体」に切り替えてください。</p>'}
            <div class="row"><button class="btn" type="button" data-action="root-add">フォルダーを追加…</button>${quick.map((f) => `<button class="btn quiet small" type="button" data-action="root-quick" data-path="${esc(f.path)}">＋ ${esc(FOLDER_LABEL[f.id] ?? baseName(f.path))}</button>`).join('')}</div>
          </div>` : ''}
          <label class="check opt"><input type="radio" autocomplete="off" name="rootmode" value="all" ${roots && !pendingAll ? '' : 'checked'}><span class="grow"><span class="t">PC全体（すべてのドライブ）</span><br><span class="d">すべてのドライブを調べます。もう一度ダウンロードできるものは自動で外します。ファイルが多いと時間がかかります。</span>${pendingAll ? `<span class="opt-extra confirm-row"><span>送る量が大きく増えることがあります。切り替えますか？</span><button class="btn primary small" type="button" data-action="root-all-confirm">切り替える</button><button class="btn quiet small" type="button" data-action="root-all-cancel">やめる</button></span>` : ''}</span></label>
        </div>
      </div></section>`;
  }
  function scheduleSection() {
    const sch = state.config.schedule;
    return `<section class="card card-pad"><div class="card-head"><h2>自動バックアップ</h2><span class="hint">${esc(scheduleLabel(sch.mode, sch.time ?? '03:00', sch.weekday ?? 1))}</span></div><form class="form" id="scheduleForm">
        <div class="field"><label for="smode">タイミング</label><select id="smode">
          <option value="off"${sch.mode === 'off' ? ' selected' : ''}>しない（手動のみ）</option>
          <option value="hourly"${sch.mode === 'hourly' ? ' selected' : ''}>1時間ごと（電源接続中のみ）</option>
          <option value="daily"${sch.mode === 'daily' ? ' selected' : ''}>毎日</option>
          <option value="weekly"${sch.mode === 'weekly' ? ' selected' : ''}>毎週</option></select></div>
        <div class="row" id="timeRow" ${sch.mode === 'daily' || sch.mode === 'weekly' ? '' : 'hidden'}>
          <div class="field" id="wdayField" ${sch.mode === 'weekly' ? '' : 'hidden'}><label for="swday">曜日</label><select id="swday">${WEEKDAYS.map((d, i) => `<option value="${i}"${(sch.weekday ?? 1) === i ? ' selected' : ''}>${d}曜日</option>`).join('')}</select></div>
          <div class="field"><label for="stime">時刻</label><input id="stime" type="time" value="${esc(sch.time ?? '03:00')}"></div>
        </div>
        <p class="help">アプリを閉じても、通知領域（トレイ）で動きます。PCがスリープ中だったときは、起きたあとに1回だけ実行します。</p>
        <div><button class="btn primary" type="submit">保存</button></div>
      </form></section>`;
  }
  function versionsSection() {
    const c = state.config;
    return `<section class="card card-pad"><div class="card-head"><h2>変更・削除したファイルの旧版</h2></div><form class="form" id="retentionForm">
        <div class="field"><select id="retention" aria-label="旧版の保持"><option value="0"${c.retentionDays === 0 ? ' selected' : ''}>残さない（最新版のみ）</option><option value="7"${c.retentionDays === 7 ? ' selected' : ''}>7日間残す</option></select>
        <span class="help">「7日間残す」にすると、間違って上書き・削除したファイルを7日前まで戻せます。残した旧版も容量に含みます。</span></div>
        <div><button class="btn primary" type="submit">保存</button></div>
      </form></section>`;
  }
  function rulesSection() {
    const c = state.config;
    return `<section class="card card-pad"><div class="card-head"><h2>除外・必ず保存のルール</h2></div><form class="form" id="rulesForm">
        <div class="field"><label for="excl">必ず除外</label><textarea id="excl" spellcheck="false" placeholder="例: **/Downloads/**">${esc(c.exclude.join('\n'))}</textarea><span class="help">1行に1つ。* や ** のパターンが使えます。</span></div>
        <div class="field"><label for="incl">必ず保存</label><textarea id="incl" spellcheck="false" placeholder="例: D:/Games/**/SaveData/**">${esc(c.include.join('\n'))}</textarea><span class="help">除外より優先します。自動で外されたファイルを残したいときに使います。</span></div>
        <div><button class="btn primary" type="submit">保存</button></div>
      </form></section>`;
  }
  function appSection() {
    if (!state.appInfo) return '<section class="card card-pad"><p class="sub">アプリの情報を読み込めませんでした。</p></section>';
    return `<section class="card card-pad"><div class="card-head"><h2>アプリ</h2><span class="hint">バージョン ${esc(state.appInfo.version)}</span></div><div class="form">
        <label class="check opt"><input type="checkbox" autocomplete="off" id="login" ${state.appInfo.launchAtLogin ? 'checked' : ''}><span class="grow"><span class="t">PCを起動したら自動で開始する</span><br><span class="d">ウィンドウは出さず、通知領域（トレイ）に常駐します。PCを再起動したあとも自動バックアップを続けるには、オンにしてください。</span></span></label>
        <div class="row"><button class="btn quiet" type="button" data-action="setup-again">初回の案内をもう一度見る</button></div>
      </div></section>`;
  }
  function viewSettings() {
    const tab = SETTINGS_TABS.some((t) => t.id === state.settingsTab) ? state.settingsTab : 'scope';
    const sections = { scope: scopeSection, dest: destinationSection, schedule: scheduleSection, versions: versionsSection, rules: rulesSection, app: appSection };
    return `<div class="page-head"><div><h1>設定</h1><p class="sub">何を守るか、どこに保存するか、いつバックアップするかを決めます。</p></div></div>
      <div class="tabs" role="tablist" aria-label="設定の項目">${SETTINGS_TABS.map((t) => `<button type="button" role="tab" id="tab-${t.id}" aria-controls="settingsPanel" aria-selected="${t.id === tab}" tabindex="${t.id === tab ? 0 : -1}" data-action="settings-tab" data-tab="${t.id}">${t.label}</button>`).join('')}</div>
      <div class="settings-body" id="settingsPanel" role="tabpanel" aria-labelledby="tab-${tab}">${sections[tab]()}</div>`;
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
    } else if (aiWithChoice()) {
      body = '<p class="sub">プランを申し込むときに、上の「AIオプションも一緒に申し込む」で追加できます。あとから追加・やめることもできます。</p>';
    } else {
      body = '<p class="sub">支払いが確認できるまで、オプションは変更できません。</p>';
    }
    return `<section class="card card-pad" style="margin-top:14px"><div class="card-head"><h2>AI分類オプション</h2><span class="hint">月 ¥${AI_ADDON_JPY}（税込）</span></div>
      <p class="sub" style="margin-bottom:12px">ゲームのデータか不要なキャッシュか、判断がつきにくいファイルをAIが仕分けて、保存しすぎ・取りこぼしを減らします。AIに送るのは拡張子・サイズ・フォルダーの場所だけで、<b>ファイルの中身もファイル名も送りません</b>。使わなくても、迷ったファイルは安全のため保存されます。追加した日から日割りで請求し、月の途中でやめても返金はありません（AIの月間枠も、払った日数分だけ付きます）。</p>
      ${body}</section>`;
  }

  // プランの申し込みボタンより前に出す（押してから気づく、を防ぐ）
  const aiWithChoice = () => { const a = state.account; return !(a && a.plan && a.plan !== 'free' && subscriptionOk()) && ((a && a.plan === 'free') || !hasPaidPlan()); };
  const aiWithOption = () => `<label class="check opt ai-with"><input type="checkbox" autocomplete="off" id="aiWith"><span class="grow"><span class="t">AIオプションも一緒に申し込む（月 +¥${AI_ADDON_JPY}）</span><br><span class="d">迷うファイルをAIが仕分けます。Plus 以上のプランで使えます。詳しくは下の「AI分類オプション」。</span></span></label>`;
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
        ${aiWithChoice() ? aiWithOption() : ''}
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
    state.cancelling = false;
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
    else if (act === 'backup') startBackup();
    else if (act === 'plan') startPlan();
    else if (act === 'setup-next') {
      const s = state.setup;
      if (s && setupStepValid(s) && s.step < SETUP_STEPS.length - 1) { s.step += 1; render(); focusMain(); }
    }
    else if (act === 'setup-back') {
      const s = state.setup;
      if (s && s.step > 0) { s.step -= 1; render(); focusMain(); }
    }
    else if (act === 'setup-skip') { markSetupDone(); state.setup = null; go('home'); }
    else if (act === 'setup-again') {
      try { localStorage.removeItem(setupKey()); } catch { /* 無視 */ }
      state.setup = null; initSetup(true); go('setup');
    }
    else if (act === 'setup-finish') await finishSetup(t.dataset.then);
    else if (act === 'setup-folder-add') {
      const p = await guard(() => api.pickDirectory());
      if (!p.ok || !p.value || !state.setup) return;
      if (!state.setup.folders.some((x) => samePath(x, p.value))) state.setup.folders.push(p.value);
      render();
    }
    else if (act === 'setup-folder-del') {
      if (!state.setup) return;
      state.setup.folders = state.setup.folders.filter((x) => x !== t.dataset.path);
      render();
    }
    else if (act === 'setup-disk-pick') await pickSetupDisk();
    else if (act === 'settings-tab') { state.settingsTab = t.dataset.tab; state.pendingRootAll = false; render(); const b = document.getElementById(`tab-${state.settingsTab}`); if (b) b.focus(); }
    else if (act === 'root-quick') {
      const cur = state.config.roots === 'all' ? [] : state.config.roots;
      if (!cur.some((x) => samePath(x, t.dataset.path))) await saveConfig({ roots: [...cur, t.dataset.path] }, `${folderName(t.dataset.path)} を追加しました`);
    }
    else if (act === 'cancel') {
      if (state.cancelling) return;
      // 入力中のフォーム（復元など）を消さないよう、画面全体は描き直さずボタンだけ変える
      state.cancelling = true;
      t.disabled = true; t.textContent = '中断しています…';
      const r = await guard(() => api.cancel());
      if (!r.ok) { state.cancelling = false; t.disabled = false; t.textContent = '中断する'; toast(errText(r.error)); }
      else if (!(state.status && state.status.running)) state.cancelling = false;
    }
    else if (act === 'toast-act') { const fn = toastAction; hideToast(); if (fn) await fn(); }
    else if (act === 'exclude' || act === 'include-force') {
      const item = state.plan && state.plan.largestReview[Number(t.dataset.i)];
      if (!item) return;
      await decideReview(item, act === 'exclude' ? 'exclude' : 'include');
    }
    else if (act === 'root-all-confirm') { state.pendingRootAll = false; await saveConfig({ roots: 'all' }, '守るものを PC全体 にしました'); }
    else if (act === 'root-all-cancel') { state.pendingRootAll = false; render(); }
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
      if (cur.some((x) => samePath(x, p.value))) return toast('そのフォルダーはもう入っています');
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

  // 迷いファイルを「除外」か「必ず保存」に決める。トーストからその場で取り消せる。
  // ルールの一覧は丸ごと送る形なので、連続で押しても前の結果を踏まえるよう1件ずつ順番に処理する
  let ruleQueue = Promise.resolve();
  // 設定画面など別の場所での変更も踏まえるよう、毎回いまの設定を読み直してから足し引きする
  const queueRule = (fn) => (ruleQueue = ruleQueue.then(async () => {
    const cur = await guard(() => api.getConfig());
    if (cur.ok && cur.value) state.config = cur.value;
    return fn();
  }).catch(() => {}));
  // ルールでは * と ? がワイルドカードになる。名前に含むファイルは、選んでいない別のファイルまで巻き込むので行からは決めない
  const ruleSafePath = (path) => !/[*?]/.test(path);
  function decideReview(item, kind) {
    const key = kind === 'exclude' ? 'exclude' : 'include';
    return queueRule(async () => {
      if (!ruleSafePath(item.path)) return toast('名前に * や ? を含むファイルは、設定の「除外ルール」から指定してください');
      const plan = state.plan;
      const dropRow = () => {
        if (!plan) return -1;
        const at = plan.largestReview.findIndex((x) => x.path === item.path);
        plan.largestReview = plan.largestReview.filter((x) => x.path !== item.path);
        return at;
      };
      // もう同じルールがあるなら足さない（取り消しで、前からあったルールまで消さないように）
      if (state.config[key].includes(item.path)) {
        dropRow(); render();
        return toast(kind === 'exclude' ? 'このファイルは、もう除外に入っています' : 'このファイルは、もう「必ず保存」に入っています');
      }
      const r = await guard(() => api.updateConfig({ [key]: [...state.config[key], item.path] }));
      if (!r.ok) return toast(errText(r.error));
      state.config = r.value;
      const at = dropRow();
      render();
      toast(kind === 'exclude' ? `${baseName(item.path)} は次回から保存しません` : `${baseName(item.path)} は次回から必ず保存します`, {
        label: '元に戻す',
        run: () => queueRule(async () => {
          const u = await guard(() => api.updateConfig({ [key]: state.config[key].filter((p) => p !== item.path) }));
          if (!u.ok) return toast(errText(u.error));
          state.config = u.value;
          // 取り消す前に再スキャンしていたら、古い行は戻さない（新しい結果に任せる）
          if (plan && state.plan === plan && !plan.largestReview.some((x) => x.path === item.path)) {
            const next = [...plan.largestReview];
            next.splice(at < 0 ? next.length : Math.min(at, next.length), 0, item);
            plan.largestReview = next;
          }
          render(); toast('元に戻しました');
        }),
      });
    });
  }
  function diskMissingBanner(then) {
    const disk = destination();
    return `<div class="banner"><div class="grow"><b>保存先のディスクが見つかりません。</b> ${esc(disk.path)} のディスクをつなぐと、${esc(then)}。</div><a class="btn" href="#/settings">保存先を見る</a></div>`;
  }
  function startBackup() {
    runOp('backup', () => api.backup(), (res) => toast(`${fmtNum(res.uploaded)} 件を保存しました${res.failed.length ? `（失敗 ${res.failed.length} 件）` : ''}`));
  }
  function startPlan() {
    runOp('plan', () => api.plan(), (rep) => { state.plan = rep; if (state.route === 'home') go('review'); });
  }
  // 手順を進めたとき、読み上げと見た目の位置を先頭に戻す
  function focusMain() { $main.scrollTop = 0; const h = $main.querySelector('h1'); if (h) { h.setAttribute('tabindex', '-1'); h.focus(); } }
  async function pickSetupDisk() {
    const s = state.setup;
    if (!s) return;
    const p = await guard(() => api.pickDirectory());
    if (p.ok && p.value) { s.diskPath = p.value; s.dest = 'disk'; }
    else if (!s.diskPath) s.dest = 'cloud';
    render();
  }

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
      // 範囲が一気に広がる変更だけは、その場で一度確かめる
      if (t.value === 'all') { if (state.config.roots !== 'all') { state.pendingRootAll = true; render(); } }
      else if (state.pendingRootAll) { state.pendingRootAll = false; render(); }
      else if (state.config.roots === 'all') {
        // 「選んだフォルダーだけ」を選んだ時点で保存する。保存しないまま閉じると、設定は「すべて」のまま定期バックアップが走ってしまう。
        // 空のままだと何も守られないので、OS の既定フォルダー（ドキュメント・写真・デスクトップ）を入れておく
        const rec = recommendedFolders();
        await saveConfig({ roots: rec }, rec.length ? 'おすすめのフォルダーを入れました。必要に応じて追加・削除してください' : 'フォルダーを追加してください');
      }
    } else if (t.name === 'setupScope' && state.setup) {
      state.setup.scope = t.value === 'all' ? 'all' : 'folders'; render();
    } else if (t.name === 'setupDest' && state.setup) {
      if (t.value === 'disk') { if (state.setup.diskPath) { state.setup.dest = 'disk'; render(); } else await pickSetupDisk(); }
      else { state.setup.dest = 'cloud'; render(); }
    } else if (t.name === 'setupSchedule' && state.setup) {
      state.setup.schedule = t.value; render();
    } else if (t.dataset && t.dataset.setupFolder !== undefined && state.setup) {
      const path = t.dataset.setupFolder;
      const rest = state.setup.folders.filter((x) => !samePath(x, path));
      state.setup.folders = t.checked ? [...rest, path] : rest;
      render();
    } else if (t.id === 'setupTime' && state.setup) {
      state.setup.time = t.value || '03:00';
    } else if (t.id === 'setupWeekday' && state.setup) {
      state.setup.weekday = Number(t.value);
    } else if (t.id === 'login') {
      const r = await guard(() => api.setLaunchAtLogin(t.checked));
      if (!r.ok) { t.checked = !t.checked; toast(errText(r.error)); } else state.appInfo.launchAtLogin = t.checked;
    }
  });

  // Ctrl（Mac は ⌘）+ 1〜5 で画面を移る。入力欄の中でも効く（数字キー単体は奪わない）
  const NAV_KEYS = ['home', 'review', 'restore', 'settings', 'account'];
  const isMac = () => !!state.appInfo && state.appInfo.platform === 'darwin';
  function paintNavKeys() {
    const mod = isMac() ? '⌘' : 'Ctrl+';
    NAV_KEYS.forEach((r, i) => {
      const a = document.querySelector(`.nav [data-route="${r}"]`);
      if (!a || a.querySelector('.kbd')) return;
      a.setAttribute('aria-keyshortcuts', `${isMac() ? 'Meta' : 'Control'}+${i + 1}`);
      a.insertAdjacentHTML('beforeend', `<span class="kbd" aria-hidden="true">${mod}${i + 1}</span>`);
    });
  }
  document.addEventListener('keydown', (e) => {
    const mod = isMac() ? e.metaKey : e.ctrlKey;
    if (!mod || e.altKey || e.shiftKey || !/^[1-5]$/.test(e.key)) return;
    if (!state.ready || $shell.classList.contains('bare')) return;
    e.preventDefault();
    go(NAV_KEYS[Number(e.key) - 1]);
  });

  // 設定のタブは左右キーで移れるようにする（WAI-ARIA のタブの操作）
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if (!t || !t.matches || !t.matches('[role="tab"][data-tab]')) return;
    const i = SETTINGS_TABS.findIndex((x) => x.id === t.dataset.tab);
    let n = -1;
    if (e.key === 'ArrowRight') n = (i + 1) % SETTINGS_TABS.length;
    else if (e.key === 'ArrowLeft') n = (i - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length;
    else if (e.key === 'Home') n = 0;
    else if (e.key === 'End') n = SETTINGS_TABS.length - 1;
    if (n < 0) return;
    e.preventDefault();
    state.settingsTab = SETTINGS_TABS[n].id; state.pendingRootAll = false; render();
    const b = document.getElementById(`tab-${state.settingsTab}`); if (b) b.focus();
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
      if (!(ev.status && ev.status.running)) state.cancelling = false;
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
    paintNavKeys();
    render();
  })();
})();
