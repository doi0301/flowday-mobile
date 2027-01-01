// 모바일 0단계: 아이폰 홈 화면 앱(PWA)에서 아래가 며칠 뒤에도 버티는지 확인한다.
// - 저장공간: localStorage, IndexedDB, OPFS(브라우저 안 SQLite가 쓸 파일 저장소)에 남긴 표시가 유지되는지
// - OPFS 동기 접근(워커의 createSyncAccessHandle): 브라우저 안 SQLite를 빠르게 쓰려면 필요
// - Google 로그인: 홈 화면 앱에서 팝업 로그인이 돌아오는지, 나중에 창 없이 다시 받을 수 있는지
// 실제 Flowday 데이터는 건드리지 않는다. Drive는 appDataFolder 목록을 1개만 읽는다.

const KEY = 'flowday_check_v1';
const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const CLIENT_ID = localStorage.getItem('flowday_mobile_client_id') || window.FLOWDAY_DEFAULT_CLIENT_ID || '';
const $ = (id) => document.getElementById(id);

function load() {
  try {
    return JSON.parse(localStorage.getItem(KEY)) ?? { firstAt: null, runs: [], auth: [] };
  } catch {
    return { firstAt: null, runs: [], auth: [] };
  }
}
const store = load();
const save = () => localStorage.setItem(KEY, JSON.stringify(store));

function ago(iso) {
  if (!iso) return '없음';
  const ms = Date.now() - new Date(iso).getTime();
  const h = ms / 3600000;
  if (h < 1) return `${Math.round(ms / 60000)}분 전`;
  if (h < 48) return `${h.toFixed(1)}시간 전`;
  return `${(h / 24).toFixed(1)}일 전`;
}

function row(list, tone, label, detail = '') {
  const li = document.createElement('li');
  li.innerHTML = `<span class="tag ${tone}">${tone === 'ok' ? '정상' : tone === 'bad' ? '문제' : '정보'}</span><span><b>${label}</b>${detail ? ` - ${detail}` : ''}</span>`;
  list.appendChild(li);
}

// IndexedDB 표시: 처음 연 시각을 저장해 두고 다음에 읽는다.
function idbMarker() {
  return new Promise((resolve) => {
    try {
      const open = indexedDB.open('flowday_check', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('kv');
      open.onerror = () => resolve({ ok: false, error: String(open.error) });
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('kv', 'readwrite');
        const kv = tx.objectStore('kv');
        const get = kv.get('firstAt');
        get.onsuccess = () => {
          const existing = get.result ?? null;
          if (!existing) kv.put(new Date().toISOString(), 'firstAt');
          tx.oncomplete = () => resolve({ ok: true, firstAt: existing });
        };
        tx.onerror = () => resolve({ ok: false, error: String(tx.error) });
      };
    } catch (error) {
      resolve({ ok: false, error: String(error) });
    }
  });
}

async function opfsMarker() {
  if (!navigator.storage?.getDirectory) return { ok: false, error: 'OPFS 없음' };
  try {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle('flowday-check.txt', { create: true });
    const file = await handle.getFile();
    const text = await file.text();
    if (!text) {
      // 메인 스레드에서는 createWritable로 쓴다(iOS는 이게 없을 수 있어 워커 쪽에서 다시 확인).
      if (handle.createWritable) {
        const w = await handle.createWritable();
        await w.write(new Date().toISOString());
        await w.close();
      }
    }
    return { ok: true, firstAt: text || null, writable: Boolean(handle.createWritable) };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

function syncHandleCheck() {
  return new Promise((resolve) => {
    try {
      const worker = new Worker('./check-worker.js');
      const timer = setTimeout(() => { worker.terminate(); resolve({ ok: false, error: '시간 초과' }); }, 5000);
      worker.onmessage = (e) => { clearTimeout(timer); worker.terminate(); resolve(e.data); };
      worker.onerror = (e) => { clearTimeout(timer); worker.terminate(); resolve({ ok: false, error: e.message || '워커 오류' }); };
    } catch (error) {
      resolve({ ok: false, error: String(error) });
    }
  });
}

async function runEnvChecks() {
  const list = $('env');
  list.innerHTML = '';
  const now = new Date().toISOString();
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const firstSeenBefore = store.firstAt;
  if (!store.firstAt) store.firstAt = now;

  const persisted = navigator.storage?.persisted ? await navigator.storage.persisted() : null;
  let persistAsked = null;
  if (persisted === false && navigator.storage?.persist) persistAsked = await navigator.storage.persist();
  const estimate = navigator.storage?.estimate ? await navigator.storage.estimate() : null;
  const idb = await idbMarker();
  const opfs = await opfsMarker();
  const sync = await syncHandleCheck();
  const wasm = typeof WebAssembly === 'object';

  row(list, standalone ? 'ok' : 'bad', '홈 화면 앱으로 실행', standalone ? '예' : '아니요 - Safari 탭이 아니라 홈 화면 아이콘으로 열어 주세요');
  row(list, 'info', '기기', navigator.userAgent.match(/OS [\d_]+/)?.[0]?.replace(/_/g, '.') ?? navigator.userAgent);
  row(list, firstSeenBefore ? 'ok' : 'info', 'localStorage 유지', firstSeenBefore ? `처음 연 기록 ${ago(firstSeenBefore)}` : '오늘 처음 기록');
  row(list, idb.ok ? (idb.firstAt ? 'ok' : 'info') : 'bad', 'IndexedDB 유지', idb.ok ? (idb.firstAt ? `처음 기록 ${ago(idb.firstAt)}` : '오늘 처음 기록') : idb.error);
  row(list, opfs.ok ? (opfs.firstAt ? 'ok' : 'info') : 'bad', 'OPFS 파일 유지', opfs.ok ? (opfs.firstAt ? `처음 기록 ${ago(opfs.firstAt)}` : '오늘 처음 기록') : opfs.error);
  row(list, sync.ok ? 'ok' : 'bad', 'OPFS 동기 접근(브라우저 안 SQLite용)', sync.ok ? '가능' : sync.error);
  row(list, wasm ? 'ok' : 'bad', 'WebAssembly', wasm ? '가능' : '불가');
  row(list, persisted || persistAsked ? 'ok' : 'info', '저장공간 보존 요청', persisted ? '이미 보존됨' : persistAsked ? '보존 허용됨' : '허용 안 됨(홈 화면 앱은 보통 자동 보존)');
  if (estimate) row(list, 'info', '사용 가능 공간', `${Math.round((estimate.quota ?? 0) / 1048576)}MB 중 ${Math.round((estimate.usage ?? 0) / 1024)}KB 사용`);

  store.runs.push({
    at: now, standalone, persisted: persisted ?? persistAsked,
    ls: firstSeenBefore, idb: idb.ok ? idb.firstAt : `error:${idb.error}`,
    opfs: opfs.ok ? opfs.firstAt : `error:${opfs.error}`, sync: sync.ok ? 'ok' : `error:${sync.error}`,
    quotaMB: estimate ? Math.round((estimate.quota ?? 0) / 1048576) : null,
  });
  store.runs = store.runs.slice(-30);
  save();
}

function renderAuth() {
  const list = $('auth');
  list.innerHTML = '';
  if (!CLIENT_ID) row(list, 'bad', 'OAuth Client ID 없음', '배포 설정을 확인해야 해요');
  const lastOk = [...store.auth].reverse().find((a) => a.ok);
  row(list, lastOk ? 'ok' : 'info', '마지막 로그인 성공', lastOk ? `${ago(lastOk.at)} (${lastOk.mode === 'none' ? '조용히' : '창 띄움'})` : '아직 없음');
  for (const a of store.auth.slice(-5).reverse()) {
    row(list, a.ok ? 'ok' : 'bad', `${a.mode === 'none' ? '조용히 다시 로그인' : '로그인 테스트'} ${new Date(a.at).toLocaleString('ko-KR')}`,
      a.ok ? `성공, ${a.ms}ms, Drive 읽기 ${a.drive}` : `실패: ${a.error}`);
  }
}

function auth(prompt) {
  if (!window.google?.accounts?.oauth2) {
    alert('Google 로그인 스크립트가 아직 안 불러와졌어요. 잠시 뒤 다시 눌러 주세요.');
    return;
  }
  const started = Date.now();
  const record = (entry) => {
    store.auth.push({ at: new Date().toISOString(), mode: prompt === 'none' ? 'none' : 'popup', ms: Date.now() - started, ...entry });
    store.auth = store.auth.slice(-30);
    save();
    renderAuth();
    renderHistory();
  };
  const client = window.google.accounts.oauth2.initTokenClient({
    client_id: CLIENT_ID,
    scope: SCOPE,
    callback: async (response) => {
      if (!response?.access_token) {
        record({ ok: false, error: response?.error ?? '토큰 없음' });
        return;
      }
      let drive = '안 함';
      try {
        const res = await fetch('https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&pageSize=1&fields=files(id)', {
          headers: { Authorization: `Bearer ${response.access_token}` },
        });
        drive = res.ok ? '성공' : `실패 ${res.status}`;
      } catch (error) {
        drive = `실패 ${error}`;
      }
      record({ ok: true, drive });
    },
    error_callback: (error) => record({ ok: false, error: error?.type ?? String(error) }),
  });
  client.requestAccessToken({ prompt });
}

function renderHistory() {
  const list = $('history');
  list.innerHTML = '';
  for (const r of store.runs.slice(-8).reverse()) {
    const li = document.createElement('li');
    li.textContent = `${new Date(r.at).toLocaleString('ko-KR')} · 홈앱 ${r.standalone ? 'O' : 'X'} · IDB ${r.idb ? ago(r.idb) : '새로'} · OPFS ${r.opfs?.startsWith?.('error') ? '오류' : r.opfs ? ago(r.opfs) : '새로'}`;
    list.appendChild(li);
  }
}

$('login').addEventListener('click', () => auth(''));
$('silent').addEventListener('click', () => auth('none'));
$('copy').addEventListener('click', async () => {
  const text = JSON.stringify({ ua: navigator.userAgent, firstAt: store.firstAt, runs: store.runs, auth: store.auth }, null, 1);
  try {
    await navigator.clipboard.writeText(text);
    alert('복사했어요. Claude에게 붙여 주세요.');
  } catch {
    prompt('아래 내용을 길게 눌러 복사해 주세요.', text);
  }
});
$('reset').addEventListener('click', () => {
  if (!confirm('점검 기록을 지울까요? (Flowday 데이터와는 무관)')) return;
  localStorage.removeItem(KEY);
  indexedDB.deleteDatabase('flowday_check');
  navigator.storage?.getDirectory?.().then((root) => root.removeEntry('flowday-check.txt')).catch(() => {});
  location.reload();
});

await runEnvChecks();
renderAuth();
renderHistory();
