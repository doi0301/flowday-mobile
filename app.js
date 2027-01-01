import { appendInboxEvents, readLatestSnapshot } from './drive.js';
import { deletePendingEvents, getPendingEvents, putPendingEvents } from './db.js';

const STORAGE_KEYS = {
  clientId: 'flowday_mobile_client_id',
  deviceId: 'flowday_mobile_device_id',
  token: 'flowday_mobile_token',
};

const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';

const state = {
  activeTab: 'today',
  clientId: localStorage.getItem(STORAGE_KEYS.clientId) || window.FLOWDAY_DEFAULT_CLIENT_ID || '',
  deviceId: localStorage.getItem(STORAGE_KEYS.deviceId) || crypto.randomUUID(),
  accessToken: null,
  tokenExpiresAt: 0,
  tokenClient: null,
  latest: null,
  // day_task id -> optimistic day_task.status, until a fresh snapshot confirms it.
  dayTaskOverrides: new Map(),
  recentCaptures: [],
  selectedDate: toDateText(new Date()),
  backlogSearchText: '',
};

localStorage.setItem(STORAGE_KEYS.deviceId, state.deviceId);

const $ = {
  tabToday: document.querySelector('#tab-today'),
  tabBacklog: document.querySelector('#tab-backlog'),
  tabCapture: document.querySelector('#tab-capture'),
  todayScreen: document.querySelector('#today-screen'),
  backlogScreen: document.querySelector('#backlog-screen'),
  captureScreen: document.querySelector('#capture-screen'),
  authState: document.querySelector('#auth-state'),
  authMessage: document.querySelector('#auth-message'),
  clientIdInput: document.querySelector('#client-id-input'),
  saveClientId: document.querySelector('#save-client-id'),
  connectGoogle: document.querySelector('#connect-google'),
  disconnectGoogle: document.querySelector('#disconnect-google'),
  refreshLatest: document.querySelector('#refresh-latest'),
  datePrev: document.querySelector('#date-prev'),
  dateNext: document.querySelector('#date-next'),
  dateToday: document.querySelector('#date-today'),
  selectedDateLabel: document.querySelector('#selected-date-label'),
  snapshotMeta: document.querySelector('#snapshot-meta'),
  todayPending: document.querySelector('#today-pending'),
  todayList: document.querySelector('#today-list'),
  backlogSearch: document.querySelector('#backlog-search'),
  backlogList: document.querySelector('#backlog-list'),
  captureForm: document.querySelector('#capture-form'),
  captureInput: document.querySelector('#capture-input'),
  captureDetailToggle: document.querySelector('#capture-detail-toggle'),
  captureDetail: document.querySelector('#capture-detail'),
  captureCategory: document.querySelector('#capture-category'),
  capturePriority: document.querySelector('#capture-priority'),
  captureGoal: document.querySelector('#capture-goal'),
  capturePlace: document.querySelector('#capture-place'),
  capturePlannedDate: document.querySelector('#capture-planned-date'),
  captureDueDate: document.querySelector('#capture-due-date'),
  captureNote: document.querySelector('#capture-note'),
  captureMessage: document.querySelector('#capture-message'),
  pendingCount: document.querySelector('#pending-count'),
  recentList: document.querySelector('#recent-list'),
  taskModal: document.querySelector('#task-modal'),
  taskModalTitle: document.querySelector('#task-modal-title'),
  taskModalClose: document.querySelector('#task-modal-close'),
  taskModalBody: document.querySelector('#task-modal-body'),
};

// Mirrors client/src/taskStatus.ts TASK_STATUS_OPTIONS/TASK_STATUS_LABELS and
// client/src/taskCategories.ts CATEGORY_FALLBACK_COLOR — keep in sync.
const TASK_STATUS_ORDER = ['backlog', 'this_week', 'today', 'someday', 'canceled', 'done'];
const TASK_STATUS_LABELS = {
  backlog: '미배정', this_week: '계획중', today: '진행중', someday: '보류', canceled: '계획취소', done: '완료',
};
const CATEGORY_FALLBACK_COLOR = '#9AA5A0';

function toDateText(date = new Date()) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

function shiftDateText(dateText, deltaDays) {
  const d = new Date(`${dateText}T00:00:00`);
  d.setDate(d.getDate() + deltaDays);
  return toDateText(d);
}

function nowIso() {
  return new Date().toISOString();
}

function setMessage(node, message) {
  if (!node) return;
  node.textContent = message || '';
}

function setActiveTab(tab) {
  state.activeTab = tab;
  $.tabToday?.classList.toggle('is-on', tab === 'today');
  $.tabBacklog?.classList.toggle('is-on', tab === 'backlog');
  $.tabCapture?.classList.toggle('is-on', tab === 'capture');
  $.todayScreen?.classList.toggle('is-on', tab === 'today');
  $.backlogScreen?.classList.toggle('is-on', tab === 'backlog');
  $.captureScreen?.classList.toggle('is-on', tab === 'capture');
  if (tab === 'backlog') renderBacklog();
}

function loadTokenFromSession() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.token);
    if (!raw) return;
    const token = JSON.parse(raw);
    const accessToken = String(token?.access_token || '');
    const expiresAt = Number(token?.expires_at || 0);
    if (!accessToken || !Number.isFinite(expiresAt) || Date.now() >= expiresAt) {
      sessionStorage.removeItem(STORAGE_KEYS.token);
      return;
    }
    state.accessToken = accessToken;
    state.tokenExpiresAt = expiresAt;
  } catch {
    sessionStorage.removeItem(STORAGE_KEYS.token);
  }
}

function saveTokenToSession(accessToken, expiresInSec) {
  const expiresAt = Date.now() + Number(expiresInSec || 0) * 1000;
  state.accessToken = accessToken;
  state.tokenExpiresAt = expiresAt;
  sessionStorage.setItem(STORAGE_KEYS.token, JSON.stringify({
    access_token: accessToken,
    expires_at: expiresAt,
  }));
}

function clearToken() {
  state.accessToken = null;
  state.tokenExpiresAt = 0;
  sessionStorage.removeItem(STORAGE_KEYS.token);
}

function hasUsableToken() {
  return Boolean(state.accessToken) && Date.now() < state.tokenExpiresAt - 60_000;
}

function renderAuthState() {
  if (hasUsableToken()) {
    $.authState.textContent = '연결됨';
    $.authState.style.color = '#1f5d4f';
  } else {
    $.authState.textContent = '미연결';
    $.authState.style.color = '';
  }
}

// flowday-latest.json's day_tasks/tasks/places are raw table dumps (see
// server/index.js getExportPayload), not the joined shape /api/day/:date
// returns, so the title/place fields have to be looked up by id here.
function buildIdLookup(rows) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row && row.id != null) map.set(Number(row.id), row);
  }
  return map;
}

function buildKeyLookup(rows, keyField) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row && row[keyField] != null) map.set(row[keyField], row);
  }
  return map;
}

function categoryColorFor(categories, key) {
  if (!key) return null;
  return categories.get(key)?.color ?? CATEGORY_FALLBACK_COLOR;
}

function categoryLabelFor(categories, key) {
  if (!key) return null;
  return categories.get(key)?.name ?? key;
}

function findById(rows, id) {
  if (id == null) return null;
  return (Array.isArray(rows) ? rows : []).find((row) => Number(row?.id) === Number(id)) ?? null;
}

function minutesToClock(minutes) {
  if (minutes == null || !Number.isFinite(Number(minutes))) return '';
  const total = Number(minutes);
  const hours = Math.floor(total / 60);
  const mins = total % 60;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

function normalizeTodayTasks(latestPayload, dateText) {
  if (!latestPayload || typeof latestPayload !== 'object') return [];
  const dayTasks = Array.isArray(latestPayload.day_tasks) ? latestPayload.day_tasks : [];
  const tasksById = buildIdLookup(latestPayload.tasks);
  const placesById = buildIdLookup(latestPayload.places);
  const blockByDayTaskId = new Map();
  for (const block of Array.isArray(latestPayload.time_blocks) ? latestPayload.time_blocks : []) {
    if (block && block.day_task_id != null) blockByDayTaskId.set(Number(block.day_task_id), block);
  }

  const rows = dayTasks
    .filter((task) => String(task?.date || '') === dateText)
    .map((task) => {
      const linkedTask = tasksById.get(Number(task.task_id)) ?? null;
      const linkedPlace = linkedTask?.place_id != null ? placesById.get(Number(linkedTask.place_id)) ?? null : null;
      const linkedBlock = blockByDayTaskId.get(Number(task.id)) ?? null;
      return {
        ...task,
        task_title: linkedTask?.title ?? null,
        task_category: linkedTask?.category ?? null,
        task_place_name: linkedPlace?.name ?? null,
        task_place_icon: linkedPlace?.icon ?? null,
        task_time_start: linkedBlock ? minutesToClock(linkedBlock.start_min) : '',
        task_time_end: linkedBlock ? minutesToClock(linkedBlock.end_min) : '',
      };
    });

  rows.sort((a, b) => {
    // Uses the optimistic status (effectiveStatus), not the raw snapshot value,
    // so postponing/canceling a task moves it to the bottom immediately.
    const aStatus = effectiveStatus(a);
    const bStatus = effectiveStatus(b);
    const aCanceled = aStatus === 'canceled';
    const bCanceled = bStatus === 'canceled';
    if (aCanceled !== bCanceled) return aCanceled ? 1 : -1;
    const aPostponed = aStatus === 'postponed';
    const bPostponed = bStatus === 'postponed';
    if (aPostponed !== bPostponed) return aPostponed ? 1 : -1;
    const aSort = Number.isFinite(a.sort_order) ? a.sort_order : 999999;
    const bSort = Number.isFinite(b.sort_order) ? b.sort_order : 999999;
    if (aSort !== bSort) return aSort - bSort;
    return Number(a.id || 0) - Number(b.id || 0);
  });

  return rows;
}

// The day_task's real status, overridden by any pending optimistic action
// (checkbox/postpone) that hasn't been confirmed by a fresh Drive snapshot yet.
function effectiveStatus(task) {
  return state.dayTaskOverrides.get(Number(task.id)) ?? task.status;
}

function createTaskRow(task, categories) {
  const item = document.createElement('article');
  item.className = 'task-item';
  item.style.setProperty('--category-color', categoryColorFor(categories, task.task_category) ?? 'var(--line)');

  const status = effectiveStatus(task);
  const isDone = status === 'done';
  const isPostponed = status === 'postponed';
  const isCanceled = status === 'canceled';
  if (isDone) item.classList.add('is-done');
  if (isPostponed) item.classList.add('is-postponed');
  if (isCanceled) item.classList.add('is-canceled');

  const top = document.createElement('div');
  top.className = 'task-top';

  const label = document.createElement('label');
  label.className = 'task-title';

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.checked = isDone;
  checkbox.disabled = isCanceled || isPostponed;
  checkbox.addEventListener('change', async () => {
    const nowDone = checkbox.checked;
    const event = {
      event_id: crypto.randomUUID(),
      type: nowDone ? 'day_task_done' : 'day_task_undone',
      day_task_id: Number(task.id),
      date: String(task.date),
      occurred_at: nowIso(),
    };
    state.dayTaskOverrides.set(Number(task.id), nowDone ? 'done' : 'planned');
    renderToday();
    await enqueueOrUpload([event], nowDone ? '완료 이벤트를 업로드했습니다.' : '완료 취소를 업로드했습니다.');
  });

  const title = document.createElement('span');
  title.textContent = String(task.task_title || '(제목 없음)');
  title.addEventListener('click', (event) => {
    // Title lives inside the checkbox's <label>, so a plain click would also
    // toggle the checkbox via the browser's native label-forwarding behavior.
    event.preventDefault();
    event.stopPropagation();
    openTaskDetail(task.task_id);
  });

  label.appendChild(checkbox);
  label.appendChild(title);

  const meta = document.createElement('div');
  meta.className = 'row gap';

  if (task.task_category) {
    const categoryChip = document.createElement('span');
    categoryChip.className = 'chip chip-category';
    categoryChip.style.setProperty('--category-color', categoryColorFor(categories, task.task_category));
    categoryChip.textContent = categoryLabelFor(categories, task.task_category);
    meta.appendChild(categoryChip);
  }

  if (task.task_time_start) {
    const time = document.createElement('span');
    time.className = 'chip-time-ro';
    time.textContent = task.task_time_end ? `${task.task_time_start}–${task.task_time_end}` : task.task_time_start;
    meta.appendChild(time);
  }

  if (task.priority_slot != null) {
    const pri = document.createElement('span');
    pri.className = 'chip';
    pri.textContent = `P${task.priority_slot}`;
    meta.appendChild(pri);
  }

  // Place is dropped from the row (Task 8 mobile parity) — it's already shown
  // in the task detail modal (openTaskDetail), which the title click opens.

  if (isPostponed) {
    const pill = document.createElement('span');
    pill.className = 'chip';
    pill.textContent = '내일로 연기됨';
    meta.appendChild(pill);
  }

  if (isCanceled) {
    const pill = document.createElement('span');
    pill.className = 'chip';
    pill.textContent = '계획취소';
    meta.appendChild(pill);
  }

  top.appendChild(label);
  top.appendChild(meta);

  const actions = document.createElement('div');
  actions.className = 'task-actions';

  const postponeBtn = document.createElement('button');
  postponeBtn.type = 'button';
  postponeBtn.className = 'btn btn-ghost';
  postponeBtn.textContent = '내일로 미루기';
  postponeBtn.disabled = isDone || isCanceled || isPostponed;
  postponeBtn.addEventListener('click', async () => {
    const event = {
      event_id: crypto.randomUUID(),
      type: 'day_task_postpone',
      day_task_id: Number(task.id),
      date: String(task.date),
      occurred_at: nowIso(),
    };
    state.dayTaskOverrides.set(Number(task.id), 'postponed');
    renderToday();
    await enqueueOrUpload([event], '내일로 미뤘습니다. 데스크톱에서 동기화하면 반영됩니다.');
  });

  actions.appendChild(postponeBtn);

  item.appendChild(top);
  item.appendChild(actions);

  return item;
}

function renderToday() {
  if (!$.todayList) return;

  const isToday = state.selectedDate === toDateText(new Date());
  if ($.selectedDateLabel) {
    $.selectedDateLabel.textContent = isToday ? `오늘 · ${state.selectedDate}` : state.selectedDate;
  }
  if ($.dateToday) $.dateToday.disabled = isToday;

  $.todayList.innerHTML = '';

  const categories = buildKeyLookup(state.latest?.task_categories, 'key');
  const tasks = normalizeTodayTasks(state.latest, state.selectedDate);
  if (!state.latest) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = '연결 후 최신본을 불러오면 오늘 목록이 표시됩니다.';
    $.todayList.appendChild(empty);
  } else if (tasks.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = '해당 날짜에 할일이 없습니다.';
    $.todayList.appendChild(empty);
  } else {
    for (const task of tasks) {
      $.todayList.appendChild(createTaskRow(task, categories));
    }
  }

  const exportedAt = state.latest?.exported_at ?? '-';
  const deviceName = state.latest?.device_name ?? '-';
  $.snapshotMeta.textContent = `기준: ${exportedAt} · ${deviceName}`;
}

function createBacklogRow(task, categories) {
  const item = document.createElement('article');
  item.className = 'task-item backlog-item';
  item.style.setProperty('--category-color', categoryColorFor(categories, task.category) ?? 'var(--line)');
  if (task.status === 'done' || task.status === 'canceled') item.classList.add('is-settled');

  const title = document.createElement('div');
  title.className = 'backlog-item-title';
  title.textContent = String(task.title || '(제목 없음)');
  title.addEventListener('click', () => openTaskDetail(task.id));

  const meta = document.createElement('div');
  meta.className = 'row gap';

  const statusChip = document.createElement('span');
  statusChip.className = 'chip';
  statusChip.textContent = TASK_STATUS_LABELS[task.status] ?? task.status;
  meta.appendChild(statusChip);

  if (task.category) {
    const categoryChip = document.createElement('span');
    categoryChip.className = 'chip chip-category';
    categoryChip.style.setProperty('--category-color', categoryColorFor(categories, task.category));
    categoryChip.textContent = categoryLabelFor(categories, task.category);
    meta.appendChild(categoryChip);
  }

  if (task.priority) {
    const pri = document.createElement('span');
    pri.className = 'chip';
    pri.textContent = task.priority;
    meta.appendChild(pri);
  }

  item.appendChild(title);
  item.appendChild(meta);
  return item;
}

function renderBacklog() {
  if (!$.backlogList) return;
  $.backlogList.innerHTML = '';

  if (!state.latest) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = '연결 후 최신본을 불러오면 할일함이 표시됩니다.';
    $.backlogList.appendChild(empty);
    return;
  }

  const categories = buildKeyLookup(state.latest.task_categories, 'key');
  const searchText = state.backlogSearchText.trim().toLowerCase();
  const allTasks = Array.isArray(state.latest.tasks) ? state.latest.tasks : [];

  const grouped = new Map(TASK_STATUS_ORDER.map((status) => [status, []]));
  for (const task of allTasks) {
    if (!grouped.has(task.status)) continue;
    if (searchText && !String(task.title || '').toLowerCase().includes(searchText)) continue;
    grouped.get(task.status).push(task);
  }

  let renderedAny = false;
  for (const status of TASK_STATUS_ORDER) {
    const tasks = grouped.get(status);
    if (tasks.length === 0) continue;
    renderedAny = true;

    tasks.sort((a, b) => {
      const rankA = categories.get(a.category)?.sort_order ?? 999;
      const rankB = categories.get(b.category)?.sort_order ?? 999;
      if (rankA !== rankB) return rankA - rankB;
      return String(a.title || '').localeCompare(String(b.title || ''), 'ko');
    });

    const groupTitle = document.createElement('h3');
    groupTitle.className = 'backlog-group-title';
    groupTitle.textContent = `${TASK_STATUS_LABELS[status]} (${tasks.length})`;
    $.backlogList.appendChild(groupTitle);

    for (const task of tasks) {
      $.backlogList.appendChild(createBacklogRow(task, categories));
    }
  }

  if (!renderedAny) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = searchText ? '검색 결과가 없습니다.' : '할일함이 비어 있습니다.';
    $.backlogList.appendChild(empty);
  }
}

function fillSelectOptions(select, rows, valueField, labelField, emptyLabel) {
  if (!select) return;
  select.innerHTML = '';
  const emptyOption = document.createElement('option');
  emptyOption.value = '';
  emptyOption.textContent = emptyLabel;
  select.appendChild(emptyOption);
  for (const row of Array.isArray(rows) ? rows : []) {
    const option = document.createElement('option');
    option.value = String(row[valueField]);
    option.textContent = row[labelField];
    select.appendChild(option);
  }
}

// 캡처 상세 입력을 펼칠 때만 채운다 - 매번 스냅샷을 통째로 훑을 필요는 없다.
function populateCaptureDetailOptions() {
  const categories = Array.isArray(state.latest?.task_categories) ? state.latest.task_categories : [];
  const goals = (Array.isArray(state.latest?.goals) ? state.latest.goals : []).filter((g) => g.status !== 'done');
  const places = (Array.isArray(state.latest?.places) ? state.latest.places : []).filter((p) => p.is_active);
  fillSelectOptions($.captureCategory, categories, 'key', 'name', '일반');
  fillSelectOptions($.captureGoal, goals, 'id', 'title', '없음');
  fillSelectOptions($.capturePlace, places, 'id', 'name', '없음');
}

function resetCaptureDetail() {
  if ($.captureCategory) $.captureCategory.value = '';
  if ($.capturePriority) $.capturePriority.value = '';
  if ($.captureGoal) $.captureGoal.value = '';
  if ($.capturePlace) $.capturePlace.value = '';
  if ($.capturePlannedDate) $.capturePlannedDate.value = '';
  if ($.captureDueDate) $.captureDueDate.value = '';
  if ($.captureNote) $.captureNote.value = '';
}

function addModalRow(container, label, value) {
  if (value == null || value === '') return;
  const row = document.createElement('div');
  row.className = 'modal-row';
  const labelEl = document.createElement('span');
  labelEl.className = 'label';
  labelEl.textContent = label;
  const valueEl = document.createElement('span');
  valueEl.className = 'value';
  valueEl.textContent = String(value);
  row.appendChild(labelEl);
  row.appendChild(valueEl);
  container.appendChild(row);
}

function openTaskDetail(taskId) {
  const task = findById(state.latest?.tasks, taskId);
  if (!task || !$.taskModal || !$.taskModalBody) return;

  const categories = buildKeyLookup(state.latest?.task_categories, 'key');
  const place = task.place_id != null ? findById(state.latest?.places, task.place_id) : null;
  const goal = task.goal_id != null ? findById(state.latest?.goals, task.goal_id) : null;

  if ($.taskModalTitle) $.taskModalTitle.textContent = task.title || '(제목 없음)';
  $.taskModalBody.innerHTML = '';
  addModalRow($.taskModalBody, '상태', TASK_STATUS_LABELS[task.status] ?? task.status);
  addModalRow($.taskModalBody, '분류', categoryLabelFor(categories, task.category));
  addModalRow($.taskModalBody, '우선순위', task.priority);
  addModalRow($.taskModalBody, '마감일', task.due_date);
  addModalRow($.taskModalBody, '장소', place ? `${place.icon ? `${place.icon} ` : ''}${place.name}` : null);
  addModalRow($.taskModalBody, '목표', goal?.title ?? null);
  addModalRow($.taskModalBody, '메모', task.note);

  $.taskModal.hidden = false;
}

function closeTaskDetail() {
  if ($.taskModal) $.taskModal.hidden = true;
}

function renderRecent() {
  if (!$.recentList) return;
  $.recentList.innerHTML = '';

  if (state.recentCaptures.length === 0) {
    const li = document.createElement('li');
    li.textContent = '아직 저장된 항목이 없습니다.';
    $.recentList.appendChild(li);
    return;
  }

  for (const row of state.recentCaptures.slice(0, 3)) {
    const li = document.createElement('li');
    const title = document.createElement('span');
    title.textContent = row.title;
    const stamp = document.createElement('small');
    stamp.textContent = row.occurred_at.slice(11, 16);
    li.appendChild(title);
    li.appendChild(stamp);
    $.recentList.appendChild(li);
  }
}

async function refreshPendingCount() {
  const pending = await getPendingEvents();
  $.pendingCount.textContent = `${pending.length}건`;
  if ($.todayPending) {
    $.todayPending.textContent = pending.length > 0 ? `동기화 대기 ${pending.length}건` : '';
  }
  return pending;
}

function createTokenClient(clientId) {
  if (!window.google?.accounts?.oauth2) {
    throw new Error('google_identity_not_ready');
  }

  state.tokenClient = window.google.accounts.oauth2.initTokenClient({
    client_id: clientId,
    scope: SCOPE,
    callback: (response) => {
      if (response?.access_token) {
        saveTokenToSession(response.access_token, response.expires_in || 3600);
        renderAuthState();
        setMessage($.authMessage, 'Google Drive 연결이 완료되었습니다.');
        void refreshLatest();
        void flushPendingEvents();
      }
    },
  });
}

async function ensureConnected(promptValue = '') {
  if (hasUsableToken()) return true;

  if (!state.clientId) {
    setMessage($.authMessage, '먼저 웹 OAuth Client ID를 저장하세요.');
    return false;
  }

  if (!state.tokenClient) {
    createTokenClient(state.clientId);
  }

  return new Promise((resolve) => {
    const originalCallback = state.tokenClient.callback;
    state.tokenClient.callback = (response) => {
      if (typeof originalCallback === 'function') {
        originalCallback(response);
      }
      resolve(Boolean(response?.access_token));
      state.tokenClient.callback = originalCallback;
    };

    try {
      state.tokenClient.requestAccessToken({ prompt: promptValue });
    } catch {
      resolve(false);
      state.tokenClient.callback = originalCallback;
    }
  });
}

// Drops an optimistic override once a fresh snapshot's own day_task.status
// already matches it — otherwise a stale override could linger forever.
function reconcileOverrides(latestPayload) {
  const dayTasks = Array.isArray(latestPayload?.day_tasks) ? latestPayload.day_tasks : [];
  const byId = new Map(dayTasks.map((task) => [Number(task.id), task]));
  for (const [dayTaskId, overrideStatus] of state.dayTaskOverrides) {
    const real = byId.get(dayTaskId);
    if (real && real.status === overrideStatus) {
      state.dayTaskOverrides.delete(dayTaskId);
    }
  }
}

async function refreshLatest() {
  if (!(await ensureConnected(''))) return;

  try {
    state.latest = await readLatestSnapshot(state.accessToken);
    reconcileOverrides(state.latest);
    renderToday();
    renderBacklog();
    setMessage($.authMessage, '최신본을 불러왔습니다.');
  } catch (error) {
    setMessage($.authMessage, `최신본 조회 실패: ${String(error)}`);
  }
}

async function flushPendingEvents() {
  if (!(await ensureConnected(''))) return;

  const pending = await getPendingEvents();
  if (pending.length === 0) {
    await refreshPendingCount();
    return;
  }

  try {
    await appendInboxEvents(state.accessToken, state.deviceId, pending);
    await deletePendingEvents(pending.map((event) => event.event_id));
    setMessage($.captureMessage, `대기 이벤트 ${pending.length}건을 업로드했습니다.`);
  } catch (error) {
    setMessage($.captureMessage, `대기 이벤트 업로드 실패: ${String(error)}`);
  }

  await refreshPendingCount();
}

async function enqueueOrUpload(events, successMessage) {
  if (!Array.isArray(events) || events.length === 0) return;

  if (!navigator.onLine || !hasUsableToken()) {
    await putPendingEvents(events);
    await refreshPendingCount();
    setMessage($.captureMessage, '오프라인 또는 미연결 상태라 대기열에 저장했습니다.');
    return;
  }

  try {
    await appendInboxEvents(state.accessToken, state.deviceId, events);
    setMessage($.captureMessage, successMessage);
  } catch {
    await putPendingEvents(events);
    setMessage($.captureMessage, '업로드에 실패해 대기열에 저장했습니다.');
  }

  await refreshPendingCount();
}

function setupEvents() {
  $.tabToday?.addEventListener('click', () => setActiveTab('today'));
  $.tabBacklog?.addEventListener('click', () => setActiveTab('backlog'));
  $.tabCapture?.addEventListener('click', () => setActiveTab('capture'));

  $.datePrev?.addEventListener('click', () => {
    state.selectedDate = shiftDateText(state.selectedDate, -1);
    renderToday();
  });
  $.dateNext?.addEventListener('click', () => {
    state.selectedDate = shiftDateText(state.selectedDate, 1);
    renderToday();
  });
  $.dateToday?.addEventListener('click', () => {
    state.selectedDate = toDateText(new Date());
    renderToday();
  });

  $.backlogSearch?.addEventListener('input', () => {
    state.backlogSearchText = $.backlogSearch.value;
    renderBacklog();
  });

  $.taskModalClose?.addEventListener('click', closeTaskDetail);
  $.taskModal?.addEventListener('click', (event) => {
    if (event.target === $.taskModal) closeTaskDetail();
  });
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && $.taskModal && !$.taskModal.hidden) closeTaskDetail();
  });

  $.clientIdInput.value = state.clientId;
  $.saveClientId?.addEventListener('click', () => {
    const next = String($.clientIdInput.value || '').trim();
    state.clientId = next;
    localStorage.setItem(STORAGE_KEYS.clientId, next);
    state.tokenClient = null;
    setMessage($.authMessage, next ? 'Client ID를 저장했습니다.' : 'Client ID를 비웠습니다.');
  });

  $.connectGoogle?.addEventListener('click', async () => {
    const ok = await ensureConnected('consent');
    if (!ok) {
      setMessage($.authMessage, 'Google 인증에 실패했습니다. 설정을 확인하세요.');
    }
  });

  $.disconnectGoogle?.addEventListener('click', () => {
    if (state.accessToken && window.google?.accounts?.oauth2?.revoke) {
      window.google.accounts.oauth2.revoke(state.accessToken, () => {});
    }
    clearToken();
    renderAuthState();
    setMessage($.authMessage, '연결을 해제했습니다.');
  });

  $.refreshLatest?.addEventListener('click', () => {
    void refreshLatest();
  });

  $.captureDetailToggle?.addEventListener('click', () => {
    const opening = Boolean($.captureDetail?.hidden);
    if ($.captureDetail) $.captureDetail.hidden = !opening;
    if ($.captureDetailToggle) $.captureDetailToggle.textContent = opening ? '- 상세 정보 접기' : '+ 상세 정보 입력';
    if (opening) populateCaptureDetailOptions();
  });

  $.captureForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const title = String($.captureInput.value || '').trim();
    if (!title) return;

    const plannedDate = $.capturePlannedDate?.value || null;
    const captureEvent = {
      event_id: crypto.randomUUID(),
      type: 'capture',
      title,
      occurred_at: nowIso(),
      category: $.captureCategory?.value || null,
      priority: $.capturePriority?.value || null,
      goal_id: $.captureGoal?.value ? Number($.captureGoal.value) : null,
      place_id: $.capturePlace?.value ? Number($.capturePlace.value) : null,
      planned_date: plannedDate,
      due_date: $.captureDueDate?.value || null,
      note: $.captureNote?.value.trim() || null,
    };

    await enqueueOrUpload([captureEvent], '캡처를 업로드했습니다.');

    state.recentCaptures.unshift(captureEvent);
    state.recentCaptures = state.recentCaptures.slice(0, 3);
    renderRecent();

    $.captureInput.value = '';
    resetCaptureDetail();
    if ($.captureDetail) $.captureDetail.hidden = true;
    if ($.captureDetailToggle) $.captureDetailToggle.textContent = '+ 상세 정보 입력';
  });

  window.addEventListener('online', () => {
    void flushPendingEvents();
  });
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('./sw.js').catch(() => {
    // Ignore service worker failures.
  });
}

async function bootstrap() {
  loadTokenFromSession();
  renderAuthState();
  setupEvents();
  renderToday();
  renderRecent();
  await refreshPendingCount();
  if (hasUsableToken()) {
    void refreshLatest();
    void flushPendingEvents();
  }
  registerServiceWorker();
}

void bootstrap();
