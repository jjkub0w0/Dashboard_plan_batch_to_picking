/**
 * Dock Schedule Service — เชื่อม Ampolfood Dock Schedule API
 * GET {AMPOLFOOD_API_BASE_URL}/api/dhl/dock-schedule?date=YYYY-MM-DD
 *   auth: X-API-Key (AMPOLFOOD_API_KEY) + X-Admin-Key (AMPOLFOOD_ADMIN_KEY) จาก .env
 *
 * ใช้จับ "เวลาจัดโหลดสินค้าเสร็จ" ของแต่ละ trip (loaded_at - arrived_at)
 * แสดงใต้เลข Trip ในหน้า dashboard — ตัวเลขมาจาก log เวลาจริงหน้างาน ไม่ใช่คำนวณจำลอง
 *
 * กัน server ปลายทางโดน spam: cache ต่อวัน 5 นาที + in-flight dedupe
 * (หน้า dashboard โหลด/SSE refresh ถี่ แต่ dock API ต้องการกดทีละครั้งต่อรอบ)
 */
import { config } from '../config/config.js';
import { fetchWithTimeout } from '../utils/http.js';
import { createLogger } from '../utils/logger.js';
import { tryNormalizeDate } from '../utils/date.js';

const log = createLogger('dock-schedule');

export interface DockScheduleRow {
  trip_no: string;
  dock_id?: string;
  time_slot?: number;
  end_time_slot?: number;
  supplier_name?: string;
  vehicle_no?: string | null;
  driver_name?: string | null;
  driver_phone?: string | null;
  arrived_at?: string | null;
  loaded_at?: string | null;
}

/** สรุปต่อ 1 trip — ระยะเวลาโหลด = loaded_at - arrived_at */
export interface TripLoadTime {
  trip: string;
  arrivedAt: string | null;
  loadedAt: string | null;
  /** นาทีที่โหลดเสร็จ (null ถ้ายังไม่มีเวลาครบสองฝั่ง) */
  loadMinutes: number | null;
  /** สถานะย่อสำหรับ UI: ไม่มา / กำลังโหลด / เสร็จแล้ว */
  state: 'not_arrived' | 'loading' | 'done';
  /**สายเกินเวลา slot นัดหรือไม่ (เทียบ loaded กับ end_time_slot) */
  overSlot?: boolean;
  /** จำนวน dock row ของ trip นี้ (รถหลายคันใน trip เดียว) */
  dockCount?: number;
  dockId?: string;
  timeSlot?: number;
  endSlot?: number;
}

const CACHE_TTL_MS = 5 * 60_000;

/** วันนี้แบบ timezone ไทย (YYYY-MM-DD) — ใช้เทียบว่าวันไหน "ปิดแล้ว" */
function todayBkkStr(): string {
  const now = new Date(Date.now() + 7 * 3600_000);
  return now.toISOString().slice(0, 10);
}

class DockScheduleService {
  private cache = new Map<string, { ts: number; rows: DockScheduleRow[] }>();
  private inflight = new Map<string, Promise<DockScheduleRow[]>>();

  async fetchByDate(dateStr: string): Promise<DockScheduleRow[]> {
    const date = tryNormalizeDate(dateStr);
    if (!date) throw new Error(`รูปแบบวันที่ไม่ถูกต้อง: ${dateStr}`);
    if (!config.ampolfood.baseUrl || !config.ampolfood.apiKey) {
      throw new Error('ไม่พบ AMPOLFOOD_API_BASE_URL / AMPOLFOOD_API_KEY ใน backend/.env');
    }

    const hit = this.cache.get(date);
    if (hit) {
      // วันในอดีต (BKK) ข้อมูลปิดแล้ว ไม่เปลี่ยนอีก -> cache ถาวรตลอดอายุ process
      // (แก้ช้า: คำถามย้อนหลังเคยต้อง fetch 7-10 วัน x ทุก 5 นาที → ตอบ 30-40 วิตอน cache ว่าง)
      const isPast = date < todayBkkStr();
      if (isPast || Date.now() - hit.ts < CACHE_TTL_MS) return hit.rows;
    }

    const running = this.inflight.get(date);
    if (running) return running;

    const url = `${config.ampolfood.baseUrl.replace(/\/$/, '')}/api/dhl/dock-schedule?date=${date}`;
    const task = (async () => {
      const resp = await fetchWithTimeout(
        url,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'X-API-Key': config.ampolfood.apiKey,
            ...(config.ampolfood.adminKey ? { 'X-Admin-Key': config.ampolfood.adminKey } : {}),
          },
        },
        { timeoutMs: config.ampolfood.timeout, retries: 1 }
      );
      if (!resp.ok) {
        const body = (await resp.text().catch(() => '')).slice(0, 200);
        throw new Error(`Dock API ตอบ HTTP ${resp.status}: ${body || resp.statusText}`);
      }
      const data = (await resp.json()) as { data?: DockScheduleRow[] };
      const rows = Array.isArray(data.data) ? data.data : [];
      this.cache.set(date, { ts: Date.now(), rows });
      log.info(`dock-schedule ${date}: ${rows.length} รายการ`);
      return rows;
    })().finally(() => this.inflight.delete(date));

    this.inflight.set(date, task);
    return task;
  }

  /**
   * สรุปเวลาโหลดต่อ trip — trip เดียวอาจมีหลาย dock row (รถหลายคัน)
   * ถ้ามีหลาย row ให้รวมเป็น "บรรทัด trip" เดียว: นับคันที่มา/โหลดเสร็จ + เวลารวมคันสุดท้าย
   */
  /**
   * อุ่น cache ล่วงหลัง: วันนี้/พรุ่งนี้/14 วันย้อนหลัง — เรียกตอน server สตาร์ท
   * เพื่อให้คำถาม AI แรกไม่ต้องรอ fetch 10+ วัน (เคยช้า ~40 วิ)
   */
  async warmRecentDays(): Promise<void> {
    const today = todayBkkStr();
    const dates: string[] = [];
    for (let k = -1; k <= 14; k++) {
      const d = new Date(`${today}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() - k);
      dates.push(d.toISOString().slice(0, 10));
    }
    const results = await Promise.allSettled(dates.map((d) => this.fetchByDate(d)));
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    log.info(`warm dock cache: ${ok}/${dates.length} วันพร้อมตอบทันที`);
  }

  async getTripLoadTimes(dateStr: string): Promise<Record<string, TripLoadTime>> {
    const rows = await this.fetchByDate(dateStr);
    const out: Record<string, TripLoadTime> = {};

    for (const r of rows) {
      const trip = (r.trip_no || '').trim();
      if (!trip) continue;
      const arr = r.arrived_at ? Date.parse(r.arrived_at) : NaN;
      const load = r.loaded_at ? Date.parse(r.loaded_at) : NaN;

      const minutes =
        Number.isFinite(arr) && Number.isFinite(load) && load >= arr
          ? Math.round((load - arr) / 60_000)
          : null;

      const endSlotMin = r.end_time_slot;
      let overSlot: boolean | undefined;
      if (Number.isFinite(load) && typeof endSlotMin === 'number') {
        const d = new Date(load);
        const loadHM = d.getHours() * 60 + d.getMinutes();
        overSlot = loadHM > endSlotMin;
      }

      const item: TripLoadTime = {
        trip,
        arrivedAt: r.arrived_at ?? null,
        loadedAt: r.loaded_at ?? null,
        loadMinutes: minutes,
        state: Number.isFinite(load) ? 'done' : Number.isFinite(arr) ? 'loading' : 'not_arrived',
        ...(overSlot !== undefined ? { overSlot } : {}),
        dockId: r.dock_id,
        timeSlot: r.time_slot,
        endSlot: r.end_time_slot,
      };

      // trip ซ้ำหลาย dock: เก็บ "คันที่เพิ่งสุด" เป็นค่าหลัก + นับจำนวนคัน
      const prev = out[trip];
      if (!prev) {
        out[trip] = { ...item, dockCount: rows.filter((x) => (x.trip_no || '').trim() === trip).length } as TripLoadTime & { dockCount: number };
      } else if ((item.loadedAt || '') > (prev.loadedAt || '')) {
        const dc = (prev as TripLoadTime & { dockCount?: number }).dockCount;
        out[trip] = { ...item, ...(dc ? { dockCount: dc } : {}) } as TripLoadTime & { dockCount?: number };
      }
    }
    return out;
  }
}

export const dockScheduleService = new DockScheduleService();
