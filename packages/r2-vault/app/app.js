/* r2-vault 管理画面（プレビュー）。データはすべてサンプル。判定の語彙は contracts の Verdict / ReasonCode に合わせている。 */
'use strict';

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const KiB = 1024;
const QUOTA = 500 * GiB; // Plus プラン

const REASONS = {
  'personal-file': '個人ファイル',
  secret: '機密ファイル',
  'rule-db': 'セーブ場所のルール',
  heuristic: '再取得できる',
  llm: 'AIの判定',
  'low-confidence': '判断材料が少ない',
  'user-rule': 'あなたの設定',
};

const CATS = [
  { id: 'save', name: 'ゲームのセーブ', cls: 'c1' },
  { id: 'media', name: '写真・動画・音声', cls: 'c2' },
  { id: 'docs', name: '書類', cls: 'c3' },
  { id: 'code', name: 'コード・設定', cls: 'c4' },
];

// verdict: keep=保存 / skip=保存しない(再取得できる) / review=迷ったので保存扱い。size は暗号化前のバイト数
const ITEMS = [
  { id: 1, path: 'C:\\Users\\you\\Documents\\仕事', files: 1284, size: 3.2 * GiB, verdict: 'keep', reason: 'personal-file', conf: 0.99, cat: 'docs', detail: 'ドキュメントフォルダ内の Office・PDF です。このPCにしかない一点ものとして保存します。' },
  { id: 2, path: 'C:\\Users\\you\\Pictures\\2025', files: 9410, size: 18.6 * GiB, verdict: 'keep', reason: 'personal-file', conf: 0.99, cat: 'media', detail: '写真です。撮り直せないので必ず保存します。' },
  { id: 3, path: 'C:\\Users\\you\\Videos\\旅行', files: 212, size: 7.9 * GiB, verdict: 'keep', reason: 'personal-file', conf: 0.98, cat: 'media', detail: '自分で撮影した動画です。保存します。' },
  { id: 4, path: 'C:\\Users\\you\\AppData\\Roaming\\EldenRing', files: 3, size: 28 * MiB, verdict: 'keep', reason: 'rule-db', conf: 0.97, cat: 'save', detail: 'ELDEN RING のセーブデータです。ゲーム本体はSteamから落とし直せますが、セーブはこのPCにしかないので保存します。' },
  { id: 5, path: 'C:\\Users\\you\\Saved Games\\CD Projekt Red\\Cyberpunk 2077', files: 61, size: 412 * MiB, verdict: 'keep', reason: 'rule-db', conf: 0.97, cat: 'save', detail: 'サイバーパンク2077のセーブデータです。保存します。' },
  { id: 6, path: 'C:\\Users\\you\\Documents\\My Games\\Skyrim Special Edition\\Saves', files: 148, size: 280 * MiB, verdict: 'keep', reason: 'rule-db', conf: 0.97, cat: 'save', detail: 'Skyrim のセーブデータです。保存します。' },
  { id: 7, path: 'C:\\Program Files (x86)\\Steam\\userdata', files: 5310, size: 96 * MiB, verdict: 'keep', reason: 'rule-db', conf: 0.93, cat: 'save', detail: 'Steam のユーザー設定とスクリーンショットです。保存します。' },
  { id: 8, path: 'C:\\Users\\you\\dev\\my-app\\src', files: 842, size: 14 * MiB, verdict: 'keep', reason: 'personal-file', conf: 0.97, cat: 'code', detail: '自作コードです。ビルド成果物ではないので保存します。' },
  { id: 9, path: 'C:\\Users\\you\\.ssh', files: 6, size: 12 * KiB, verdict: 'keep', reason: 'secret', conf: 1, cat: 'code', sensitive: true, detail: '秘密鍵です。暗号化してから保存します。復元にはリカバリーフレーズが必要です。' },
  { id: 10, path: 'C:\\Users\\you\\AppData\\Roaming\\Code\\User', files: 38, size: 2.4 * MiB, verdict: 'keep', reason: 'rule-db', conf: 0.92, cat: 'code', detail: 'エディタの設定です。新しいPCで環境をすぐ戻せるよう保存します。' },
  { id: 11, path: 'C:\\Users\\you\\Documents\\Obsidian\\Vault', files: 3502, size: 640 * MiB, verdict: 'keep', reason: 'personal-file', conf: 0.99, cat: 'docs', detail: 'ノートです。保存します。' },
  { id: 12, path: 'C:\\Users\\you\\Music\\録音', files: 88, size: 3.4 * GiB, verdict: 'keep', reason: 'personal-file', conf: 0.96, cat: 'media', detail: '自分で録音した音声です。保存します。' },
  { id: 13, path: 'C:\\Users\\you\\Downloads\\請求書_2025', files: 14, size: 8 * MiB, verdict: 'keep', reason: 'personal-file', conf: 0.9, cat: 'docs', detail: '請求書の PDF です。再発行できない可能性があるので保存します。' },

  { id: 14, label: 'Steam のゲーム本体', path: 'D:\\SteamLibrary\\steamapps\\common', files: 218440, size: 412.6 * GiB, verdict: 'skip', reason: 'heuristic', conf: 0.99, detail: 'Steam のインストール先です。ゲーム本体は Steam から再ダウンロードできるので保存しません。' },
  { id: 15, label: 'Epic Games のゲーム本体', path: 'C:\\Program Files\\Epic Games', files: 96120, size: 138 * GiB, verdict: 'skip', reason: 'heuristic', conf: 0.99, detail: 'Epic Games のインストール先です。ランチャーから再ダウンロードできるので保存しません。' },
  { id: 16, path: 'C:\\Users\\you\\dev\\my-app\\node_modules', files: 61308, size: 1.2 * GiB, verdict: 'skip', reason: 'heuristic', conf: 0.99, detail: 'npm install で作り直せるので保存しません。' },
  { id: 17, path: 'C:\\Users\\you\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cache', files: 24100, size: 2.3 * GiB, verdict: 'skip', reason: 'heuristic', conf: 0.98, detail: 'ブラウザのキャッシュです。見るだけで自動的に作り直されるので保存しません。' },
  { id: 18, label: 'ダウンロード済みのインストーラ', path: 'C:\\Users\\you\\Downloads\\*.exe, *.msi', files: 37, size: 9.8 * GiB, verdict: 'skip', reason: 'heuristic', conf: 0.9, detail: 'ダウンロード済みのインストーラです。配布元から取り直せるので保存しません。' },
  { id: 19, path: 'C:\\Users\\you\\AppData\\Local\\Temp', files: 8904, size: 5.1 * GiB, verdict: 'skip', reason: 'heuristic', conf: 0.97, detail: '一時ファイルです。保存しません。' },
  { id: 20, path: 'C:\\Users\\you\\.cargo\\registry', files: 31120, size: 3.4 * GiB, verdict: 'skip', reason: 'heuristic', conf: 0.96, detail: 'Rust のパッケージキャッシュです。cargo が取り直せるので保存しません。' },
  { id: 21, label: 'Adobe のアプリ本体', path: 'C:\\Program Files\\Adobe', files: 14203, size: 5.8 * GiB, verdict: 'skip', reason: 'heuristic', conf: 0.95, detail: 'アプリ本体です。インストーラから入れ直せるので保存しません。' },

  { id: 22, path: 'D:\\Games\\Repack\\Hades', files: 2310, size: 14.2 * GiB, verdict: 'review', reason: 'llm', conf: 0.52, detail: 'ゲーム本体のようですが、配信元が不明で再入手できるか判断できませんでした。迷ったので保存扱いにしています。' },
  { id: 23, path: 'C:\\Users\\you\\Desktop\\新しいフォルダ', files: 412, size: 2.7 * GiB, verdict: 'review', reason: 'low-confidence', conf: 0.41, detail: 'フォルダ名から中身を判断できませんでした。迷ったので保存扱いにしています。' },
  { id: 24, path: 'D:\\VMs\\win11.vhdx', files: 1, size: 64 * GiB, verdict: 'review', reason: 'llm', conf: 0.58, detail: '仮想ディスクです。作り直せる場合もありますが、中に大事なデータがあるかもしれません。迷ったので保存扱いにしています。' },
  { id: 25, path: 'C:\\Users\\you\\AppData\\Local\\Packages\\Microsoft.Hero_8wekyb3d8bbwe\\SaveData', files: 47, size: 220 * MiB, verdict: 'review', reason: 'llm', conf: 0.66, detail: 'ストアアプリのデータです。ゲームのセーブかもしれません。迷ったので保存扱いにしています。' },
  { id: 26, path: 'E:\\export-2024', files: 5008, size: 31.4 * GiB, verdict: 'review', reason: 'llm', conf: 0.6, detail: '撮影データの書き出しか、再生成できるエンコードか判別できませんでした。迷ったので保存扱いにしています。' },
];

const HISTORY = [
  { when: '今日 03:12', title: 'バックアップが完了しました', sub: '1,204 ファイルを更新 · 1.8 GiB', warn: false },
  { when: '昨日 03:09', title: 'バックアップが完了しました', sub: '312 ファイルを更新 · 240 MiB', warn: false },
  { when: '12月8日 03:10', title: 'バックアップが完了しました', sub: '28 ファイルを更新 · 12 MiB', warn: false },
  { when: '12月7日 03:14', title: '一部のファイルを後回しにしました', sub: '使用中のファイル 3 件。次回の実行で再試行します', warn: true },
];

const state = { filter: 'review', query: '', selected: 22, overrides: {}, retention: 0 };
// プレビュー用の見積もり（実際は、保持中の旧版の合計サイズをアプリが同期結果から受け取る）
const RETAINED_SAMPLE_BYTES = 4.2 * 1024 ** 3;

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n) => Math.round(n).toLocaleString('ja-JP');

function fmtSize(b) {
  if (b >= GiB) return (b / GiB).toFixed(b >= 100 * GiB ? 0 : 1) + ' GiB';
  if (b >= MiB) return (b / MiB).toFixed(b >= 100 * MiB ? 0 : 1) + ' MiB';
  return Math.max(1, Math.round(b / KiB)) + ' KiB';
}
const verdictOf = (it) => state.overrides[it.id] ?? it.verdict;
const LABEL = { keep: '保存', skip: '保存しない', review: '要確認' };

function stats() {
  const s = { keep: 0, skip: 0, review: 0, nKeep: 0, nSkip: 0, nReview: 0, cats: { save: 0, media: 0, docs: 0, code: 0 } };
  for (const it of ITEMS) {
    const v = verdictOf(it);
    if (v === 'skip') { s.skip += it.size; s.nSkip++; continue; }
    if (v === 'review') { s.review += it.size; s.nReview++; continue; }
    s.keep += it.size; s.nKeep++;
    s.cats[it.cat || 'docs'] += it.size;
  }
  return s;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2600);
}
const PREVIEW_MSG = 'プレビューのため、この操作は実際には保存されません';

/* ---------- ホーム ---------- */
function viewDashboard() {
  const s = stats();
  const used = s.keep + s.review;
  const pct = (b) => ((b / QUOTA) * 100).toFixed(2);
  const segs = CATS.map((c) => ({ ...c, bytes: s.cats[c.id] }));
  const skipTop = ITEMS.filter((i) => verdictOf(i) === 'skip').sort((a, b) => b.size - a.size).slice(0, 4);

  return `
  <div class="page-head">
    <div><h1>ホーム</h1><p class="sub">保存する必要があるものだけを、暗号化してクラウドに置いています。</p></div>
  </div>

  <section class="card hero-store" aria-labelledby="h-storage">
    <h2 id="h-storage" class="sr" style="position:absolute;left:-9999px">ストレージ</h2>
    <div class="big num">${(used / GiB).toFixed(1)} GiB<small>/ ${QUOTA / GiB} GiB を使用中</small></div>
    <p class="sub">要確認の項目（${(s.review / GiB).toFixed(1)} GiB）は、迷ったので保存する前提で数えています。</p>
    <div class="meter" role="img" aria-label="使用量 ${(used / GiB).toFixed(1)} GiB / ${QUOTA / GiB} GiB">
      ${segs.map((c) => `<span class="${c.cls}" style="width:${pct(c.bytes)}%"></span>`).join('')}
      <span style="width:${pct(s.review)}%;background:repeating-linear-gradient(45deg,var(--review) 0 4px,var(--review-bg) 4px 8px)"></span>
    </div>
    <div class="meter-legend">
      ${segs.map((c) => `<span><i class="${c.cls}"></i>${esc(c.name)} <b>${fmtSize(c.bytes)}</b></span>`).join('')}
      <span><i style="background:repeating-linear-gradient(45deg,var(--review) 0 3px,var(--review-bg) 3px 6px)"></i>要確認 <b>${fmtSize(s.review)}</b></span>
    </div>
    <div class="hero-actions">
      <button class="btn primary" type="button" data-act="backup-now">今すぐバックアップ</button>
      <a class="btn" href="#/review">保存する・しないを確認${s.nReview ? `（${s.nReview}件）` : ''}</a>
    </div>
  </section>

  <section class="card status-bar" aria-label="バックアップの状態">
    <span class="status-dot" aria-hidden="true"></span>
    <span class="status-main">最新の状態です</span>
    <span class="status-meta num">最終バックアップ 今日 03:12 · 次回 明日 03:00</span>
  </section>

  <div class="grid-2">
    <section class="card card-pad" aria-labelledby="h-skip">
      <div class="card-head"><h2 id="h-skip">再取得できるので保存しなかったもの</h2><span class="hint">クラウドの容量を節約しています</span></div>
      <div class="tile" style="padding:0 0 14px"><span class="value num">${fmtSize(s.skip)}</span><span class="foot">${s.nSkip} 項目を除外中</span></div>
      <div class="breakdown">
        ${skipTop.map((i) => `
        <div class="bd-row">
          <span class="bd-name" title="${esc(i.path)}">${esc(i.label || i.path.split('\\').filter(Boolean).slice(-1)[0])}</span>
          <span class="bd-bar"><span class="c5" style="width:${Math.max(3, (i.size / skipTop[0].size) * 100).toFixed(0)}%"></span></span>
          <span class="bd-val">${fmtSize(i.size)}</span>
        </div>`).join('')}
      </div>
    </section>
    <section class="card card-pad" aria-labelledby="h-hist">
      <div class="card-head"><h2 id="h-hist">最近のバックアップ</h2></div>
      <ul class="timeline">
        ${HISTORY.map((h) => `
        <li><span class="tl-dot${h.warn ? ' warn' : ''}" aria-hidden="true"></span>
          <div><div class="tl-title">${esc(h.title)}</div><div class="tl-sub">${esc(h.when)} · ${esc(h.sub)}</div></div></li>`).join('')}
      </ul>
    </section>
  </div>`;
}

/* ---------- 保存する・しないの確認 ---------- */
function filteredItems() {
  const q = state.query.trim().toLowerCase();
  return ITEMS.filter((it) => {
    const v = verdictOf(it);
    if (state.filter !== 'all' && v !== state.filter) return false;
    return !q || it.path.toLowerCase().includes(q);
  });
}

function rowHtml(it) {
  const v = verdictOf(it);
  const parts = it.path.split('\\');
  const file = parts.pop();
  const dir = parts.length ? parts.join('\\') + '\\' : '';
  const changed = state.overrides[it.id] ? '<span class="changed">変更済み</span>' : '';
  return `
  <tr data-id="${it.id}" aria-selected="${it.id === state.selected}" tabindex="0">
    <td><span class="pill ${v}">${LABEL[v]}</span></td>
    <td><div class="path"><span class="dir">${esc(dir)}</span><span class="file">${esc(file)}</span>${changed}</div>
      <div class="reason num">${num(it.files)} ファイル${it.sensitive ? ' · 機密' : ''}</div></td>
    <td class="reason">${esc(REASONS[it.reason])}</td>
    <td><span class="conf">${Math.round(it.conf * 100)}%<i><b style="width:${Math.round(it.conf * 100)}%"></b></i></span></td>
    <td class="col-size">${fmtSize(it.size)}</td>
  </tr>`;
}

function detailHtml() {
  const it = ITEMS.find((i) => i.id === state.selected);
  if (!it) return '<div class="card detail"><p class="note">左の一覧から項目を選ぶと、判断の理由が表示されます。</p></div>';
  const v = verdictOf(it);
  const changed = state.overrides[it.id];
  const actions = [];
  if (v !== 'keep') actions.push(`<button class="btn primary" type="button" data-set="keep">保存する</button>`);
  if (v !== 'skip') actions.push(`<button class="btn" type="button" data-set="skip">保存しない</button>`);
  if (changed) actions.push(`<button class="btn quiet" type="button" data-set="reset">自動の判断に戻す</button>`);
  return `
  <div class="card detail" aria-live="polite">
    <div><span class="pill ${v}">${LABEL[v]}</span></div>
    <div class="d-path">${esc(it.path)}</div>
    <div class="why ${v}">${esc(it.detail)}</div>
    <dl>
      <dt>理由</dt><dd>${esc(REASONS[it.reason])}</dd>
      <dt>確信度</dt><dd>${Math.round(it.conf * 100)}%</dd>
      <dt>ファイル数</dt><dd>${num(it.files)}</dd>
      <dt>サイズ</dt><dd>${fmtSize(it.size)}</dd>
    </dl>
    <div class="actions">${actions.join('')}</div>
    <p class="note">${v === 'review' ? '迷った項目は保存側に倒しています。不要なら「保存しない」を選んでください。' : 'ここでの変更は次回のバックアップから反映されます。'}</p>
  </div>`;
}

function viewReview() {
  const s = stats();
  const tabs = [
    ['all', 'すべて', ITEMS.length],
    ['review', '要確認', s.nReview],
    ['keep', '保存', s.nKeep],
    ['skip', '保存しない', s.nSkip],
  ];
  const rows = filteredItems();
  return `
  <div class="page-head">
    <div><h1>保存対象の確認</h1><p class="sub">自動で振り分けた結果です。判断に迷ったものは保存側に入っています。</p></div>
  </div>
  <div class="filters">
    <div class="seg" role="group" aria-label="絞り込み">
      ${tabs.map(([k, n, c]) => `<button type="button" data-filter="${k}" aria-pressed="${state.filter === k}">${n}<span class="count">${c}</span></button>`).join('')}
    </div>
    <input class="search" id="q" type="search" placeholder="パスで検索" aria-label="パスで検索" value="${esc(state.query)}">
  </div>
  <div class="review-layout">
    <div class="card table-wrap">
      <table>
        <thead><tr><th>状態</th><th>場所</th><th>理由</th><th>確信度</th><th class="col-size">サイズ</th></tr></thead>
        <tbody id="rows">${rows.map(rowHtml).join('') || ''}</tbody>
      </table>
      <div id="empty">${emptyHtml(rows)}</div>
    </div>
    <div id="detail">${detailHtml()}</div>
  </div>`;
}

function emptyHtml(rows) {
  return rows.length ? '' : `<div class="empty">条件に合う項目がありません${state.query ? `（「${esc(state.query)}」）` : ''}。</div>`;
}

function refreshReview() {
  const rows = filteredItems();
  $('#rows').innerHTML = rows.map(rowHtml).join('');
  $('#empty').innerHTML = emptyHtml(rows);
  $('#detail').innerHTML = detailHtml();
  updateBadge();
  const s = stats();
  const counts = { all: ITEMS.length, review: s.nReview, keep: s.nKeep, skip: s.nSkip };
  document.querySelectorAll('.seg button').forEach((b) => {
    b.setAttribute('aria-pressed', String(state.filter === b.dataset.filter));
    b.querySelector('.count').textContent = counts[b.dataset.filter];
  });
}

/* ---------- スケジュール ---------- */
function retentionHelp() {
  if (state.retention === 7) {
    return `上書きや削除の前の状態を7日間残します。誤って消したファイルも、7日以内なら戻せます。残した旧版は容量を使います（いまの見込み: ${fmtSize(RETAINED_SAMPLE_BYTES)}）。`;
  }
  return '残しません。ファイルを上書き・削除すると、バックアップも最新の状態に置き換わります（容量は節約できます）。';
}

function viewSchedule() {
  return `
  <div class="page-head"><div><h1>スケジュール</h1><p class="sub">PCを使っていない時間に、自動でバックアップします。</p></div></div>
  <section class="card next-run" aria-label="次回の実行"><span class="sub">次回のバックアップ</span><span class="big">明日 03:00</span><span class="sub">約 12 分の見込み</span></section>
  <form class="form" id="schedule" style="margin-top:16px" onsubmit="return false">
    <div class="field">
      <span class="lbl">頻度と時刻</span>
      <div class="row">
        <label for="freq" class="sr" style="position:absolute;left:-9999px">頻度</label>
        <select id="freq"><option>毎日</option><option>毎週</option><option>1時間ごと</option></select>
        <label for="at" class="sr" style="position:absolute;left:-9999px">時刻</label>
        <input id="at" type="time" value="03:00">
      </div>
      <span class="help">時刻にPCがスリープしていた場合は、次に起きたときに実行します。</span>
    </div>
    <label class="check" for="ac"><input id="ac" type="checkbox" checked><span><span class="t">電源に接続しているときだけ実行する</span><br><span class="d">ノートPCのバッテリーを使いません。</span></span></label>
    <label class="check" for="metered"><input id="metered" type="checkbox" checked><span><span class="t">従量制の接続では実行しない</span><br><span class="d">テザリングなど、通信量に上限がある回線を避けます。</span></span></label>
    <label class="check" for="idle"><input id="idle" type="checkbox"><span><span class="t">PCを操作していないときだけ実行する</span><br><span class="d">ゲーム中や作業中の動作が重くなるのを避けます。</span></span></label>
    <div class="field">
      <label for="bw">通信速度の上限</label>
      <select id="bw"><option>制限しない</option><option>回線の半分まで</option><option>10 Mbps まで</option></select>
    </div>
    <div class="field">
      <label for="retention">変更・削除したファイルの旧版</label>
      <select id="retention" aria-describedby="retention-help">
        <option value="0"${state.retention === 0 ? ' selected' : ''}>残さない（最新版のみ）</option>
        <option value="7"${state.retention === 7 ? ' selected' : ''}>7日間残す</option>
      </select>
      <span class="help" id="retention-help">${retentionHelp()}</span>
    </div>
    <div class="row"><button class="btn primary" type="button" data-act="save">保存</button></div>
  </form>`;
}

/* ---------- 鍵と復元 ---------- */
function viewKeys() {
  return `
  <div class="page-head"><div><h1>鍵と復元</h1><p class="sub">データはあなたのPCで暗号化されます。サービス側には、中身も鍵も届きません。</p></div></div>
  <div class="warn-box" role="note" style="margin-bottom:16px"><span><b>リカバリーフレーズをなくすと、データは誰にも復元できません。</b><br>私たちも復元できません。紙に書いて、PCとは別の場所に保管してください。</span></div>
  <div class="grid-2">
    <section class="card card-pad" aria-labelledby="h-steps">
      <div class="card-head"><h2 id="h-steps">鍵の準備</h2></div>
      <ul class="steps">
        <li><span class="ic" aria-hidden="true">✓</span><span>リカバリーフレーズを作成</span><span class="sub num">12月10日</span></li>
        <li><span class="ic" aria-hidden="true">✓</span><span>書き留めたことを確認</span><span class="sub num">12月10日</span></li>
        <li><span class="ic todo" aria-hidden="true">!</span><span>別の場所にもう1部保管</span><button class="btn" type="button" data-act="phrase">確認する</button></li>
      </ul>
    </section>
    <section class="card card-pad" aria-labelledby="h-info">
      <div class="card-head"><h2 id="h-info">暗号化の情報</h2></div>
      <dl class="kv">
        <dt>鍵ID</dt><dd class="mono">r2v-7F3A-91C2</dd>
        <dt>方式</dt><dd>AES-256-GCM</dd>
        <dt>ファイル名</dt><dd>暗号化して保存</dd>
        <dt>鍵の保管場所</dt><dd>このPCの鍵ファイル</dd>
      </dl>
    </section>
  </div>
  <section class="card card-pad" style="margin-top:14px" aria-labelledby="h-restore">
    <div class="card-head"><h2 id="h-restore">復元</h2><span class="hint">別のPCでも、リカバリーフレーズがあれば復元できます</span></div>
    ${state.retention === 7 ? `<div class="field" style="margin-bottom:14px;max-width:360px">
      <label for="asof">どの時点に戻しますか</label>
      <select id="asof">
        <option>最新の状態</option><option>昨日の状態</option><option>2日前の状態</option><option>3日前の状態</option>
        <option>4日前の状態</option><option>5日前の状態</option><option>6日前の状態</option><option>7日前の状態</option>
      </select>
      <span class="help">旧版を残す設定が「7日間」のときだけ選べます。</span>
    </div>` : ''}
    <div class="row"><button class="btn primary" type="button" data-act="restore">復元するフォルダを選ぶ</button><button class="btn" type="button" data-act="restore">別のPCに復元する</button></div>
  </section>`;
}

/* ---------- ルーター ---------- */
const VIEWS = { dashboard: viewDashboard, review: viewReview, schedule: viewSchedule, keys: viewKeys };

function updateBadge() {
  const n = stats().nReview;
  $('#navReview').textContent = n ? String(n) : '';
}

function render() {
  const route = (location.hash.replace(/^#\//, '') || 'dashboard').split('?')[0];
  const name = VIEWS[route] ? route : 'dashboard';
  $('#main').innerHTML = VIEWS[name]();
  document.querySelectorAll('.nav nav a').forEach((a) => {
    if (a.dataset.route === name) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  updateBadge();
}

document.addEventListener('click', (e) => {
  const t = e.target;
  if (!(t instanceof Element)) return;
  const act = t.closest('[data-act]');
  if (act) { toast(PREVIEW_MSG); return; }
  const f = t.closest('[data-filter]');
  if (f) { state.filter = f.dataset.filter; refreshReview(); return; }
  const row = t.closest('tr[data-id]');
  if (row) { state.selected = Number(row.dataset.id); refreshReview(); return; }
  const set = t.closest('[data-set]');
  if (set) {
    const id = state.selected;
    if (set.dataset.set === 'reset') delete state.overrides[id];
    else state.overrides[id] = set.dataset.set;
    refreshReview();
    toast(PREVIEW_MSG);
  }
});
document.addEventListener('keydown', (e) => {
  const row = e.target instanceof Element ? e.target.closest('tr[data-id]') : null;
  if (row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); state.selected = Number(row.dataset.id); refreshReview(); }
});
document.addEventListener('input', (e) => {
  if (e.target && e.target.id === 'q') {
    state.query = e.target.value;
    const pos = e.target.selectionStart;
    refreshReview();
    // 一覧だけ差し替えるので入力欄のフォーカスは保たれる
    const q = $('#q'); if (q && document.activeElement !== q) { q.focus(); q.setSelectionRange(pos, pos); }
  }
});
document.addEventListener('change', (e) => {
  if (e.target && e.target.id === 'retention') {
    state.retention = Number(e.target.value) === 7 ? 7 : 0;
    const help = $('#retention-help');
    if (help) help.textContent = retentionHelp();
  }
});
window.addEventListener('hashchange', render);
render();
