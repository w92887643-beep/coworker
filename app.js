if (window !== window.top) throw new Error('framed');
// 사내 시스템 1단계: 로그인, 권한, 과업, 할 일, 달력. 권한은 DB(RLS)가 막고, 화면은 버튼만 맞춰 보여 준다.
const { url: BASE, key: KEY } = window.APP_CONFIG;
const $ = s => document.querySelector(s);
const authBox = $('#auth'), appBox = $('#app'), main = $('#main');
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const md = d => `${+d.slice(5, 7)}월 ${+d.slice(8)}일`;
const today = () => ymd(new Date());

// ---------- 서버 통신 ----------
const SESSION = 'company.session';
let session = JSON.parse(localStorage.getItem(SESSION) || 'null');
const saveSession = s => {
  session = s;
  s ? localStorage.setItem(SESSION, JSON.stringify(s)) : localStorage.removeItem(SESSION);
  if (!s) { localStorage.removeItem(CACHE); fresh = false; loading = null; }
};
const CACHE = 'company.cache';  // 다음에 열 때 먼저 보여 줄 자료. 로그아웃하면 지운다
let loadSeq = 0;        // 저장보다 먼저 시작한 불러오기 결과는 버린다
let needServer = false; // 저장 결과를 화면 자료에 바로 반영하지 못한 때
let fresh = false, loading = null; // 서버에서 자료를 다 받았는지, 지금 받는 중인 요청

async function call(path, { method = 'GET', body, token, prefer, keepalive } = {}) {
  const headers = { apikey: KEY, 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (prefer) headers.Prefer = prefer;
  // 앱이 뒤에 가 있는 동안 끊긴 요청을 끝없이 기다리지 않는다
  const res = await fetch(BASE + path, { method, headers, body: body && JSON.stringify(body), keepalive, signal: AbortSignal.timeout?.(20000) });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw Object.assign(new Error(data?.error || data?.msg || data?.message || data?.error_description || `HTTP ${res.status}`), { status: res.status, code: data?.error_code || data?.code });
  return data;
}

let refreshing = null;
function refresh() {
  refreshing ??= call('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: session.refresh_token } })
    .then(saveSession)
    .finally(() => refreshing = null);
  return refreshing;
}

async function api(path, opt = {}) {
  try {
    return await call(path, { ...opt, token: session.access_token });
  } catch (e) {
    if (e.status !== 401) throw e;
    try { await refresh(); } catch (r) { if (r.status >= 400 && r.status < 500) { saveSession(null); showLogin('다시 로그인해 주세요.'); } throw r; }
    return call(path, { ...opt, token: session.access_token });
  }
}

async function selectAll(table, order, columns = '*') {
  const rows = [];
  for (;;) {
    const page = await api(`/rest/v1/${table}?select=${columns}&order=${order}&limit=1000&offset=${rows.length}`);
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}

// 바뀐 행이 없으면 권한이 없거나 이미 지워진 것이다
async function write(method, table, body, id) {
  const rows = await api(`/rest/v1/${table}${id != null ? `?id=eq.${id}` : ''}`, { method, body, prefer: 'return=representation' });
  if (!rows?.length) throw new Error('권한이 없거나 이미 삭제된 항목이에요.');
  loadSeq++;
  patch(method, table, rows[0], id);
  return rows[0];
}

const explain = e => {
  if (e.status === 402) return '서버 사용이 제한되어 있어요. Supabase 요금제와 용량을 확인해 주세요.';
  if (e.status === 401 || e.status === 403 || e.code === '42501') return '권한이 없어요. 다시 로그인해 보세요.';
  if (e instanceof TypeError || e.name === 'TimeoutError') return '서버에 연결하지 못했어요. 인터넷 연결을 확인해 주세요.';
  return e.message;
};

// 직원 추가·삭제는 비밀 키가 필요해 서버 함수(supabase/functions/staff-admin)가 한다
async function staffAdmin(body) {
  needServer = true;
  try {
    return await api('/functions/v1/staff-admin', { method: 'POST', body });
  } catch (e) {
    if (e instanceof TypeError || e.code === 'NOT_FOUND') throw new Error('직원 관리 서버 함수에 연결하지 못했어요. 배포했는지와 인터넷 연결을 확인해 주세요.');
    if (/jwt/i.test(e.message)) throw new Error('서버 함수의 Verify JWT 설정을 꺼 주세요.');
    if (e.message === '알 수 없는 요청이에요.') throw new Error('staff-admin 함수를 새 코드로 다시 배포해 주세요.');
    throw new Error(e.message); // 함수가 알려 준 이유를 그대로 보여 준다
  }
}

// ---------- 로그인 ----------
function authScreen(title, body) {
  appBox.hidden = true;
  authBox.hidden = false;
  authBox.innerHTML = `<img class="logo" src="icon.svg" alt="" width="72" height="72"><h1>${title}</h1>${body}`;
}

function showLogin(message = '') {
  if ($('#dialog').open) $('#dialog').close();
  // 아이디 저장: 이 기기에 이메일만 남긴다. 비밀번호는 저장하지 않는다
  const saved = localStorage.getItem('loginEmail') ?? '';
  authScreen('NOVARIS', `<p class="sub">노바리스</p><form id="login">
    <label class="field">이메일<input type="email" name="email" autocomplete="username" value="${esc(saved)}" required></label>
    <label class="field">비밀번호<input type="password" name="password" autocomplete="current-password" required></label>
    <label class="keep"><input type="checkbox" id="keep" ${saved ? 'checked' : ''}>아이디 저장</label>
    <p class="field-error" role="alert">${esc(message)}</p>
    <button class="btn btn-primary">로그인</button></form>
    <p class="sub">계정은 관리자가 초대해 드려요.</p>`);
  $('#login').onsubmit = async e => {
    e.preventDefault();
    const button = e.target.querySelector('button'), error = e.target.querySelector('.field-error');
    button.disabled = true; error.textContent = '';
    try {
      const body = Object.fromEntries(new FormData(e.target));
      saveSession(await call('/auth/v1/token?grant_type=password', { method: 'POST', body }));
      if ($('#keep').checked) localStorage.setItem('loginEmail', body.email); else localStorage.removeItem('loginEmail');
      await start();
    } catch (err) {
      button.disabled = false;
      error.textContent = err.code === 'email_not_confirmed' ? '이메일 확인이 안 된 계정이에요. 관리자에게 계정 확인을 요청해 주세요.'
        : err.code === 'user_banned' ? '사용이 중지된 계정이에요. 관리자에게 문의해 주세요.'
        : err.code === 'invalid_credentials' ? '이메일 또는 비밀번호가 맞지 않아요.'
        : explain(err);
    }
  };
}

// 초대·비밀번호 재설정 메일의 링크로 들어온 경우
function showSetPassword() {
  authScreen('비밀번호 만들기', `<form id="pw">
    <label class="field">새 비밀번호 (8자 이상)<input type="password" name="password" minlength="8" autocomplete="new-password" required></label>
    <p class="field-error" role="alert"></p>
    <button class="btn btn-primary">저장</button></form>`);
  $('#pw').onsubmit = async e => {
    e.preventDefault();
    try {
      await api('/auth/v1/user', { method: 'PUT', body: Object.fromEntries(new FormData(e.target)) });
      await start();
    } catch (err) { e.target.querySelector('.field-error').textContent = explain(err); }
  };
}

$('#logout').onclick = async () => {
  try { await pushOff(); } catch { /* 알림 해제에 실패해도 로그아웃은 한다 */ }
  try { await call('/auth/v1/logout?scope=local', { method: 'POST', token: session.access_token }); } catch { /* 이 기기의 로그인 정보는 아래에서 지운다 */ }
  saveSession(null);
  localStorage.removeItem(DRAFT);
  Object.assign(draft, { memo: '', plan: '', from: null, comment: {}, daily: {} });
  reportTab = 'mine'; reportDay = 0; teamDate = new Date(); pastWho = ''; searchWord = ''; resetLayout();
  location.hash = '';
  showLogin();
};

// 내 비밀번호 바꾸기. 지금 비밀번호로 다시 로그인해 본인인지 확인한 뒤 바꾼다
const PW_ERRORS = {
  invalid_credentials: '지금 비밀번호가 맞지 않아요.',
  same_password: '지금 비밀번호와 다른 것으로 정해 주세요.',
  weak_password: '새 비밀번호가 너무 단순해요. 더 길게 만들어 주세요.',
  over_request_rate_limit: '너무 자주 시도했어요. 잠시 뒤에 다시 해 주세요.',
};
const passwordField = (label, name, autocomplete, hint, limits = '') => `<label class="field">${label}<input type="password" name="${name}" autocomplete="${autocomplete}" placeholder="${hint}" ${limits} required></label>`;
$('#change-pw').onclick = () => openDialog('비밀번호 변경', '바꾸기', `<div class="group">
  ${passwordField('지금 비밀번호', 'current', 'current-password', '입력')}
  ${passwordField('새 비밀번호', 'next', 'new-password', '8자 이상', 'minlength="8" maxlength="72"')}
  ${passwordField('한 번 더', 'again', 'new-password', '똑같이 입력', 'minlength="8" maxlength="72"')}</div>`,
  async d => {
    if (d.next.length < 8) throw new Error('새 비밀번호는 8자 이상으로 해 주세요.');
    if (d.next !== d.again) throw new Error('새 비밀번호 두 칸이 서로 달라요.');
    try {
      const { email } = await api('/auth/v1/user');
      saveSession(await call('/auth/v1/token?grant_type=password', { method: 'POST', body: { email, password: d.current } }));
      await api('/auth/v1/user', { method: 'PUT', body: { password: d.next, current_password: d.current } });
    } catch (e) { throw PW_ERRORS[e.code] ? new Error(PW_ERRORS[e.code]) : e; }
  });
// 창을 닫으면 적었던 비밀번호를 남기지 않는다
$('#dialog').addEventListener('close', () => $('#dialog').querySelectorAll('input[type=password]').forEach(i => i.value = ''));

// ---------- 휴대폰 알림 ----------
const pushSupported = () => location.protocol !== 'file:' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
// keepalive: 저장하자마자 다른 앱으로 넘어가도 알림 요청은 끝까지 보낸다
const pushCall = body => api('/functions/v1/notify', { method: 'POST', body, keepalive: true });
// 알림이 실패해도 저장은 그대로 둔다
const notify = (type, id) => { if (ready6()) pushCall({ type, id }).catch(() => {}); };
const subscription = async () => pushSupported() ? (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription() : null;
const keyBytes = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
async function pushOff() {
  const sub = await subscription();
  if (!sub) return;
  await api(`/rest/v1/push_subscriptions?endpoint=eq.${encodeURIComponent(sub.endpoint)}`, { method: 'DELETE' }).catch(() => {});
  await sub.unsubscribe();
}
async function pushOn() {
  if (await Notification.requestPermission() !== 'granted') throw new Error('알림이 차단돼 있어요. 브라우저 설정에서 이 사이트의 알림을 허용해 주세요.');
  let publicKey;
  try { ({ publicKey } = await pushCall({ type: 'key' })); }
  catch { throw new Error('알림 서버 함수(notify)에 연결하지 못했어요. 배포했는지 확인해 주세요.'); }
  await navigator.serviceWorker.register('sw.js');
  const registration = await navigator.serviceWorker.ready;
  const sub = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  const { endpoint, keys } = sub.toJSON();
  await rpc('save_push', { p_endpoint: endpoint, p_p256dh: keys.p256dh, p_auth: keys.auth });
  await pushCall({ type: 'test' }).catch(() => {});
  return '알림을 켰어요.';
}
$('#push').onclick = async () => {
  if (!ready6()) return toast('supabase/06_추가기능.sql 을 먼저 실행해 주세요.');
  if (!pushSupported()) return openDialog('알림', '확인', '<p>이 화면에서는 알림을 켤 수 없어요. 웹 주소로 열어 주세요. 아이폰은 Safari의 공유 → 홈 화면에 추가 한 뒤, 그 아이콘으로 열어야 해요.</p>', async () => '확인했어요.');
  const on = await subscription();
  openDialog('알림', on ? '알림 끄기' : '알림 켜기', `<p>${on ? '이 기기에서 알림을 받고 있어요.' : '새 결재 요청, 승인·반려, 공지, 새 할 일을 이 기기로 알려 드려요.'}</p>`,
    on ? async () => { await pushOff(); return '알림을 껐어요.'; } : pushOn);
};

// ---------- 데이터 ----------
const STATUS = { wait: ['예정', 'b-wait'], doing: ['진행', 'b-doing'], done: ['완료', 'b-done'] };
const ROLES = { admin: '관리자', lead: '팀장', staff: '직원' };
let me, people = [], projects = [], tasks = [];
let secrets = [], search = '';
let approvals = [], notices = [], tab = 'wait';
let links = [], linkSearch = '';
let events = [];  // 07_일정.sql 적용 전에는 null
let resources = [];  // 장비·차량. 14_책임자_예약.sql 적용 전에는 null(책임자 권한도 그때부터)
const draft = { memo: '', plan: '', from: null, comment: {}, order: {}, daily: {} };
// 일일·주간 보고에 쓰던 글은 앱을 닫아도 남게 이 기기에 둔다. 제출하거나 로그아웃하면 지운다
const DRAFT = 'company.draft';
function keepDraft() {
  const { memo, plan, from, daily } = draft;
  try { localStorage.setItem(DRAFT, JSON.stringify({ id: me.id, week: monday(), memo, plan, from, daily })); } catch { /* 저장 공간이 없으면 화면에만 둔다 */ }
}
function restoreDraft() {
  try {
    const kept = JSON.parse(localStorage.getItem(DRAFT));
    if (kept?.id !== me.id) return;
    const oldest = ymd(new Date(Date.now() - 7 * 864e5));
    draft.daily = Object.fromEntries(Object.entries(kept.daily ?? {}).filter(([day]) => day >= oldest));
    if (kept.week === monday()) Object.assign(draft, { memo: kept.memo ?? '', plan: kept.plan ?? '', from: kept.from ?? null });
  } catch { /* 읽지 못하면 새로 쓴다 */ }
}
let reads = [];  // 공지 읽음. 10_편의.sql 적용 전에는 null
let daily = [];  // 일일 보고. 09_보고.sql 적용 전에는 null
let comments = [];  // 08_과업상세.sql 적용 전에는 null
let month = new Date(), picked = today(), scope = 'all', loadError = '';

const manager = () => me.role === 'admin' || me.role === 'lead';
// 책임자는 자기 과업의 단계를 옮기고 할 일을 나눈다
const owns = p => !!resources && !!p && p.owner === me.id && !p.archived;
const ownsOf = t => owns(projects.find(p => p.id === t.project_id));
// 직원은 참여하는 과업(책임자, 참여자, 할 일을 맡은 사람)에만 할 일과 자료를 올린다(실제 제한은 DB)
const participates = p => manager() || (!!p && (p.owner === me.id || me.id in (p.members ?? {}) || tasks.some(t => t.project_id === p.id && t.assignee === me.id)));
const canEdit = t => manager() || t.assignee === me.id || ownsOf(t);
const canDelete = t => manager() || (t.created_by === me.id && (t.assignee === me.id || ownsOf(t)));
const nameOf = id => people.find(p => p.id === id)?.name ?? '알 수 없음';
const projectOf = id => projects.find(p => p.id === id)?.name ?? '';

// 방금 저장한 행을 서버를 다시 읽기 전에 화면 자료에 반영한다. 순서는 뒤이은 불러오기가 맞춘다
function patch(method, table, row, id) {
  const list = { tasks, projects, approvals, notices, links, events, comments, daily_reports: daily, notice_reads: reads, profiles: people, resources }[table];
  if (!list) return;
  const at = list.findIndex(x => x.id === id);
  if (method === 'DELETE') { if (at >= 0) list.splice(at, 1); }
  else if (method === 'PATCH') { if (at >= 0) Object.assign(list[at], row); }
  else ['tasks', 'projects', 'events', 'resources'].includes(table) ? list.push(row) : list.unshift(row);
}

// 사진은 덩치가 커서 처음과 10분마다만 받고, 그 사이에는 가진 것을 쓴다
let photosAt = 0, loadedAt = 0;
function loadProfiles() {
  const full = !people.length || Date.now() - photosAt > 6e5;
  const columns = full ? '*' : Object.keys(people[0]).filter(k => k !== 'photo').join(',');
  return selectAll('profiles', 'name.asc,id.asc', columns).then(rows => {
    if (full) { photosAt = Date.now(); return rows; }
    const kept = new Map(people.map(p => [p.id, p.photo]));
    if (rows.some(p => !kept.has(p.id))) photosAt = 0; // 새 직원의 사진은 다음에 받는다
    return rows.map(p => ({ ...p, photo: kept.get(p.id) ?? null }));
  });
}

async function load() {
  const seq = ++loadSeq;
  const myId = session.user.id;
  const profiles = loadProfiles();
  // 처음에는 승인된 직원인지부터 본다. 그 뒤에는 모든 표를 한꺼번에 받는다
  if (me?.id !== myId || !me.active) {
    people = await profiles;
    me = people.find(p => p.id === myId);
    if (!me?.active) return;
  }
  // 04_2단계.sql 을 적용하기 전에는 표가 없다(null)
  const optional = (table, order) => selectAll(table, order).catch(e => { if (e.status === 404) return null; throw e; });
  const got = await Promise.all([profiles,
    optional('approvals', 'created_at.desc,id.desc'), optional('notices', 'created_at.desc,id.desc'), optional('links', 'created_at.desc,id.desc'), optional('events', 'start_date.asc,id.asc'), optional('comments', 'created_at.desc,id.desc&auto=is.false'), optional('daily_reports', 'day.desc,id.desc'), optional('notice_reads', 'notice_id.desc,user_id.asc'),
    selectAll('projects', 'name.asc,id.asc'), selectAll('tasks', 'due.asc,id.asc'),
    // 02_직원정보.sql 을 적용하기 전에는 표가 없다
    me.role === 'admin' ? selectAll('profile_private', 'id.asc').catch(e => { if (e.status === 404) return []; throw e; }) : [],
    optional('resources', 'name.asc,id.asc')]);
  if (seq !== loadSeq || session?.user.id !== myId) return;
  [people, approvals, notices, links, events, comments, daily, reads, projects, tasks, secrets, resources] = got;
  me = people.find(p => p.id === myId);
  fresh = true;
  loadedAt = Date.now();
  remember();
}

// 개인정보 칸(profile_private)은 두지 않는다
function remember() {
  try { localStorage.setItem(CACHE, JSON.stringify({ v: 2, id: me.id, data: [people, approvals, notices, links, events, comments, daily, reads, projects, tasks, resources] })); }
  catch { localStorage.removeItem(CACHE); }
}
function recall() {
  try {
    const kept = JSON.parse(localStorage.getItem(CACHE));
    if (kept?.v !== 2 || kept.id !== session.user.id) return false;
    [people, approvals, notices, links, events, comments, daily, reads, projects, tasks, resources] = kept.data;
    me = people.find(p => p.id === kept.id);
    return !!me?.active;
  } catch { return false; }
}

async function start() {
  // 지난번에 받은 자료가 있으면 먼저 보여 주고, 새 자료는 뒤에서 받는다
  if (recall()) {
    restoreDraft();
    authBox.hidden = true;
    appBox.hidden = false;
    render();
    return reload(true);
  }
  authScreen('불러오는 중', '<div class="skeleton"></div>'.repeat(3));
  try {
    await load();
    loadError = '';
  } catch (e) {
    if (!session) return;
    authScreen('불러오지 못했어요', `<p>${esc(explain(e))}</p><button class="btn btn-primary" id="retry">다시 시도하기</button><button class="btn" id="out">로그아웃</button>`);
    $('#retry').onclick = start;
    $('#out').onclick = $('#logout').onclick;
    return;
  }
  if (!me?.active) {
    authScreen('승인을 기다리고 있어요', `<p>관리자가 계정을 켜면 사용할 수 있어요.</p><button class="btn btn-primary" id="retry">다시 확인하기</button><button class="btn" id="out">로그아웃</button>`);
    $('#retry').onclick = start;
    $('#out').onclick = $('#logout').onclick;
    return;
  }
  restoreDraft();
  authBox.hidden = true;
  appBox.hidden = false;
  render();
}

// quiet: 화면은 이미 그려 두었으니 자료가 달라졌을 때만 다시 그린다
const snapshot = () => JSON.stringify([people, projects, tasks, secrets, approvals, notices, links, events, comments, daily, reads, resources, loadError]);
async function reload(quiet) {
  const before = quiet === true && snapshot();
  try { await (loading = load()); loadError = ''; } catch (e) { loadError = explain(e); }
  if (!session) return;
  if (!me?.active) return start();
  if (before !== snapshot()) render();
  else openedNotice();
}

// 저장한 뒤: 가진 자료로 바로 그리고 뒤에서 맞춘다. 서버에서만 알 수 있는 결과면 기다린다
async function refreshView() {
  if (needServer) { needServer = false; return reload(); }
  render();
  reload(true);
}

// ---------- 새 소식: 메뉴의 숫자와 목록의 NEW ----------
// 남이 올린 것 중 아직 안 본 것이 새 소식이다(2주까지). 결재는 대기 중인 것만 본다.
// 공지는 열어 보면, 나머지는 그 화면을 보고 나가면 본 것이 된다. 본 기록은 이 기기에 둔다
const SEEN = 'company.seen';
let seenKept = null;
function seenBox() {
  if (seenKept?.id === me.id) return seenKept;
  let box;
  try { box = JSON.parse(localStorage.getItem(SEEN))?.[me.id]; } catch { /* 읽지 못하면 새로 만든다 */ }
  // 처음 쓰는 기기에서 지난 것이 한꺼번에 NEW 가 되지 않게, 하루 전부터 센다
  seenKept = { id: me.id, since: box?.since ?? Date.now() - 864e5, keys: box?.keys ?? {} };
  if (!box) saveSeen();
  return seenKept;
}
function saveSeen() {
  const { id, since, keys } = seenKept;
  try {
    const all = JSON.parse(localStorage.getItem(SEEN)) ?? {};
    all[id] = { since, keys };
    localStorage.setItem(SEEN, JSON.stringify(all));
  } catch { /* 저장 공간이 없으면 이번에만 기억한다 */ }
}
function markSeen(items) {
  if (!items.length) return;
  const { keys } = seenBox();
  for (const [table, id] of items) keys[`${table}:${id}`] = Date.now();
  for (const k in keys) if (Date.now() - keys[k] > 15 * 864e5) delete keys[k];
  saveSeen();
}
// 화면을 떠날 때 그 화면의 새 소식을 본 것으로 한다
function markPage(name) {
  if (!me || name === 'notices' || !(name in NEWS) || (name === 'report' && reportTab !== 'team')) return;
  markSeen(newsOf(name));
}

const others = (rows, who) => (rows ?? []).filter(r => r[who] !== me.id);
const NEWS = {
  notices: () => others(notices, 'created_by').map(n => ['notices', n.id, n.created_at]),
  schedule: () => others(events, 'created_by').map(e => ['events', e.id, e.created_at]),
  projects: () => [
    ...others(tasks, 'created_by').filter(t => t.assignee === me.id).map(t => ['tasks', t.id, t.created_at]),
    ...others(comments, 'author').filter(c => !c.auto && c.task_id).map(c => ['comments', c.id, c.created_at])],
  report: () => manager() ? others(daily, 'author').map(r => ['daily_reports', r.id, r.created_at]) : [],
  approval: () => others(approvals, 'requester').filter(a => a.status === 'wait').map(a => ['approvals', a.id, a.created_at]),
};

// 메뉴 숫자. 결재는 새 소식이 아니라 내가 처리할 건수다(며칠이 지나도 남는다)
const badgeOf = name => name === 'approval' ? (approvals ?? []).filter(decidable).length : newsOf(name).length;
const newsOf = name => {
  const { since, keys } = seenBox(), from = Math.max(since, Date.now() - 14 * 864e5);
  return (NEWS[name]?.() ?? []).filter(([table, id, time]) => Date.parse(time) > from && !keys[`${table}:${id}`]);
};

const NEW_TAG = ' <span class="new">NEW</span>';
const newTag = (table, id) => Object.keys(NEWS).some(k => newsOf(k).some(x => x[0] === table && x[1] === id)) ? NEW_TAG : '';
const countTag = n => n ? `<span class="count">${n}</span>` : '';

// ---------- 화면 ----------
const head = (title, sub, action = '') => `<div class="head"><div><h1>${title}</h1><p>${sub}</p></div>${action}</div>`;
const addButton = `<button class="btn btn-primary" data-act="addTask">할 일 추가</button>`;
const list = (items, empty) => items.length ? `<ul class="rows">${items.join('')}</ul>` : `<p class="sub">${empty}</p>`;

function taskRow(t) {
  const next = t.status === 'wait' ? '시작' : t.status === 'doing' ? '완료' : '다시 열기';
  const late = t.status !== 'done' && t.due < today();
  return `<li class="task s-${t.status}"><div class="grow">${esc(t.title)}${newTag('tasks', t.id)}<span class="sub">${esc(projectOf(t.project_id))} · ${md(t.due)} · ${esc(nameOf(t.assignee))}</span></div>
    ${late ? '<span class="badge b-check">지연</span>' : ''}<span class="badge ${STATUS[t.status][1]}">${STATUS[t.status][0]}</span>
    ${canEdit(t) ? `<button class="btn btn-quiet step" data-act="step" data-id="${t.id}" aria-label="${esc(t.title)} ${next}">${next}</button>
    <button class="btn btn-quiet" data-act="editTask" data-id="${t.id}" aria-label="${esc(t.title)} 수정">수정</button>` : ''}
    ${comments ? `<button class="btn btn-quiet" data-act="talk" data-id="${t.id}" aria-label="${esc(t.title)} 댓글">댓글${talkCount(t.id) ? ` ${talkCount(t.id)}` : ''}</button>` : ''}</li>`;
}

// 홈의 상자에는 가장 최근에 등록한 1건만 보인다. 상자를 누르면 그 화면으로 가고, 화면이 따로 없는 공지만 접어 둔다
const newestFirst = items => [...items].sort((a, b) => b.id - a.id);
const newest = (items, row, empty) => list(newestFirst(items).slice(0, 1).map(row), empty);
const goTitle = (to, title) => `<h2><a class="go" href="#${to}">${title}</a></h2>`;
// 첫 줄만 보이고 나머지는 접는다. 펼친 상자는 다시 그려도 펼쳐 둔다
const opened = new Set();
function folded(key, items, row, empty) {
  const [first, ...rest] = items;
  return list(first ? [row(first)] : [], empty) + (rest.length ? `<details class="pj-fold" data-more="${key}" ${opened.has(key) ? 'open' : ''}><summary>${rest.length}건 더 보기</summary>${list(rest.map(row), '')}</details>` : '');
}
document.addEventListener('toggle', e => {
  const key = e.target.dataset?.more;
  if (key) opened[e.target.open ? 'add' : 'delete'](key);
}, true);
// 버튼·링크가 아닌 곳을 누르면 상자의 화면으로 간다
document.addEventListener('click', e => {
  const card = e.target.closest('[data-go]');
  if (card && !e.target.closest('a, button, input, label, summary')) location.hash = card.dataset.go;
});

// 화면마다 함수 하나. 다른 화면은 views-office.js 에서 더한다
const views = {
  home() {
    const open = tasks.filter(t => t.status !== 'done');
    const mine = open.filter(t => t.assignee === me.id);
    const now = mine.filter(t => t.due === today());
    // 지연된 일은 오래된 것부터. 팀장·관리자는 팀 전체를 본다
    const late = (manager() ? open : mine).filter(t => t.due < today()).sort((a, b) => a.due.localeCompare(b.due) || a.id - b.id);
    const limit = new Date(); limit.setDate(limit.getDate() + 7);
    const soon = (manager() ? open : mine).filter(t => t.due > today() && t.due <= ymd(limit));
    // 휴대폰은 옆 메뉴의 상표가 없어 인사말 위에 보인다
    return '<div class="home-brand"><img src="icon.svg" alt="" width="20" height="20">NOVARIS</div>' + head(`<span class="greet">${esc(me.name)}님, 안녕하세요</span>`, '', `<strong class="head-date">${md(today())}</strong>`) + searchBox() +
      `<div class="grid">
        ${todayCard()}
        ${late.length ? `<section class="card"><h2>지연된 일 ${late.length}</h2>${folded('late', late, taskRow, '')}</section>` : ''}
        <section class="card" data-go="projects">${goTitle('projects', `오늘 할 일 ${now.length}`)}${newest(now, taskRow, '오늘까지인 일이 없어요.')}</section>
        <section class="card" data-go="projects">${goTitle('projects', `7일 안 마감 ${soon.length}`)}${newest(soon, taskRow, '곧 마감인 일이 없어요.')}</section>
        ${approvals ? `<section class="card" data-go="approval">${goTitle('approval', `${approver() ? '결재할 것' : '결재 기다림'} ${waiting().length}`)}${newest(waiting(), a => `<li><div class="grow"><a href="#approval">${esc(a.title)}</a>${newTag('approvals', a.id)}<span class="sub">${a.kind} · ${esc(nameOf(a.requester))}</span></div></li>`, '기다리는 결재가 없어요.')}</section>` : ''}
        ${notices ? `<section class="card" data-go="notices"><div class="cal-head">${goTitle('notices', '공지')}${manager() ? '<button class="btn btn-quiet" data-act="addNotice">공지 쓰기</button>' : ''}</div>${newest(notices, n => noticeRow(n), '새 공지가 없어요.')}</section>` : ''}
      </div>`;
  }
};

Object.assign(views, {
  approval() {
    const top = `<div class="reading">${head('결재', manager() || approver() ? '<span class="desc">팀에서 올라온 요청입니다</span>' : '<span class="desc">내가 올린 요청입니다</span>', approvals ? '<button class="btn btn-primary" data-act="addApproval">결재 요청</button>' : '')}`;
    if (!approvals) return `${top}${stage2Notice()}</div>`;
    const shown = approvals.filter(a => (a.status === 'wait') === (tab === 'wait'));
    return `${top}<div class="toolbar">
        <button class="btn" data-act="tab" data-v="wait" aria-pressed="${tab === 'wait'}">대기 ${approvals.filter(a => a.status === 'wait').length}</button>
        <button class="btn" data-act="tab" data-v="closed" aria-pressed="${tab === 'closed'}">처리됨 ${approvals.filter(a => a.status !== 'wait').length}</button></div>
      <section class="card">${list(shown.map(approvalItem),
        tab === 'wait' ? '기다리는 결재가 없어요.' : '처리한 결재가 없어요.')}</section></div>`;
  },

  admin() {
    const person = people.find(p => p.id === location.hash.split('/')[1]);
    const wide = isWide(), allowed = person && (person.active || me.role === 'admin');
    if (allowed && !wide) return personView(person);
    const shown = people.filter(p => p.active || me.role === 'admin');
    // PC 는 오른쪽에 상세를 함께 보여 준다. 고른 사람이 없으면 목록의 첫 사람
    const picked = !wide ? null : allowed ? person : shown.find(matches) ?? shown[0];
    const who = p => `${avatar(p)}<div class="grow">${esc(p.name)}<span class="sub">${esc([p.department, p.job_title, p.phone].filter(Boolean).join(' · ') || ROLES[p.role])}</span></div>
        ${p.active ? '' : `<span class="badge b-check">${p.left_on ? '퇴사' : '꺼짐'}</span>`}`;
    return head('직원', me.role === 'admin' ? '<span class="desc">직원 정보를 관리합니다</span>' : '<span class="desc">함께 일하는 사람들입니다</span>',
      me.role === 'admin' ? '<button class="btn btn-primary" data-act="addPerson">직원 추가</button>' : '') +
      `<div class="${wide ? 'staff' : 'reading'}">${sqlNotice()}<label class="field">검색<input type="search" id="search" value="${esc(search)}" placeholder="이름, 부서, 직급"></label>${wide ? '<div class="staff-list">' : ''}
      <section class="card field"><ul class="rows">${shown.map(p => `<li data-find="${esc([p.name, p.department, p.job_title].join(' ').toLowerCase())}" ${matches(p) ? '' : 'hidden'}>
        ${wide ? `<a class="staff-pick" href="#admin/${p.id}" ${p === picked ? 'aria-current="true"' : ''}>${who(p)}</a>` : `${who(p)}<a class="btn" href="#admin/${p.id}">보기</a>`}</li>`).join('')}</ul>
        <p class="sub" id="none" ${shown.some(matches) ? 'hidden' : ''}>찾는 직원이 없어요.</p></section>
        ${me.role === 'admin' ? `<section class="card field backup"><h2>백업</h2><p class="sub">${backupStatus()}</p><button class="btn" data-act="backup">백업 내려받기</button> <button class="btn" data-act="restore">백업에서 되살리기</button></section>` : ''}
      ${wide ? `</div>${picked ? personView(picked, true) : ''}` : ''}</div>`;
  }
});

// 결재 한 건(휴대폰 목록). 제목을 누르면 문서 모양으로 미리 본다
// 승인된 휴가: 직원은 시작 전인 자기 것만, 팀장·관리자는 누구 것이든 취소한다(실제 제한은 DB 함수)
const canCancelLeave = a => a.status === 'ok' && a.kind === '휴가' && !!events?.some(e => e.approval_id === a.id) && (manager() || (a.requester === me.id && a.leave_from > today()));
// 지우기: 관리자는 모두, 직원은 반려·취소된 자기 것(기다리는 것은 '취소' 단추). 실제 제한은 DB 가 한다
const canRemoveApproval = a => a.requester === me.id && a.status === 'wait' ? false : me.role === 'admin' || (a.requester === me.id && ['no', 'cancel'].includes(a.status));
const approvalItem = a => `<li><div class="grow"><button type="button" class="doc-open" data-act="preview" data-id="${a.id}">${esc(a.title)}</button>${newTag('approvals', a.id)}<span class="sub">${a.kind}${a.leave_from ? ` ${period(a.leave_from, a.leave_to)}` : ''} · ${esc(nameOf(a.requester))} · ${md(ymd(new Date(a.created_at)))}${a.decided_by ? ` · 처리 ${esc(nameOf(a.decided_by))}` : ''}</span></div>
          ${approvalBadge(a)}
          <div class="sunken wide"><span class="pre">${esc(a.body)}</span>${a.file_path ? `<span class="sub"><button class="btn btn-link" data-act="attachment" data-id="${a.id}">첨부: ${esc(a.file_name)}</button></span>` : ''}${a.note ? `<span class="sub">의견: ${esc(a.note)}</span>` : ''}${noApprover(a) ? `<span class="sub">승인할 사람(직급: ${approverRank(a.requester)})이 지정되지 않았어요. 관리자에게 알려 주세요.</span>` : ''}</div>
          ${approvalButtons(a)}</li>`;
const approvalButtons = a => `<button class="btn btn-quiet" data-act="printDoc" data-id="${a.id}">인쇄·PDF</button>
          ${decidable(a) ? `<button class="btn" data-act="approve" data-id="${a.id}">승인</button><button class="btn btn-danger" data-act="reject" data-id="${a.id}">반려</button>` : ''}
          ${a.requester === me.id && a.status === 'wait' ? `<button class="btn btn-quiet" data-act="cancel" data-id="${a.id}">취소</button>` : ''}
          ${canCancelLeave(a) ? `<button class="btn btn-danger" data-act="cancelLeave" data-id="${a.id}">휴가 취소</button>` : ''}
          ${canRemoveApproval(a) ? `<button class="btn btn-danger" data-act="removeApproval" data-id="${a.id}">삭제</button>` : ''}
          ${a.requester === me.id && a.status === 'no' && a.week !== monday() ? `<button class="btn" data-act="resubmit" data-id="${a.id}">고쳐서 다시 올리기</button>` : ''}`;

const APPROVAL = { wait: ['승인 대기', 'b-wait'], ok: ['승인', 'b-done'], no: ['반려', 'b-fail'], cancel: ['취소', 'b-wait'] };
// 기다리는 결재는 누구 차례인지 함께 보여 준다
const approvalState = a => a.status !== 'wait' ? APPROVAL[a.status][0] : noApprover(a) ? '결재자 없음' : `${approverRank(a.requester) === '팀장' && leadAway() && people.some(p => p.active && p.job_title === '대표') ? '대표' : approverRank(a.requester)} ${APPROVAL.wait[0]}`;
const approvalBadge = a => `<span class="badge ${APPROVAL[a.status][1]}">${approvalState(a)}</span>`;
// 결재라인은 권한이 아니라 직급으로 정한다(실제 제한은 DB 함수가 한다)
// 사원·대리·과장 → 팀장, 팀장 → 대표, 대표 → 바로 승인
const RANKS = ['대표', '팀장', '차장', '과장', '대리', '사원'];
const approver = () => me.job_title === '팀장' || me.job_title === '대표';
const approverRank = id => ['팀장', '대표'].includes(people.find(p => p.id === id)?.job_title) ? '대표' : '팀장';
// 팀장이 모두 휴가이거나 지정된 팀장이 없으면 대표도 팀장 몫을 처리한다(21_대리결재.sql)
const leadAway = () => !people.some(p => p.active && p.job_title === '팀장' && !offOn(today(), today()).some(e => e.attendees.includes(p.id)));
const canApprove = (p, a) => (p.job_title === approverRank(a.requester) && (p.id !== a.requester || p.job_title === '대표'))
  || (p.job_title === '대표' && approverRank(a.requester) === '팀장' && leadAway());
const decidable = a => a.status === 'wait' && canApprove(me, a);
const noApprover = a => a.status === 'wait' && !people.some(p => p.active && canApprove(p, a));
const waiting = () => (approvals ?? []).filter(a => a.status === 'wait' && (approver() ? decidable(a) : a.requester === me.id));
const stage2Notice = () => `<p class="sunken">${me.role === 'admin' ? 'supabase/04_2단계.sql 을 먼저 실행해 주세요.' : '아직 준비 중이에요.'}</p>`;
const monday = (from = new Date()) => { const d = new Date(from); d.setDate(d.getDate() - (d.getDay() + 6) % 7); return ymd(d); };
function weekWork() {
  const mine = tasks.filter(t => t.assignee === me.id);
  return { done: mine.filter(t => t.status === 'done' && t.done_at && ymd(new Date(t.done_at)) >= monday()), doing: mine.filter(t => t.status === 'doing') };
}
const rpc = (name, body) => { needServer = true; loadSeq++; return api(`/rest/v1/rpc/${name}`, { method: 'POST', body }); };
const approvalOf = el => approvals.find(a => a.id === +el.dataset.id);

// PC 상세 칸: 인쇄할 때와 같은 문서를 그대로 보여 준다
const approvalPreview = a => `<div class="doc-state">${approvalBadge(a)}${a.decided_by ? `<span class="sub">처리 ${esc(nameOf(a.decided_by))}</span>` : ''}</div>
  <div class="paper preview">${printSheet(a)}</div>
  ${a.file_path ? `<p class="sub"><button class="btn btn-link" data-act="attachment" data-id="${a.id}">첨부: ${esc(a.file_name)}</button></p>` : ''}
  ${noApprover(a) ? `<p class="sub">승인할 사람(직급: ${approverRank(a.requester)})이 지정되지 않았어요. 관리자에게 알려 주세요.</p>` : ''}
  <div class="dlg-actions">${approvalButtons(a)}</div>`;

// 주소는 http, https 만 누를 수 있게 한다
const webUrl = url => /^https?:\/\/\S+$/i.test(url);
const canEditLink = l => manager() || l.created_by === me.id;
const linkRow = (l, withProject) => `<li><div class="grow">${l.path ? `<button class="btn btn-link" data-act="download" data-id="${l.id}">${esc(l.title)}</button>` : webUrl(l.url) ? `<a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.title)}</a>` : esc(l.title)}
  <span class="sub">${esc([withProject && projectOf(l.project_id), l.path && `파일 ${l.file_name}`, l.tags, l.created_by && nameOf(l.created_by)].filter(Boolean).join(' · '))}</span></div>
  ${canEditLink(l) ? `<button class="btn btn-quiet" data-act="editLink" data-id="${l.id}" aria-label="${esc(l.title)} 수정">수정</button><button class="btn btn-quiet" data-act="removeLink" data-id="${l.id}" aria-label="${esc(l.title)} 삭제">삭제</button>` : ''}</li>`;
// 검색어를 넣으면 과업과 상관없이 제목·태그에서 찾는다
function found() {
  const word = linkSearch.trim().toLowerCase();
  if (!word) return '';
  const hit = links.filter(l => `${l.title} ${l.tags}`.toLowerCase().includes(word));
  return `<section class="card field"><h2>찾은 자료 ${hit.length}</h2>${list(hit.map(l => linkRow(l, true)), '찾는 자료가 없어요.')}</section>`;
}
function linkDialog(l, projectId) {
  openDialog(l ? '자료 수정' : '자료 추가', '저장', `<div class="group">${required('제목', 'title', l?.title ?? '', 100)}
    ${l?.path ? '' : `<label class="field">주소<input name="url" type="url" value="${esc(l?.url ?? '')}" maxlength="2000" placeholder="https://" ${!l && ready6() ? '' : 'required'}></label>`}
    ${!l && ready6() ? '<label class="field">파일<input type="file" id="upload"></label>' : ''}
    <label class="field">태그<input name="tags" value="${esc(l?.tags ?? '')}" maxlength="200" placeholder="선택, 예: 도면 견적"></label></div>
    <p class="sub">${!l && ready6() ? '주소를 적거나 파일(10MB까지) 중 하나를 고르세요.' : l?.path ? '올린 파일은 제목과 태그만 고칠 수 있어요.' : '파일은 드라이브 같은 곳에 두고 공유 링크를 붙여 넣으세요.'}</p>`,
    async d => {
      if (l?.path) return write('PATCH', 'links', { title: d.title.trim(), tags: d.tags.trim() }, l.id);
      const url = d.url.trim(), file = $('#upload')?.files[0];
      if (file && url) throw new Error('주소와 파일 중 하나만 넣어 주세요.');
      if (!file && !url && !l && ready6()) throw new Error('주소를 적거나 파일을 골라 주세요.');
      if (file) return uploadFile(file, { project_id: projectId, title: d.title.trim(), tags: d.tags.trim() });
      if (!webUrl(url)) throw new Error('http:// 나 https:// 로 시작하는 주소를 넣어 주세요.');
      const body = { project_id: l?.project_id ?? projectId, title: d.title.trim(), url, tags: d.tags.trim() };
      return l ? write('PATCH', 'links', body, l.id) : write('POST', 'links', body);
    });
}
// 파일은 비공개 저장 공간에 '올린 사람/임의의 이름'으로 둔다(한글 이름은 따로 적어 둔다)
async function storage(method, path, body, type) {
  await api('/auth/v1/user'); // 로그인이 만료됐으면 먼저 새로 받는다
  const headers = { apikey: KEY, Authorization: `Bearer ${session.access_token}` };
  if (type) headers['Content-Type'] = type;
  const res = await fetch(`${BASE}/storage/v1/object/${path}`, { method, headers, body });
  if (!res.ok) throw new Error('파일을 처리하지 못했어요.');
  return res;
}
async function uploadFile(file, row) {
  if (file.size > 10 * 1024 * 1024) throw new Error('파일은 10MB까지 올릴 수 있어요. 큰 파일은 링크로 등록해 주세요.');
  const ext = /\.[a-z0-9]{1,8}$/i.exec(file.name)?.[0].toLowerCase() ?? '';
  const path = `${me.id}/${crypto.randomUUID()}${ext}`;
  await storage('POST', `files/${path}`, file, file.type || 'application/octet-stream');
  try { return await write('POST', 'links', { ...row, path, file_name: file.name.slice(-200) }); }
  catch (e) { await storage('DELETE', `files/${path}`).catch(() => {}); throw e; }
}
const linkOf = el => links.find(l => l.id === +el.dataset.id);

const matches = p => [p.name, p.department, p.job_title].join(' ').toLowerCase().includes(search.trim().toLowerCase());
const sqlReady = () => me.job_title !== undefined;
const ready6 = () => me.left_on !== undefined;
const sqlNotice = () => !sqlReady() && me.role === 'admin' ? '<p class="sunken">사진과 직원 정보를 쓰려면 supabase/02_직원정보.sql 을 먼저 실행해 주세요.</p>' : '';
// 저장된 값이 JPEG 데이터일 때만 그림으로 보여 준다
const avatar = (p, big = '') => p.photo?.startsWith('data:image/jpeg;base64,')
  ? `<img class="avatar ${big}" src="${esc(p.photo)}" alt="">`
  : `<span class="avatar ${big}" aria-hidden="true">${esc(p.name.slice(0, 1))}</span>`;

// panel: PC 에서 목록 오른쪽에 붙는 상세. 아니면 따로 여는 화면(휴대폰)
function personView(p, panel) {
  const secret = secrets.find(x => x.id === p.id);
  const rows = [['부서', p.department], ['직급', p.job_title], ['연락처', p.phone], ['권한', ROLES[p.role]]];
  if (me.role === 'admin') rows.push(['계정', p.left_on ? `퇴사 (${p.left_on})` : p.active ? '사용 중' : '꺼짐'], ['입사일', secret?.hired_on], ['관리 메모', secret?.memo]);
  // 부서와 직급은 이름 아래 색 알약으로 강조한다
  const pills = p.department || p.job_title ? `<div class="staff-pills">${p.department ? `<span class="pill-dept">${esc(p.department)}</span>` : ''}${p.job_title ? `<span class="pill-rank">${esc(p.job_title)}</span>` : ''}</div>` : '';
  const edit = me.role === 'admin' || p.id === me.id ? `<button class="btn ${panel ? '' : 'btn-primary'}" data-act="editPerson" data-id="${p.id}">${me.role === 'admin' ? '수정' : '내 정보 수정'}</button>` : '';
  const top = panel ? `<div class="staff-detail">` : `<div class="reading"><p><a href="#admin">직원 목록으로</a></p>${sqlNotice()}
    ${head(esc(p.name), '', edit)}`;
  return `${top}
    <section class="card profile">${avatar(p, 'big')}${panel ? `<div class="staff-name"><div class="grow"><h2>${esc(p.name)}</h2>${pills}</div>${edit}</div>` : pills}<dl class="info">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v || '—')}</dd>`).join('')}</dl></section>
    ${me.role === 'admin' && p.id !== me.id ? `<div class="toolbar field-row"><button class="btn" data-act="resetPassword" data-id="${p.id}">비밀번호 재설정</button>
      ${ready6() ? p.left_on ? `<button class="btn" data-act="restorePerson" data-id="${p.id}">복직</button>` : `<button class="btn" data-act="retirePerson" data-id="${p.id}">퇴사 처리</button>` : ''}
      <button class="btn btn-danger" data-act="removePerson" data-id="${p.id}">직원 삭제</button></div>` : ''}</div>`;
}

// 사진을 가운데 정사각형으로 잘라 작은 JPEG 로 줄인다
async function shrink(file) {
  const image = await createImageBitmap(file);
  const side = Math.min(image.width, image.height);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 240;
  canvas.getContext('2d').drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 240, 240);
  return canvas.toDataURL('image/jpeg', 0.8);
}

// more 는 휴대폰에만 보이는 '더보기'. 휴대폰에서는 업무보고와 직원이 그 안에 있다
const PAGES = { home: '홈', notices: '공지', schedule: '일정', projects: '과업', report: '업무보고', approval: '결재', admin: '직원', more: '더보기' };
const NAV_GROUP = { home: '업무', approval: '관리' };
// Lucide 아이콘의 경로
const ICONS = {
  more: '<circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/>',
  report: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4M8 13h8M8 17h8"/>',
  approval: '<path d="M21.8 10A10 10 0 1 1 17 3.3"/><path d="m9 11 3 3L22 4"/>',
  notices: '<path d="m3 11 18-5v12L3 14v-3zM11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
  home: '<path d="M3 10a2 2 0 0 1 .7-1.5l7-6a2 2 0 0 1 2.6 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  schedule: '<path d="M8 2v4M16 2v4M3 10h18"/><rect width="18" height="18" x="3" y="4" rx="2"/>',
  projects: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  admin: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/><circle cx="9" cy="7" r="4"/>'
};
function page() {
  const p = location.hash.slice(1).split('/')[0];
  return p in PAGES ? p : 'home';
}

// 이름 옆에는 직급을 보여 주고, 관리자 권한은 방패 원으로 따로 표시한다
const SHIELD = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 13c0 5-3.5 7.5-7.7 9a1 1 0 0 1-.6 0C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.2-2.7a1.2 1.2 0 0 1 1.5 0C14.5 3.8 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/></svg>';
const whoLabel = () => `<span class="who-name">${esc(me.name)}</span>${me.job_title ? `<span class="rank">${esc(me.job_title)}</span>` : ''}${me.role === 'admin' ? `<span class="admin-mark" role="img" aria-label="관리자" title="관리자">${SHIELD}</span>` : ''}`;

let shownPage = null;
function render() {
  const p = page();
  if (shownPage && shownPage !== p) markPage(shownPage);
  shownPage = p;
  // 열어 본 공지는 NEW 를 지운다
  if (p === 'notices' && noticeIdInHash()) markSeen(newsOf('notices').filter(([, id]) => id === noticeIdInHash()));
  const open = new Set([...main.querySelectorAll('details[open]')].map(d => d.dataset.id));
  $('#who').innerHTML = whoLabel();
  $('#nav').innerHTML = Object.entries(PAGES)
    .map(([k, label]) => `${NAV_GROUP[k] ? `<span class="nav-group">${NAV_GROUP[k]}</span>` : ''}<a class="nav-${k}" href="#${k}" ${k === p ? 'aria-current="page"' : ''} ${k === 'more' && ['report', 'admin'].includes(p) ? 'data-inside' : ''}><span class="tile tile-${k}"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICONS[k]}</svg></span>${label}${countTag(badgeOf(k === 'more' ? 'report' : k))}</a>`).join('');
  main.innerHTML = loadError
    ? `<div class="state"><h2>불러오지 못했어요</h2><p>${esc(loadError)}</p><button class="btn btn-primary" data-act="retry">다시 시도하기</button></div>`
    : views[p]();
  main.querySelectorAll('details').forEach(d => d.open = open.has(d.dataset.id));
  openedNotice();
}

// ---------- 대화상자 ----------
const dialog = $('#dialog'), form = $('#form');
let submit = null;
let typed = false; // 창에 글을 적었는지. 적은 글은 한 번 더 확인하고 버린다
function openDialog(title, ok, body, onSubmit) {
  $('#dlg-title').textContent = title;
  $('#dlg-ok').textContent = ok;
  $('#dlg-ok').disabled = false;
  $('#dlg-ok').hidden = false;
  $('#dlg-body').innerHTML = body;
  $('#dlg-error').textContent = '';
  submit = onSubmit;
  typed = false;
  dialog.showModal();
}
form.onsubmit = async e => {
  e.preventDefault();
  const ok = $('#dlg-ok'), label = ok.textContent;
  ok.disabled = true;
  ok.textContent = '저장 중…';
  try {
    const message = await submit(Object.fromEntries(new FormData(form)));
    dialog.close();
    await refreshView();
    toast(typeof message === 'string' ? message : '저장했어요.');
  } catch (err) {
    $('#dlg-error').textContent = explain(err);
    ok.textContent = label;
    ok.disabled = false;
  }
};
// 휴대폰: 고르는 칸을 누르면 그 아래에 목록을 펼치고, 고르면 바로 바뀐다
$('#dlg-body').addEventListener('click', e => {
  const chosen = e.target.closest('.picker button');
  if (chosen) {
    const select = chosen.parentElement.previousElementSibling.querySelector('select');
    select.value = chosen.dataset.value;
    chosen.parentElement.remove();
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }
  const row = e.target.closest('label'), select = row?.querySelector('select');
  if (!select || wideQuery.matches) return;
  e.preventDefault();
  const open = row.nextElementSibling?.matches('.picker');
  $('#dlg-body .picker')?.remove();
  if (open) return;
  row.insertAdjacentHTML('afterend', `<div class="picker">${[...select.options].map(o => `<button type="button" data-value="${esc(o.value)}" aria-pressed="${o.selected}">${esc(o.textContent)}</button>`).join('')}</div>`);
  row.nextElementSibling.scrollIntoView({ block: 'nearest' });
});
function closeDialog() {
  if (!typed) return dialog.close();
  typed = false;
  $('#dlg-error').textContent = '적던 내용이 있어요. 한 번 더 누르면 지우고 닫아요.';
  $('#dlg-error').scrollIntoView({ block: 'nearest' });
}
$('#dlg-cancel').onclick = $('#dlg-close').onclick = closeDialog;
dialog.addEventListener('cancel', e => { if (typed) { e.preventDefault(); closeDialog(); } });
$('#dlg-body').addEventListener('input', e => {
  if (e.target.matches('textarea, input:not([type]), input[type=text], input[type=url], input[type=tel], input[type=number]')) typed = true;
});

let timer;
function toast(text) {
  $('#toast').textContent = text;
  clearTimeout(timer);
  timer = setTimeout(() => $('#toast').textContent = '', 4000);
}

const option = (value, label, selected) => `<option value="${esc(value)}" ${value === selected ? 'selected' : ''}>${esc(label)}</option>`;
const required = (label, name, value, max) => `<label class="field">${label}<input name="${name}" value="${esc(value)}" maxlength="${max}" pattern=".*\\S.*" title="빈칸만으로는 저장할 수 없어요" required></label>`;

function taskDialog(t, stage) {
  const open = projects.filter(p => (!p.archived && participates(p)) || p.id === t?.project_id);
  if (!open.length) return toast(manager() ? '과업을 먼저 만들어 주세요.' : '참여하는 과업이 없어요. 팀장에게 요청해 주세요.');
  // 팀장·관리자와 그 과업의 책임자는 누구에게나 맡길 수 있다
  const whoFor = id => manager() || owns(projects.find(p => p.id === id)) ? people.filter(p => p.active || p.id === t?.assignee) : [me];
  const first = t?.project_id ?? open.find(p => p.id === currentProject()?.id)?.id ?? open[0].id;
  const who = whoFor(first);
  openDialog(t ? '할 일 수정' : '할 일 추가', '저장', `<div class="group">
    ${required('할 일', 'title', t?.title ?? '', 200)}
    <label class="field">과업<select name="project_id">${open.map(p => option(p.id, p.name, first)).join('')}</select></label>
    ${stagesReady() ? '<label class="field stage-pick">단계<select name="stage"></select></label>' : ''}
    <label class="field">담당자<select name="assignee">${who.map(p => option(p.id, p.name, t?.assignee ?? me.id)).join('')}</select></label>
    <label class="field">마감일<input type="date" name="due" value="${t?.due ?? today()}" required></label>
    <label class="field">상태<select name="status">${Object.entries(STATUS).map(([k, [label]]) => option(k, label, t?.status ?? 'wait')).join('')}</select></label></div>
    ${t && canDelete(t) ? `<p><button class="btn btn-danger" type="button" id="remove">삭제</button></p>` : ''}`,
    async d => {
      const row = await write(t ? 'PATCH' : 'POST', 'tasks', { ...d, project_id: +d.project_id, ...(stagesReady() && { stage: d.stage || null }) }, t?.id);
      if (!t && d.assignee !== me.id) notify('task', row.id);
    });
  if (stagesReady()) bindStage(t, stage);
  const projectBox = $('#dlg-body [name=project_id]'), assigneeBox = $('#dlg-body [name=assignee]');
  projectBox.addEventListener('change', () => {
    const next = whoFor(+projectBox.value), keep = next.some(p => p.id === assigneeBox.value) ? assigneeBox.value : me.id;
    assigneeBox.innerHTML = next.map(p => option(p.id, p.name, keep)).join('');
  });
  const remove = $('#remove');
  if (remove) remove.onclick = () => {
    dialog.close();
    openDialog('삭제할까요?', '삭제하기', `<p>'${esc(t.title)}' 할 일이 지워지고 되돌릴 수 없어요.</p>`, () => write('DELETE', 'tasks', undefined, t.id));
  };
}

// ---------- 전자결재 서식: 휴가·지출·출장·구매, 인쇄·PDF ----------
// 서식 칸은 요청 내용(body)에 '[칸 이름] 값' 줄로 담는다. 긴 글 칸(main)은 마지막에 둔다
const projectChoices = () => ['공용', ...projects.filter(p => !p.archived).map(p => p.name)];
const FORMS = {
  휴가: { doc: '휴가신청서', main: '사유', close: '위와 같이 휴가를 신청합니다.', fields: [
    ['휴가 종류', 'select', () => ['연차', '반차', '병가', '경조', '기타']],
    ['업무 대행', 'text'],
    ['비상 연락', 'text', null, () => me.phone ?? ''],
  ], title: (v, d) => `${v['휴가 종류']}${d.leave_from ? ` ${period(d.leave_from, d.leave_to)}` : ''}` },
  지출: { doc: '지출결의서', main: '내용', close: '위와 같이 지출을 결의합니다.', fields: [
    ['과업', 'select', projectChoices],
    ['지출일', 'date', null, () => today()],
    ['구분', 'select', () => ['교통', '식대', '숙박', '자재', '기타']],
    ['사용처', 'text'],
    ['결제 방법', 'select', () => ['법인카드', '개인카드', '현금']],
  ], title: v => `지출 · ${v['사용처'] || v['구분']}` },
  출장: { doc: '출장신청서', main: '목적', close: '위와 같이 출장을 신청합니다.', fields: [
    ['과업', 'select', projectChoices],
    ['출장지', 'text', null, null, true],
    ['시작일', 'date', null, () => today(), true],
    ['끝나는 날', 'date', null, () => today(), true],
    ['동행자', 'text'],
    ['차량', 'select', () => ['없음', ...(resources ?? []).filter(r => r.kind === '차량').map(r => r.name), '자가용', '대중교통']],
  ], title: v => `출장 · ${v['출장지']}` },
  구매: { doc: '구매요청서', main: '사유', close: '위와 같이 구매를 요청합니다.', fields: [
    ['품명', 'text', null, null, true],
    ['규격', 'text'],
    ['수량', 'number', null, () => '1', true],
    ['필요일', 'date'],
    ['과업', 'select', projectChoices],
    ['참고', 'text'],
  ], title: v => `구매 · ${v['품명']}` },
};
const KINDS = ['휴가', '지출', '출장', '구매', '검토'];

function formInputs(kind, values = {}) {
  return (FORMS[kind]?.fields ?? []).map(([label, type, choices, first, need], i) => {
    const value = values[label] ?? first?.() ?? '';
    if (type === 'select') {
      const list = choices();
      const all = value && !list.includes(value) ? [...list, value] : list;
      return `<label class="field">${label}<select name="f${i}">${all.map(c => option(c, c, value)).join('')}</select></label>`;
    }
    return `<label class="field">${label}<input type="${type}" name="f${i}" value="${esc(value)}" maxlength="100" ${type === 'number' ? 'min="1"' : ''} ${need ? 'required' : ''}></label>`;
  }).join('');
}

// 창에서 받은 값(d)을 제목과 내용으로 만든다
function formResult(kind, d) {
  const form = FORMS[kind];
  if (!form) return { title: d.title.trim(), body: d.body };
  const values = Object.fromEntries(form.fields.map(([label], i) => [label, (d[`f${i}`] ?? '').replace(/\s+/g, ' ').trim()]));
  if (values['시작일'] && values['끝나는 날'] < values['시작일']) throw new Error('끝나는 날이 시작일보다 빨라요.');
  const head = form.fields.filter(([label]) => values[label]).map(([label]) => `[${label}] ${values[label]}`);
  return {
    title: (d.title.trim() || form.title(values, d)).slice(0, 100),
    body: [...head, `[${form.main}] ${d.body.trim()}`].join('\n').slice(0, 4000),
  };
}

// 내용을 서식 칸으로 되돌린다. 서식 없이 쓴 예전 요청이면 null
function parseForm(a) {
  const form = FORMS[a.kind];
  if (!form) return null;
  const text = a.body.replace(/\r\n/g, '\n'), mark = `[${form.main}] `;
  const at = text.startsWith(mark) ? 0 : text.indexOf(`\n${mark}`) + 1;
  if (!at && !text.startsWith(mark)) return null;
  const values = {};
  for (const line of text.slice(0, at).split('\n')) {
    const found = /^\[([^\]]+)\] (.*)$/.exec(line);
    if (found) values[found[1]] = found[2];
  }
  return { values, main: text.slice(at + mark.length) };
}

// 종류를 고르면 칸이 바뀐다
function bindForm(kind, values) {
  const form = FORMS[kind];
  $('#formFields').innerHTML = formInputs(kind, values);
  const title = $('#dlg-body [name=title]');
  title.required = !form;
  title.placeholder = form ? '비우면 자동으로 적어요' : '';
  $('#mainLabel').textContent = form?.main ?? '내용';
}

// ----- 인쇄·PDF: A4 한 장짜리 문서를 만들고 브라우저 인쇄 창을 연다 -----
function printSheet(a) {
  const who = people.find(p => p.id === a.requester) ?? {};
  const day = time => time ? md(ymd(new Date(time))) : '';
  const rank = a.status === 'ok' && people.find(p => p.id === a.decided_by)?.job_title === '대표' ? '대표' : approverRank(a.requester);
  const stamp = (name, date, cls = '') => `<td class="${cls}"><strong>${esc(name)}</strong><span>${esc(date)}</span></td>`;
  const parsed = parseForm(a), form = FORMS[a.kind];
  const title = form?.doc ?? (a.kind === '업무보고' ? '주간 업무보고' : `${a.kind} 요청서`);
  const rows = [
    ['제목', a.title],
    a.leave_from && ['기간', period(a.leave_from, a.leave_to)],
    ...(parsed ? Object.entries(parsed.values) : []),
    [parsed ? form.main : '내용', parsed ? parsed.main : a.body, 'big'],
    a.file_path && ['첨부', a.file_name],
    a.note && ['결재 의견', a.note],
  ].filter(Boolean);
  return `<header><h1>${esc(title)}</h1>
      <table class="stamps"><tr><th>신청</th><th>${esc(rank)}</th></tr>
      <tr>${stamp(who.name ?? '', day(a.created_at))}${a.status === 'ok' ? stamp(nameOf(a.decided_by), day(a.decided_at), 'ok') : stamp(a.status === 'no' ? '반려' : a.status === 'cancel' ? '취소' : '', ['no', 'cancel'].includes(a.status) ? day(a.decided_at) : '')}</tr></table></header>
    <table class="sheet"><tr><th>문서번호</th><td colspan="3">NV-${new Date(a.created_at).getFullYear()}-${a.id}</td></tr>
      <tr><th>성명</th><td>${esc(who.name ?? '')}</td><th>소속·직급</th><td>${esc([who.department, who.job_title].filter(Boolean).join(' · '))}</td></tr>
      ${rows.map(([label, value, cls]) => `<tr><th>${esc(label)}</th><td colspan="3" class="${cls ?? ''}">${esc(value)}</td></tr>`).join('')}</table>
    <p class="pledge">${esc(form?.close ?? '위와 같이 제출합니다.')}</p><p class="written">작성일 ${new Date(a.created_at).getFullYear()}년 ${esc(day(a.created_at))}</p><p class="org-name">NOVARIS</p>`;
}

function printApproval(a) {
  let sheet = $('#print-doc');
  if (!sheet) {
    document.body.insertAdjacentHTML('beforeend', '<div id="print-doc" class="paper"></div>');
    sheet = $('#print-doc');
  }
  sheet.innerHTML = printSheet(a);
  document.body.classList.add('printing');
  window.print();
}
addEventListener('afterprint', () => document.body.classList.remove('printing'));
addEventListener('hashchange', () => document.body.classList.remove('printing'));

// ---------- 버튼 동작 ----------
// data-act 이름과 같은 함수를 부른다. 직원 동작은 actions-people.js, 백업은 backup.js 에서 더한다
// 설명 칸은 08_과업상세.sql 을 적용한 뒤에만 보인다
const descriptionField = value => comments ? `<label class="field">설명<textarea name="description" maxlength="2000" placeholder="선택">${esc(value ?? '')}</textarea></label>` : '';
// 서버의 삭제 권한을 아직 넓히지 않았으면 무엇을 실행할지 알려 준다
async function removeRow(table, id) {
  try { await write('DELETE', table, undefined, id); }
  catch (e) { throw me.role === 'admin' ? new Error('지우지 못했어요. supabase/23_삭제권한.sql 을 실행했는지 확인해 주세요.') : e; }
}
const actions = {
  async sendReport(el) {
    const week = monday(), sent = approvals.find(a => a.requester === me.id && a.week === week);
    const { done, doing } = weekWork();
    const lines = a => { const text = a.map(t => `- ${t.title}`).join('\n'); return text.length > 900 ? `${text.slice(0, 900)}\n(이하 생략)` : text || '없음'; };
    const body = `완료한 일\n${lines(done)}\n\n진행 중인 일\n${lines(doing)}\n\n특이사항\n${draft.memo.trim() || '없음'}\n\n다음 주 계획\n${draft.plan.trim() || '없음'}`.slice(0, 4000);
    const title = `${me.name} 주간 업무보고 (${md(week)} 주)`;
    el.disabled = true;
    try {
      const id = sent ? await rpc('resubmit_approval', { p_id: sent.id, p_title: title, p_body: body })
        : (await write('POST', 'approvals', { kind: '업무보고', title, body, week })).id;
      notify('approval', id);
      Object.assign(draft, { memo: '', plan: '', from: null });
      keepDraft();
      toast('보고를 올렸어요.');
    } catch (e) { toast(explain(e)); }
    await refreshView();
  },
  addApproval() {
    openDialog('결재 요청', '요청하기', `<div class="group">
      <label class="field">종류<select name="kind">${KINDS.map(k => option(k, k)).join('')}</select></label>
      ${events ? leaveFields() : ''}<div id="formFields"></div>
      <label class="field">제목<input name="title" maxlength="100"></label>
      <label class="field"><span id="mainLabel">내용</span><textarea name="body" maxlength="3500" required></textarea></label>${attachField('첨부')}</div>`,
      async d => {
        if (events && d.kind === '휴가') {
          checkLeave(d);
          const clash = leaveClash(d.leave_from, d.leave_to, me.id);
          if (clash) throw new Error(clash);
        }
        const row = { kind: d.kind, ...formResult(d.kind, d), ...(events && d.kind === '휴가' && { leave_from: d.leave_from, leave_to: d.leave_to }) };
        if (!row.title) throw new Error('제목을 적어 주세요.');
        try {
          notify('approval', (await withAttachment(file => write('POST', 'approvals', { ...row, ...(file && { file_path: file.path, file_name: file.name }) }))).id);
        } catch (e) { throw e.code === '23514' ? new Error('supabase/19_서식.sql 을 먼저 실행해 주세요.') : e; }
      });
    const kind = $('#dlg-body [name=kind]');
    kind.onchange = () => { bindLeave(kind.value === '휴가'); bindForm(kind.value); };
    kind.onchange();
  },
  resubmit(el) {
    const a = approvalOf(el), leave = !!events && a.kind === '휴가', parsed = parseForm(a);
    openDialog('다시 올리기', '올리기', `<p class="sub">반려 이유: ${esc(a.note)}</p><div class="group">${leave ? leaveFields(a) : ''}
      ${parsed ? formInputs(a.kind, parsed.values) : ''}${required('제목', 'title', a.title, 100)}
      <label class="field">${parsed ? FORMS[a.kind].main : '내용'}<textarea name="body" maxlength="${parsed ? 3500 : 4000}" required>${esc(parsed ? parsed.main : a.body)}</textarea></label>${attachField(a.file_path ? '첨부 바꾸기' : '첨부')}</div>`,
      async d => {
        if (leave) {
          checkLeave(d);
          const clash = leaveClash(d.leave_from, d.leave_to, me.id, a.id);
          if (clash) throw new Error(clash);
        }
        const { title, body } = parsed ? formResult(a.kind, d) : d;
        notify('approval', await withAttachment(async file => {
          const id = await rpc('resubmit_approval', { p_id: a.id, p_title: title, p_body: body, ...(leave ? { p_from: d.leave_from, p_to: d.leave_to } : {}), ...(file && { p_path: file.path, p_name: file.name }) });
          if (file) await removeAttachment(a.file_path);
          return id;
        }));
      });
    if (leave) bindLeave(true);
  },
  printDoc: el => printApproval(approvalOf(el)),
  preview(el) {
    const a = approvalOf(el);
    openDialog('미리보기', '', `<div class="paper preview">${printSheet(a)}</div>
      <p class="dlg-actions"><button type="button" class="btn" id="previewPrint">인쇄·PDF</button></p>`);
    $('#dlg-ok').hidden = true;
    $('#previewPrint').onclick = () => printApproval(a);
  },
  approve(el) {
    const a = approvalOf(el);
    // 승인하는 사람이 같은 날 누가 쉬는지 보고 정한다
    const off = a.leave_from ? [...new Set(offOn(a.leave_from, a.leave_to).flatMap(e => e.attendees))] : [];
    const others = off.filter(id => id !== a.requester).map(nameOf).join(', ');
    openDialog('승인할까요?', '승인하기', `<p>${esc(nameOf(a.requester))} · ${esc(a.title)}</p>${a.leave_from ? `<p class="sub">휴가 ${period(a.leave_from, a.leave_to)} · 승인하면 모두의 달력에 표시돼요.</p>` : ''}${others ? `<p class="sub">같은 날 휴가: ${esc(others)}</p>` : ''}${off.includes(a.requester) ? '<p class="sub">이미 휴가로 잡힌 날이에요. 반려해 주세요.</p>' : ''}<div class="group"><label class="field">의견<textarea name="note" maxlength="500" placeholder="선택"></textarea></label></div>`,
      async d => {
        if (off.includes(a.requester)) throw new Error('같은 날 휴가가 이미 있어 승인할 수 없어요.');
        notify('decision', await rpc('decide_approval', { p_id: a.id, p_ok: true, p_note: d.note }));
      });
  },
  reject(el) {
    const a = approvalOf(el);
    openDialog('반려할까요?', '반려하기', `<p>${esc(nameOf(a.requester))} · ${esc(a.title)}</p><div class="group"><label class="field">반려 이유<textarea name="note" maxlength="500" placeholder="무엇을 고치면 되는지" required></textarea></label></div>`,
      async d => { notify('decision', await rpc('decide_approval', { p_id: a.id, p_ok: false, p_note: d.note })); });
  },
  cancel(el) {
    const a = approvalOf(el);
    openDialog('요청을 취소할까요?', '요청 취소하기', `<p>'${esc(a.title)}' 요청이 지워져요.</p>`, async () => {
      await write('DELETE', 'approvals', undefined, a.id);
      await removeAttachment(a.file_path);
    });
  },
  cancelLeave(el) {
    const a = approvalOf(el);
    openDialog('휴가를 취소할까요?', '휴가 취소하기', `<p>${esc(nameOf(a.requester))} · ${esc(a.title)}</p><p class="sub">${period(a.leave_from, a.leave_to)} 휴가가 달력에서 지워지고 결재는 '취소'로 남아요.</p>`, async () => {
      try { await rpc('cancel_leave', { p_id: a.id }); }
      catch (e) { throw e.status === 404 ? new Error('supabase/20_휴가취소.sql 을 먼저 실행해 주세요.') : e; }
    });
  },
  removeApproval(el) {
    const a = approvalOf(el);
    const leave = !!events?.some(e => e.approval_id === a.id);
    openDialog('결재를 삭제할까요?', '삭제하기', `<p>${esc(nameOf(a.requester))} · ${esc(a.title)}</p><p class="sub">기록${a.file_path ? '과 첨부 파일' : ''}이 지워지고 되돌릴 수 없어요.${leave ? ' 달력의 휴가도 함께 지워져요.' : ''}</p>`, async () => {
      // 기록을 먼저 지운다. 남아 있는 결재의 첨부는 서버가 못 지우게 막는다
      await removeRow('approvals', a.id);
      await removeAttachment(a.file_path);
      return '삭제했어요.';
    });
  },
  removeDaily(el) {
    const r = daily.find(x => x.id === +el.dataset.id);
    openDialog('일일 보고를 삭제할까요?', '삭제하기', `<p>${esc(nameOf(r.author))} · ${md(r.day)}</p><p class="sub">지우면 되돌릴 수 없어요.</p>`, async () => {
      await removeRow('daily_reports', r.id);
      if (r.author === me.id) { delete draft.daily[r.day]; keepDraft(); }
      return '삭제했어요.';
    });
  },
  removeNotice(el) {
    const n = notices.find(x => x.id === +el.dataset.id);
    openDialog('공지를 삭제할까요?', '삭제하기', `<p>'${esc(n.title)}' 공지가 지워지고 되돌릴 수 없어요.</p>`, async () => { await write('DELETE', 'notices', undefined, n.id); location.hash = 'notices'; });
  },
  tab: el => { tab = el.dataset.v; render(); },
  addTask: el => taskDialog(undefined, el.dataset.stage),
  editTask: el => taskDialog(tasks.find(t => t.id === +el.dataset.id)),
  async step(el) {
    const t = tasks.find(x => x.id === +el.dataset.id);
    // 누르는 즉시 바꿔 보여 주고, 저장에 실패하면 되돌린다
    const before = t.status, status = before === 'wait' ? 'doing' : before === 'doing' ? 'done' : 'doing';
    t.status = status;
    loadSeq++;
    render();
    try { await write('PATCH', 'tasks', { status }, t.id); }
    catch (e) { t.status = before; toast(explain(e)); }
    await refreshView();
  },
  async download(el) {
    const l = linkOf(el);
    try {
      const blob = await (await storage('GET', `authenticated/files/${l.path}`)).blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = l.file_name || 'file';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    } catch (e) { toast(explain(e)); }
  },
  addLink: el => linkDialog(null, +el.dataset.id),
  editLink: el => linkDialog(linkOf(el)),
  removeLink(el) {
    const l = linkOf(el);
    openDialog('자료를 삭제할까요?', '삭제하기', `<p>'${esc(l.title)}' ${l.path ? '파일이 지워지고 되돌릴 수 없어요.' : '링크가 지워져요. 원본 파일은 그대로 있어요.'}</p>`, async () => {
      if (l.path) await storage('DELETE', `files/${l.path}`).catch(() => {});
      await write('DELETE', 'links', undefined, l.id);
    });
  }
};

Object.assign(actions, {
  addPerson: () => openDialog('직원 추가', '추가', `<div class="group">
    ${required('이름', 'name', '', 40)}
    <label class="field">이메일<input type="email" name="email" autocomplete="off" placeholder="입력" required></label>
    <label class="field">임시 비밀번호<input type="password" name="password" minlength="8" maxlength="72" autocomplete="new-password" placeholder="8자 이상" required></label>
    <label class="field">권한<select name="role">${Object.entries(ROLES).map(([k, v]) => option(k, v, 'staff')).join('')}</select></label></div>
    <p class="sub">이메일과 임시 비밀번호를 직원에게 직접 알려 주세요. 안내 메일은 보내지 않아요.</p>`,
    d => staffAdmin({ action: 'create', ...d })),
  resetPassword(el) {
    const p = people.find(x => x.id === el.dataset.id);
    openDialog('비밀번호 재설정', '재설정', `<p>'${esc(p.name)}' 님에게 알려 줄 새 임시 비밀번호예요.</p><div class="group">
      <label class="field">임시 비밀번호<input type="password" name="password" autocomplete="new-password" minlength="8" maxlength="72" placeholder="8자 이상" required></label></div>`,
      async d => { await staffAdmin({ action: 'reset', id: p.id, password: d.password }); return '비밀번호를 바꿨어요.'; });
  },
  retirePerson(el) {
    const p = people.find(x => x.id === el.dataset.id);
    const open = tasks.filter(t => t.assignee === p.id && t.status !== 'done').length;
    const others = people.filter(x => x.active && x.id !== p.id);
    openDialog('퇴사 처리', '퇴사 처리하기', `<p>'${esc(p.name)}' 님은 더 이상 로그인할 수 없어요. 끝낸 일, 결재, 자료 기록은 남고 '복직'으로 되돌릴 수 있어요.</p>
      ${open ? `<div class="group"><label class="field">남은 일 ${open}건 넘겨받을 사람<select name="takeover">${others.map(x => option(x.id, x.name, me.id)).join('')}</select></label></div>` : ''}`,
      async d => { await staffAdmin({ action: 'retire', id: p.id, takeover: d.takeover }); return '퇴사 처리했어요.'; });
  },
  restorePerson(el) {
    const p = people.find(x => x.id === el.dataset.id);
    openDialog('복직', '복직시키기', `<p>'${esc(p.name)}' 님이 다시 로그인할 수 있어요.</p>`,
      async () => { await staffAdmin({ action: 'restore', id: p.id }); return '복직 처리했어요.'; });
  },
  removePerson(el) {
    const p = people.find(x => x.id === el.dataset.id);
    const linked = tasks.filter(t => t.assignee === p.id || t.created_by === p.id).length;
    const others = people.filter(x => x.active && x.id !== p.id);
    openDialog('직원 삭제', '삭제하기', `<p>'${esc(p.name)}' 님의 계정, 직원 정보, 사진, 관리 메모, 결재·업무보고 기록이 지워지고 <b>되돌릴 수 없어요.</b></p>
      <p class="sub">잠시 못 쓰게만 하려면 삭제하지 말고 '수정'에서 계정을 꺼 주세요.</p>
      ${linked ? `<div class="group"><label class="field">할 일 ${linked}건 넘겨받을 사람<select name="takeover">${others.map(x => option(x.id, x.name, me.id)).join('')}</select></label></div>` : ''}`,
      async d => {
        await staffAdmin({ action: 'delete', id: p.id, takeover: d.takeover });
        history.replaceState(null, '', '#admin');
      });
  },
  editPerson(el) {
    const p = people.find(x => x.id === el.dataset.id);
    const secret = secrets.find(x => x.id === p.id), self = p.id === me.id;
    // 관리자가 아닌 직원은 자기 것만, 직급·권한을 뺀 칸만 고친다(16_내프로필.sql)
    const mine = me.role !== 'admin';
    if (mine && !self) return;
    let photo = p.photo ?? null;
    const text = (label, name, value, max, type = 'text') => `<label class="field">${label}<input type="${type}" name="${name}" value="${esc(value ?? '')}" maxlength="${max}" placeholder="입력"></label>`;
    const group = (title, rows) => rows ? `<h3 class="group-title">${title}</h3><div class="group">${rows}</div>` : '';
    openDialog(mine ? '내 정보 수정' : '직원 수정', '저장', `
      ${sqlReady() ? `<div class="photo-pick"><div id="preview"></div><div class="actions">
        <input type="file" id="photo" accept="image/*"><label class="btn" for="photo">사진 고르기</label>
        <button class="btn btn-quiet" type="button" id="nophoto">사진 지우기</button></div></div>` : ''}
      ${group('기본 정보', required('이름', 'name', p.name, 40) + (sqlReady()
        ? text('부서', 'department', p.department, 40) + (mine ? '' : `<label class="field">직급(결재라인)<select name="job_title">${[...new Set(['', ...[...RANKS].reverse(), p.job_title ?? ''])].map(r => option(r, r || '없음', p.job_title ?? '')).join('')}</select></label>`) + text('연락처', 'phone', p.phone, 30, 'tel') : ''))}
      ${mine ? '<p class="sub">직급과 권한은 관리자가 정해요.</p>' : ''}
      ${group('권한', self ? '' : `<label class="field">권한<select name="role">${Object.entries(ROLES).map(([k, v]) => option(k, v, p.role)).join('')}</select></label>
        ${p.left_on ? '' : `<label class="field">계정<select name="active">${option('true', '사용', String(p.active))}${option('false', '끄기', String(p.active))}</select></label>`}`)}
      ${sqlReady() && !mine ? group('관리자만 보는 정보', `<label class="field">입사일<input type="date" name="hired_on" value="${esc(secret?.hired_on ?? '')}"></label>
        <label class="field">메모<textarea name="memo" maxlength="500">${esc(secret?.memo ?? '')}</textarea></label>`) : ''}`,
      async d => {
        if (mine) {
          const own = sqlReady() ? { p_department: d.department, p_phone: d.phone, p_photo: photo } : { p_department: '', p_phone: '', p_photo: null };
          await api('/rest/v1/rpc/update_my_profile', { method: 'POST', body: { p_name: d.name, ...own } })
            .catch(e => { if (e.code !== 'PGRST202') throw e; throw new Error('관리자에게 supabase/16_내프로필.sql 실행을 요청해 주세요.'); });
          photosAt = 0;
          return;
        }
        const body = { name: d.name };
        if (!self) Object.assign(body, { role: d.role }, p.left_on ? {} : { active: d.active === 'true' });
        if (sqlReady()) Object.assign(body, { department: d.department.trim(), job_title: d.job_title.trim(), phone: d.phone.trim(), photo });
        await write('PATCH', 'profiles', body, p.id);
        if (sqlReady()) await api('/rest/v1/profile_private', { method: 'POST', prefer: 'resolution=merge-duplicates', body: { id: p.id, hired_on: d.hired_on || null, memo: d.memo } });
      });
    // 직급을 고르면 권한도 맞춰 둔다. 관리자는 건드리지 않고, 다시 고를 수 있다
    const rankBox = $('#dlg-body [name=job_title]'), roleBox = $('#dlg-body [name=role]');
    if (rankBox && roleBox) rankBox.addEventListener('change', () => {
      const want = ['대표', '팀장'].includes(rankBox.value) ? 'lead' : 'staff';
      if (roleBox.value === 'admin' || roleBox.value === want) return;
      roleBox.value = want;
      $('#dlg-error').textContent = `직급에 맞춰 권한을 '${ROLES[want]}'(으)로 바꿨어요. 다시 고를 수 있어요.`;
    });
    if (!sqlReady()) return;
    const preview = () => $('#preview').innerHTML = avatar({ name: p.name, photo }, 'big');
    preview();
    $('#nophoto').onclick = () => { photo = null; $('#photo').value = ''; preview(); };
    $('#photo').onchange = async e => {
      if (!e.target.files[0]) return;
      $('#dlg-ok').disabled = true;
      $('#dlg-error').textContent = '';
      try { photo = await shrink(e.target.files[0]); preview(); }
      catch { $('#dlg-error').textContent = '이 사진은 읽을 수 없어요. JPG 나 PNG 로 올려 주세요.'; e.target.value = ''; }
      $('#dlg-ok').disabled = false;
    };
  }
});

Object.assign(actions, {
  pick: el => { picked = el.dataset.date; pickedEvent = +el.dataset.ev || 0; render(); },
  month(el) {
    month = new Date(month.getFullYear(), month.getMonth() + +el.dataset.v, 1);
    picked = ymd(month).slice(0, 7) === today().slice(0, 7) ? today() : ymd(month);
    render();
  },
  scope: el => { scope = el.dataset.v; render(); },
  retry: reload
});

main.addEventListener('click', async e => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  // 지난번 자료를 보여 주는 동안에는 새 자료가 온 뒤에 처리한다. 빈 칸을 저장해 덮어쓰지 않기 위해서다
  if (!fresh && el.dataset.act !== 'retry') {
    for (let current; loading && loading !== current;) await (current = loading).catch(() => {});
    if (!fresh) return toast('최신 자료를 받지 못했어요. 인터넷 연결을 확인해 주세요.');
  }
  actions[el.dataset.act](el);
});
main.addEventListener('input', e => {
  if (e.target.id === 'memo' || e.target.id === 'plan') { draft[e.target.id] = e.target.value; keepDraft(); }
  if (e.target.id === 'linkSearch') { linkSearch = e.target.value; $('#found').innerHTML = found(); }
  if (e.target.id !== 'search') return;
  search = e.target.value;
  const rows = [...main.querySelectorAll('[data-find]')];
  rows.forEach(li => li.hidden = !li.dataset.find.includes(search.trim().toLowerCase()));
  $('#none').hidden = rows.some(li => !li.hidden);
});
// 메뉴를 누르면 가진 자료로 바로 그리고, 새 자료는 뒤에서 받는다
// 휴대폰에서 다른 앱을 쓰다 돌아오거나 인터넷이 다시 연결되면 새 자료를 받는다
// 앱을 보면 아이콘의 알림 숫자를 지운다
// 앱을 닫거나 다른 앱으로 가도 보던 화면은 본 것이다
document.addEventListener('visibilitychange', () => { if (document.hidden && me?.active && !appBox.hidden) markPage(shownPage); });
function clearBadge() {
  if (document.hidden) return;
  navigator.clearAppBadge?.().catch(() => {});
  window.caches?.delete('novaris-badge').catch(() => {});
}
clearBadge();
navigator.serviceWorker?.getRegistration().then(r => r?.update()).catch(() => {});
const catchUp = () => { clearBadge(); if (!document.hidden && session && me?.active && !appBox.hidden) reload(true); };
document.addEventListener('visibilitychange', catchUp);
addEventListener('online', catchUp);
// 방금 받은 자료가 있으면 화면만 바꾼다(1분). 저장, 앱으로 돌아오기, 인터넷 재연결 때는 바로 다시 받는다
addEventListener('hashchange', () => {
  if (!me?.active || appBox.hidden) return;
  render();
  if (!fresh || loadError || Date.now() - loadedAt > 60000) reload(true);
});

// ---------- 일정: 달력, 회의·외근·휴가 ----------
// events 가 null 이면 supabase/07_일정.sql 을 아직 적용하지 않은 것이다. 그때는 할 일 마감만 보여 준다
const EVENT_KINDS = ['회의', '외근', '휴가', '기타'];
const EVENT_BADGE = { 회의: 'b-doing', 외근: 'b-check', 휴가: 'b-done', 기타: 'b-wait' };

const period = (from, to) => from === to ? md(from) : `${md(from)} ~ ${md(to)}`;
const eventsOn = key => (events ?? []).filter(e => e.start_date <= key && key <= e.end_date)
  .sort((a, b) => (a.start_time ?? '').localeCompare(b.start_time ?? ''));
// 참석자는 직급순(대표·팀장·과장·대리·사원, 그 밖), 같으면 이름순
const rankOrder = id => { const at = RANKS.indexOf(people.find(p => p.id === id)?.job_title); return at < 0 ? RANKS.length : at; };
const attendeesOf = e => e.attendees.filter(id => people.some(p => p.id === id)).sort((a, b) => rankOrder(a) - rankOrder(b) || nameOf(a).localeCompare(nameOf(b), 'ko'));
const whoOf = e => attendeesOf(e).map(nameOf).join(', ');
const eventTitle = e => e.kind === '휴가' && whoOf(e) ? `${whoOf(e)} 휴가` : e.title;
const eventTime = e => !e.start_time ? '' : e.end_time ? `${e.start_time.slice(0, 5)}~${e.end_time.slice(0, 5)}` : `${e.start_time.slice(0, 5)}부터`;
// 승인된 휴가는 고치지 않고, 취소(삭제)만 팀장·관리자가 한다
const canEditEvent = e => !e.approval_id && (manager() || e.created_by === me.id);

// 참석자마다 성이 든 색 원 하나. 색은 먼저 등록한 직원부터 차례로 정해 바뀌지 않는다. 참석자가 없으면 '팀'
let pickedEvent = 0;
const whoColor = id => [...people].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || a.id.localeCompare(b.id)).findIndex(p => p.id === id) % 8;
function whoDots(e, attrs = '') {
  const ids = attendeesOf(e);
  const dot = (cls, letter, name) => `<span class="who ${cls}" title="${esc(`${name} · ${e.title}`)}" ${attrs}>${esc(letter)}</span>`;
  return ids.length ? ids.map(id => dot(`who-${whoColor(id)}`, nameOf(id).slice(0, 1), nameOf(id))).join('') : dot('who-team', '팀', '팀 전체');
}

// ----- 장비·차량 예약 (14_책임자_예약.sql) -----
const resourceNames = ids => (resources ?? []).filter(r => ids?.includes(r.id)).map(r => r.name);
// 시각이 없으면 하루 종일로 본다. 끝나는 때와 시작하는 때가 같으면 겹치지 않는다
const bookedAt = (date, time, whole) => `${date} ${time?.slice(0, 5) || whole}`;
function bookingClash(next, id) {
  for (const e of events) {
    if (e.id === id || !(bookedAt(e.start_date, e.start_time, '00:00') < bookedAt(next.end_date, next.end_time, '24:00')
      && bookedAt(next.start_date, next.start_time, '00:00') < bookedAt(e.end_date, e.end_time, '24:00'))) continue;
    const [name] = resourceNames(next.resources.filter(r => e.resources?.includes(r)));
    if (name) return `${name}은(는) 그 시간에 '${eventTitle(e)}' 일정에 잡혀 있어요.`;
  }
  return '';
}

function eventRow(e) {
  const action = canEditEvent(e) ? `<button class="btn btn-quiet" data-act="editEvent" data-id="${e.id}" aria-label="${esc(eventTitle(e))} 수정">수정</button>`
    : e.approval_id && manager() ? `<button class="btn btn-quiet" data-act="removeEvent" data-id="${e.id}" aria-label="${esc(eventTitle(e))} 삭제">삭제</button>` : '';
  const names = attendeesOf(e).map(nameOf);
  return `<li class="event ${e.id === pickedEvent ? 'on' : ''}" data-event="${e.id}"><div class="grow"><strong class="event-title">${esc(eventTitle(e))}</strong>${newTag('events', e.id)}
      <dl class="event-info"><dt>기간</dt><dd class="event-when">${esc([period(e.start_date, e.end_date), eventTime(e)].filter(Boolean).join(' '))}</dd>
      <dt>참석</dt><dd>${(names.length ? names : ['팀 전체']).map(n => `<span class="person">${esc(n)}</span>`).join('')}</dd>${resourceNames(e.resources).length ? `<dt>장비</dt><dd>${resourceNames(e.resources).map(n => `<span class="person">${esc(n)}</span>`).join('')}</dd>` : ''}</dl></div>
    <span class="badge ${EVENT_BADGE[e.kind]}">${e.kind}</span>${action}</li>`;
}

// 홈: 오늘 일정과 자리에 없는 사람
const todayCard = () => events ? `<section class="card" data-go="schedule">${goTitle('schedule', `오늘 일정 ${eventsOn(today()).length}`)}${newest(eventsOn(today()), e => eventRow(e), '오늘은 잡힌 일정이 없어요.')}</section>` : '';

views.schedule = () => {
  const y = month.getFullYear(), m = month.getMonth();
  const mine = scope === 'mine';
  const shown = tasks.filter(t => !mine || t.assignee === me.id);
  const visible = e => !mine || !e.attendees.length || e.attendees.includes(me.id) || e.created_by === me.id;
  const first = new Date(y, m, 1).getDay();
  const weeks = Math.ceil((first + new Date(y, m + 1, 0).getDate()) / 7);
  let cells = ['일', '월', '화', '수', '목', '금', '토'].map(d => `<div class="dow">${d}</div>`).join('');
  for (let i = 0; i < weeks * 7; i++) {
    const date = new Date(y, m, i - first + 1), key = ymd(date);
    if (date.getMonth() !== m) { cells += '<div></div>'; continue; }
    const own = eventsOn(key).filter(visible);
    const dots = own.map(e => whoDots(e, `data-act="pick" data-date="${key}" data-ev="${e.id}"`)).join('');
    const due = shown.filter(t => t.due === key);
    cells += `<button class="day ${key === today() ? 'today' : ''}" data-act="pick" data-date="${key}" aria-pressed="${key === picked}" aria-label="${md(key)}, ${own.length + due.length}건">
      <span class="num">${date.getDate()}</span>${dots ? `<span class="whos">${dots}</span>` : ''}${due.slice(0, 2).map(t => `<span class="ev">${esc(t.title)}</span>`).join('')}
      ${due.length > 2 ? `<span class="ev">외 ${due.length - 2}건</span>` : ''}${due.length ? `<span class="dots">${due.length}건</span>` : ''}</button>`;
  }
  // 제목 줄이 좁아지거나 화면이 길어지지 않게 달력 제목 줄에 둔다
  const stock = events && resources && manager() ? '<button class="btn btn-quiet" data-act="resources">장비·차량</button>' : '';
  // 할 일은 과업 화면에서 지시한다. 일정에는 마감일만 보인다
  const actionsBar = events ? '<button class="btn btn-primary" data-act="addEvent">일정 추가</button>' : '';
  const hint = !events && me.role === 'admin' ? '<p class="sunken">회의·외근·휴가 일정을 쓰려면 supabase/07_일정.sql 을 먼저 실행해 주세요.</p>' : '';
  return head('일정', events ? '<span class="desc">일정과 할 일 마감을 함께 보여 줍니다</span>' : '<span class="desc">마감일 기준으로 보여 줍니다</span>', actionsBar) + hint +
    `<div class="toolbar">
      <button class="btn" data-act="scope" data-v="all" aria-pressed="${!mine}">팀 전체</button>
      <button class="btn" data-act="scope" data-v="mine" aria-pressed="${mine}">내 것</button>
    </div><div class="split">
      <section class="card">
        <div class="cal-head"><h2>${y}년 ${m + 1}월</h2>${stock}
          <button class="btn btn-quiet" data-act="month" data-v="-1">이전</button>
          <button class="btn btn-quiet" data-act="month" data-v="1">다음</button></div>
        <div class="cal">${cells}</div>
      </section>
      <section class="card"><h2>${md(picked)}</h2>
        ${events ? `<h3 class="group-title">일정</h3>${eventPages(eventsOn(picked).filter(visible))}<h3 class="group-title field">할 일 마감</h3>` : ''}
        ${list(shown.filter(t => t.due === picked).map(taskRow), '이날 마감인 일이 없어요.')}</section>
    </div>`;
};

function eventDialog(e) {
  const kinds = EVENT_KINDS.filter(k => manager() || k !== '휴가');
  const day = page() === 'schedule' ? picked : today();
  const attending = e?.attendees ?? [];
  const who = people.filter(p => p.active || attending.includes(p.id));
  const stock = resources ?? [], booked = e?.resources ?? [];
  const input = (label, name, type, value, need = '') => `<label class="field">${label}<input type="${type}" name="${name}" value="${esc(value ?? '')}" ${need}></label>`;
  openDialog(e ? '일정 수정' : '일정 추가', '저장', `<div class="group">
    <label class="field">종류<select name="kind">${kinds.map(k => option(k, k, e?.kind)).join('')}</select></label>
    ${required('제목', 'title', e?.title ?? '', 100)}
    ${input('시작일', 'start_date', 'date', e?.start_date ?? day, 'required')}
    ${input('끝나는 날', 'end_date', 'date', e?.end_date ?? day, 'required')}
    ${input('시작 시각', 'start_time', 'time', e?.start_time?.slice(0, 5))}
    ${input('끝 시각', 'end_time', 'time', e?.end_time?.slice(0, 5))}</div>
    <h3 class="group-title">참석자 (고르지 않으면 팀 전체)</h3>
    <div class="group checks people">${who.map(p => `<label><input type="checkbox" value="${esc(p.id)}" ${attending.includes(p.id) ? 'checked' : ''}>${esc(p.name)}</label>`).join('')}</div>
    ${stock.length ? `<h3 class="group-title">장비·차량</h3>
    <div class="group checks stock">${stock.map(r => `<label><input type="checkbox" value="${r.id}" ${booked.includes(r.id) ? 'checked' : ''}>${esc(r.name)}</label>`).join('')}</div>` : ''}
    ${e ? '<p><button class="btn btn-danger" type="button" id="remove">삭제</button></p>' : ''}`,
    async d => {
      if (d.end_date < d.start_date) throw new Error('끝나는 날이 시작일보다 빨라요.');
      if (d.end_time && !d.start_time) throw new Error('시작 시각도 적어 주세요.');
      if (d.end_time && d.start_date === d.end_date && d.end_time < d.start_time) throw new Error('끝 시각이 시작 시각보다 빨라요.');
      const checked = box => [...document.querySelectorAll(`#dlg-body .${box} input:checked`)].map(i => i.value);
      const row = { kind: d.kind, title: d.title.trim(), start_date: d.start_date, end_date: d.end_date, start_time: d.start_time || null, end_time: d.end_time || null, attendees: checked('people') };
      if (resources) {
        row.resources = checked('stock').map(Number);
        const clash = bookingClash(row, e?.id);
        if (clash) throw new Error(clash);
      }
      await write(e ? 'PATCH' : 'POST', 'events', row, e?.id);
    });
  const from = $('#dlg-body [name=start_date]'), to = $('#dlg-body [name=end_date]');
  from.onchange = () => { if (to.value < from.value) to.value = from.value; };
  const remove = $('#remove');
  if (remove) remove.onclick = () => { dialog.close(); removeEventDialog(e); };
}

function removeEventDialog(e) {
  openDialog('일정을 삭제할까요?', '삭제하기', `<p>'${esc(eventTitle(e))}' 일정(${period(e.start_date, e.end_date)})이 지워지고 되돌릴 수 없어요.</p>
    ${e.approval_id ? '<p class="sub">결재 기록은 남아요(휴가 취소). 다시 올리려면 휴가를 새로 신청해야 해요.</p>' : ''}`, () => write('DELETE', 'events', undefined, e.id));
}

function resourceDialog() {
  openDialog('장비·차량 관리', '저장', `${resources.length ? `<h3 class="group-title">지울 것을 고르세요</h3>
    <div class="group checks">${resources.map(r => `<label><input type="checkbox" value="${r.id}">${esc(`${r.name} (${r.kind})`)}</label>`).join('')}</div>` : ''}
    <div class="group"><label class="field">새 이름<input name="name" maxlength="40" placeholder="예: 스타렉스 12가3456"></label>
    <label class="field">종류<select name="kind">${option('장비', '장비')}${option('차량', '차량')}</select></label></div>`,
    async d => {
      const gone = [...document.querySelectorAll('#dlg-body .checks input:checked')].map(i => +i.value), name = d.name.trim();
      if (!gone.length && !name) throw new Error('새 이름을 적거나 지울 것을 골라 주세요.');
      if (resources.some(r => r.name === name)) throw new Error('같은 이름이 이미 있어요.');
      for (const id of gone) await write('DELETE', 'resources', undefined, id);
      if (name) await write('POST', 'resources', { kind: d.kind, name });
    });
}

// 휴대폰에서는 그날 일정을 한 장씩 옆으로 넘겨 본다. 다시 그려도 보던 장을 유지한다
const pageLabel = (at, all) => `${at + 1} / ${all} · 옆으로 밀어 보기`;
function eventPages(items) {
  if (!items.length) return list([], '이날 일정이 없어요.');
  const at = Math.max(0, items.findIndex(e => e.id === pickedEvent));
  return `<ul class="rows pager">${items.map(eventRow).join('')}</ul>${items.length > 1 ? `<p class="pager-at sub">${pageLabel(at, items.length)}</p>` : ''}`;
}
main.addEventListener('scroll', e => {
  const box = e.target;
  if (!box.matches?.('.pager') || !box.clientWidth || box.scrollWidth <= box.clientWidth) return;
  const at = Math.round(box.scrollLeft / box.clientWidth), shown = box.children[at];
  if (!shown) return;
  pickedEvent = +shown.dataset.event;
  const label = box.nextElementSibling;
  if (label) label.textContent = pageLabel(at, box.children.length);
}, true);
new MutationObserver(() => {
  const box = main.querySelector('.pager'), row = box?.querySelector(`[data-event="${pickedEvent}"]`);
  if (row) box.scrollLeft = [...box.children].indexOf(row) * box.clientWidth;
}).observe(main, { childList: true });

const eventOf = el => events.find(e => e.id === +el.dataset.id);
Object.assign(actions, {
  addEvent: () => eventDialog(),
  resources: () => resourceDialog(),
  editEvent: el => eventDialog(eventOf(el)),
  removeEvent: el => removeEventDialog(eventOf(el)),
});

// ---------- 휴가 신청의 날짜 칸 ----------
const leaveFields = a => `<label class="field leave">시작일<input type="date" name="leave_from" value="${a?.leave_from ?? ''}"></label>
  <label class="field leave">끝나는 날<input type="date" name="leave_to" value="${a?.leave_to ?? ''}"></label>`;
// 휴가일 때만 날짜 칸을 보여 주고 꼭 적게 한다
function bindLeave(isLeave) {
  const fields = [...document.querySelectorAll('#dlg-body .leave')];
  if (!fields.length) return;
  const [from, to] = fields.map(f => f.querySelector('input'));
  fields.forEach(f => { f.hidden = !isLeave; f.querySelector('input').required = isLeave; });
  from.onchange = () => { if (!to.value || to.value < from.value) to.value = from.value; };
}
// 그 기간에 휴가로 올라간 일정
const offOn = (from, to) => (events ?? []).filter(e => e.kind === '휴가' && e.start_date <= to && from <= e.end_date);
// 같은 사람이 같은 날에 휴가를 두 번 올리지 못하게 한다. 지운 휴가는 일정에 없으므로 다시 올릴 수 있다
function leaveClash(from, to, who, skip) {
  if ((approvals ?? []).some(a => a.id !== skip && a.requester === who && a.kind === '휴가' && a.status === 'wait' && a.leave_from && a.leave_from <= to && from <= a.leave_to)) return '그 날짜에 이미 올린 휴가 신청이 있어요.';
  return offOn(from, to).some(e => e.attendees.includes(who)) ? '그 날짜는 이미 휴가예요.' : '';
}
function checkLeave(d) {
  if (d.leave_to < d.leave_from) throw new Error('끝나는 날이 시작일보다 빨라요.');
  if ((Date.parse(d.leave_to) - Date.parse(d.leave_from)) / 864e5 > 365) throw new Error('휴가는 1년 안으로 적어 주세요.');
}

// ---------- 과업: 목록, 상세, 업무 지시 ----------
// comments 가 null 이면 supabase/08_과업상세.sql 을 아직 적용하지 않은 것이다. 그때는 설명과 댓글을 숨긴다
// 진행 기록은 화면에 보여 주지 않는다. 서버에는 남고, 할 일에 단 댓글만 보여 준다
const projectIdInHash = () => page() === 'projects' ? +location.hash.split('/')[1] || 0 : 0;
const currentProject = () => projects.find(p => p.id === projectIdInHash());
const when = time => { const d = new Date(time); return `${md(ymd(d))} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const talkCount = taskId => (comments ?? []).filter(c => c.task_id === taskId && !c.auto).length;

function commentRow(c) {
  const meta = [c.author ? nameOf(c.author) : '', when(c.created_at)].filter(Boolean).join(' · ');
  const remove = manager() || c.author === me.id;
  return `<li><div class="grow"><span class="pre">${esc(c.body)}</span>${newTag('comments', c.id)}<span class="sub">${esc(meta)}</span></div>
    ${remove ? `<button class="btn btn-quiet" type="button" data-act="removeComment" data-id="${c.id}" aria-label="${esc(c.body.slice(0, 30))} 삭제">삭제</button>` : ''}</li>`;
}

// ----- 진행 단계 (12_과업단계.sql) -----
// 적용 전에는 과업에 stages 칸이 없다. 과업이 하나도 없으면 알 수 없어 적용한 것으로 본다
const stagesReady = () => !projects.length || projects[0].stages !== undefined;
const DEFAULT_STAGES = ['착수', '자료수집', '현장조사', '분석·보고서', '검토', '납품'];
const stagesOf = p => p.stages ?? [];
const stageNow = p => Math.min(p.stage ?? 0, stagesOf(p).length);
const openTasks = p => tasks.filter(t => t.project_id === p.id && t.status !== 'done');
// 마지막 단계를 지났어도 끝내지 않은 할 일이 있으면 완료가 아니다
const stageName = p => stagesOf(p)[stageNow(p)] ?? (openTasks(p).length ? '마무리 필요' : '완료');
const tasksIn = (p, name) => tasks.filter(t => t.project_id === p.id && t.stage === name);
// 끝낸 단계에, 지금 단계에서 끝낸 할 일의 몫을 더한다
function progressOf(p) {
  const all = stagesOf(p).length, now = stageNow(p);
  const own = now < all ? tasksIn(p, stagesOf(p)[now]) : [];
  const value = Math.floor((now + (own.length ? own.filter(t => t.status === 'done').length / own.length : 0)) / all * 100);
  return now >= all && openTasks(p).length ? 99 : value;
}
// 과업 마감일이 지났거나, 마감이 지난 할 일이 남아 있으면 지연
const isLate = p => !finished(p) && ((!!p.ends_on && p.ends_on < today()) || openTasks(p).some(t => t.due < today()));
function dueText(p) {
  if (!p.ends_on || finished(p)) return '';
  const days = Math.round((Date.parse(p.ends_on) - Date.parse(today())) / 864e5);
  return days > 0 ? `마감 ${days}일 남음` : days ? `마감 ${-days}일 지남` : '오늘 마감';
}
const progressBar = p => `<progress max="100" value="${progressOf(p)}" aria-label="진행률"></progress>`;

function stageCards(p, own) {
  const names = stagesOf(p), now = stageNow(p);
  const add = name => p.archived || !participates(p) ? '' : `<button class="btn" data-act="addTask" data-stage="${esc(name)}">할 일 추가</button>`;
  const card = (title, rows, button, cls = '') => `<section class="card ${cls}"><div class="cal-head"><h2>${title}</h2>${button}</div>${list(rows.map(taskRow), '할 일이 없어요.')}</section>`;
  const other = own.filter(t => !names.includes(t.stage));
  const moves = (manager() || owns(p)) && !p.archived ? `<div class="dlg-actions">${now ? `<button class="btn" data-act="moveStage" data-id="${p.id}" data-v="-1">이전 단계로</button>` : ''}
    ${now < names.length ? `<button class="btn btn-primary" data-act="moveStage" data-id="${p.id}" data-v="1">${now === names.length - 1 ? '과업 완료' : '다음 단계로'}</button>` : ''}</div>` : '';
  if (isWide()) return wideDetail(p, own, { names, now, add, card, other, moves });
  const stages = `<div class="grid stage-grid">${names.map((n, i) => { const rows = tasksIn(p, n); return card(`${i + 1}. ${esc(n)} ${rows.filter(t => t.status === 'done').length} / ${rows.length}`, rows, add(n), i === now ? 'current' : ''); }).join('')}
      ${other.length ? card(`단계 없음 ${other.length}`, other, '') : ''}</div>`;
  return `<section class="card field"><div class="cal-head"><h2>${esc(stageName(p))}${now < names.length ? ' 단계' : ''} · ${progressOf(p)}%</h2>${isLate(p) ? '<span class="badge b-check">지연</span>' : ''}</div>
      ${progressBar(p)}<ol class="stages">${names.map((n, i) => `<li class="${i < now ? 'done' : i === now ? 'now' : ''}">${i < now ? '✓ ' : ''}${esc(n)}</li>`).join('')}</ol>${moves}</section>
    ${staffSection(p)}${fold(p, '단계별로 보기', stages)}`;
}

// ----- 직원별 업무와 지시 (17_참여자.sql). PC 는 번호가 붙은 단계 줄을 쓴다 -----
const lateDays = t => t.status === 'done' ? 0 : Math.max(0, Math.round((Date.parse(today()) - Date.parse(t.due)) / 864e5));
const doneLast = (a, b) => (a.status === 'done') - (b.status === 'done') || a.due.localeCompare(b.due) || a.id - b.id;
const membersReady = () => !!projects.length && projects[0].members !== undefined;
const memberToggled = new Map(); // 직원 상자를 펼치거나 접은 것
let ordering = ''; // 지시 칸이 열린 '과업:직원'

// 책임자, 정해 둔 참여자, 할 일을 맡은 사람
function membersOf(p) {
  const ids = new Set([p.owner, ...Object.keys(p.members ?? {}), ...tasks.filter(t => t.project_id === p.id).map(t => t.assignee)]);
  return people.filter(x => ids.has(x.id)).sort((a, b) => (b.id === p.owner) - (a.id === p.owner));
}

function orderRow(t) {
  const next = t.status === 'wait' ? '시작' : t.status === 'doing' ? '완료' : '다시 열기';
  const late = lateDays(t);
  const last = (comments ?? []).find(c => c.task_id === t.id && !c.auto);
  return `<li class="order s-${t.status}"><span class="badge ${late ? 'b-fail' : STATUS[t.status][1]}">${late ? '지연' : STATUS[t.status][0]}</span>
    <span><span class="order-title">${esc(t.title)}${newTag('tasks', t.id)}</span>${t.stage ? `<span class="sub">${esc(t.stage)}</span>` : ''}${last ? `<span class="sub order-note">${esc(nameOf(last.author))}: ${esc(last.body)}</span>` : ''}</span>
    <span class="order-due${late ? ' late' : ''}">${md(t.due)}${late ? ` · ${late}일 지남` : ''}</span>
    <span class="order-acts">${canEdit(t) ? `<button class="btn" data-act="step" data-id="${t.id}" aria-label="${esc(t.title)} ${next}">${next}</button>
    <button class="btn btn-quiet" data-act="editTask" data-id="${t.id}" aria-label="${esc(t.title)} 수정">수정</button>` : ''}
    ${comments ? `<button class="btn btn-quiet" data-act="talk" data-id="${t.id}" aria-label="${esc(t.title)} 댓글">댓글${talkCount(t.id) ? ` ${talkCount(t.id)}` : ''}</button>` : ''}</span></li>`;
}

function memberCard(p, who) {
  const key = `${p.id}:${who.id}`;
  const rows = tasks.filter(t => t.project_id === p.id && t.assignee === who.id).sort(doneLast);
  const done = rows.filter(t => t.status === 'done').length, late = rows.filter(t => lateDays(t)).length;
  const doing = rows.find(t => t.status === 'doing');
  const [state, cls] = late ? [`지연 ${late}건`, 'late'] : !rows.length ? ['지시 없음', ''] : done === rows.length ? ['모두 완료', 'ok'] : [doing ? `${doing.title} 중` : '시작 전', ''];
  const role = [who.id === p.owner && '책임', p.members?.[who.id]].filter(Boolean).join(' · ');
  // 팀장·관리자·책임자는 누구에게나, 직원은 자기에게만 넣을 수 있다
  const boss = manager() || owns(p), can = !p.archived && who.active && (boss || who.id === me.id);
  const value = draft.order[key] ?? {};
  const form = can && ordering === key ? `<form class="order-form" data-key="${key}">
      <input name="title" maxlength="200" required placeholder="${esc(who.name)} 님에게 지시할 내용" aria-label="지시할 내용" value="${esc(value.title ?? '')}">
      <label>마감 <input type="date" name="due" required value="${esc(value.due ?? today())}"></label>
      <button class="btn btn-primary">보내기</button></form>` : '';
  const open = memberToggled.get(key) ?? done < rows.length;
  return `<section class="card member" data-member="${who.id}">
    <div class="member-head"><button type="button" class="member-name" data-act="member" data-v="${key}" aria-expanded="${open}"><strong>${esc(who.name)}</strong>${role ? `<span class="sub">${esc(role)}</span>` : ''}</button>
      <div class="member-state"><div><span class="${cls}">${esc(state)}</span><span>${done} / ${rows.length} 완료</span></div><progress max="${rows.length || 1}" value="${done}" aria-label="${esc(who.name)} 진행"></progress></div>
      ${can ? `<button class="btn" data-act="order" data-v="${key}" aria-expanded="${ordering === key}">${boss ? '업무 지시' : '할 일 추가'}</button>` : '<span></span>'}</div>
    ${isWide() ? '' : form}
    ${open && rows.length ? `<ul class="rows">${rows.map(orderRow).join('')}</ul>` : ''}
    ${isWide() ? form : ''}</section>`;
}

function staffSection(p) {
  const who = membersOf(p);
  const invite = manager() && !p.archived ? `<button class="btn" data-act="members" data-id="${p.id}">참여자 설정</button>` : '';
  return `<div class="member-title"><h2>직원별 업무</h2>${invite}</div>
    ${who.length ? who.map(x => memberCard(p, x)).join('') : '<p class="sunken">참여자가 없어요. 참여자 설정에서 골라 주세요.</p>'}`;
}
const fold = (p, title, body) => `<details class="pj-others" data-more="all-${p.id}" ${opened.has(`all-${p.id}`) ? 'open' : ''}><summary>${title}</summary>${body}</details>`;

function wideDetail(p, own, { names, now, add, card, other, moves }) {
  const count = rows => `${rows.filter(t => t.status === 'done').length} / ${rows.length}`;
  const steps = names.map((n, i) => `<li class="${i < now ? 'done' : i === now ? 'now' : ''}">${i < now ? '✓' : i + 1} ${esc(n)}${i === now ? `<span>지금 · ${count(tasksIn(p, n))}</span>` : ''}</li>`).join('');
  const top = names.length ? `<section class="card field"><div class="cal-head"><h2>${esc(stageName(p))}${now < names.length ? ' 단계' : ''} · ${progressOf(p)}%</h2>${isLate(p) ? '<span class="badge b-check">지연</span>' : ''}${dueBadge(p)}</div>
      <ol class="stages steps">${steps}</ol>${moves}</section>` : '';
  const all = names.length
    ? `<div class="grid stage-grid">${names.map((n, i) => card(`${i + 1}. ${esc(n)} ${count(tasksIn(p, n))}`, tasksIn(p, n), add(n), i === now ? 'current' : '')).join('')}
      ${other.length ? card(`단계 없음 ${other.length}`, other, '') : ''}</div>`
    : `<section class="card field"><div class="cal-head"><h2>할 일 ${own.length}</h2>${p.archived || !participates(p) ? '' : '<button class="btn" data-act="addTask">할 일 추가</button>'}</div>${list(own.map(taskRow), '아직 할 일이 없어요.')}</section>`;
  return `${top}${staffSection(p)}${fold(p, names.length ? '단계별로 보기' : '할 일 전체 보기', all)}`;
}

const DUTIES = ['총괄', '자료수집', '현장조사', '사진 정리', '도면 작성', '보고서 작성', '검토', '납품'];
// '+' 는 직접 입력
function rolePick(x, now = '') {
  const picked = !now || DUTIES.includes(now) ? now : '+';
  return `<select data-role="${esc(x.id)}" aria-label="${esc(x.name)} 맡은 일">${[['', '없음'], ...DUTIES.map(r => [r, r]), ['+', '+ 직접 입력']].map(([v, l]) => option(v, l, picked)).join('')}</select>
    <input data-custom="${esc(x.id)}" maxlength="40" placeholder="맡은 일 직접 입력" aria-label="${esc(x.name)} 맡은 일 직접 입력" value="${esc(picked === '+' ? now : '')}" ${picked === '+' ? '' : 'hidden'}>`;
}

function membersDialog(p) {
  if (!membersReady()) return toast('supabase/17_참여자.sql 을 먼저 실행해 주세요.');
  const fixed = new Set([p.owner, ...tasks.filter(t => t.project_id === p.id).map(t => t.assignee)]);
  const rows = people.filter(x => x.active).map(x => {
    const on = fixed.has(x.id) || x.id in p.members;
    return `<div class="member-pick"><label><input type="checkbox" value="${esc(x.id)}" ${on ? 'checked' : ''} ${fixed.has(x.id) ? 'disabled' : ''}>${esc(x.name)}</label>
      ${rolePick(x, p.members[x.id])}</div>`;
  }).join('');
  openDialog('참여자 설정', '저장', `<div class="group">${rows}</div><p class="sub">책임자와 할 일을 맡은 사람은 저절로 참여자예요.</p>`, async () => {
    const members = {};
    for (const box of document.querySelectorAll('#dlg-body .member-pick input[type=checkbox]')) {
      const pick = document.querySelector(`#dlg-body [data-role="${box.value}"]`).value;
      const role = pick === '+' ? document.querySelector(`#dlg-body [data-custom="${box.value}"]`).value.trim() : pick;
      if (box.checked && (!box.disabled || role)) members[box.value] = role;
    }
    await write('PATCH', 'projects', { members }, p.id);
  });
  for (const select of document.querySelectorAll('#dlg-body select[data-role]')) select.onchange = () => {
    const input = document.querySelector(`#dlg-body [data-custom="${select.dataset.role}"]`);
    input.hidden = select.value !== '+';
    if (!input.hidden) input.focus();
  };
}

async function sendOrder(form) {
  const key = form.dataset.key, [id, assignee] = key.split(':'), p = projects.find(x => x.id === +id);
  const title = form.elements.title.value.trim(), due = form.elements.due.value;
  if (!title || !due) return toast('내용과 마감일을 적어 주세요.');
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    const row = await write('POST', 'tasks', { project_id: p.id, title, assignee, due, status: 'wait', ...(stagesReady() && { stage: stagesOf(p)[stageNow(p)] ?? null }) });
    if (assignee !== me.id) notify('task', row.id);
    delete draft.order[key];
    ordering = '';
    memberToggled.set(key, true);
    toast('지시했어요.');
  } catch (e) { toast(explain(e)); }
  await refreshView();
}

// 할 일 창의 단계 고르기. 과업을 바꾸면 그 과업의 단계로 바뀐다
function bindStage(t, wanted) {
  const project = $('#dlg-body [name=project_id]'), select = $('#dlg-body [name=stage]');
  const fill = () => {
    const p = projects.find(x => x.id === +project.value), names = stagesOf(p ?? {});
    const value = t && t.project_id === p?.id ? t.stage ?? '' : wanted ?? (p ? stagesOf(p)[stageNow(p)] ?? '' : '');
    select.closest('label').hidden = !names.length;
    select.innerHTML = ['', ...names].map(n => option(n, n || '없음', value)).join('');
  };
  project.onchange = fill;
  fill();
}

// 옛 이름 → 새 이름. 없어진 이름과 새로 생긴 이름의 수가 같으면 차례대로 짝짓고,
// 다르면(이름 바꾸기와 추가·삭제를 함께 한 경우) 같은 자리에 새 이름이 온 것만 짝짓는다. 나머지는 지운 것으로 본다
function renamedStages(before, after) {
  const gone = before.filter(n => !after.includes(n)), added = after.filter(n => !before.includes(n));
  const pairs = gone.length === added.length ? gone.map((n, i) => [n, added[i]])
    : gone.map(n => [n, after[before.indexOf(n)]]).filter(([, to]) => added.includes(to));
  return new Map(pairs);
}

function projectDialog(p) {
  const field = (label, name, type, value, extra = '') => `<label class="field">${label}<input type="${type}" name="${name}" value="${esc(value ?? '')}" ${extra}></label>`;
  const stageFields = stagesReady() ? `${field('발주처', 'client', 'text', p?.client, 'maxlength="100" placeholder="선택"')}
    ${field('시작일', 'starts_on', 'date', p?.starts_on)}${field('마감일', 'ends_on', 'date', p?.ends_on)}
    <label class="field">책임자<select name="owner">${[{ id: '', name: '없음' }, ...people.filter(x => x.active || x.id === p?.owner)].map(x => option(x.id, x.name, p?.owner ?? (p ? '' : me.id))).join('')}</select></label>
    <label class="field">단계<textarea name="stages" rows="6" maxlength="600" placeholder="한 줄에 하나씩">${esc((p ? stagesOf(p) : DEFAULT_STAGES).join('\n'))}</textarea></label>` : '';
  openDialog(p ? '과업 수정' : '과업 등록', p ? '저장' : '등록', `<div class="group">${required('과업 이름', 'name', p?.name ?? '', 100)}${stageFields}${descriptionField(p?.description ?? '')}
    ${p ? `<label class="field">상태<select name="archived">${option('false', '진행', String(p.archived))}${option('true', '보관', String(p.archived))}</select></label>` : ''}</div>
    ${stagesReady() ? '<p class="sub">단계는 한 줄에 하나씩 적어요. 순서대로 진행해요.</p>' : ''}
    ${p && me.role === 'admin' ? '<p><button class="btn btn-danger" type="button" id="removeProject">과업 삭제</button></p>' : ''}`,
    async d => {
      const body = { ...d, ...(p && { archived: d.archived === 'true' }) };
      let renamed = new Map();
      if (stagesReady()) {
        const names = [...new Set(d.stages.split('\n').map(n => n.trim()).filter(Boolean))];
        if (names.length > 20 || names.some(n => n.length > 40)) throw new Error('단계는 20개까지, 이름은 40자까지예요.');
        if (d.starts_on && d.ends_on && d.ends_on < d.starts_on) throw new Error('마감일이 시작일보다 빨라요.');
        if (p) renamed = renamedStages(stagesOf(p), names);
        Object.assign(body, { stages: names, starts_on: d.starts_on || null, ends_on: d.ends_on || null, owner: d.owner || null });
        if (p) {
          // 순서를 바꾸거나 끼워 넣어도 지금 단계를 그대로 가리키게 한다
          const current = stagesOf(p)[stageNow(p)], at = names.indexOf(renamed.get(current) ?? current);
          body.stage = stageNow(p) >= stagesOf(p).length && stagesOf(p).length ? names.length : at >= 0 ? at : Math.min(stageNow(p), names.length);
        }
      }
      await write(p ? 'PATCH' : 'POST', 'projects', body, p?.id);
      // 할 일은 단계를 이름으로 기억하므로, 이름을 바꾼 단계의 할 일도 새 이름으로 옮긴다
      for (const t of tasks.filter(t => t.project_id === p?.id && renamed.has(t.stage))) await write('PATCH', 'tasks', { stage: renamed.get(t.stage) }, t.id);
    });
  const remove = $('#removeProject');
  if (remove) remove.onclick = () => { dialog.close(); removeProjectDialog(p); };
}

// 반복되는 과업: 단계와 할 일을 그대로 새 과업에 옮겨 담는다. 마감일은 시작일이 달라진 만큼 함께 옮긴다
function copyDialog(p) {
  const own = tasks.filter(t => t.project_id === p.id).sort((a, b) => a.id - b.id);
  const base = p.starts_on || own.map(t => t.due).sort()[0] || today();
  const moved = (day, start) => ymd(new Date(Date.parse(start) + Date.parse(day) - Date.parse(base)));
  openDialog('과업 복사', '만들기', `<div class="group">${required('새 과업 이름', 'name', `${p.name} (복사)`.slice(0, 100), 100)}
    <label class="field">시작일<input type="date" name="starts_on" value="${today()}" required></label></div>
    <p class="sub">단계와 할 일 ${own.length}건을 예정 상태로 복사해요. 마감일은 새 시작일에 맞춰 옮기고, 자료와 댓글은 복사하지 않아요.</p>`,
    async d => {
      const body = { name: d.name.trim(), description: p.description };
      if (p.description === undefined) delete body.description;
      if (stagesReady()) Object.assign(body, { stages: stagesOf(p), client: p.client, owner: p.owner, ...(p.members && { members: p.members }), starts_on: d.starts_on, ends_on: p.ends_on ? moved(p.ends_on, d.starts_on) : null });
      const made = await write('POST', 'projects', body);
      for (const t of own) await write('POST', 'tasks', { project_id: made.id, title: t.title, status: 'wait', due: moved(t.due, d.starts_on),
        assignee: people.some(x => x.id === t.assignee && x.active) ? t.assignee : me.id, ...(stagesReady() && { stage: t.stage }) });
      location.hash = `projects/${made.id}`;
      return '복사했어요.';
    });
}

// 지우기 전에 함께 사라지는 것을 보여 준다. 할 일·자료·기록까지 서버가 한 번에 지운다(13_과업삭제.sql)
function removeProjectDialog(p) {
  const count = items => (items ?? []).filter(x => x.project_id === p.id).length;
  const files = (links ?? []).filter(l => l.project_id === p.id && l.path);
  openDialog('과업을 삭제할까요?', '삭제하기', `<p>'${esc(p.name)}' 과업을 지워요.</p>
    <p class="sub">할 일 ${count(tasks)}건, 자료 ${count(links)}건, 댓글 ${count(comments)}건과 진행 기록이 함께 지워지고 되돌릴 수 없어요.</p>`,
    async () => {
      try { await rpc('delete_project', { p_id: p.id }); }
      catch (e) { throw e.status === 404 ? new Error('supabase/13_과업삭제.sql 을 먼저 실행해 주세요.') : e; }
      for (const l of files) await storage('DELETE', `files/${l.path}`).catch(() => {});
      location.hash = 'projects';
      return '삭제했어요.';
    });
}

// ----- 목록: 상태로 가려 보고, 지연 → 마감 가까운 순으로 한 줄에 한 과업 -----
let projectTab = 'open';
const finished = p => p.archived || (!!stagesOf(p).length && stageNow(p) >= stagesOf(p).length && !openTasks(p).length);
const byUrgency = (a, b) => isLate(b) - isLate(a) || (a.ends_on || '9999').localeCompare(b.ends_on || '9999') || a.name.localeCompare(b.name, 'ko');

function dueBadge(p) {
  if (finished(p)) return `<span class="pj-due">${p.archived ? '보관' : '완료'}</span>`;
  if (!p.ends_on) return '<span class="pj-due">기한 없음</span>';
  const days = Math.round((Date.parse(p.ends_on) - Date.parse(today())) / 864e5);
  return `<span class="pj-due ${days < 0 ? 'late' : 'on'}">${days > 0 ? `D-${days}` : days ? `${-days}일 지남` : '오늘 마감'}</span>`;
}

function projectRow(p) {
  const own = tasks.filter(t => t.project_id === p.id), left = own.filter(t => t.status !== 'done').length;
  const names = stagesOf(p), now = stageNow(p);
  const news = newsOf('projects').some(([table, id]) => (table === 'tasks' ? tasks : comments).find(x => x.id === id)?.project_id === p.id);
  const bar = names.length ? `<span class="pj-seg" role="img" aria-label="진행률 ${progressOf(p)}%">${names.map((n, i) => `<i class="${i < now ? 'done' : i === now ? (isLate(p) ? 'late' : 'now') : ''}"></i>`).join('')}</span>` : '';
  const state = [names.length ? stageName(p) : '단계 없음', left ? `남은 할 일 ${left}` : own.length ? '남은 할 일 없음' : '할 일 없음'].join(' · ');
  if (isWide()) return wideProjectRow(p, own, news);
  return `<li class="pj-row"><div class="pj-name"><a href="#projects/${p.id}">${esc(p.name)}</a>${news ? NEW_TAG : ''}${p.client ? `<span class="sub">${esc(p.client)}</span>` : ''}</div>
    <div class="pj-state">${bar}<span class="sub">${esc(state)}</span></div>
    <span class="pj-owner">${p.owner ? esc(nameOf(p.owner)) : ''}</span>${dueBadge(p)}</li>`;
}

// PC: 현재 단계와 다음 할 일(담당자·마감)을 과업을 열지 않고 보인다
function wideProjectRow(p, own, news) {
  const names = stagesOf(p), now = stageNow(p);
  const open = own.filter(t => t.status !== 'done');
  const here = open.filter(t => t.stage === names[now]);
  const next = finished(p) ? undefined : (here.length ? here : open).sort(doneLast)[0];
  const late = next ? lateDays(next) : 0;
  const stage = !names.length ? '단계 없음' : now < names.length ? `${now + 1}/${names.length} ${names[now]}` : stageName(p);
  const who = [p.client, p.owner && `책임자 ${nameOf(p.owner)}`].filter(Boolean).join(' · ');
  return `<li class="pj-row"><div class="pj-name"><a href="#projects/${p.id}">${esc(p.name)}</a>${news ? NEW_TAG : ''}${who ? `<span class="sub">${esc(who)}</span>` : ''}</div>
    <div class="pj-state"><span class="pj-stage${isLate(p) ? ' late' : ''}">${esc(stage)}</span>${names.length ? progressBar(p) : ''}</div>
    <div class="pj-next">${next ? `<span>다음: ${esc(next.title)}</span><span class="sub${late ? ' late' : ''}">${esc(nameOf(next.assignee))} · ${late ? `지연 ${late}일` : md(next.due)}${open.length > 1 ? ` · 남은 일 ${open.length}` : ''}</span>`
      : `<span class="sub">${own.length ? '남은 할 일 없음' : '할 일 없음'}</span>`}</div>${dueBadge(p)}</li>`;
}

const projectRows = (items, empty) => items.length
  ? `<ul class="rows"><li class="pj-row pj-head" aria-hidden="true">${(isWide() ? ['과업 · 발주처', '현재 단계', '다음 할 일', '마감'] : ['과업 · 발주처', '진행 단계', '책임자', '마감']).map(h => `<span>${h}</span>`).join('')}</li>${[...items].sort(byUrgency).map(projectRow).join('')}</ul>`
  : `<p class="sub">${empty}</p>`;

function projectList() {
  const add = manager() ? '<button class="btn btn-primary" data-act="addProject">과업 등록</button>' : '';
  const top = head('과업', '<span class="desc">과업을 열면 할 일과 자료를 볼 수 있어요</span>', projects.length ? add : '');
  if (!projects.length) return top + `<div class="state"><h2>등록된 과업이 없어요</h2><p>${manager() ? '과업을 먼저 만들면 할 일을 넣을 수 있어요.' : '팀장이나 관리자가 과업을 만들면 여기에 보여요.'}</p>${add}</div>`;
  const tools = links
    ? `<label class="field">자료 검색<input type="search" id="linkSearch" value="${esc(linkSearch)}" placeholder="제목이나 태그"></label><div id="found">${found()}</div>`
    : me.role === 'admin' ? '<p class="sunken">자료 링크를 쓰려면 supabase/05_3단계.sql 을 먼저 실행해 주세요.</p>' : '';
  const open = projects.filter(p => !finished(p)), done = projects.filter(finished);
  const groups = { open: ['진행 중', open], late: ['지연', open.filter(isLate)], done: ['완료', done], mine: ['내 담당', open.filter(p => p.owner === me.id)] };
  const tabs = `<div class="toolbar">${Object.entries(groups).map(([k, [label, items]]) => `<button class="btn" data-act="projectTab" data-v="${k}" aria-pressed="${projectTab === k}">${label} ${items.length}</button>`).join('')}</div>`;
  // PC 는 탭과 자료 검색을 한 줄에 둔다(한 화면에 담으려고)
  const bar = isWide() && links ? `<div class="pj-tools">${tabs}<input type="search" id="linkSearch" value="${esc(linkSearch)}" placeholder="자료 검색: 제목이나 태그" aria-label="자료 검색"></div><div id="found">${found()}</div>` : tools + tabs;
  return top + bar + `<section class="card field">${projectRows(groups[projectTab][1], '해당하는 과업이 없어요.')}</section>`;
}

function projectDetail(p) {
  const own = tasks.filter(t => t.project_id === p.id);
  const files = links?.filter(l => l.project_id === p.id);
  const staged = stagesOf(p).length;
  const about = [p.client && `발주처 ${p.client}`, (p.starts_on || p.ends_on) && `기간 ${p.starts_on ? md(p.starts_on) : ''} ~ ${p.ends_on ? md(p.ends_on) : ''}`, p.owner && `책임자 ${nameOf(p.owner)}`, dueText(p)].filter(Boolean).join(' · ');
  return `<p><a href="#projects">과업 목록으로</a></p>
    ${head(esc(p.name), `${p.archived ? '보관 · ' : ''}완료 ${own.filter(t => t.status === 'done').length} / ${own.length}`, manager() ? `<div><button class="btn" data-act="copyProject" data-id="${p.id}">복사</button> <button class="btn" data-act="editProject" data-id="${p.id}">과업 수정</button></div>` : '')}
    ${about ? `<p class="sub">${esc(about)}</p>` : ''}
    ${p.description ? `<p class="sunken pre">${esc(p.description)}</p>` : ''}
    ${participates(p) ? '' : '<p class="sunken">참여자만 할 일과 자료를 올릴 수 있어요. 필요하면 팀장에게 요청해 주세요.</p>'}
    ${staged || isWide() ? stageCards(p, own) : ''}
    <div class="grid">
      ${staged || isWide() ? '' : `<section class="card"><div class="cal-head"><h2>할 일 ${own.length}</h2>${p.archived || !participates(p) ? '' : '<button class="btn" data-act="addTask">할 일 추가</button>'}</div>${list(own.map(taskRow), '아직 할 일이 없어요.')}</section>`}
      ${files ? `<section class="card"><div class="cal-head"><h2>자료 ${files.length}</h2>${participates(p) ? `<button class="btn" data-act="addLink" data-id="${p.id}">자료 추가</button>` : ''}</div>${list(files.map(l => linkRow(l)), '등록한 자료가 없어요.')}</section>` : ''}
    </div>
    ${!comments && me.role === 'admin' ? '<p class="sunken field">설명과 업무 지시를 쓰려면 supabase/08_과업상세.sql 을 먼저 실행해 주세요.</p>' : ''}`;
}

views.projects = () => {
  const p = currentProject();
  return p ? projectDetail(p) : projectList();
};

// 할 일 하나의 댓글 창
function talkDialog(task) {
  const thread = comments.filter(c => c.task_id === task.id && !c.auto).reverse();
  openDialog('댓글', '보내기', `<p>${esc(task.title)}</p>
    <div class="group thread">${list(thread.map(commentRow), '아직 댓글이 없어요.')}</div>
    <div class="group"><label class="field">댓글<textarea name="body" maxlength="1000" required></textarea></label></div>`,
    async d => { await addComment({ project_id: task.project_id, task_id: task.id, body: d.body }); return '보냈어요.'; });
}
async function addComment(body) {
  if (!body.body.trim()) throw new Error('내용을 적어 주세요.');
  notify('comment', (await write('POST', 'comments', { ...body, body: body.body.trim() })).id);
}
function removeCommentDialog(c) {
  openDialog('댓글을 삭제할까요?', '삭제하기', `<p class="pre">${esc(c.body)}</p><p class="sub">지우면 되돌릴 수 없어요.</p>`, () => write('DELETE', 'comments', undefined, c.id));
}

Object.assign(actions, {
  addProject: () => projectDialog(),
  projectTab: el => { projectTab = el.dataset.v; render(); },
  copyProject: el => copyDialog(projects.find(x => x.id === +el.dataset.id)),
  editProject: el => projectDialog(projects.find(x => x.id === +el.dataset.id)),
  moveStage(el) {
    const p = projects.find(x => x.id === +el.dataset.id), step = +el.dataset.v, now = stageNow(p), names = stagesOf(p);
    const left = step > 0 ? tasksIn(p, names[now]).filter(t => t.status !== 'done').length : 0;
    const to = names[now + step] ? `'${names[now + step]}' 단계` : '완료';
    const remain = step > 0 && !names[now + step] ? openTasks(p).length : 0;
    if (remain) return openDialog('아직 완료할 수 없어요', '확인', `<p>끝내지 않은 할 일이 ${remain}건 있어요.</p><p class="sub">할 일을 모두 완료한 뒤에 과업을 완료해 주세요.</p>`, () => {});
    openDialog('단계를 옮길까요?', '옮기기', `<p>${esc(to)}(으)로 옮겨요.</p>${left ? `<p class="sub">지금 단계에 끝내지 않은 할 일이 ${left}건 있어요.</p>` : ''}`,
      () => manager() ? write('PATCH', 'projects', { stage: now + step }, p.id) : rpc('move_stage', { p_id: p.id, p_step: step }));
  },
  members: el => membersDialog(projects.find(x => x.id === +el.dataset.id)),
  member(el) { memberToggled.set(el.dataset.v, el.getAttribute('aria-expanded') !== 'true'); render(); },
  order(el) {
    ordering = ordering === el.dataset.v ? '' : el.dataset.v;
    render();
    $('.order-form input[name=title]')?.focus();
  },
  talk: el => talkDialog(tasks.find(t => t.id === +el.dataset.id)),
  removeComment: el => removeCommentDialog(comments.find(c => c.id === +el.dataset.id)),
});
main.addEventListener('submit', e => { if (e.target.matches('.order-form')) { e.preventDefault(); sendOrder(e.target); } });
main.addEventListener('input', e => { const key = e.target.form?.dataset.key; if (key) (draft.order[key] ??= {})[e.target.name] = e.target.value; });
// 댓글 창 안의 삭제 버튼(창은 main 밖에 있다)
dialog.addEventListener('click', e => {
  const el = e.target.closest('[data-act=removeComment]');
  if (!el) return;
  dialog.close();
  actions.removeComment(el);
});

// ---------- 업무보고(일일·주간), 팀 제출 현황, 지난 보고, 결재 첨부 ----------
// daily 가 null 이면 supabase/09_보고.sql 을 아직 적용하지 않은 것이다. 그때는 주간 보고만 보여 준다
let reportTab = 'mine', reportDay = 0, teamKind = 'day', teamDate = new Date(), pastWho = '', teamPick = '';

const shiftDay = (date, days) => { const d = new Date(date); d.setDate(d.getDate() + days); return d; };
const tabButton = (act, value, label, on) => `<button class="btn" data-act="${act}" data-v="${value}" aria-pressed="${on}">${label}</button>`;
const dailyOf = (author, day) => daily.find(r => r.author === author && r.day === day);
const reportBody = (summary, body) => `<details><summary>${summary}</summary><p class="pre">${esc(body)}</p></details>`;

// 일일 보고의 칸. 저장할 때는 '제목\n내용'을 이어 한 글로 만들고, 고칠 때는 제목으로 다시 나눈다
const DAILY_PARTS = [['done', '완료한 일'], ['doing', '진행 중인 일'], ['note', '특이사항'], ['plan', '내일 할 일']];

// 그날 끝낸 일과 진행 중인 일을 미리 채워 준다
function dailyNew(day) {
  const mine = tasks.filter(t => t.assignee === me.id);
  const lines = a => a.map(t => `- ${t.title}`).join('\n').slice(0, 700);
  return { done: lines(mine.filter(t => t.status === 'done' && t.done_at && ymd(new Date(t.done_at)) === day)), doing: lines(mine.filter(t => t.status === 'doing')), note: '', plan: '' };
}
// 제목이 없는 예전 글은 '완료한 일' 칸에 담는다
function dailyParts(body) {
  const parts = { done: '', doing: '', note: '', plan: '' };
  let key = 'done';
  for (const line of body.split(/\r?\n/)) {
    const head = DAILY_PARTS.find(([, label]) => line === label);
    if (head) key = head[0]; else parts[key] += `${line}\n`;
  }
  for (const k in parts) { const v = parts[k].trim(); parts[k] = v === '-' || v === '없음' ? '' : v; }
  return parts;
}
const dailyValues = (day, sent) => draft.daily[day] ?? (sent ? dailyParts(sent.body) : dailyNew(day));
const dailyBody = v => DAILY_PARTS.map(([k, label]) => `${label}\n${v[k].trim() || '없음'}`).join('\n\n');

// 일일 보고 지우기: 관리자는 모두, 직원은 최근 7일의 자기 것
const removeDailyButton = r => me.role === 'admin' || (r.author === me.id && r.day >= ymd(shiftDay(new Date(), -7))) ? `<button class="btn btn-danger" data-act="removeDaily" data-id="${r.id}">삭제</button>` : '';

function dailyCard() {
  const day = ymd(shiftDay(new Date(), -reportDay)), sent = dailyOf(me.id, day);
  return `<section class="card field"><div class="cal-head"><h2>일일 보고</h2>
      <span class="toolbar">${tabButton('reportDay', 0, '오늘', reportDay === 0)}${tabButton('reportDay', 1, '어제', reportDay === 1)}</span></div>
    <p class="sub">${md(day)} · ${sent ? '제출했어요. 고치면 다시 저장돼요.' : '아직 제출하지 않았어요.'}</p>
    <div class="report-fields">${DAILY_PARTS.map(([k, label]) => `<label class="field">${label}<textarea id="daily-${k}" data-daily="${k}" rows="3" maxlength="700">${esc(dailyValues(day, sent)[k])}</textarea></label>`).join('')}</div>
    <div class="dlg-actions">${sent ? removeDailyButton(sent) : ''}<button class="btn btn-primary" data-act="sendDaily" data-day="${day}">${sent ? '고쳐서 제출' : '일일 보고 제출'}</button></div></section>`;
}

function weeklyCard() {
  if (!approvals) return stage2Notice();
  const week = monday(), sunday = ymd(shiftDay(new Date(`${week}T00:00`), 6));
  const title = `<h2>주간 보고</h2><p class="sub">${md(week)} ~ ${md(sunday)}</p>`;
  const sent = approvals.find(a => a.requester === me.id && a.week === week);
  if (sent && sent.status !== 'no') return `<section class="card field">${title}<p>${approvalBadge(sent)}</p><p class="pre">${esc(sent.body)}</p>${sent.note ? `<p class="sunken">의견: ${esc(sent.note)}</p>` : ''}
    ${sent.status === 'wait' ? `<div class="dlg-actions"><button class="btn" data-act="cancel" data-id="${sent.id}">올린 보고 취소</button></div>` : ''}</section>`;
  // 반려된 보고는 앞서 적은 내용을 다시 채워 준다
  if (sent && draft.from !== sent.id) {
    const old = sent.body.match(/\n\n특이사항\n([\s\S]*?)\n\n다음 주 계획\n([\s\S]*)$/);
    const keep = v => v && v !== '없음' ? v : '';
    Object.assign(draft, { from: sent.id, memo: draft.memo || keep(old?.[1]), plan: draft.plan || keep(old?.[2]) });
  }
  const { done, doing } = weekWork();
  const items = a => a.length ? `<ul>${a.map(t => `<li>${esc(t.title)} <span class="sub">${esc(projectOf(t.project_id))}</span></li>`).join('')}</ul>` : '<p class="sub">없어요.</p>';
  return `<section class="card field">${title}${sent ? `<p class="sunken">${approvalBadge(sent)} ${esc(sent.note)}</p>` : ''}
    <h3 class="group-title field">이번 주 완료한 일</h3>${items(done)}<h3 class="group-title field">진행 중인 일</h3>${items(doing)}
    <p class="sub">일정에서 상태를 바꾸면 여기에 자동으로 채워져요.</p>
    <label class="field">특이사항<textarea id="memo" maxlength="1000">${esc(draft.memo)}</textarea></label>
    <label class="field">다음 주 계획<textarea id="plan" maxlength="1000">${esc(draft.plan)}</textarea></label>
    <div class="dlg-actions"><button class="btn ${daily ? '' : 'btn-primary'}" data-act="sendReport">${sent ? '다시 올리기' : '보고 올리기'}</button></div></section>`;
}

// 팀장·관리자: 누가 냈고 안 냈는지 한 화면에서 본다
function teamStatus() {
  const byDay = teamKind === 'day';
  const key = byDay ? ymd(teamDate) : monday(teamDate);
  const found = p => byDay ? dailyOf(p.id, key) : approvals.find(a => a.requester === p.id && a.week === key);
  // 관리자와 대표는 낸 경우에만 목록에 넣는다
  const members = people.filter(p => p.active && ((p.role !== 'admin' && p.job_title !== '대표') || found(p)));
  const missing = members.filter(p => !found(p));
  const badge = r => !r ? '<span class="badge b-check">미제출</span>' : byDay ? '<span class="badge b-done">제출</span>' : approvalBadge(r);
  const removeOf = r => !r ? '' : byDay ? removeDailyButton(r) : canRemoveApproval(r) ? `<button class="btn btn-danger" data-act="removeApproval" data-id="${r.id}">삭제</button>` : '';
  const rows = [...missing, ...members.filter(found)].map(p => {
    const r = found(p);
    return `<li><div class="grow">${esc(p.name)}${r ? newTag(byDay ? 'daily_reports' : 'approvals', r.id) : ''}<span class="sub">${esc([p.department, p.job_title].filter(Boolean).join(' · '))}</span></div>
      ${badge(r)}
      ${r ? `<div class="wide">${reportBody('내용 보기', r.body)}</div>` : ''}${removeOf(r)}</li>`;
  });
  const kinds = `<div class="toolbar">${tabButton('teamKind', 'day', '일일', byDay)}${tabButton('teamKind', 'week', '주간', !byDay)}</div>`;
  const top = `<section class="card"><div class="cal-head"><h2>${byDay ? md(key) : `${md(key)} 주`}</h2>
      <button class="btn btn-quiet" data-act="teamMove" data-v="-1">이전</button><button class="btn btn-quiet" data-act="teamMove" data-v="1">다음</button></div>
    <p class="sub">미제출 ${missing.length}명 / ${members.length}명</p>`;
  if (!isWide()) return `${kinds}${top}${list(rows, '보고할 직원이 없어요.')}</section>`;
  // 고른 사람이 없으면 처음으로 낸 사람
  const shown = members.find(p => p.id === teamPick) ?? members.find(found) ?? members[0], r = shown && found(shown);
  const names = [...missing, ...members.filter(found)].map(p => `<li><button type="button" class="team-pick" data-act="teamPick" data-v="${p.id}" aria-current="${p === shown}">
      <span class="grow">${esc(p.name)}${found(p) ? newTag(byDay ? 'daily_reports' : 'approvals', found(p).id) : ''}<span class="sub">${esc([p.department, p.job_title].filter(Boolean).join(' · '))}</span></span>${badge(found(p))}</button></li>`);
  return `${kinds}<div class="report-two team">${top}${list(names, '보고할 직원이 없어요.')}</section>
    <section class="card"><div class="cal-head"><h2>${shown ? `${esc(shown.name)} · ${byDay ? '일일 보고' : '주간 보고'}` : '보고 내용'}</h2></div>
    ${r ? `<p class="pre">${esc(r.body)}</p><div class="dlg-actions">${removeOf(r)}</div>` : '<p class="sub">아직 낸 보고가 없어요.</p>'}</section></div>`;
}

function pastReports() {
  const who = manager() && people.some(p => p.id === pastWho) ? pastWho : me.id;
  const items = [
    ...daily.filter(r => r.author === who).map(r => ({ key: r.day, label: `${md(r.day)} 일일 보고`, body: r.body, badge: '', remove: removeDailyButton(r) })),
    ...(approvals ?? []).filter(a => a.requester === who && a.week).map(a => ({ key: a.week, label: `${md(a.week)} 주 주간 보고`, body: a.body, badge: approvalBadge(a), remove: canRemoveApproval(a) ? `<button class="btn btn-danger" data-act="removeApproval" data-id="${a.id}">삭제</button>` : '' })),
  ].sort((a, b) => b.key.localeCompare(a.key)).slice(0, 100);
  return `${manager() ? `<label class="field">직원<select id="pastWho">${people.map(p => option(p.id, p.name, who)).join('')}</select></label>` : ''}
    <section class="card field">${list(items.map(x => `<li><div class="grow">${reportBody(x.label, x.body)}</div>${x.badge}${x.remove}</li>`), '지난 보고가 없어요.')}</section>`;
}

views.report = () => {
  const top = `<div class="reading report">${head('업무보고', esc(me.name))}`;
  if (!daily) return `${top}${me.role === 'admin' ? '<p class="sunken">일일 보고와 팀 현황을 쓰려면 supabase/09_보고.sql 을 먼저 실행해 주세요.</p>' : ''}${weeklyCard()}</div>`;
  const tab = reportTab === 'team' && !manager() ? 'mine' : reportTab;
  return `${top}<div class="toolbar">${tabButton('reportTab', 'mine', '내 보고', tab === 'mine')}${manager() ? tabButton('reportTab', 'team', `팀 현황${newsOf('report').length ? NEW_TAG : ''}`, tab === 'team') : ''}${tabButton('reportTab', 'past', '지난 보고', tab === 'past')}</div>
    ${tab === 'team' ? teamStatus() : tab === 'past' ? pastReports() : isWide() ? `<div class="report-two">${dailyCard()}${weeklyCard()}</div>` : dailyCard() + weeklyCard()}</div>`;
};

Object.assign(actions, {
  reportTab: el => { reportTab = el.dataset.v; render(); },
  reportDay: el => { reportDay = +el.dataset.v; render(); },
  teamPick: el => { teamPick = el.dataset.v; render(); },
  teamKind: el => { teamKind = el.dataset.v; render(); },
  teamMove(el) { teamDate = shiftDay(teamDate, +el.dataset.v * (teamKind === 'day' ? 1 : 7)); render(); },
  async sendDaily(el) {
    const day = el.dataset.day, sent = dailyOf(me.id, day);
    const values = dailyValues(day, sent);
    if (!DAILY_PARTS.some(([k]) => values[k].trim())) return toast('내용을 적어 주세요.');
    const body = dailyBody(values);
    if (body.length > 3000) return toast('내용이 너무 길어요. 조금 줄여 주세요.');
    el.disabled = true;
    try {
      await write(sent ? 'PATCH' : 'POST', 'daily_reports', sent ? { body } : { day, body }, sent?.id);
      delete draft.daily[day];
      keepDraft();
      toast('일일 보고를 제출했어요.');
    } catch (e) { toast(explain(e)); }
    await refreshView();
  },
});
main.addEventListener('input', e => {
  const part = e.target.dataset.daily;
  if (!part) return;
  const day = ymd(shiftDay(new Date(), -reportDay));
  draft.daily[day] = { ...dailyValues(day, dailyOf(me.id, day)), [part]: e.target.value };
  keepDraft();
});
main.addEventListener('change', e => { if (e.target.id === 'pastWho') { pastWho = e.target.value; render(); } });

// ---------- 결재 첨부 ----------
// 비공개 'attach' 공간에 '올린 사람/임의의 이름'으로 둔다. 본인과 팀장·관리자만 읽을 수 있다
const attachField = label => daily ? `<label class="field">${label}<input type="file" id="attach"></label>` : '';
const removeAttachment = path => path ? storage('DELETE', `attach/${path}`).catch(() => {}) : null;
// 고른 파일을 올린 뒤 save 를 부른다. 저장에 실패하면 올린 파일은 지운다
async function withAttachment(save) {
  const file = $('#attach')?.files[0];
  if (!file) return save(null);
  if (file.size > 10 * 1024 * 1024) throw new Error('첨부는 10MB까지 올릴 수 있어요.');
  const path = `${me.id}/${crypto.randomUUID()}${/\.[a-z0-9]{1,8}$/i.exec(file.name)?.[0].toLowerCase() ?? ''}`;
  await storage('POST', `attach/${path}`, file, file.type || 'application/octet-stream');
  try { return await save({ path, name: file.name.slice(-200) }); }
  catch (e) { await removeAttachment(path); throw e; }
}
actions.attachment = async el => {
  const a = approvalOf(el);
  try { download(await (await storage('GET', `authenticated/attach/${a.file_path}`)).blob(), a.file_name || 'file'); }
  catch (e) { toast(explain(e)); }
};

// ---------- 공지: 쓰기, 수정, 읽음 확인 ----------
// reads 가 null 이면 supabase/10_편의.sql 을 아직 적용하지 않은 것이다
const readBy = (notice, user) => reads.some(r => r.notice_id === notice.id && r.user_id === user);

// 확인 단추와 읽음 현황, 관리 단추
const confirmButton = n => reads && !readBy(n, me.id) && n.created_by !== me.id ? `<button class="btn btn-quiet" data-act="readNotice" data-id="${n.id}" aria-label="${esc(n.title)} 확인">확인</button>` : '';
const confirming = new Set();
// 자료실의 '사내 공지에 올리기'로 들어오면 작성 창을 채워 연다 (#notices/new/제목/내용). 저장은 사람이 누른다
function draftNotice() {
  const [at, mode, title, body] = location.hash.slice(1).split('/');
  if (at !== 'notices' || mode !== 'new' || !fresh || loadError || !notices) return;
  history.replaceState(null, '', '#notices');
  const read = (text, max) => { try { return decodeURIComponent(text ?? '').slice(0, max); } catch { return ''; } };
  if (manager()) noticeDialog(null, { title: read(title, 100), body: read(body, 30000), category: '법령' });
  else toast('공지는 관리자만 올릴 수 있어요.');
}
async function openedNotice() {
  draftNotice();
  if (page() !== 'notices' || !fresh || loadError || document.hidden || !reads) return;
  const n = notices.find(x => x.id === noticeIdInHash());
  if (!n || n.created_by === me.id || readBy(n, me.id) || confirming.has(n.id)) return;
  confirming.add(n.id);
  // 실패하면 '확인' 단추가 남아 있어 직접 누를 수 있다
  try { await write('POST', 'notice_reads', { notice_id: n.id }); await refreshView(); }
  catch { /* 다음에 열 때 다시 한다 */ }
  confirming.delete(n.id);
}
const noticeWho = n => [n.created_by && nameOf(n.created_by), md(ymd(new Date(n.created_at)))].filter(Boolean).join(' · ');

// 홈의 공지 한 줄: 제목만 보여 주고, 누르면 상세 화면으로 간다
const noticeRow = n => `<li><div class="grow"><a class="notice-pick" href="#notices/${n.id}">${esc(n.title)}</a>${newTag('notices', n.id)}<span class="sub">${esc(noticeWho(n))}</span></div>${confirmButton(n)}</li>`;

// 공지 속 https 주소는 눌러서 갈 수 있게
const linked = text => esc(text).replace(/https:\/\/[^\s<]+/g, u => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`);

// 상대편에 없는 말에만 표시한다 (두 글에 공통인 낱말 순서를 찾아 빼고 남는 것)
function marked(text, other) {
  const a = text.split(' '), b = other.split(' ');
  const run = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) run[i][j] = a[i] === b[j] ? run[i + 1][j + 1] + 1 : Math.max(run[i + 1][j], run[i][j + 1]);
  const same = new Set();
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i] === b[j]) { same.add(i); i++; j++; }
    else if (run[i + 1][j] >= run[i][j + 1]) i++;
    else j++;
  }
  let out = '', open = false;
  a.forEach((word, i) => {
    if (open && same.has(i)) { out += '</mark>'; open = false; }
    out += i ? ' ' : '';
    if (!open && !same.has(i)) { out += '<mark>'; open = true; }
    out += esc(word);
  });
  return open ? out + '</mark>' : out;
}
// 자료실이 올린 글의 '기존/변경' 줄은 좌우 표로, '- 이름 주소' 줄은 접어 둔 첨부파일 목록으로 보여 준다
function noticeBody(text) {
  const lines = text.split('\n'), out = [];
  const pair = i => lines[i]?.startsWith('▷ ') && lines[i + 1]?.startsWith('  기존: ') && lines[i + 2]?.startsWith('  변경: ');
  const file = i => /^- (.+) (https:\/\/\S+)$/.exec(lines[i] ?? '');
  let plain = [];
  const flush = () => { if (plain.length) out.push(linked(plain.join('\n'))); plain = []; };
  for (let i = 0; i < lines.length;) {
    if (pair(i)) {
      flush();
      let rows = '', article = '';
      for (; pair(i); i += 3) {
        const head = lines[i].slice(2), before = lines[i + 1].slice(6), after = lines[i + 2].slice(6);
        if (head !== article) rows += `<tr class="art"><th colspan="2">${esc(article = head)}</th></tr>`;
        rows += `<tr><td>${marked(before, after)}</td><td>${marked(after, before)}</td></tr>`;
      }
      out.push(`<table class="compare"><thead><tr><th>기존</th><th>변경</th></tr></thead><tbody>${rows}</tbody></table>`);
    } else if (file(i)) {
      flush();
      const items = [];
      for (let m; (m = file(i)); i++) items.push(`<li><a href="${esc(m[2])}" target="_blank" rel="noopener noreferrer">${esc(m[1])}</a></li>`);
      out.push(`<details class="files"><summary>첨부파일 ${items.length}개</summary><ul>${items.join('')}</ul></details>`);
    } else plain.push(lines[i++]);
  }
  flush();
  return out.join('');
}

function noticeDetail(n) {
  let status = '';
  if (reads && manager()) {
    const target = people.filter(p => p.active && p.id !== n.created_by);
    const unread = target.filter(p => !readBy(n, p.id));
    if (target.length) status = `<p class="sub">읽음 ${target.length - unread.length} / ${target.length}${unread.length ? ` · 안 읽음: ${esc(unread.map(p => p.name).join(', '))}` : ''}</p>`;
  }
  const buttons = confirmButton(n)
    + (reads && manager() ? `<button class="btn" data-act="editNotice" data-id="${n.id}" aria-label="${esc(n.title)} 수정">수정</button>` : '')
    + (manager() ? `<button class="btn btn-danger" data-act="removeNotice" data-id="${n.id}" aria-label="${esc(n.title)} 삭제">삭제</button>` : '');
  return `<div class="reading"><p><a href="#notices">공지 목록으로</a></p>
    <article class="card field notice-view">${noticeBadge(n)}<h1>${esc(n.title)}${newTag('notices', n.id)}</h1><p class="sub">${esc(noticeWho(n))}</p>
      <div class="notice-body pre">${n.body ? noticeBody(n.body) : '<span class="sub">내용이 없어요.</span>'}</div>
      ${status}${buttons ? `<div class="dlg-actions">${buttons}</div>` : ''}</article></div>`;
}

// ----- 게시판 -----
const NOTICE_KINDS = ['일반', '업무', '안전', '법령', '행사'];
const KIND_BADGE = { 일반: 'b-plain', 업무: 'b-doing', 안전: 'b-check', 법령: 'b-law', 행사: 'b-done' };
const unreadNotice = n => !!reads && n.created_by !== me.id && !readBy(n, me.id);
// 15_공지게시판.sql 적용 전에는 분류·중요 칸이 없다. 공지가 하나도 없으면 알 수 없어 적용한 것으로 본다
const boardReady = () => !notices?.length || notices[0].category !== undefined;
let noticeKind = '';
const noticeIdInHash = () => +location.hash.split('/')[1] || 0;

const noticeBadge = n => n.pinned ? '<span class="badge b-fail">중요</span>' : n.category ? `<span class="badge ${KIND_BADGE[n.category]}">${n.category}</span>` : '';
function readState(n) {
  if (!reads) return '';
  if (!manager()) return readBy(n, me.id) || n.created_by === me.id ? '' : '확인 전';
  const target = people.filter(p => p.active && p.id !== n.created_by);
  return target.length ? `읽음 ${target.filter(p => readBy(n, p.id)).length} / ${target.length}` : '';
}

views.notices = () => {
  if (!notices) return head('공지', '', '') + '<p class="sunken">공지를 쓰려면 supabase/04_2단계.sql 을 먼저 실행해 주세요.</p>';
  const picked = notices.find(n => n.id === noticeIdInHash());
  if (picked) return noticeDetail(picked);
  const ready = boardReady();
  const shown = newestFirst(notices).filter(n => !noticeKind || n.category === noticeKind).sort((a, b) => !!b.pinned - !!a.pinned);
  // 분류 단추: 글 수와, 아직 안 읽은 수(빨간 동그라미)
  const tab = k => {
    const own = notices.filter(n => !k || n.category === k), unread = own.filter(unreadNotice).length;
    return `<button class="btn" data-act="noticeKind" data-v="${k}" aria-pressed="${noticeKind === k}">${k || '전체'}<small class="kind-total">${own.length}</small>${unread ? `<span class="kind-unread" aria-label="안 읽음 ${unread}">${unread}</span>` : ''}</button>`;
  };
  const tabs = ready ? `<div class="toolbar kinds">${['', ...NOTICE_KINDS].map(tab).join('')}</div>` : '';
  const row = n => `<li class="notice-row ${n.pinned ? 'pinned' : ''} ${unreadNotice(n) ? 'unread' : ''}">${noticeBadge(n)}<a class="notice-pick grow" href="#notices/${n.id}">${esc(n.title)}${newTag('notices', n.id)}</a>
    <span class="sub notice-meta">${esc([noticeWho(n), readState(n)].filter(Boolean).join(' · '))}</span></li>`;
  return head('공지', '<span class="desc">제목을 누르면 내용을 볼 수 있어요</span>', manager() ? '<button class="btn btn-primary" data-act="addNotice">공지 쓰기</button>' : '') + tabs +
    (!ready && me.role === 'admin' ? '<p class="sunken">분류와 중요 표시를 쓰려면 supabase/15_공지게시판.sql 을 먼저 실행해 주세요.</p>' : '') +
    noticeSections(shown, row);
};
// 중요 공지는 따로 묶어 맨 위에 둔다
function noticeSections(shown, row) {
  const card = items => `<section class="card field"><ul class="rows">${items.length ? items.map(row).join('') : '<li class="sub">공지가 없어요.</li>'}</ul></section>`;
  const top = shown.filter(n => n.pinned), rest = shown.filter(n => !n.pinned);
  if (!top.length) return card(rest);
  return `<h3 class="group-title notice-group">중요</h3>${card(top)}${rest.length ? `<h3 class="group-title notice-group">최근 공지</h3>${card(rest)}` : ''}`;
}

function noticeDialog(n, draft) {
  openDialog(n ? '공지 수정' : '공지 쓰기', n ? '저장' : '올리기', `<div class="group">${required('제목', 'title', n?.title ?? draft?.title ?? '', 100)}
    ${boardReady() ? `<label class="field">분류<select name="category">${NOTICE_KINDS.map(k => option(k, k, n?.category ?? draft?.category ?? (noticeKind || '일반'))).join('')}</select></label>
    <label class="field">중요<select name="pinned">${option('false', '보통', String(!!n?.pinned))}${option('true', '맨 위에 고정', String(!!n?.pinned))}</select></label>` : ''}
    <label class="field">내용<textarea name="body" maxlength="30000" rows="10" placeholder="선택">${esc(n?.body ?? draft?.body ?? '')}</textarea></label></div>
    ${n && reads ? '<p class="sub">내용을 바꾸면 다시 확인을 받아요.</p>' : ''}`,
    async d => {
      const save = body => n ? write('PATCH', 'notices', body, n.id) : write('POST', 'notices', body);
      const body = { ...d, ...(d.pinned && { pinned: d.pinned === 'true' }) };
      // 15번 SQL 을 아직 실행하지 않은 서버면 제목과 내용만 저장한다
      const row = await save(body).catch(e => {
        if (e.code === '23514') throw new Error('새 분류를 쓰려면 supabase/24_공지분류.sql 을 먼저 실행해 주세요.');
        if (e.code !== 'PGRST204') throw e;
        return save({ title: d.title, body: d.body });
      });
      if (!n) notify('notice', row.id);
    });
}

Object.assign(actions, {
  addNotice: () => noticeDialog(),
  noticeKind: el => { noticeKind = el.dataset.v; render(); },
  editNotice: el => noticeDialog(notices.find(x => x.id === +el.dataset.id)),
  async readNotice(el) {
    el.disabled = true;
    try { await write('POST', 'notice_reads', { notice_id: +el.dataset.id }); }
    catch (e) { toast(explain(e)); }
    await refreshView();
  },
});

// ---------- 전체 검색 ----------
// 이미 불러온 자료에서 찾는다. 볼 수 없는 자료는 서버(RLS)가 처음부터 주지 않는다
let searchWord = '';

const searchBox = () => `<div class="search-all"><label class="field">전체 검색<input type="search" id="globalSearch" value="${esc(searchWord)}" placeholder="과업, 할 일, 자료, 공지, 댓글, 결재, 보고"></label><div id="searchFound">${searchResults()}</div></div>`;

function searchResults() {
  const word = searchWord.trim().toLowerCase();
  if (!word) return '';
  const has = (...texts) => texts.some(t => String(t ?? '').toLowerCase().includes(word));
  const item = (kind, title, sub, href) => `<li><div class="grow">${href ? `<a href="${href}">${esc(title)}</a>` : esc(title)}<span class="sub">${esc([kind, sub].filter(Boolean).join(' · '))}</span></div></li>`;
  const short = text => String(text ?? '').replace(/\s+/g, ' ').slice(0, 80);
  const hits = [
    ...projects.filter(p => has(p.name, p.description)).map(p => item('과업', p.name, short(p.description), `#projects/${p.id}`)),
    ...tasks.filter(t => has(t.title)).map(t => item('할 일', t.title, `${projectOf(t.project_id)} · ${md(t.due)} · ${nameOf(t.assignee)}`, `#projects/${t.project_id}`)),
    ...(links ?? []).filter(l => has(l.title, l.tags, l.file_name)).map(l => linkRow(l, true)),
    ...(notices ?? []).filter(n => has(n.title, n.body)).map(n => item('공지', n.title, short(n.body), `#notices/${n.id}`)),
    ...(comments ?? []).filter(c => !c.auto && c.task_id && has(c.body)).map(c => item('댓글', short(c.body), `${projectOf(c.project_id)} · ${nameOf(c.author)}`, `#projects/${c.project_id}`)),
    ...(approvals ?? []).filter(a => has(a.title, a.body, a.file_name)).map(a => item(a.week ? '주간 보고' : '결재', a.title, `${nameOf(a.requester)} · ${short(a.body)}`, '#approval')),
    ...(daily ?? []).filter(r => has(r.body)).map(r => item('일일 보고', `${md(r.day)} ${nameOf(r.author)}`, short(r.body), '#report')),
    ...(events ?? []).filter(e => has(e.title)).map(e => item('일정', e.title, md(e.start_date), '#schedule')),
  ];
  return `<section class="card field"><h2>찾은 것 ${hits.length}</h2>${list(hits.slice(0, 50), '찾는 내용이 없어요.')}${hits.length > 50 ? '<p class="sub">앞의 50건만 보여요. 검색어를 더 적어 주세요.</p>' : ''}</section>`;
}

main.addEventListener('input', e => {
  if (e.target.id === 'globalSearch') { searchWord = e.target.value; $('#searchFound').innerHTML = searchResults(); }
});

// ---------- 화면 크기에 따라 다른 모양 ----------
// 휴대폰(767px 이하)은 아이폰처럼, 그보다 넓으면 PC 업무시스템처럼 보인다. 모양 차이는 대부분 styles.css 에 있고,
// 여기서는 PC 에만 있는 표·상세 칸·요약 줄과 휴대폰의 '더보기' 를 더한다
const wideQuery = matchMedia('(min-width: 768px)');
const isWide = () => wideQuery.matches;
let picks = {}, sorts = {}, filters = { project: '', who: '', status: '' };
function resetLayout() { shownPage = null; picks = {}; sorts = {}; filters = { project: '', who: '', status: '' }; $('#topSearch').value = ''; }

// 표 하나. cols = [제목, 칸 내용, 정렬 값, 칸 모양]
function sorted(name, cols, rows) {
  const s = sorts[name];
  return s ? [...rows].sort((a, b) => String(cols[s.col][2](a)).localeCompare(String(cols[s.col][2](b)), 'ko') * s.dir) : rows;
}
function table(name, cols, rows, picked, empty) {
  const s = sorts[name];
  return `<table class="table"><thead><tr>${cols.map((c, i) => `<th aria-sort="${s?.col === i ? (s.dir > 0 ? 'ascending' : 'descending') : 'none'}"><button data-act="sortBy" data-v="${name}:${i}">${c[0]}${s?.col === i ? (s.dir > 0 ? ' ▲' : ' ▼') : ''}</button></th>`).join('')}</tr></thead>
    <tbody>${rows.map(r => `<tr data-act="pickRow" data-v="${name}" data-id="${r.id}" tabindex="0" aria-selected="${r === picked}">${cols.map(c => `<td class="${c[3] ?? ''}">${c[1](r)}</td>`).join('')}</tr>`).join('') || `<tr><td colspan="${cols.length}">${empty}</td></tr>`}</tbody></table>`;
}
const pickedOf = (name, rows) => rows.find(r => r.id === picks[name]) ?? rows[0];

// ----- 과업 화면 아래: 모든 할 일 -----
const TASK_COLS = [
  ['상태', t => `<span class="badge ${t.status !== 'done' && t.due < today() ? 'b-check' : STATUS[t.status][1]}">${t.status !== 'done' && t.due < today() ? '지연' : STATUS[t.status][0]}</span>`, t => t.status],
  ['할 일', t => esc(t.title) + newTag('tasks', t.id), t => t.title, 'main-col'],
  ['과업', t => esc(projectOf(t.project_id)), t => projectOf(t.project_id)],
  ['담당자', t => esc(nameOf(t.assignee)), t => nameOf(t.assignee)],
  ['마감일', t => t.due, t => t.due],
];
function taskBoard() {
  const select = (key, label, options) => `<label>${label}<select data-filter="${key}"><option value="">전체</option>${options.map(([v, l]) => option(v, l, filters[key])).join('')}</select></label>`;
  const rows = sorted('tasks', TASK_COLS, tasks.filter(t => (!filters.project || String(t.project_id) === filters.project) && (!filters.who || t.assignee === filters.who) && (!filters.status || t.status === filters.status)));
  const t = pickedOf('tasks', rows);
  const next = t && (t.status === 'wait' ? '시작' : t.status === 'doing' ? '완료' : '다시 열기');
  return `<div class="filter">${select('project', '과업', projects.map(p => [String(p.id), p.name]))}${select('who', '담당자', people.map(p => [p.id, p.name]))}${select('status', '상태', Object.entries(STATUS).map(([k, v]) => [k, v[0]]))}</div>
    <div class="master"><section class="card"><h2>할 일 목록 ${rows.length}</h2>${table('tasks', TASK_COLS, rows, t, '조건에 맞는 할 일이 없어요.')}</section>
    ${t ? `<section class="card detail"><h2>상세</h2><dl class="info"><dt>할 일</dt><dd>${esc(t.title)}</dd><dt>과업</dt><dd><a href="#projects/${t.project_id}">${esc(projectOf(t.project_id))}</a></dd><dt>담당자</dt><dd>${esc(nameOf(t.assignee))}</dd><dt>마감일</dt><dd>${md(t.due)}</dd><dt>상태</dt><dd>${STATUS[t.status][0]}</dd></dl>
      <div class="dlg-actions">${comments ? `<button class="btn" data-act="talk" data-id="${t.id}">댓글${talkCount(t.id) ? ` ${talkCount(t.id)}` : ''}</button>` : ''}${canEdit(t) ? `<button class="btn" data-act="editTask" data-id="${t.id}">수정</button><button class="btn" data-act="step" data-id="${t.id}">${next}</button>` : ''}</div></section>` : ''}</div>`;
}
const projectViews = views.projects;
views.projects = () => projectViews() + (isWide() && !currentProject() && projects.length ? taskBoard() : '');

// ----- 결재: 표와 상세 칸 -----
const APPROVAL_COLS = [
  ['상태', a => approvalBadge(a), a => a.status],
  ['종류', a => a.kind, a => a.kind],
  ['제목', a => esc(a.title) + newTag('approvals', a.id), a => a.title, 'main-col'],
  ['올린 사람', a => esc(nameOf(a.requester)), a => nameOf(a.requester)],
  ['올린 날', a => md(ymd(new Date(a.created_at))), a => a.created_at],
];
const approvalView = views.approval;
views.approval = () => {
  if (!isWide() || !approvals) return approvalView();
  const shown = sorted('approvals', APPROVAL_COLS, approvals.filter(a => (a.status === 'wait') === (tab === 'wait')));
  const a = pickedOf('approvals', shown);
  return head('결재', manager() || approver() ? '팀에서 올라온 요청입니다' : '내가 올린 요청입니다', '<button class="btn btn-primary" data-act="addApproval">결재 요청</button>') +
    `<div class="toolbar">${['wait', 'closed'].map(v => `<button class="btn" data-act="tab" data-v="${v}" aria-pressed="${tab === v}">${v === 'wait' ? '대기' : '처리됨'} ${approvals.filter(x => (x.status === 'wait') === (v === 'wait')).length}</button>`).join('')}</div>
    <div class="master"><section class="card"><h2>결재 목록 ${shown.length}</h2>${table('approvals', APPROVAL_COLS, shown, a, tab === 'wait' ? '기다리는 결재가 없어요.' : '처리한 결재가 없어요.')}</section>
    ${a ? `<section class="card detail doc"><h2>미리보기</h2>${approvalPreview(a)}</section>` : ''}</div>`;
};

// ----- 홈 요약 줄 -----
const homeView = views.home;
views.home = () => {
  if (!isWide()) return homeView();
  const open = tasks.filter(t => t.status !== 'done' && (manager() || t.assignee === me.id));
  const kpi = (label, n, href) => `<a class="kpi" href="${href}"><span>${label}</span><strong>${n}</strong></a>`;
  const bar = `<div class="kpis">${kpi('오늘 마감·지연', open.filter(t => t.due <= today()).length, '#projects')}${kpi('진행 중', open.filter(t => t.status === 'doing').length, '#projects')}${approvals ? kpi(manager() ? '결재할 것' : '결재 기다림', waiting().length, '#approval') : ''}${events ? kpi('오늘 일정', eventsOn(today()).length, '#schedule') : ''}</div>`;
  return homeView().replace('<div class="grid">', () => `${bar}<div class="grid">`);
};

// ----- 휴대폰 '더보기' -----
views.more = () => {
  const link = (href, label, value = '') => `<li><a class="more-row" href="#${href}"><span class="grow">${label}</span><span class="sub">${value}</span></a></li>`;
  const press = (id, label) => $(`#${id}`).hidden ? '' : `<li><button class="more-row" data-act="press" data-v="${id}">${label}</button></li>`;
  return `<div class="reading">${head('더보기', whoLabel())}
    <section class="card"><ul class="rows">${link('report', `업무보고${newsOf('report').length ? NEW_TAG : ''}`)}${link('admin', '직원', `${people.filter(p => p.active).length}명`)}</ul></section>
    <section class="card field"><ul class="rows">${press('push', '알림')}${press('change-pw', '비밀번호 변경')}${press('logout', '로그아웃')}</ul></section></div>`;
};

Object.assign(actions, {
  press: el => $(`#${el.dataset.v}`).click(),
  sortBy(el) {
    const [name, col] = el.dataset.v.split(':');
    sorts[name] = { col: +col, dir: sorts[name]?.col === +col ? -sorts[name].dir : 1 };
    render();
  },
  pickRow(el) { picks[el.dataset.v] = +el.dataset.id; render(); },
});
main.addEventListener('change', e => { if (e.target.dataset.filter) { filters[e.target.dataset.filter] = e.target.value; render(); } });
main.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.matches('tr[data-act]')) actions.pickRow(e.target); });
// 위쪽 검색칸(PC): 홈으로 가서 홈의 검색 결과를 보여 준다
$('#topSearch').addEventListener('input', e => {
  searchWord = e.target.value;
  if (page() !== 'home') location.hash = 'home';
  else if ($('#searchFound')) { $('#searchFound').innerHTML = searchResults(); $('#globalSearch').value = searchWord; }
});
wideQuery.addEventListener('change', () => { if (me?.active && !appBox.hidden) render(); });

// ---------- 백업 (관리자) ----------
// 관리자가 볼 수 있는 표 전체와 올린 파일을 JSON 파일 하나로 내려받는다.
// 로그인 비밀번호와 알림 등록 정보는 들어가지 않는다.
const BACKUP_TABLES = ['profiles', 'profile_private', 'projects', 'tasks', 'approvals', 'notices', 'links', 'events', 'comments', 'daily_reports', 'notice_reads', 'resources'];
const BACKUP_KEY = 'company.lastBackup';

function backupStatus() {
  const last = +localStorage.getItem(BACKUP_KEY);
  if (!last) return '이 기기에서 백업한 적이 없어요. 일주일에 한 번 받아 두세요.';
  const days = Math.floor((Date.now() - last) / 864e5);
  return `마지막 백업: ${days ? `${days}일 전` : '오늘'}${days >= 7 ? ' · 새로 받아 주세요.' : ''}`;
}

const toBase64 = blob => new Promise((done, fail) => {
  const reader = new FileReader();
  reader.onload = () => done(reader.result.slice(reader.result.indexOf(',') + 1));
  reader.onerror = () => fail(reader.error);
  reader.readAsDataURL(blob);
});

async function makeBackup() {
  const tables = {};
  for (const name of BACKUP_TABLES) {
    // 아직 만들지 않은 표는 건너뛴다. 그 밖의 오류는 백업 실패다
    try { tables[name] = await selectAll(name, name === 'notice_reads' ? 'notice_id.asc,user_id.asc' : 'id.asc'); } catch (e) { if (e.status !== 404) throw e; }
  }
  const files = {}, failed = [];
  for (const link of tables.links ?? []) {
    if (!link.path) continue;
    try { files[link.path] = await toBase64(await (await storage('GET', `authenticated/files/${link.path}`)).blob()); }
    catch { failed.push(link.file_name); }
  }
  for (const a of tables.approvals ?? []) {
    if (!a.file_path) continue;
    try { files[`attach/${a.file_path}`] = await toBase64(await (await storage('GET', `authenticated/attach/${a.file_path}`)).blob()); }
    catch { failed.push(a.file_name); }
  }
  return { version: 1, created_at: new Date().toISOString(), tables, files, failed };
}

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

actions.backup = () => openDialog('백업 내려받기', '내려받기',
  `<p>직원 정보(사진·관리 메모 포함), 과업, 할 일, 결재, 보고, 공지, 일정, 장비·차량, 댓글, 자료와 올린 파일·첨부가 파일 하나에 담겨요.</p>
   <p class="sub">개인정보가 들어 있으니 다른 사람이 볼 수 없는 곳에 보관하세요. 로그인 비밀번호는 담기지 않아요.</p>`,
  async () => {
    const data = await makeBackup();
    download(new Blob([JSON.stringify(data)], { type: 'application/json' }), `NOVARIS-백업-${today()}.json`);
    if (data.failed.length) return `백업했지만 파일 ${data.failed.length}개를 받지 못했어요.`;
    localStorage.setItem(BACKUP_KEY, Date.now());
    return '백업 파일을 내려받았어요.';
  });

// ---------- 되살리기 (관리자) ----------
// 백업에는 있는데 지금 없는 것만 다시 넣는다. 고르면 먼저 몇 건인지 보여 준다.
const RESTORE_NAMES = { projects: '과업', tasks: '할 일', approvals: '결재', daily_reports: '업무보고', notices: '공지', links: '자료', events: '일정', resources: '장비·차량', comments: '댓글·기록', profile_private: '관리 메모', notice_reads: '읽음 확인' };

async function readBackup(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { data = null; }
  if (data?.version !== 1 || !data.tables) throw new Error('NOVARIS 백업 파일이 아니에요.');
  return data;
}

async function restoreRpc(data, dry) {
  try { return await rpc('restore_missing', { p_data: data.tables, p_dry: dry }); }
  catch (e) { throw e.status === 404 ? new Error('supabase/18_되살리기.sql 을 먼저 실행해 주세요.') : e; }
}

function restoreSummary({ added, skipped }) {
  const list = Object.keys(RESTORE_NAMES).filter(t => added[t]).map(t => `<li>${RESTORE_NAMES[t]} ${added[t]}건</li>`).join('');
  return (list ? `<p>되살아나는 것</p><ul>${list}</ul>` : '<p>되살릴 것이 없어요. 백업에 있는 것이 모두 남아 있어요.</p>')
    + (skipped ? `<p class="sub">삭제된 직원의 것 등 ${skipped}건은 되살릴 수 없어요.</p>` : '');
}

actions.restore = () => {
  openDialog('백업에서 되살리기', '되살리기',
    `<p>백업에는 있는데 지금 없는 것만 다시 넣어요. 지금 있는 내용은 바뀌지 않아요.</p>
     <p class="sub">직원 계정과 비밀번호는 백업에 없어 되살릴 수 없어요.</p>
     <label class="field">백업 파일<input type="file" id="restoreFile" accept=".json,application/json"></label>
     <div id="restorePreview"></div>`,
    async () => {
      const file = $('#restoreFile').files[0];
      if (!file) throw new Error('백업 파일을 골라 주세요.');
      const data = await readBackup(file);
      const done = await restoreRpc(data, false);
      let failed = 0;
      for (const path of done.files) {
        const saved = data.files?.[path.replace(/^files\//, '')] ?? data.files?.[path];
        if (!saved) { failed++; continue; }
        const bytes = Uint8Array.from(atob(saved), c => c.charCodeAt(0));
        // 파일이 아직 남아 있으면 그대로 둔다
        try { await storage('GET', `authenticated/${path}`); continue; } catch {}
        try { await storage('POST', path, new Blob([bytes]), 'application/octet-stream'); } catch { failed++; }
      }
      const total = Object.values(done.added).reduce((sum, n) => sum + n, 0);
      if (!total) return '되살릴 것이 없었어요.';
      return failed ? `${total}건을 되살렸어요. 파일 ${failed}개는 확인해 주세요.` : `${total}건을 되살렸어요.`;
    });
  $('#restoreFile').onchange = async e => {
    const box = $('#restorePreview'), file = e.target.files[0];
    $('#dlg-error').textContent = '';
    box.innerHTML = '';
    if (!file) return;
    box.innerHTML = '<p class="sub">확인하는 중…</p>';
    try { box.innerHTML = restoreSummary(await restoreRpc(await readBackup(file), true)); }
    catch (err) { box.innerHTML = ''; $('#dlg-error').textContent = explain(err); }
  };
};

// ---------- 시작 ----------
(async () => {
  if (!KEY) return authScreen('서버 설정이 필요해요', '<p>app/config.js 에 Supabase 의 Publishable key 를 넣고 새로고침해 주세요.</p>');
  const link = new URLSearchParams(location.hash.slice(1));
  if (link.get('error_description')) { history.replaceState(null, '', location.pathname); return showLogin('링크가 만료되었거나 이미 사용됐어요. 관리자에게 다시 요청해 주세요.'); }
  if (link.get('access_token')) {
    history.replaceState(null, '', location.pathname);
    saveSession({ access_token: link.get('access_token'), refresh_token: link.get('refresh_token') });
    try { saveSession({ ...session, user: await api('/auth/v1/user') }); } catch (e) { saveSession(null); return showLogin(explain(e)); }
    if (['invite', 'recovery'].includes(link.get('type'))) return showSetPassword();
  }
  session ? start() : showLogin();
})();
