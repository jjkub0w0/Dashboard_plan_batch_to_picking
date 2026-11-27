/**
 * Yesterday Review Service — "สรุปย้อนหลังเมื่อวาน" (post-mortem)
 * ---------------------------------------------------------------------------
 * วัตถุประสงค์ (ผู้ใช้สั่ง 2568-11-17): ส่งเข้า LINE ตอนเช้าของทุกวัน แต่เป็นข้อมูล
 * ของ **วันก่อนหน้า (ปัจจุบัน - 1)** ที่ sync เสร็จสมบูรณ์แล้ว เพื่อให้เจ้าหน้าที่
 *   1) เห็นว่า "เมื่อวานสินค้าไหนถูกจัดสลับล็อตมากที่สุด" (อันดับ + จำนวนชิ้น)
 *   2) มีหลักฐานไปหาสาเหตุ: คู่ล็อต plan→actual ที่เจอบ่อย, pattern วันหมดอายุ
 *      (หยิบล็อตเก่ากว่าแผน = FEFO เพี้ยน?), จังหวัด/ลูกค้า/ทริปที่เกิดซ้ำ
 *
 * ตัวเลขทั้งหมดนับจาก snapshot จริง (deterministic) — ไม่มีการพยากรณ์ในไฟล์นี้
 */
import fs from 'fs/promises';
import path from 'path';
import { config } from '../config/config.js';
import { DataLoaderService } from './data-loader.service.js';
import { CalculationService } from './calculation.service.js';
import { createLogger } from '../utils/logger.js';

const dataLoader = new DataLoaderService();
const calculator = new CalculationService();

const log = createLogger('yesterday-review');

const DATE_FILE_RE = /^\d{4}-\d{2}-\d{2}\.json$/;

export interface SwapPair {
  plan: string;
  actual: string;
  count: number;
}

/** เคส "จัดสลับแบบ batch ตัวเดียว": แผนแตกหลาย lot แต่หยิบจริง lot เดียว (lot นั้นอยู่ในแผน) */
export interface SingleBatchCase {
  so: string;
  do?: string;
  trip: string;
  qty: number;
  /** lot ในแผนทั้งหมด เช่น "2610200001(23), 2610270001(70), 2610260001(7)" */
  planBatches: string;
  /** lot ที่หยิบจริง (ตัวเดียว) */
  picked: string;
  /** lot ในแผนที่ไม่ถูกหยิบเลย */
  missing: string;
}

/** เคสรายบรรทัดต่อ SO — ผู้ใช้ขอ "แยกไปเลยว่า SO ตัวไหน แต่ละตัว" (2568-11-18) */
export interface ReviewCase {
  so: string;
  trip: string;
  /** lot ในแผนทั้งหมด พร้อมจำนวน เช่น "2610200001(23), 2610270001(70)" */
  plan: string;
  /** lot ที่หยิบจริง + จำนวนบรรทัดนี้ เช่น "2610270001(100)" */
  picked: string;
  /** swap = สลับล็อต, single = batch ตัวเดียว, qty = ถูกล็อตแต่ยอดในกลุ่มไม่ครบ */
  kind: 'swap' | 'single' | 'qty';
}

export interface ReviewSkuItem {
  sku: string;
  lines: number;          // จำนวนบรรทัดที่สลับล็อต
  qty: number;            // จำนวนชิ้นที่สลับ
  pctOfSkuLines: number;  // เทียบกับบรรทัดทั้งหมดของ SKU นั้นในวันนั้น
  topPairs: SwapPair[];   // คู่ plan→actual ที่เจอบ่อยสุด (สูงสุด 3)
  topTrips: string[];
  /** เคส "จัดสลับแบบ batch ตัวเดียว" (แผนหลาย lot -> หยิบ lot เดียวในแผน) สูงสุด 3 ต่อ SKU */
  singleBatchCases?: SingleBatchCase[];
  /** รายละเอียดราย SO ทุกบรรทัดที่ MISMATCH (สูงสุด 6 ต่อ SKU) */
  cases?: ReviewCase[];
  topCustomer?: string;
  topProvince?: string;
  /** ถ้าหยิบ "ล็อตเก่ากว่าแผน" บ่อย = สัญญาณ FEFO/หน้างานหยิบตามของมีจริง */
  olderThanPlanShare?: number; // 0..1
  /** lot แบบ YYYYMMDDxxxx เรียงห่างกัน 1 วัน บ่อย (ปัดวัน/ตัดรอบผิด) */
  adjacentDayShare?: number;   // 0..1
}

export interface CrossSwapCase {
  plannedSku: string;
  pickedSku: string;      // เจ้าของล็อตจริงที่หยิบมา (สืบทอดจากประวัติทั้งระบบ)
  count: number;          // เกิดซ้ำกี่ครั้ง (ทั้งประวัติ)
  date: string;
  so: string;
  do: string;
  itemCode: string;
  skuName: string;
  planLot: string;
  actualLot: string;
  qty: number;
  trip: string;
  customer: string;
}

export interface YesterdayReview {
  date: string;
  generatedAt: string;
  totalLines: number;
  mismatchLines: number;
  mismatchQty: number;
  mismatchPct: number;
  topSkus: ReviewSkuItem[];
  /** สลับข้ามตัวสินค้า (หยิบล็อตของ SKU อื่น) — กระทบลูกค้าตรง */
  crossPairs: { plannedSku: string; pickedSku: string; count: number }[];
  crossCases: CrossSwapCase[];
  /** ภาพรวม pattern ทั้งวัน */
  dayPatterns: {
    adjacentDayPct: number;  // % ของคู่ swap ที่ห่างกัน 1 วัน
    olderThanPlanPct: number; // % ที่ actual เก่ากว่า plan
  };
}

function parseQty(v: unknown): number {
  const n = Number(String(v ?? '').replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}

/** lot "YYMMDD" หรือ "YYMMDDnnnn" -> วัน (ISO) หรือ null */
function lotDate(lot: string): string | null {
  const m = /^(\d{2})(\d{2})(\d{2})(?:\d{4})?$/.exec(lot.trim());
  if (!m) return null;
  const yy = Number(m[1]);
  // lot ใช้ 2 หลัก: 25-99 = 2025-2099 (พอกับอายุสต๊อกปัจจุบัน)
  const year = 2000 + yy;
  const mm = Number(m[2]);
  const dd = Number(m[3]);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  return `${year}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

function daysBetween(a: string, b: string): number | null {
  const da = lotDate(a);
  const db = lotDate(b);
  if (!da || !db) return null;
  return Math.round((Date.parse(`${db}T00:00:00Z`) - Date.parse(`${da}T00:00:00Z`)) / 86_400_000);
}

/** snapshot file -> flat items (รองรับ both แบบ: array ของ array และ array ตรงๆ) */
async function loadSnapshotItems(dateStr: string): Promise<any[] | null> {
  const file = path.join(config.snapshotsDir, `${dateStr}.json`);
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf-8');
  } catch {
    return null;
  }
  const parsed = JSON.parse(raw);
  if (Array.isArray(parsed)) {
    if (parsed.length && Array.isArray(parsed[0])) return parsed.flat();
    return parsed;
  }
  if (Array.isArray(parsed?.items)) return parsed.items;
  return null;
}

async function findDateOrPrevious(dateStr: string): Promise<string | null> {
  const dir = config.snapshotsDir;
  let files: string[];
  try {
    files = (await fs.readdir(dir)).filter((f) => DATE_FILE_RE.test(f)).map((f) => f.slice(0, 10)).sort();
  } catch {
    return null;
  }
  if (files.includes(dateStr)) return dateStr;
  const earlier = files.filter((d) => d < dateStr);
  return earlier.length ? earlier[earlier.length - 1] : null;
}

class YesterdayReviewService {
  private cache = new Map<string, { ts: number; review: YesterdayReview }>();
  private static TTL = 30 * 60_000;

  /**
   * แผนที่ "ล็อตนี้เป็นของ SKU อะไร" สร้างจากประวัติ snapshot ทุกวัน (cache ทั้ง
   * กระบวนการ) — ใช้จับเคส สลับข้ามตัวสินค้า เช่น กะทิ12x1000 (ล็อต ...0001)
   * แต่หยิบ ล็อตที่เป็นเจ้าของของ กะทิขวด24x500 (ลูกค้าได้ของไม่ตรงตามสั่ง)
   */
  private static batchMap: Map<string, string> | null = null;
  private static pairTotals: Map<string, number> | null = null;

  /**
   * CACHE-SYNC: registered on syncService.afterSnapshotWrite in api.routes.ts, next to
   * the dataLoader / riskBrief clears, and called whenever a snapshot is really
   * rewritten. Three caches here used to keep answering from before the re-sync:
   *   - `cache`                → until its 30-minute TTL expired
   *   - the module dataLoader  → until its LRU evicted the date
   *   - batchMap / pairTotals  → FOREVER (built once from every snapshot file, and the
   *                              only thing that resets them was a process restart)
   * The last one is the user-visible one: force-syncing a day to correct its picked
   * batches left "ล็อตนี้เป็นของ SKU ไหน" answering with the pre-fix ownership map,
   * so the cross-SKU-swap cases this service exists to catch stayed wrong.
   */
  invalidate(date?: string): void {
    if (date) this.cache.delete(date);
    else this.cache.clear();
    dataLoader.clearCache(date);
    YesterdayReviewService.batchMap = null;
    YesterdayReviewService.pairTotals = null;
  }

  async buildBatchMap(): Promise<{ owner: Map<string, string>; pairs: Map<string, number> }> {
    if (YesterdayReviewService.batchMap && YesterdayReviewService.pairTotals) {
      return { owner: YesterdayReviewService.batchMap, pairs: YesterdayReviewService.pairTotals };
    }
    const dir = config.snapshotsDir;
    const files = (await fs.readdir(dir)).filter((f) => DATE_FILE_RE.test(f));
    const votes = new Map<string, Map<string, number>>(); // batch -> (sku -> votes)
    const misRefs: { sku: string; actual: string }[] = [];
    for (const f of files) {
      let items: any[];
      try {
        items = await loadSnapshotItems(f.slice(0, 10)) ?? [];
      } catch { continue; }
      for (const i of items) {
        const sku = String(i.sku_descriptions || i.Material || '?');
        for (const key of ['batchPlan', 'Batch', 'vrfyBatch']) {
          const b = String(i[key as keyof typeof i] ?? '').trim();
          if (b && b.length >= 6 && !b.includes('ไม่ได้')) {
            const m = votes.get(b) || new Map();
            m.set(sku, (m.get(sku) || 0) + 1);
            votes.set(b, m);
          }
        }
        if (i.batchStatus === 'MISMATCH') {
          const ab = String(i.vrfyBatch || i.Batch || '').trim();
          if (ab && ab.length >= 6) misRefs.push({ sku, actual: ab });
        }
      }
    }
    const owner = new Map<string, string>();
    for (const [b, m] of votes) {
      let best = ''; let bestN = 0;
      for (const [sku, n] of m) if (n > bestN) { best = sku; bestN = n; }
      if (best) owner.set(b, best);
    }
    // สถิติคู่ SKU สลับข้ามตัว "ทั้งประวัติ" (เช่น กะทิ12x1000 ⇄ กะทิขวด24x500 ×N ครั้ง)
    const pairCnt = new Map<string, number>();
    for (const r of misRefs) {
      const real = owner.get(r.actual);
      if (real && real !== r.sku) {
        const key = JSON.stringify([r.sku, real]);
        pairCnt.set(key, (pairCnt.get(key) || 0) + 1);
      }
    }
    YesterdayReviewService.batchMap = owner;
    YesterdayReviewService.pairTotals = pairCnt;
    return { owner, pairs: pairCnt };
  }

  async getReview(prevDate: string): Promise<YesterdayReview> {
    const hit = this.cache.get(prevDate);
    if (hit && Date.now() - hit.ts < YesterdayReviewService.TTL) return hit.review;

    const resolved = await findDateOrPrevious(prevDate);
    if (!resolved) throw new Error(`ไม่พบ snapshot ของวันที่ ${prevDate} และวันก่อนหน้า`);
    const items = await loadSnapshotItems(resolved);
    if (!items || !items.length) throw new Error(`snapshot ของ ${resolved} ว่าง`);

    // ---- เกณฑ์นับเดียวกับหน้า Dashboard (ผู้ใช้สั่ง 2568-11-18: "420 vs 380 ต้องตรงกัน") ----
    // ใช้ dataLoader ตัวเดียวกับ /api/dashboard: rawItems ที่ผ่านการกรองของระบบคือ
    // "380 บรรทัด" ที่แสดงบนหน้าเว็บ -> ตัวเลข LINE/mail/dashboard มาจากสูตรเดียวกัน
    let dashTotal = 0;
    let dashMismatchLines = 0;
    let dashMismatchQty = 0;
    let dashKeys: Set<string> | null = null;
    try {
      const rawItems = await dataLoader.loadPickingData(resolved);
      const calc = calculator.calculateDashboard(rawItems, resolved);
      const mk = (r: any) => `${String(r.orderNum || '').trim()}|${String(r.do || '').trim()}|${String(r.itemCode || '').trim()}`;
      dashKeys = new Set(rawItems.map(mk));
      dashTotal = Number(calc.metrics.totalLines) || rawItems.length;
      dashMismatchLines = Number(calc.metrics.mismatchedLines) || 0;
      dashMismatchQty = Number(calc.metrics.mismatchedQty) || 0;
    } catch (e: any) {
      log.warn(`ใช้เกณฑ์ dashboard ไม่ได้ (${e?.message}) — fallback เกณฑ์ raw snapshot`);
    }

    const judgedAll = items.filter((i) => i.batchStatus === 'MATCH' || i.batchStatus === 'MISMATCH');
    // เหลือเฉพาะแถวที่ dashboard นับ (key = SO|DO|itemCode)
    let judged = judgedAll;
    if (dashKeys) {
      judged = judgedAll.filter((i) => dashKeys!.has(
        `${String(i.ReferenceSDDocument || i.SO || '').trim()}|${String(i.Vbeln || i.DO || '').trim()}|${String(i.Material || '').trim()}`));
    }
    const mis = judged.filter((i) => i.batchStatus === 'MISMATCH');

    // ---- เคส สลับข้ามตัวสินค้า (ล็อตที่หยิบจริงเป็นของ SKU อื่น) ----
    const { owner, pairs } = await this.buildBatchMap();
    const crossCases: CrossSwapCase[] = [];
    for (const i of mis) {
      const sku = String(i.sku_descriptions || i.Material || '?');
      const ab = String(i.vrfyBatch || i.Batch || '').trim();
      const real = owner.get(ab);
      if (real && real !== sku) {
        crossCases.push({
          plannedSku: sku,
          pickedSku: real,
          count: pairs.get(JSON.stringify([sku, real])) || 1,
          date: resolved,
          so: String(i.ReferenceSDDocument || i.SO || ''),
          do: String(i.Vbeln || i.DO || ''),
          itemCode: String(i.Material || ''),
          skuName: sku,
          planLot: String(i.batchPlan || '').trim(),
          actualLot: ab,
          qty: parseQty(i.ActualDeliveryQuantity ?? i.qty),
          trip: String(i.trip_number || '').trim(),
          customer: String(i.ShipToFullName || '').trim().split('/')[0].trim(),
        });
      }
    }
    crossCases.sort((x, y) => y.count - x.count || y.qty - x.qty);
    const crossPairAgg = new Map<string, { plannedSku: string; pickedSku: string; count: number }>();
    for (const c of crossCases) {
      const k = `${c.plannedSku}|||${c.pickedSku}`;
      const p = crossPairAgg.get(k) || { plannedSku: c.plannedSku, pickedSku: c.pickedSku, count: 0 };
      p.count += 1;
      crossPairAgg.set(k, p);
    }
    const crossPairs = [...crossPairAgg.values()].sort((a, b) => b.count - a.count).slice(0, 5);

    const skuAll = new Map<string, number>();
    for (const i of judged) skuAll.set(String(i.sku_descriptions || i.Material || '?'), (skuAll.get(String(i.sku_descriptions || i.Material || '?')) || 0) + 1);

    // aggregate ต่อ SKU
    const agg = new Map<string, {
      lines: number; qty: number;
      pairs: Map<string, SwapPair>;
      trips: Map<string, number>;
      customers: Map<string, number>;
      provinces: Map<string, number>;
      older: number; adjacent: number; dated: number;
      singleCases: SingleBatchCase[];
      cases: ReviewCase[];
    }>();

    let dayAdjacent = 0; let dayOlder = 0; let dayDated = 0;

    for (const i of mis) {
      const sku = String(i.sku_descriptions || i.Material || '?');
      const plan = String(i.batchPlan || '').trim();
      const actual = String(i.Batch || i.vrfyBatch || '').trim();
      const a = agg.get(sku) || { lines: 0, qty: 0, pairs: new Map(), trips: new Map(), customers: new Map(), provinces: new Map(), older: 0, adjacent: 0, dated: 0, singleCases: [] as SingleBatchCase[], cases: [] as ReviewCase[] };
      a.lines += 1;
      a.qty += parseQty(i.ActualDeliveryQuantity ?? i.qty);

      if (plan && actual && plan !== actual && !plan.includes('ไม่ได้')) {
        const pk = `${plan}→${actual}`;
        const p = a.pairs.get(pk) || { plan, actual, count: 0 };
        p.count += 1;
        a.pairs.set(pk, p);

        const diff = daysBetween(plan, actual);
        if (diff !== null) {
          a.dated += 1; dayDated += 1;
          if (diff < 0) { a.older += 1; dayOlder += 1; }
          if (Math.abs(diff) === 1) { a.adjacent += 1; dayAdjacent += 1; }
        }
      }
      const trip = String(i.trip_number || '').trim();
      if (trip) a.trips.set(trip, (a.trips.get(trip) || 0) + 1);
      // ---- เคส "จัดสลับแบบ batch ตัวเดียว": แผนแตกหลาย lot แต่หยิบ lot เดียวที่อยู่ในแผน ----
      const fbArr = Array.isArray((i as any).FirstBatch) ? (i as any).FirstBatch
        : Array.isArray((i as any).firstBatch) ? (i as any).firstBatch : [];
      const planLots = fbArr
        .map((fb: any) => ({ lot: String(fb?.Batch ?? '').trim(), qty: parseQty(fb?.QTY) }))
        .filter((fb: any) => fb.lot && fb.lot.length >= 6 && !fb.lot.includes('ไม่ได้'));
      const distinctPlan = new Set(planLots.map((fb: any) => fb.lot));
      if (plan && actual && plan === actual && distinctPlan.size >= 2) {
        const planBatches = planLots.map((fb: any) => `${fb.lot}(${fb.qty})`).join(', ');
        const missing = [...distinctPlan].filter((l) => l !== actual).join(', ');
        a.singleCases.push({
          so: String(i.ReferenceSDDocument || '').trim(),
          do: String((i as any).DO || i.DeliveryNumber || i.do || '').trim() || undefined,
          trip: trip || '-',
          qty: Math.round(parseQty(i.ActualDeliveryQuantity ?? i.qty)),
          planBatches,
          picked: actual,
          missing,
        });
      }
      // ---- เคสราย SO ต่อ SKU (ทุกบรรทัด MISMATCH) ----
      const fbArrForCase = Array.isArray((i as any).FirstBatch) ? (i as any).FirstBatch
        : Array.isArray((i as any).firstBatch) ? (i as any).firstBatch : [];
      const planLotsForCase = fbArrForCase
        .map((fb: any) => ({ lot: String(fb?.Batch ?? '').trim(), qty: parseQty(fb?.QTY) }))
        .filter((fb: any) => fb.lot && fb.lot.length >= 6 && !fb.lot.includes('ไม่ได้'));
      const distinctPlanForCase = new Set(planLotsForCase.map((fb: any) => fb.lot));
      const lineQty = Math.round(parseQty(i.ActualDeliveryQuantity ?? i.qty));
      let kind: ReviewCase['kind'] = 'swap';
      if (plan && actual && plan === actual) kind = distinctPlanForCase.size >= 2 ? 'single' : 'qty';
      a.cases.push({
        so: String(i.ReferenceSDDocument || '').trim() || '-',
        trip: trip || '-',
        plan: planLotsForCase.length ? planLotsForCase.map((fb: any) => `${fb.lot}(${fb.qty})`).join(' + ') : (plan || '-'),
        picked: actual ? `${actual}(${lineQty})` : '-',
        kind,
      });
      const cust = String(i.ShipToFullName || '').trim();
      if (cust) a.customers.set(cust, (a.customers.get(cust) || 0) + 1);
      const prov = String(i.province || '').trim();
      if (prov) a.provinces.set(prov, (a.provinces.get(prov) || 0) + 1);
      agg.set(sku, a);
    }

    const topSkus: ReviewSkuItem[] = [...agg.entries()]
      .map(([sku, a]) => ({
        sku,
        lines: a.lines,
        qty: Math.round(a.qty),
        pctOfSkuLines: Number(((a.lines / (skuAll.get(sku) || 1)) * 100).toFixed(0)),
        topPairs: [...a.pairs.values()].sort((x, y) => y.count - x.count).slice(0, 3),
        topTrips: [...a.trips.entries()].sort((x, y) => y[1] - x[1]).slice(0, 2).map(([t]) => t),
        singleBatchCases: (() => {
          const seen = new Set<string>();
          return a.singleCases
            .sort((x, y) => y.qty - x.qty)
            .filter((c) => { const k = `${c.so}|${c.picked}`; if (seen.has(k)) return false; seen.add(k); return true; })
            .slice(0, 3);
        })(),
        cases: a.cases.sort((x, y) => {
          const q = (s: ReviewCase) => { const m = s.picked.match(/\((\d+)\)$/); return m ? Number(m[1]) : 0; };
          return q(y) - q(x);
        }).slice(0, 6),
        topCustomer: [...a.customers.entries()].sort((x, y) => y[1] - x[1])[0]?.[0]?.split('/')[0]?.trim(),
        topProvince: [...a.provinces.entries()].sort((x, y) => y[1] - x[1])[0]?.[0],
        olderThanPlanShare: a.dated ? Number((a.older / a.dated).toFixed(2)) : undefined,
        adjacentDayShare: a.dated ? Number((a.adjacent / a.dated).toFixed(2)) : undefined,
      }))
      .sort((x, y) => y.qty - x.qty || y.lines - x.lines)
      .slice(0, 6);

    const mismatchQty = Math.round(mis.reduce((s, i) => s + parseQty(i.ActualDeliveryQuantity ?? i.qty), 0));
    const review: YesterdayReview = {
      date: resolved,
      generatedAt: new Date().toISOString(),
      // หัวข่าวใช้ตัวเลขตามเกณฑ์ dashboard ถ้าคำนวณได้ (ตรงกับการ์ดบนหน้าเว็บ)
      totalLines: dashTotal || judged.length,
      mismatchLines: dashMismatchLines || mis.length,
      mismatchQty: dashMismatchQty || mismatchQty,
      mismatchPct: (dashTotal || judged.length) ? Number((((dashMismatchLines || mis.length) / (dashTotal || judged.length)) * 100).toFixed(1)) : 0,
      topSkus,
      crossPairs,
      crossCases: crossCases.slice(0, 50),
      dayPatterns: {
        adjacentDayPct: dayDated ? Number(((dayAdjacent / dayDated) * 100).toFixed(0)) : 0,
        olderThanPlanPct: dayDated ? Number(((dayOlder / dayDated) * 100).toFixed(0)) : 0,
      },
    };

    this.cache.set(resolved, { ts: Date.now(), review });
    log.info(`[Review] ${resolved}: ${mis.length}/${judged.length} บรรทัด สลับล็อต (${review.mismatchPct}%) ~${mismatchQty} ชิ้น`);
    return review;
  }
}

export const yesterdayReviewService = new YesterdayReviewService();
