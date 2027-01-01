const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';

const LATEST_FILE = 'flowday-latest.json';
const INBOX_FILE = 'flowday-mobile-inbox.json';
// schema 2 adds day_task_postpone/day_task_undone (M-3). Older desktop builds
// still handle this file safely — see server/inboxApply.js's INBOX_SCHEMA comment.
const MOBILE_INBOX_SCHEMA = 2;

// `new URL('/files', 'https://.../drive/v3')` resolves to the host root and drops
// the API path (see server/driveClient.js's buildUrl for the same pitfall), so the
// base and path are concatenated into a single string instead.
function driveUrl(base, path, params = {}) {
  const url = new URL(`${base}${path}`);
  for (const [key, value] of Object.entries(params)) {
    if (value == null || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  return url;
}

function escapeDriveQueryValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function readError(response) {
  const text = await response.text().catch(() => '');
  if (!text) return `${response.status} ${response.statusText}`;
  try {
    const payload = JSON.parse(text);
    return payload?.error?.message ?? payload?.message ?? text;
  } catch {
    return text;
  }
}

async function driveFetch(token, url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.headers ?? {}),
    },
  });

  if (!res.ok) {
    const detail = await readError(res);
    throw new Error(`drive_request_failed: ${detail}`);
  }

  return res;
}

export async function findFileByName(token, name) {
  const query = `name = '${escapeDriveQueryValue(name)}' and trashed = false`;
  const url = driveUrl(DRIVE_API_BASE, '/files', {
    q: query,
    spaces: 'appDataFolder',
    fields: 'files(id,name,modifiedTime,size)',
    pageSize: 10,
  });
  const res = await driveFetch(token, url);
  const payload = await res.json();
  const files = Array.isArray(payload?.files) ? payload.files : [];
  return files[0] ?? null;
}

export async function downloadJsonByName(token, name) {
  const file = await findFileByName(token, name);
  if (!file?.id) return { file: null, payload: null };

  const url = driveUrl(DRIVE_API_BASE, `/files/${file.id}`, { alt: 'media' });
  const res = await driveFetch(token, url);
  const text = await res.text();
  const payload = text ? JSON.parse(text) : null;
  return { file, payload };
}

function makeMultipartBody(metadata, jsonText) {
  const boundary = `flowday-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const body = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(metadata),
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    jsonText,
    `--${boundary}--`,
    '',
  ].join('\r\n');

  return { body, contentType: `multipart/related; boundary=${boundary}` };
}

export async function upsertJsonByName(token, name, payload) {
  const jsonText = `${JSON.stringify(payload, null, 2)}\n`;
  const file = await findFileByName(token, name);

  if (file?.id) {
    const url = driveUrl(DRIVE_UPLOAD_BASE, `/files/${file.id}`, {
      uploadType: 'media',
      supportsAllDrives: 'true',
    });
    await driveFetch(token, url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: jsonText,
    });
    return;
  }

  const { body, contentType } = makeMultipartBody({ name, parents: ['appDataFolder'] }, jsonText);
  const url = driveUrl(DRIVE_UPLOAD_BASE, '/files', {
    uploadType: 'multipart',
    supportsAllDrives: 'true',
  });
  await driveFetch(token, url, {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body,
  });
}

export async function readLatestSnapshot(token) {
  const { payload } = await downloadJsonByName(token, LATEST_FILE);
  return payload;
}

export async function appendInboxEvents(token, deviceId, events) {
  if (!Array.isArray(events) || events.length === 0) return;

  const { payload } = await downloadJsonByName(token, INBOX_FILE);
  const base = payload && typeof payload === 'object' ? payload : {};
  const existing = Array.isArray(base.events) ? base.events : [];

  const mergedMap = new Map();
  for (const event of existing) {
    const id = String(event?.event_id || '').trim();
    if (!id) continue;
    mergedMap.set(id, event);
  }
  for (const event of events) {
    const id = String(event?.event_id || '').trim();
    if (!id) continue;
    mergedMap.set(id, event);
  }

  const mergedEvents = Array.from(mergedMap.values()).sort((a, b) => String(a.occurred_at || '').localeCompare(String(b.occurred_at || '')));

  const nextPayload = {
    inbox_schema: Math.max(Number(base.inbox_schema ?? 1) || 1, MOBILE_INBOX_SCHEMA),
    device_id: base.device_id ?? deviceId,
    events: mergedEvents,
  };

  await upsertJsonByName(token, INBOX_FILE, nextPayload);
}
