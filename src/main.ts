import { bootstrapApplication } from '@angular/platform-browser';
import { appConfig } from './app/app.config';
import { App } from './app/app';

// LOOP-GUARD: a chunk that fails to load used to reload the page unconditionally. When
// the failure is permanent instead of transient — a deploy that removed a chunk, a
// proxy that answers HTML 200 for a missing .js, a stale service worker — the reloaded
// page hits the same error and reloads again, so the operator gets a page that flashes
// forever, with no clue why (the console is stubbed below unless ?debug=true).
// One reload per tab session is enough for the real case (a stale chunk after a
// deploy); the flag is cleared once the app is up so a later deploy can still reload.
const CHUNK_RELOAD_FLAG = 'pbp-chunk-reload-attempted';

function reloadOncePerSession(): void {
  try {
    if (window.sessionStorage.getItem(CHUNK_RELOAD_FLAG)) {
      console.error(
        '[Dashboard] โหลด chunk ไม่สำเร็จต่อเนื่อง — ไม่ reload ซ้ำ (กันหน้ากระพริวนิ่ง) ' +
        'กรุณาปิดแล้วเปิดแท็บใหม่ หรือแจ้งผู้ดูแลระบบ'
      );
      return;
    }
    window.sessionStorage.setItem(CHUNK_RELOAD_FLAG, '1');
  } catch {
    // Private mode / storage blocked: fall back to the old behaviour rather than
    // leaving the user on a broken page with a guard that cannot remember anything.
  }
  window.location.reload();
}

function clearChunkReloadFlag(): void {
  try {
    window.sessionStorage.removeItem(CHUNK_RELOAD_FLAG);
  } catch {
    // Nothing to clear if storage is unavailable.
  }
}

if (typeof window !== 'undefined') {
  // เมื่อมีการอัปเดตระบบ/บิลด์ใหม่ หากเบราว์เซอร์ยังค้าง chunk เก่า ให้ reload เพื่อดึงเวอร์ชันล่าสุดอัตโนมัติ
  window.addEventListener('error', (event) => {
    const msg = event?.message || '';
    if (msg.includes('Failed to fetch dynamically imported module') || msg.includes('Loading chunk')) {
      reloadOncePerSession();
    }
  });
  window.addEventListener('unhandledrejection', (event) => {
    const reason = String(event?.reason || '');
    if (reason.includes('Failed to fetch dynamically imported module') || reason.includes('Loading chunk')) {
      reloadOncePerSession();
    }
  });

  // ซ่อน console log ในบราวเซอร์เพื่อความปลอดภัยและความสะอาดของหน้าจอ
  if (!window.location.search.includes('debug=true')) {
    console.log = () => {};
    console.info = () => {};
    console.debug = () => {};
  }
}

bootstrapApplication(App, appConfig)
  .then(() => {
    // The app is running: the chunk problem, if there was one, is behind us.
    if (typeof window !== 'undefined') clearChunkReloadFlag();
  })
  .catch((err) => console.error(err));
