// OPFS 동기 접근 확인(워커 전용 API). 브라우저 안 SQLite(wa-sqlite 등)가 빠른 저장 방식으로 쓰는 기능이다.
// 메인 스레드에서 createWritable이 없는 iOS도 여기서는 쓸 수 있다 - 첫 기록이 없으면 여기서 남긴다.
self.onmessage = null;
(async () => {
  try {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle('flowday-check-sync.bin', { create: true });
    if (!handle.createSyncAccessHandle) {
      self.postMessage({ ok: false, error: 'createSyncAccessHandle 없음' });
      return;
    }
    const access = await handle.createSyncAccessHandle();
    const bytes = new TextEncoder().encode(new Date().toISOString());
    access.truncate(0);
    access.write(bytes, { at: 0 });
    access.flush();
    access.close();
    // 메인 스레드 표시 파일이 비어 있으면(iOS에서 createWritable이 없을 때) 여기서 처음 시각을 남긴다.
    const marker = await root.getFileHandle('flowday-check.txt', { create: true });
    const file = await marker.getFile();
    if (file.size === 0 && marker.createSyncAccessHandle) {
      const m = await marker.createSyncAccessHandle();
      m.write(bytes, { at: 0 });
      m.flush();
      m.close();
    }
    self.postMessage({ ok: true });
  } catch (error) {
    self.postMessage({ ok: false, error: String(error) });
  }
})();
