import { bootstrapApplication } from '@angular/platform-browser';
import { appConfig } from './app/app.config';
import { App } from './app/app';

if (typeof window !== 'undefined') {
  // เมื่อมีการอัปเดตระบบ/บิลด์ใหม่ หากเบราว์เซอร์ยังค้าง chunk เก่า ให้ reload เพื่อดึงเวอร์ชันล่าสุดอัตโนมัติ
  window.addEventListener('error', (event) => {
    const msg = event?.message || '';
    if (msg.includes('Failed to fetch dynamically imported module') || msg.includes('Loading chunk')) {
      window.location.reload();
    }
  });
  window.addEventListener('unhandledrejection', (event) => {
    const reason = String(event?.reason || '');
    if (reason.includes('Failed to fetch dynamically imported module') || reason.includes('Loading chunk')) {
      window.location.reload();
    }
  });

  // ซ่อน console log ในบราวเซอร์เพื่อความปลอดภัยและความสะอาดของหน้าจอ
  if (!window.location.search.includes('debug=true')) {
    console.log = () => {};
    console.info = () => {};
    console.debug = () => {};
  }
}

bootstrapApplication(App, appConfig).catch((err) => console.error(err));
