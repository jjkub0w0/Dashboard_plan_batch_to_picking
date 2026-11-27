/**
 * =============================================================================
 * Morning Risk Brief Service
 * =============================================================================
 * ประเมิน "ความเสี่ยงหยิบผิดล็อต (MISMATCH)" ของแผนแต่ละรายการ BEFORE the
 * warehouse actually picks, จากสถิติย้อนหลัง 28 วันของ snapshot.
 *
 * หลักการ (ยืนยันด้วย POC บนข้อมูลจริง 55 วัน ก่อนลงมือ):
 *  - ความเสี่ยงกระจุกตัวที่ SKU เดิม/จังหวัดเดิม ซ้ำๆ (เช่น 62% ของแซ่บไมค์
 *    580 ไลน์ย้อนหลัง คือ MISMATCH) จึงทำนายระดับ "บรรทัด/ทริป" ได้
 *  - ตัวเลขทุกตัวใน brief มาจากการคำนวณ deterministic — LLM (ถ้ามี) มีหน้าที่
 *    เรียบเรียงถ้อยคำ ONLY, โครงสร้างนี้ตัดปัญหา "AI แต่งตัวเลข" โดยธรรมชาติ
 *
 * Model ต่อ 1 บรรทัดแผน:
 *   risk = 0.5 * rateSKU(28d, smoothed) + 0.3 * rateSKU(5 วันล่าสุด) + 0.2 * rateจังหวัด
 *   smoothing = Bayesian prior ที่อัตรา globale + pseudo-count 20 (กัน 1/1 = 100%)
 *
 * ไม่แตะ pipeline/sync/resolveBatchPlan เดิม — อ่าน snapshot อย่างเดียว
 * =============================================================================
 */
import fsp from 'fs/promises';
import path from 'path';
import { config } from '../config/config.js';
import { createLogger } from '../utils/logger.js';
import { tryNormalizeDate, getTodayDateStr } from '../utils/date.js';

const log = createLogger('risk-brief');

// ---- Types ------------------------------------------------------------------

export interface RiskSkuItem {
  sku: string;
  linesToday: number;
  riskQty: number;
  histMismatch: number;
  histTotal: number;
  histRatePct: number;
  riskScore: number; // 0..1 ความน่าจะเป็นที่จะ MISMATCH ของบรรทัดนี้
  topProvince?: string;
}

export interface RiskTripItem {
  trip: string;
  lines: number;
  totalQty: number;
  expectedMismatchQty: number; // ผลรวม risk x qty
  riskScore: number;           // เฉลี่ยถ่วงน้ำหนัก
  topSkus: string[];
}

export interface RiskBrief {
  date: string;
  generatedAt: string;
  lookbackDays: number;
  baselinePct: number;       // อัตรา MISMATCH รวมของช่วงย้อนหลัง (%)
  totalLines: number;
  scoredLines: number;
  expectedMismatchQty: number;
  /**
   * Forecast % ที่จะหยิบพลาดของวัน (เชิงบรรทัด) = ค่าเฉลี่ย risk ทุกบรรทัด x100
   * — ต่างจาก baselinePct (อดีต) ตัวนี้คือ "พยากรณ์ของวันนี้โดยเฉพาะ"
   */
  forecastMismatchPct: number;
  highRiskLines: number;     // จำนวนบรรทัดที่ risk >= high threshold
  topSkus: RiskSkuItem[];
  topTrips: RiskTripItem[];
  dowNote?: string;          // ข้อสังเกตวันในสัปดาห์ (ข้อมูลจริง ไม่ใช่ตัวเลขจำลอง)
  narrative: string;         // ข้อความสรุป (LLM หรือ template fallback)
  narrativeSource: 'llm' | 'template';
  markdown: string;          // brief ฉบับ markdown พร้อมส่งต่อ
}

const DATE_FILE_RE = /^\d{4}-\d{2}-\d{2}\.json$/;
/**
 * FULL-HISTORY MODE (ตามคำสั่งผู้ใช้ 2026-11-17): สถิติฐาน (SKU/จังหวัด) ใช้
 * snapshot ทุกวันย้อนหลังทั้งหมด ไม่ใช่แค่ 28 วัน — อัตราราย SKU ที่ข้อมูลนิ่ง
 * (เช่น แซ่บไมค์ 65.7% จาก 919 บรรทัด 56 วัน) คือสัญญาณจริงที่ rolling window
 * เคยทิ้งไป ส่วน RECENCY_DAYS ยังคงไว้เป็นน้ำหนัก "แนวโน้มล่าสุด" แยกชั้น
 * (base = ประวัติทั้งหมด, recency = 5 วันล่าสุด — สองมุมมองรวมกันแบบถ่วงน้ำหนัก)
 */
const LOOKBACK_DAYS = Infinity;
const RECENCY_DAYS = 5;
const PRIOR_N = 20;          // pseudo-count ของ Bayesian smoothing
const BRIEF_TTL_MS = 30 * 60 * 1000; // 30 นาที ต่อวัน

interface SkuStat { mismatch: number; total: number; recent: number[] /* [m,n] ต่อวัน 5 วัน */ }

class RiskBriefService {
  private cache = new Map<string, { brief: RiskBrief; builtAt: number }>();
  private inflight = new Map<string, Promise<RiskBrief>>();
  /** วันที่ broadcast เช้าแล้ว (กันเด้งซ้ำเมื่อ scheduler เผชิญหลายรอบ) */
  private broadcastDates = new Set<string>();
  /** snapshot files ที่อ่านแล้ว (เฉพาะ window ย้อนหลัง — เล็ก จึง cache ง่าย) */
  private snapshotCache = new Map<string, { items: any[]; mtimeMs: number }>();

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /** สร้าง (หรืออ่านจากแคช) brief ของวันที่ระบุ */
  public async getBrief(dateStr: string, force = false): Promise<RiskBrief> {
    const date = tryNormalizeDate(dateStr);
    if (!date) throw new Error(`รูปแบบวันที่ไม่ถูกต้อง (ต้องเป็น YYYY-MM-DD): "${dateStr}"`);
    const cached = this.cache.get(date);
    if (!force && cached && Date.now() - cached.builtAt < BRIEF_TTL_MS) {
      return cached.brief;
    }

    // inflight dedupe — คนเปิดหน้าพร้อมกันคำนวณครั้งเดียว
    const running = this.inflight.get(date);
    if (running) return running;

    const run = this.buildBrief(date)
      .then((brief) => {
        this.cache.set(date, { brief, builtAt: Date.now() });
        return brief;
      })
      .finally(() => this.inflight.delete(date));
    this.inflight.set(date, run);
    return run;
  }

  /** controller helper: ไม่ส่ง date มา = วันนี้ */
  public async getBriefTodayOrParam(dateStr: string | undefined, force = false): Promise<RiskBrief> {
    return this.getBrief(dateStr || getTodayDateStr(), force);
  }

  /** ใช้โดย scheduler: วันนี้ถึงเวลา broadcast เช้าแล้วหรือยัง (และยังไม่เคยส่ง) */
  public morningBroadcastDue(todayStr: string): boolean {
    if (this.broadcastDates.has(todayStr)) return false;
    const bkk = new Date(Date.now() + 7 * 60 * 60 * 1000);
    const hour = bkk.getUTCHours();
    // เงามเช้า 07:00–11:00 (สายกว่านั้นถือว่า "เช้าสาย" แต่ยังควรได้ brief)
    return hour >= 7 && hour < 11;
  }

  public markBroadcast(dateStr: string): void {
    this.broadcastDates.add(dateStr);
    // กัน set โตเกิน (เก็บแค่ไม่กี่วันก็พอ)
    if (this.broadcastDates.size > 40) {
      const arr = [...this.broadcastDates].sort();
      for (const d of arr.slice(0, arr.length - 40)) this.broadcastDates.delete(d);
    }
  }

  /** invalidate แคชของวันนั้น (เรียกเมื่อ snapshot ถูก re-sync) */
  public invalidate(dateStr: string): void {
    const date = tryNormalizeDate(dateStr);
    if (date) {
      this.cache.delete(date);
      this.snapshotCache.delete(date);
    }
  }

  // ---------------------------------------------------------------------------
  // Core
  // ---------------------------------------------------------------------------

  private async readSnapshotItems(date: string): Promise<any[]> {
    const p = path.join(config.snapshotsDir, `${date}.json`);
    try {
      const stat = await fsp.stat(p);
      const hit = this.snapshotCache.get(date);
      if (hit && hit.mtimeMs === stat.mtimeMs) return hit.items;
      const parsed = JSON.parse(await fsp.readFile(p, 'utf8'));
      // โครงสร้าง 2 มิติ [ data_snapshot(TMS), OUT_DHL ] — ใช้ TMS เท่านั้น
      let items: any[] = [];
      if (Array.isArray(parsed)) {
        items = parsed.length > 0 && Array.isArray(parsed[0]) ? parsed[0] : parsed;
      } else if (parsed && typeof parsed === 'object') {
        items = parsed.data || parsed.dhl || parsed.items || [];
      }
      this.snapshotCache.set(date, { items, mtimeMs: stat.mtimeMs });
      // กันแคชโตเกินจำเป็น (window ย้อนหลัง + วันนี้ เท่านั้นที่หมุนเวียน)
      if (this.snapshotCache.size > 60) {
        for (const k of [...this.snapshotCache.keys()].sort().slice(0, this.snapshotCache.size - 60)) {
          this.snapshotCache.delete(k);
        }
      }
      return items;
    } catch {
      return [];
    }
  }

  private static lineKey(i: any): string {
    return String(i.sku_descriptions || i.Material || '').trim().slice(0, 45);
  }

  /** เฉพาะบรรทัดที่ "ตัดสินได้" (MATCH/MISMATCH) — PENDING/legacy ไม่นับเป็นตัวอย่าง */
  private static isScored(i: any): boolean {
    return i.batchStatus === 'MATCH' || i.batchStatus === 'MISMATCH';
  }

  private static parseQty(v: any): number {
    const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/,/g, ''));
    return Number.isFinite(n) ? n : 0;
  }

  /** Wilson-style Bayesian smoothing: (m + priorRate*PRIOR_N) / (n + PRIOR_N) */
  private static smooth(m: number, n: number, priorRate: number): number {
    return (m + priorRate * PRIOR_N) / (n + PRIOR_N);
  }

  private async buildBrief(date: string): Promise<RiskBrief> {
    const t0 = Date.now();
    // 1) ระบุวันย้อนหลังที่มี snapshot จริง (ไม่เกิน LOOKBACK_DAYS ก่อนหน้า date)
    let allDates: string[] = [];
    try {
      const files = await fsp.readdir(config.snapshotsDir);
      allDates = files.filter((f) => DATE_FILE_RE.test(f)).map((f) => f.replace('.json', '')).sort();
    } catch {
      throw new Error('อ่านโฟลเดอร์ snapshots ไม่ได้');
    }
    const lookback = allDates.filter((d) => d < date).slice(-LOOKBACK_DAYS);

    const todayItems = await this.readSnapshotItems(date);
    if (todayItems.length === 0) {
      throw new Error(`ยังไม่มีข้อมูลแผนของวันที่ ${date} (snapshot ว่าง — รอ sync ก่อน)`);
    }

    // 2) สร้างสถิติย้อนหลัง
    const skuStats = new Map<string, SkuStat>();
    const provStats = new Map<string, { m: number; n: number }>();
    const skuDayRate = new Map<string, Map<string, [number, number]>>(); // sku -> date -> [m,n]
    const dowStats = new Map<number, { m: number; n: number }>();
    let globalM = 0;
    let globalN = 0;

    for (const d of lookback) {
      const items = await this.readSnapshotItems(d);
      const dow = new Date(`${d}T00:00:00Z`).getUTCDay(); // 0=Sun
      for (const i of items) {
        if (!RiskBriefService.isScored(i)) continue;
        const mis = i.batchStatus === 'MISMATCH' ? 1 : 0;
        const k = RiskBriefService.lineKey(i);
        const pv = String(i.province || '?');
        globalM += mis; globalN += 1;

        let s = skuStats.get(k);
        if (!s) { s = { mismatch: 0, total: 0, recent: [] }; skuStats.set(k, s); }
        s.mismatch += mis; s.total += 1;

        let dd = skuDayRate.get(k);
        if (!dd) { dd = new Map(); skuDayRate.set(k, dd); }
        const dn = dd.get(d) || [0, 0]; dn[0] += mis; dn[1] += 1; dd.set(d, dn);

        const ps = provStats.get(pv) || { m: 0, n: 0 };
        ps.m += mis; ps.n += 1; provStats.set(pv, ps);

        const ds = dowStats.get(dow) || { m: 0, n: 0 };
        ds.m += mis; ds.n += 1; dowStats.set(dow, ds);
      }
    }

    const globalRate = globalN > 0 ? globalM / globalN : 0.3;
    const recentDatesSet = new Set(lookback.slice(-RECENCY_DAYS));

    // 3) ให้คะแนนบรรทัดของวันนี้
    let scoredLines = 0;
    let expectedMismatchQty = 0;
    let riskSumTotal = 0;
    let highRiskLines = 0;
    const skuAgg = new Map<string, { lines: number; riskQty: number; riskSum: number; prov: Map<string, number> }>();
    const tripAgg = new Map<string, { lines: number; qty: number; riskQty: number; riskSum: number; skus: Map<string, number> }>();
    const highThresh = Math.min(0.85, globalRate * 1.35);

    for (const i of todayItems) {
      const k = RiskBriefService.lineKey(i);
      const qty = RiskBriefService.parseQty(i.qty);
      const s = skuStats.get(k);
      const ps = provStats.get(String(i.province || '?'));

      const base = RiskBriefService.smooth(s?.mismatch ?? 0, s?.total ?? 0, globalRate);
      let recM = 0; let recN = 0;
      const dayRates = skuDayRate.get(k);
      if (dayRates) {
        const recentDays = [...dayRates.entries()].filter(([d]) => recentDatesSet.has(d)).slice(-RECENCY_DAYS);
        for (const [, [m, n]] of recentDays) { recM += m; recN += n; }
      }
      const rec = RiskBriefService.smooth(recM, recN, globalRate);
      const provR = RiskBriefService.smooth(ps?.m ?? 0, ps?.n ?? 0, globalRate);
      const risk = 0.5 * base + 0.3 * rec + 0.2 * provR;

      scoredLines += 1;
      riskSumTotal += risk;
      expectedMismatchQty += risk * qty;
      if (risk >= highThresh) highRiskLines += 1;

      const sa = skuAgg.get(k) || { lines: 0, riskQty: 0, riskSum: 0, prov: new Map() };
      sa.lines += 1; sa.riskQty += risk * qty; sa.riskSum += risk;
      sa.prov.set(String(i.province || '?'), (sa.prov.get(String(i.province || '?')) || 0) + 1);
      skuAgg.set(k, sa);

      const tripKey = String(i.trip_number || i.TripHeader || '?');
      const ta = tripAgg.get(tripKey) || { lines: 0, qty: 0, riskQty: 0, riskSum: 0, skus: new Map() };
      ta.lines += 1; ta.qty += qty; ta.riskQty += risk * qty; ta.riskSum += risk;
      ta.skus.set(k, (ta.skus.get(k) || 0) + risk * qty);
      tripAgg.set(tripKey, ta);
    }

    // 4) จัดอันดับ
    const topSkus: RiskSkuItem[] = [...skuAgg.entries()]
      .map(([sku, a]) => {
        const s = skuStats.get(sku);
        const topProv = [...a.prov.entries()].sort((x, y) => y[1] - x[1])[0]?.[0];
        return {
          sku,
          linesToday: a.lines,
          riskQty: Math.round(a.riskQty),
          histMismatch: s?.mismatch ?? 0,
          histTotal: s?.total ?? 0,
          histRatePct: s && s.total > 0 ? Number(((s.mismatch / s.total) * 100).toFixed(1)) : 0,
          riskScore: Number((a.riskSum / a.lines).toFixed(3)),
          topProvince: topProv,
        };
      })
      .sort((a, b) => b.riskQty - a.riskQty)
      .slice(0, 8);

    const topTrips: RiskTripItem[] = [...tripAgg.entries()]
      .map(([trip, a]) => ({
        trip,
        lines: a.lines,
        totalQty: Math.round(a.qty),
        expectedMismatchQty: Math.round(a.riskQty),
        riskScore: Number((a.riskSum / a.lines).toFixed(3)),
        topSkus: [...a.skus.entries()].sort((x, y) => y[1] - x[1]).slice(0, 2).map(([k]) => k),
      }))
      .filter((t) => t.trip !== '?' && t.lines > 0)
      .sort((a, b) => b.expectedMismatchQty - a.expectedMismatchQty)
      .slice(0, 6);

    // 5) ข้อสังเกตวันในสัปดาห์ (เฉพาะเมื่อมีข้อมูลทั้งสองฝั่งพอ)
    let dowNote: string | undefined;
    const TH_DOW = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];
    const dowArr = [...dowStats.entries()].filter(([, v]) => v.n >= 50).map(([d, v]) => ({ d, rate: v.m / v.n }));
    if (dowArr.length >= 4) {
      const worst = dowArr.reduce((x, y) => (y.rate > x.rate ? y : x));
      const best = dowArr.reduce((x, y) => (y.rate < x.rate ? y : x));
      if (worst.rate - best.rate >= 0.12) {
        dowNote = `ถ้าเทียบรายวัน: วัน${TH_DOW[worst.d]}พลาดสูงสุด ${(worst.rate * 100).toFixed(0)}% / วัน${TH_DOW[best.d]}น้อยสุด ${(best.rate * 100).toFixed(0)}%`;
      }
    }

    const briefBase = {
      date,
      generatedAt: new Date().toISOString(),
      lookbackDays: lookback.length,
      baselinePct: Number((globalRate * 100).toFixed(1)),
      totalLines: todayItems.length,
      scoredLines,
      expectedMismatchQty: Math.round(expectedMismatchQty),
      forecastMismatchPct: scoredLines > 0 ? Number(((riskSumTotal / scoredLines) * 100).toFixed(1)) : 0,
      highRiskLines,
      topSkus,
      topTrips,
      dowNote,
    };

    const markdown = RiskBriefService.renderMarkdown(briefBase);
    const { narrative, narrativeSource } = await RiskBriefService.narrate(briefBase);

    const brief: RiskBrief = { ...briefBase, narrative, narrativeSource, markdown };
    log.info(`[RiskBrief] สร้างเสร็จสำหรับ ${date}: baseline ${brief.baselinePct}%, high-risk ${highRiskLines}/${scoredLines} บรรทัด, คาดว่าพลาด ~${brief.expectedMismatchQty} ชิ้น (${((Date.now() - t0) / 1000).toFixed(1)}s, narrative=${narrativeSource})`);
    return brief;
  }

  // ---------------------------------------------------------------------------
  // Renderers — ข้อความทุกตัวสร้างจากตัวเลขที่คำนวณแล้วเท่านั้น
  // ---------------------------------------------------------------------------

  static renderMarkdown(b: Omit<RiskBrief, 'narrative' | 'narrativeSource' | 'markdown'>): string {
    const fmt = (n: number) => n.toLocaleString('th-TH');
    const lines: string[] = [];
    lines.push(`## ⚠️ Morning Risk Brief — ${b.date}`);
    lines.push(`_(แผนวันนี้ ${fmt(b.totalLines)} รายการ · forecast จะหยิบพลาดวันนี้ ${b.forecastMismatchPct}% · อดีต ${b.lookbackDays} วันพลาดเฉลี่ย ${b.baselinePct}%)_`);
    lines.push('');
    lines.push(`**⚠️ forecast จะหยิบพลาดวันนี้ ${b.forecastMismatchPct}%** (ประมาณ ~${fmt(b.expectedMismatchQty)} ชิ้น | รายการเสี่ยง ${b.highRiskLines} รายการ)`);
    if (b.dowNote) lines.push(`📅 ${b.dowNote}`);
    lines.push('');
    lines.push('### 🔴 SKU ที่ต้องกำกับการหยิบ');
    lines.push('| SKU | วันนี้ | forecast พลาดวันนี้ | สถิติอดีต |');
    lines.push('|---|---|---|---|');
    for (const s of b.topSkus) {
      lines.push(`| ${s.sku} | ${s.linesToday} รายการ | ~${Math.round(s.riskScore * 100)}% | ${fmt(s.histMismatch)}/${fmt(s.histTotal)} (${s.histRatePct}%) |`);
    }
    lines.push('');
    lines.push('### 🚚 Trip ที่ควรเช็คก่อนรถออก');
    lines.push('| Trip | รายการ | ชิ้นที่คาดว่าจะพลาด | SKU หลักที่เสี่ยง |');
    lines.push('|---|---|---|---|');
    for (const t of b.topTrips) {
      lines.push(`| ${t.trip} | ${t.lines} | ~${fmt(t.expectedMismatchQty)} | ${t.topSkus.join(', ') || '-'} |`);
    }
    return lines.join('\n');
  }

  /**
   * LLM มีหน้าที่ "เรียบเรียง" เท่านั้น: prompt มีเฉพาะตัวเลขที่คำนวณแล้ว
   * พร้อมกฎห้ามเพิ่มตัวเลขอื่น — ถ้า AI ล่ม/ช้า ใช้ template fallback ทันที
   * (brief ต้องพร้อมส่งเสมอ ไม่ผูกชะตาไว้กับ vLLM)
   */
  static async narrate(b: Omit<RiskBrief, 'narrative' | 'narrativeSource' | 'markdown'>): Promise<{ narrative: string; narrativeSource: 'llm' | 'template' }> {
    const fmt = (n: number) => n.toLocaleString('th-TH');
    const template =
      `สรุปความเสี่ยงวันนี้ (${b.date}): แผน ${fmt(b.totalLines)} รายการ — forecast จะหยิบพลาดวันนี้ ${b.forecastMismatchPct}% ` +
      `(ประมาณ ~${fmt(b.expectedMismatchQty)} ชิ้นจากรายการเสี่ยง ${b.highRiskLines} รายการ | เทียบอดีต ${b.lookbackDays} วันพลาดเฉลี่ย ${b.baselinePct}%) ` +
      `กลุ่มที่ต้องกำชับ: ${b.topSkus.slice(0, 3).map((s) => `${s.sku} (${s.histRatePct}%)`).join(' / ') || '-'} ` +
      `trip ที่ควรเช็ค: ${b.topTrips.slice(0, 3).map((t) => t.trip).join(', ') || '-'}`;

    // เปิดใช้ LLM เมื่อ config.ai ชี้ base url ไว้เท่านั้น
    if (!config.ai.baseUrl) return { narrative: template, narrativeSource: 'template' };

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 25_000);
      const facts =
        `ข้อมูลจริงที่คำนวณแล้ว (ห้ามแก้ไข/เพิ่มเติมตัวเลขอื่น):\n` +
        `- วันที่ ${b.date}, แผนวันนี้ ${b.totalLines} รายการ\n` +
        `- forecast จะหยิบพลาดวันนี้ ${b.forecastMismatchPct}% (อดีต ${b.lookbackDays} วันพลาดเฉลี่ย ${b.baselinePct}%)\n` +
        `- คาดว่าจะหยิบผิดล็อตวันนี้ ~${b.expectedMismatchQty} ชิ้น จากรายการเสี่ยง ${b.highRiskLines} รายการ\n` +
        `- SKU เสี่ยงสุด 3 อันดับ: ${b.topSkus.slice(0, 3).map((s) => `${s.sku} อัตรา ${s.histRatePct}% (${s.histMismatch}/${s.histTotal}) วันนี้ ${s.linesToday} รายการ`).join('; ') || 'ไม่มี'}\n` +
        `- Trip ที่ควรกำกับการหยิบ: ${b.topTrips.slice(0, 3).map((t) => `${t.trip} (คาดพลาด ~${t.expectedMismatchQty} ชิ้น)`).join('; ') || 'ไม่มี'}` +
        (b.dowNote ? `\n- ${b.dowNote}` : '');
      const url = config.ai.baseUrl.replace(/\/+$/, '') + '/chat/completions';
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(config.ai.apiKey ? { Authorization: `Bearer ${config.ai.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: config.ai.model,
          messages: [
            {
              role: 'system',
              content: 'คุณคือผู้ช่วยเขียนสรุปความเสี่ยงการหยิบสินค้าในคลัง เป็นภาษาไทยสั้นๆ 3-4 บรรทัด สำหรับส่งให้โฟร์แมนอ่านก่อนรถออก ใช้เฉพาะตัวเลขที่ให้มาใน facts เท่านั้น ห้ามสร้างตัวเลขใหม่ ห้ามเดา ห้ามอธิบายเกินจริง ลงท้ายด้วยคำแนะนำเชิงปฏิบัติ 1 ข้อ',
            },
            { role: 'user', content: facts },
          ],
          temperature: 0.2,
          max_tokens: 400,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!resp.ok) return { narrative: template, narrativeSource: 'template' };
      const data: any = await resp.json();
      let content = String(data?.choices?.[0]?.message?.content || '').trim();
      // ตัด reasoning ส่วนเกินของโมเดลสาย think ออกถ้ามี
      content = content.replace(/<\|?think\|?>[\s\S]*?(<\/\|?think\|?>|$)/g, '').trim();
      if (!content || content.length < 20) return { narrative: template, narrativeSource: 'template' };
      // safety-net: ลบตัวเลขที่ "ไม่ได้อยู่ใน facts" ออกไม่ได้แบบ 100% — จึงตรวจคร่าวๆ
      // ว่าไม่มี % เกิน 3 จุด (เกินจำนวน % ใน facts) มิฉะนั้น fallback template
      if ((content.match(/%/g) || []).length > 4) return { narrative: template, narrativeSource: 'template' };
      return { narrative: content, narrativeSource: 'llm' };
    } catch {
      return { narrative: template, narrativeSource: 'template' };
    }
  }
}

export const riskBriefService = new RiskBriefService();
export { getTodayDateStr };
