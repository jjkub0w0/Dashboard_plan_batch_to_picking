import fsp from 'fs/promises';
import path from 'path';
import { config } from '../config/config.js';
import { trendService, DailyTrendItem } from '../services/trend.service.js';
import { riskBriefService } from '../services/risk-brief.service.js';
import { dockScheduleService, TripLoadTime } from '../services/dock-schedule.service.js';
import { mismatchReasonKnowledgeService } from './mismatch-reason-knowledge.service.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('ai-knowledge');

export interface DayOfWeekStat {
  dowIndex: number;
  thaiName: string;
  totalDays: number;
  totalQty: number;
  matchedQty: number;
  mismatchedQty: number;
  avgMatchedPct: number;
  avgMismatchedPct: number;
}

export interface SkuMismatchRecord {
  sku: string;
  code: string;
  mismatchedQty: number;
  mismatchCount: number;
  commonPlanBatch: string;
  commonActualBatch: string;
}

export interface SkuMatchRecord {
  sku: string;
  code: string;
  matchedQty: number;
  matchCount: number;
  totalQty: number;
  matchRatePct: number;
}

export interface SkuDailyHistory {
  date: string;
  matchedQty: number;
  matchedCount: number;
  qty: number; // mismatchedQty
  count: number; // mismatchCount
  topDiff: string;
  diffs: Map<string, number>;
}

export interface SkuDetailedRecord {
  sku: string;
  code: string;
  totalMatchedQty: number;
  totalMatchedCount: number;
  totalMismatchedQty: number;
  totalMismatchCount: number;
  commonPlanBatch: string;
  commonActualBatch: string;
  diffMap: Map<string, number>;
  dailyMap: Map<string, SkuDailyHistory>;
}

export interface WeeklySummaryItem {
  weekLabel: string;
  startDate: string;
  endDate: string;
  totalDays: number;
  totalQty: number;
  matchedQty: number;
  mismatchedQty: number;
  matchRatePct: number;
  totalSOs: number;
}

export interface HistoricalRawDataset {
  totalSnapshots: number;
  dateRange: { start: string; end: string };
  totalHistoricalQty: number;
  totalMatchedQty: number;
  totalMismatchedQty: number;
  overallMatchRatePct: number;
  overallMismatchRatePct: number;
  bestDay: { date: string; matchPct: number } | null;
  worstDay: { date: string; mismatchPct: number } | null;
  dayOfWeekBaselines: DayOfWeekStat[];
  recentDays: { date: string; dow: string; totalQty: number; matchedQty: number; matchPct: number; totalSOs: number }[];
  pRecent3D: number;
  topMatchedSkus: SkuMatchRecord[];
  topMatchedSkusByCount: SkuMatchRecord[];
  topMatchedSkusByQty: SkuMatchRecord[];
  lowestMatchedSkus: SkuMatchRecord[];
  lowestMatchedSkusByCount: SkuMatchRecord[];
  lowestMatchedSkusByQty: SkuMatchRecord[];
  topMismatchedSkus: SkuMismatchRecord[];
  topMismatchedSkusByCount: SkuMismatchRecord[];
  topMismatchedSkusByQty: SkuMismatchRecord[];
  topBatchDiscrepancies: { planBatch: string; actualBatch: string; qty: number; count: number }[];
  weeklySummaries: WeeklySummaryItem[];
}

export class AiKnowledgeService {
  private readonly snapshotsDir: string;
  private readonly thaiDowNames = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];

  private cachedDataset: HistoricalRawDataset | null = null;
  private lastCachedDate = '';
  private lastCachedTime = 0;
  private readonly CACHE_TTL = 10 * 60 * 1000; // 10 minutes cache
  private skuDetailedIndex = new Map<string, SkuDetailedRecord>();
  private dailySummariesCache = new Map<string, any>();
  private readonly cacheFilePath: string;

  constructor(snapshotsDir?: string) {
    this.snapshotsDir = snapshotsDir || config.snapshotsDir;
    this.cacheFilePath = path.join(this.snapshotsDir, '_ai_knowledge_cache.json');
  }

  private serializeSkuIndex(): any[] {
    return Array.from(this.skuDetailedIndex.entries()).map(([k, v]) => [
      k,
      {
        ...v,
        diffMap: Array.from(v.diffMap.entries()),
        dailyMap: Array.from(v.dailyMap.entries()).map(([dk, dv]) => [
          dk,
          {
            ...dv,
            diffs: Array.from(dv.diffs.entries())
          }
        ])
      }
    ]);
  }

  private deserializeSkuIndex(entries: any[]): void {
    this.skuDetailedIndex.clear();
    for (const [k, v] of entries || []) {
      const restoredDailyMap = new Map<string, SkuDailyHistory>();
      for (const [dk, dv] of v.dailyMap || []) {
        restoredDailyMap.set(dk, {
          ...dv,
          diffs: new Map(dv.diffs || [])
        });
      }
      this.skuDetailedIndex.set(k, {
        ...v,
        diffMap: new Map(v.diffMap || []),
        dailyMap: restoredDailyMap
      });
    }
  }

  private serializeDailySummaries(): any[] {
    return Array.from(this.dailySummariesCache.entries());
  }

  private deserializeDailySummaries(entries: any[]): void {
    this.dailySummariesCache.clear();
    for (const [k, v] of entries || []) {
      this.dailySummariesCache.set(k, v);
    }
  }

  private async loadCacheFromFile(todayStr: string, snapshotCount: number): Promise<boolean> {
    try {
      const exists = await fsp.access(this.cacheFilePath).then(() => true).catch(() => false);
      if (!exists) return false;

      const content = await fsp.readFile(this.cacheFilePath, 'utf-8');
      const data = JSON.parse(content);
      if (data.version !== 2 || data.todayStr !== todayStr || data.snapshotCount !== snapshotCount) {
        log.info(`[AI CACHE] ไฟล์แคชไม่ตรงกับสถานะปัจจุบัน (แคช: ${data.snapshotCount} วัน, ปัจจุบัน: ${snapshotCount} วัน) -> คำนวณใหม่`);
        return false;
      }

      this.cachedDataset = data.dataset;
      this.deserializeSkuIndex(data.skuEntries || []);
      this.deserializeDailySummaries(data.dailySummaries || []);
      this.lastCachedDate = `HIST_${todayStr}`;
      this.lastCachedTime = Date.now();
      log.info(`[AI CACHE] โหลดข้อมูลสรุปชั่วคราวจาก _ai_knowledge_cache.json สำเร็จ (${snapshotCount} วัน, SKU: ${this.skuDetailedIndex.size} รายการ) ไม่ต้องสแกนไฟล์ดิบ`);
      return true;
    } catch (err: any) {
      log.warn('Could not read AI cache file:', err?.message);
      return false;
    }
  }

  private async saveCacheToFile(todayStr: string, snapshotCount: number): Promise<void> {
    try {
      if (!this.cachedDataset) return;
      const data = {
        version: 2,
        generatedAt: new Date().toISOString(),
        todayStr,
        snapshotCount,
        dataset: this.cachedDataset,
        skuEntries: this.serializeSkuIndex(),
        dailySummaries: this.serializeDailySummaries()
      };
      await fsp.writeFile(this.cacheFilePath, JSON.stringify(data), 'utf-8');
      log.info(`[AI CACHE] บันทึกฐานข้อมูลสรุปชั่วคราวลงไฟล์ _ai_knowledge_cache.json เรียบร้อย (${snapshotCount} วัน)`);
    } catch (err: any) {
      log.warn('Failed to write AI cache file:', err?.message);
    }
  }

  /**
   * คำนวณสถิติตามวันในสัปดาห์
   */
  public calculateDowStats(daily: DailyTrendItem[]): DayOfWeekStat[] {
    const stats: Record<number, { totalDays: number; totalQty: number; matchedQty: number; mismatchedQty: number }> = {};
    for (let i = 0; i < 7; i++) {
      stats[i] = { totalDays: 0, totalQty: 0, matchedQty: 0, mismatchedQty: 0 };
    }

    for (const d of daily) {
      const dow = new Date(d.date).getDay();
      stats[dow].totalDays += 1;
      stats[dow].totalQty += d.totalQty;
      stats[dow].matchedQty += d.matchedQty;
      stats[dow].mismatchedQty += d.mismatchedQty;
    }

    return Array.from({ length: 7 }, (_, i) => {
      const s = stats[i];
      const avgMatched = s.totalQty > 0 ? Number(((s.matchedQty / s.totalQty) * 100).toFixed(1)) : 0;
      const avgMismatched = s.totalQty > 0 ? Number(((s.mismatchedQty / s.totalQty) * 100).toFixed(1)) : 0;
      return {
        dowIndex: i,
        thaiName: this.thaiDowNames[i],
        totalDays: s.totalDays,
        totalQty: s.totalQty,
        matchedQty: s.matchedQty,
        mismatchedQty: s.mismatchedQty,
        avgMatchedPct: avgMatched,
        avgMismatchedPct: avgMismatched
      };
    });
  }

  /**
   * ดึงและประมวลผลฐานข้อมูลดิบจากไฟล์ Snapshot ทั้งหมดในระบบ
   * ไม่นำข้อมูลของวันปัจจุบันจริง (Today) มารวมในประวัติหรือการทำนาย เพราะต้องรอจนถึงเวลากลางคืนข้อมูลจึงจะสมบูรณ์
   */
  public async getHistoricalDataset(): Promise<HistoricalRawDataset> {
    const now = Date.now();
    // วันปัจจุบันจริงตามปฏิทินของระบบ (Today)
    const todayStr = new Date().toLocaleDateString('en-CA'); // 'YYYY-MM-DD'
    const cacheKey = `HIST_${todayStr}`;
    if (this.cachedDataset && this.lastCachedDate === cacheKey && now - this.lastCachedTime < this.CACHE_TTL) {
      return this.cachedDataset;
    }

    try {
      const files = await fsp.readdir(this.snapshotsDir);
      const jsonFiles = files.filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f));
      const effectiveFiles = jsonFiles.filter(f => f.replace('.json', '') < todayStr);
      const loaded = await this.loadCacheFromFile(todayStr, effectiveFiles.length);
      if (loaded && this.cachedDataset) {
        return this.cachedDataset;
      }
    } catch {
      // หากอ่านแคชไม่ได้ ให้คำนวณใหม่ตามปกติ
    }

    const trends = await trendService.getDailyTrends();
    // กรองเฉพาะวันที่จัดสินค้าเสร็จสิ้นสมบูรณ์แล้วในอดีต (ไม่รวมเฉพาะวันปัจจุบันจริง todayStr เพราะระหว่างวันยังจัดไม่เสร็จ ต้องรอถึงเวลากลางคืน)
    const completedDaily = trends.daily.filter(d => {
      if (d.date >= todayStr) return false;
      return (d.pendingPct ?? 0) < 100 && (d.matchedQty > 0 || d.mismatchedQty > 0);
    });
    const effectiveDaily = completedDaily.length > 0
      ? completedDaily
      : trends.daily.filter(d => d.date < todayStr);
    const dowBaselines = this.calculateDowStats(effectiveDaily);

    // ค่าเฉลี่ย 3 วันล่าสุดที่จัดเสร็จแล้ว (ก่อนวันปัจจุบันจริง)
    const recent3 = effectiveDaily.slice(-3);
    const recent3Total = recent3.reduce((acc, cur) => acc + cur.totalQty, 0);
    const recent3Matched = recent3.reduce((acc, cur) => acc + cur.matchedQty, 0);
    const pRecent3D = recent3Total > 0 ? Number(((recent3Matched / recent3Total) * 100).toFixed(1)) : 50;

    const recentDays = effectiveDaily.slice(-7).map(d => ({
      date: d.date,
      dow: this.thaiDowNames[new Date(d.date).getDay()],
      totalQty: d.totalQty,
      matchedQty: d.matchedQty,
      matchPct: d.matchedPct,
      totalSOs: d.totalSOs
    }));

    // รวมสถิติระดับ SKU จากไฟล์ Snapshots ทั้งหมด พร้อมทำ Indexing แยกรายวัน (Daily Breakdown)
    this.skuDetailedIndex.clear();
    const diffMapGlobal = new Map<string, { plan: string; actual: string; qty: number; count: number }>();

    try {
      const files = await fsp.readdir(this.snapshotsDir);
      const jsonFiles = files.filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f));

      for (const file of jsonFiles) {
        const date = file.replace('.json', '');
        // ข้ามเฉพาะวันปัจจุบันจริงและอนาคต (date >= todayStr) ไม่นำข้อมูลระหว่างวันมาคิดในประวัติ SKU
        if (date >= todayStr) continue;
        try {
          const content = await fsp.readFile(path.join(this.snapshotsDir, file), 'utf-8');
          const parsed = JSON.parse(content);
          const items: any[] = Array.isArray(parsed) && Array.isArray(parsed[0]) ? parsed[0] : [];

          for (const item of items) {
            // สินค้าที่อยู่ระหว่างรอจัด (Pending) ยังไม่มีผลการหยิบจริง ห้ามนำมานับเป็น Mismatch
            const isPending = item.batchStatus === 'PENDING' || (!item.match && !item.Batch && !item.vrfyBatch);
            if (isPending) continue;

            const isMatch = item.match === true || item.batchStatus === 'MATCH';
            const sku = String(item.sku_descriptions || item.DeliveryDocumentItemText || 'UNKNOWN_SKU').trim();
            const code = String(item.Material || item.sapMaterial || '').trim();
            const qty = Number(item.qty || item.ActualDeliveryQuantity || 0);
            const plan = item.batchPlan || '-';
            const actual = item.vrfyBatch || item.Batch || '-';
            const diffKey = `${plan} -> ${actual}`;

            const primaryKey = code || sku;
            let rec = this.skuDetailedIndex.get(primaryKey);
            if (!rec && code) rec = this.skuDetailedIndex.get(code) || this.skuDetailedIndex.get(code.toLowerCase());
            if (!rec && sku) rec = this.skuDetailedIndex.get(sku) || this.skuDetailedIndex.get(sku.toLowerCase());

            if (!rec) {
              rec = {
                sku,
                code,
                totalMatchedQty: 0,
                totalMatchedCount: 0,
                totalMismatchedQty: 0,
                totalMismatchCount: 0,
                commonPlanBatch: '-',
                commonActualBatch: '-',
                diffMap: new Map(),
                dailyMap: new Map()
              };
              this.skuDetailedIndex.set(primaryKey, rec);
            }

            if (code) {
              if (!rec.code) rec.code = code;
              this.skuDetailedIndex.set(code, rec);
              this.skuDetailedIndex.set(code.toLowerCase(), rec);
            }
            if (sku) {
              if (!rec.sku || rec.sku === 'UNKNOWN_SKU') rec.sku = sku;
              this.skuDetailedIndex.set(sku, rec);
              this.skuDetailedIndex.set(sku.toLowerCase(), rec);
            }

            let dayEntry = rec.dailyMap.get(date);
            if (!dayEntry) {
              dayEntry = { date, matchedQty: 0, matchedCount: 0, qty: 0, count: 0, topDiff: '-', diffs: new Map() };
              rec.dailyMap.set(date, dayEntry);
            }

            if (isMatch) {
              rec.totalMatchedQty += qty;
              rec.totalMatchedCount += 1;
              dayEntry.matchedQty += qty;
              dayEntry.matchedCount += 1;
            } else {
              rec.totalMismatchedQty += qty;
              rec.totalMismatchCount += 1;
              rec.diffMap.set(diffKey, (rec.diffMap.get(diffKey) || 0) + 1);

              const gDiff = diffMapGlobal.get(diffKey) || { plan, actual, qty: 0, count: 0 };
              gDiff.qty += qty;
              gDiff.count += 1;
              diffMapGlobal.set(diffKey, gDiff);

              dayEntry.qty += qty;
              dayEntry.count += 1;
              dayEntry.diffs.set(diffKey, (dayEntry.diffs.get(diffKey) || 0) + 1);
            }
          }
        } catch {
          // Skip corrupt file
        }
      }
    } catch (e) {
      log.warn('Could not read all snapshots for sku ranking:', e);
    }

    // คำนวณ commonPlanBatch และ commonActualBatch สำหรับแต่ละ SKU รวมถึง topDiff ประจำวัน
    for (const rec of this.skuDetailedIndex.values()) {
      let maxCount = 0;
      let topDiff = '-';
      for (const [diffKey, cnt] of rec.diffMap.entries()) {
        if (cnt > maxCount) {
          maxCount = cnt;
          topDiff = diffKey;
        }
      }
      if (topDiff.includes(' -> ')) {
        const [plan, actual] = topDiff.split(' -> ');
        rec.commonPlanBatch = plan.trim();
        rec.commonActualBatch = actual.trim();
      }

      for (const dayEntry of rec.dailyMap.values()) {
        let maxDCount = 0;
        let topDDiff = '-';
        for (const [dk, cnt] of dayEntry.diffs.entries()) {
          if (cnt > maxDCount) {
            maxDCount = cnt;
            topDDiff = dk;
          }
        }
        dayEntry.topDiff = topDDiff;
      }
    }

    // Unique SKU records
    const uniqueRecords = Array.from(new Set(this.skuDetailedIndex.values()));

    // 1. เคสตาม "จำนวนครั้งที่จัดไม่ตรง" (Count / Frequency Ranking) - เกณฑ์หลักของคลังสินค้า
    const topMismatchedSkusByCount: SkuMismatchRecord[] = uniqueRecords
      .filter(s => s.totalMismatchCount > 0)
      .sort((a, b) => {
        if (b.totalMismatchCount !== a.totalMismatchCount) return b.totalMismatchCount - a.totalMismatchCount;
        return b.totalMismatchedQty - a.totalMismatchedQty;
      })
      .slice(0, 20)
      .map(s => ({
        sku: s.sku,
        code: s.code,
        mismatchedQty: s.totalMismatchedQty,
        mismatchCount: s.totalMismatchCount,
        commonPlanBatch: s.commonPlanBatch,
        commonActualBatch: s.commonActualBatch
      }));

    // 2. เคสตาม "จำนวนชิ้นที่จัดไม่ตรง" (Quantity / Volume Ranking) - เกณฑ์ผลกระทบปริมาณ
    const topMismatchedSkusByQty: SkuMismatchRecord[] = uniqueRecords
      .filter(s => s.totalMismatchedQty > 0)
      .sort((a, b) => {
        if (b.totalMismatchedQty !== a.totalMismatchedQty) return b.totalMismatchedQty - a.totalMismatchedQty;
        return b.totalMismatchCount - a.totalMismatchCount;
      })
      .slice(0, 20)
      .map(s => ({
        sku: s.sku,
        code: s.code,
        mismatchedQty: s.totalMismatchedQty,
        mismatchCount: s.totalMismatchCount,
        commonPlanBatch: s.commonPlanBatch,
        commonActualBatch: s.commonActualBatch
      }));

    // 3. เคสตาม "จำนวนครั้งที่จัดตรง" (Count / Frequency Ranking) - หยิบตรงบ่อยที่สุด
    const topMatchedSkusByCount: SkuMatchRecord[] = uniqueRecords
      .filter(s => s.totalMatchedCount > 0)
      .sort((a, b) => {
        if (b.totalMatchedCount !== a.totalMatchedCount) return b.totalMatchedCount - a.totalMatchedCount;
        return b.totalMatchedQty - a.totalMatchedQty;
      })
      .slice(0, 20)
      .map(s => {
        const total = s.totalMatchedQty + s.totalMismatchedQty;
        return {
          sku: s.sku,
          code: s.code,
          matchedQty: s.totalMatchedQty,
          matchCount: s.totalMatchedCount,
          totalQty: total,
          matchRatePct: total > 0 ? Number(((s.totalMatchedQty / total) * 100).toFixed(1)) : 100
        };
      });

    // 4. เคสตาม "จำนวนชิ้นที่จัดตรง" (Quantity / Volume Ranking) - ปริมาณจัดตรงสูงสุด
    const topMatchedSkusByQty: SkuMatchRecord[] = uniqueRecords
      .filter(s => s.totalMatchedQty > 0)
      .sort((a, b) => {
        if (b.totalMatchedQty !== a.totalMatchedQty) return b.totalMatchedQty - a.totalMatchedQty;
        return b.totalMatchedCount - a.totalMatchedCount;
      })
      .slice(0, 20)
      .map(s => {
        const total = s.totalMatchedQty + s.totalMismatchedQty;
        return {
          sku: s.sku,
          code: s.code,
          matchedQty: s.totalMatchedQty,
          matchCount: s.totalMatchedCount,
          totalQty: total,
          matchRatePct: total > 0 ? Number(((s.totalMatchedQty / total) * 100).toFixed(1)) : 100
        };
      });

    // 5. เคสตาม "จำนวนครั้งที่จัดตรงน้อยที่สุด" (Count Ranking)
    const lowestMatchedSkusByCount: SkuMatchRecord[] = uniqueRecords
      .filter(s => (s.totalMatchedQty + s.totalMismatchedQty) > 0)
      .sort((a, b) => {
        if (a.totalMatchedCount !== b.totalMatchedCount) return a.totalMatchedCount - b.totalMatchedCount;
        return a.totalMatchedQty - b.totalMatchedQty;
      })
      .slice(0, 10)
      .map(s => {
        const total = s.totalMatchedQty + s.totalMismatchedQty;
        return {
          sku: s.sku,
          code: s.code,
          matchedQty: s.totalMatchedQty,
          matchCount: s.totalMatchedCount,
          totalQty: total,
          matchRatePct: total > 0 ? Number(((s.totalMatchedQty / total) * 100).toFixed(1)) : 0
        };
      });

    // 6. เคสตาม "จำนวนชิ้นที่จัดตรงน้อยที่สุด" (Quantity Ranking)
    const lowestMatchedSkusByQty: SkuMatchRecord[] = uniqueRecords
      .filter(s => (s.totalMatchedQty + s.totalMismatchedQty) > 0)
      .sort((a, b) => {
        if (a.totalMatchedQty !== b.totalMatchedQty) return a.totalMatchedQty - b.totalMatchedQty;
        return a.totalMatchedCount - b.totalMatchedCount;
      })
      .slice(0, 10)
      .map(s => {
        const total = s.totalMatchedQty + s.totalMismatchedQty;
        return {
          sku: s.sku,
          code: s.code,
          matchedQty: s.totalMatchedQty,
          matchCount: s.totalMatchedCount,
          totalQty: total,
          matchRatePct: total > 0 ? Number(((s.totalMatchedQty / total) * 100).toFixed(1)) : 0
        };
      });

    const topBatchDiscrepancies = Array.from(diffMapGlobal.values())
      .sort((a, b) => b.qty - a.qty)
      .slice(0, 10)
      .map(d => ({
        planBatch: d.plan,
        actualBatch: d.actual,
        qty: d.qty,
        count: d.count
      }));

    // จัดกลุ่มตามสัปดาห์ (Monday - Sunday) จากข้อมูลที่จัดเสร็จสิ้นแล้ว (effectiveDaily)
    const weekMap = new Map<string, { startDate: string; endDate: string; totalDays: number; totalQty: number; matchedQty: number; mismatchedQty: number; totalSOs: number }>();
    for (const d of effectiveDaily) {
      const dt = new Date(d.date);
      const day = dt.getDay();
      const diffToMon = (day + 6) % 7;
      const monDate = new Date(dt);
      monDate.setDate(monDate.getDate() - diffToMon);
      const sunDate = new Date(monDate);
      sunDate.setDate(sunDate.getDate() + 6);
      const monStr = monDate.toISOString().slice(0, 10);
      const sunStr = sunDate.toISOString().slice(0, 10);
      const key = `${monStr}_${sunStr}`;

      const curr = weekMap.get(key) || { startDate: monStr, endDate: sunStr, totalDays: 0, totalQty: 0, matchedQty: 0, mismatchedQty: 0, totalSOs: 0 };
      curr.totalDays += 1;
      curr.totalQty += d.totalQty;
      curr.matchedQty += d.matchedQty;
      curr.mismatchedQty += d.mismatchedQty;
      curr.totalSOs += d.totalSOs;
      weekMap.set(key, curr);
    }

    const sortedWeeks = Array.from(weekMap.values())
      .sort((a, b) => b.startDate.localeCompare(a.startDate));

    const weeklySummaries: WeeklySummaryItem[] = sortedWeeks.slice(0, 6).map((w, idx) => {
      let label = `สัปดาห์ ${w.startDate} ถึง ${w.endDate}`;
      if (idx === 0) label = `สัปดาห์นี้ (${w.startDate} ถึง ${w.endDate})`;
      else if (idx === 1) label = `สัปดาห์ก่อน (${w.startDate} ถึง ${w.endDate})`;
      else if (idx === 2) label = `สัปดาห์ก่อนหน้าอีกที (${w.startDate} ถึง ${w.endDate})`;
      else if (idx === 3) label = `3 สัปดาห์ก่อน (${w.startDate} ถึง ${w.endDate})`;

      const pct = w.totalQty > 0 ? Number(((w.matchedQty / w.totalQty) * 100).toFixed(1)) : 0;
      return {
        weekLabel: label,
        startDate: w.startDate,
        endDate: w.endDate,
        totalDays: w.totalDays,
        totalQty: w.totalQty,
        matchedQty: w.matchedQty,
        mismatchedQty: w.mismatchedQty,
        matchRatePct: pct,
        totalSOs: w.totalSOs
      };
    });

    let totalHistQty = 0;
    let totalHistMatched = 0;
    let totalHistMismatched = 0;
    let bestDay: { date: string; matchPct: number } | null = null;
    let worstDay: { date: string; mismatchPct: number } | null = null;

    for (const d of effectiveDaily) {
      totalHistQty += d.totalQty;
      totalHistMatched += d.matchedQty;
      totalHistMismatched += d.mismatchedQty;

      if (!bestDay || d.matchedPct > bestDay.matchPct) {
        bestDay = { date: d.date, matchPct: d.matchedPct };
      }
      if (!worstDay || d.mismatchedPct > worstDay.mismatchPct) {
        worstDay = { date: d.date, mismatchPct: d.mismatchedPct };
      }
    }

    const overallMatchRatePct = totalHistQty > 0 ? Number(((totalHistMatched / totalHistQty) * 100).toFixed(1)) : 0;
    const overallMismatchRatePct = totalHistQty > 0 ? Number(((totalHistMismatched / totalHistQty) * 100).toFixed(1)) : 0;
    const startDate = effectiveDaily.length > 0 ? effectiveDaily[0].date : trends.startDate;
    const endDate = effectiveDaily.length > 0 ? effectiveDaily[effectiveDaily.length - 1].date : trends.endDate;

    this.cachedDataset = {
      totalSnapshots: effectiveDaily.length,
      dateRange: { start: startDate, end: endDate },
      totalHistoricalQty: totalHistQty,
      totalMatchedQty: totalHistMatched,
      totalMismatchedQty: totalHistMismatched,
      overallMatchRatePct,
      overallMismatchRatePct,
      bestDay,
      worstDay,
      dayOfWeekBaselines: dowBaselines,
      recentDays,
      pRecent3D,
      topMatchedSkus: topMatchedSkusByCount,
      topMatchedSkusByCount,
      topMatchedSkusByQty,
      lowestMatchedSkus: lowestMatchedSkusByCount,
      lowestMatchedSkusByCount,
      lowestMatchedSkusByQty,
      topMismatchedSkus: topMismatchedSkusByCount,
      topMismatchedSkusByCount,
      topMismatchedSkusByQty,
      topBatchDiscrepancies,
      weeklySummaries
    };

    this.lastCachedTime = now;
    this.lastCachedDate = cacheKey;

    // บันทึกแคชชั่วคราวลงไฟล์ _ai_knowledge_cache.json เพื่อให้คำถามถัดไปโหลดได้ทันที
    try {
      const files = await fsp.readdir(this.snapshotsDir);
      const jsonFiles = files.filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f));
      const effectiveFiles = jsonFiles.filter(f => f.replace('.json', '') < todayStr);
      await this.saveCacheToFile(todayStr, effectiveFiles.length);
    } catch (e: any) {
      log.warn('Could not auto-save AI cache file:', e?.message);
    }

    return this.cachedDataset!;
  }

  /**
   * ดึงข้อมูลดิบของ Snapshot ประจำวันที่เลือก (Current Date)
   * หากเป็นวันที่ในอดีต (dateStr < todayStr) จะดึงจาก in-memory cache ทันที 0ms
   */
  public async getActiveDateRawData(dateStr: string): Promise<any> {
    const todayStr = new Date().toLocaleDateString('en-CA');
    if (dateStr < todayStr && this.dailySummariesCache.has(dateStr)) {
      return this.dailySummariesCache.get(dateStr);
    }

    const filePath = path.join(this.snapshotsDir, `${dateStr}.json`);
    try {
      const content = await fsp.readFile(filePath, 'utf-8');
      const parsed = JSON.parse(content);
      const tmsItems: any[] = Array.isArray(parsed) && Array.isArray(parsed[0]) ? parsed[0] : [];
      const nonTmsItems: any[] = Array.isArray(parsed) && Array.isArray(parsed[1]) ? parsed[1] : [];

      if (tmsItems.length === 0) return null;

      let matchedQty = 0;
      let mismatchedQty = 0;
      let pendingQty = 0;
      const soSet = new Set<string>();
      const splitTripSos = new Map<string, Set<string>>();
      const mismatchedItems: any[] = [];
      const skuAggMap = new Map<string, {
        code: string;
        sku: string;
        mismatchedQty: number;
        mismatchCount: number;
        matchedQty: number;
        matchedCount: number;
        actualBatches: Set<string>;
        planBatches: Set<string>;
        commonPlan: string;
        commonActual: string;
        sampleSos: string[];
      }>();

      for (const item of tmsItems) {
        const so = item.SO || item.ReferenceSDDocument || 'UNKNOWN';
        const trip = item.trip_number || item.TripHeader || 'UNKNOWN';
        const q = Number(item.qty || item.ActualDeliveryQuantity || 0);
        const sku = String(item.sku_descriptions || item.DeliveryDocumentItemText || 'UNKNOWN_SKU').trim();
        const code = String(item.Material || item.sapMaterial || '-').trim();
        const plan = String(item.batchPlan || '-').trim();
        const actual = String(item.vrfyBatch || item.Batch || '-').trim();
        const isPending = item.batchStatus === 'PENDING' || (!item.match && !item.Batch && !item.vrfyBatch);
        const isMatch = item.match === true || item.batchStatus === 'MATCH';

        soSet.add(so);

        if (!splitTripSos.has(so)) splitTripSos.set(so, new Set());
        splitTripSos.get(so)!.add(trip);

        const key = code !== '-' ? code : sku;
        let curr = skuAggMap.get(key);
        if (!curr) {
          curr = {
            code,
            sku,
            mismatchedQty: 0,
            mismatchCount: 0,
            matchedQty: 0,
            matchedCount: 0,
            actualBatches: new Set(),
            planBatches: new Set(),
            commonPlan: plan,
            commonActual: actual,
            sampleSos: []
          };
          skuAggMap.set(key, curr);
        }

        if (isPending) {
          pendingQty += q;
        } else if (isMatch) {
          matchedQty += q;
          curr.matchedQty += q;
          curr.matchedCount += 1;
        } else {
          mismatchedQty += q;
          curr.mismatchedQty += q;
          curr.mismatchCount += 1;
          if (actual && actual !== '-') curr.actualBatches.add(actual);
          if (plan && plan !== '-') curr.planBatches.add(plan);
          if (curr.sampleSos.length < 3 && !curr.sampleSos.includes(so)) curr.sampleSos.push(so);

          mismatchedItems.push({
            so,
            do: item.DO || item.Vbeln || '',
            trip,
            sku,
            code,
            planBatch: plan,
            actualBatch: actual,
            qty: q
          });
        }
      }

      const totalPickedQty = matchedQty + mismatchedQty;
      const totalPlannedQty = matchedQty + mismatchedQty + pendingQty;
      const isPendingDay = pendingQty > 0 && totalPickedQty === 0;

      const splitTrips: { so: string; trips: string[] }[] = [];
      for (const [so, trips] of splitTripSos.entries()) {
        if (trips.size > 1) {
          splitTrips.push({ so, trips: Array.from(trips) });
        }
      }

      const topMismatchedSkusByCountDate = Array.from(skuAggMap.values())
        .filter(s => s.mismatchCount > 0)
        .sort((a, b) => {
          if (b.mismatchCount !== a.mismatchCount) return b.mismatchCount - a.mismatchCount;
          return b.mismatchedQty - a.mismatchedQty;
        })
        .map(s => ({
          code: s.code,
          sku: s.sku,
          mismatchedQty: s.mismatchedQty,
          mismatchCount: s.mismatchCount,
          distinctBatchesCount: s.actualBatches.size,
          actualBatches: Array.from(s.actualBatches),
          planBatches: Array.from(s.planBatches),
          commonPlan: s.commonPlan,
          commonActual: s.commonActual
        }));

      const topMismatchedSkusByQtyDate = Array.from(skuAggMap.values())
        .filter(s => s.mismatchedQty > 0)
        .sort((a, b) => {
          if (b.mismatchedQty !== a.mismatchedQty) return b.mismatchedQty - a.mismatchedQty;
          return b.mismatchCount - a.mismatchCount;
        })
        .map(s => ({
          code: s.code,
          sku: s.sku,
          mismatchedQty: s.mismatchedQty,
          mismatchCount: s.mismatchCount,
          distinctBatchesCount: s.actualBatches.size,
          actualBatches: Array.from(s.actualBatches),
          planBatches: Array.from(s.planBatches),
          commonPlan: s.commonPlan,
          commonActual: s.commonActual
        }));

      const topMatchedSkusByCountDate = Array.from(skuAggMap.values())
        .filter(s => s.matchedCount > 0)
        .sort((a, b) => {
          if (b.matchedCount !== a.matchedCount) return b.matchedCount - a.matchedCount;
          return b.matchedQty - a.matchedQty;
        })
        .map(s => ({
          code: s.code,
          sku: s.sku,
          matchedQty: s.matchedQty,
          matchCount: s.matchedCount
        }));

      const topMatchedSkusByQtyDate = Array.from(skuAggMap.values())
        .filter(s => s.matchedQty > 0)
        .sort((a, b) => {
          if (b.matchedQty !== a.matchedQty) return b.matchedQty - a.matchedQty;
          return b.matchedCount - a.matchedCount;
        })
        .map(s => ({
          code: s.code,
          sku: s.sku,
          matchedQty: s.matchedQty,
          matchCount: s.matchedCount
        }));

      const result = {
        date: dateStr,
        totalSOs: soSet.size,
        totalItems: tmsItems.length,
        nonTmsItemsCount: nonTmsItems.length,
        totalPlannedQty,
        totalPickedQty,
        pendingQty,
        isPendingDay,
        matchedQty,
        mismatchedQty,
        matchRatePct: totalPickedQty > 0 ? Number(((matchedQty / totalPickedQty) * 100).toFixed(1)) : 0,
        pendingPct: totalPlannedQty > 0 ? Number(((pendingQty / totalPlannedQty) * 100).toFixed(1)) : 0,
        splitTrips,
        topMismatchedSkusDate: topMismatchedSkusByCountDate, // default to byCount
        topMismatchedSkusByCountDate,
        topMismatchedSkusByQtyDate,
        topMatchedSkusDate: topMatchedSkusByCountDate, // default to byCount
        topMatchedSkusByCountDate,
        topMatchedSkusByQtyDate,
        topMismatchedSkusToday: topMismatchedSkusByCountDate, // backward compatibility
        mismatchedItemsSample: mismatchedItems.slice(0, 15)
      };

      if (dateStr < todayStr) {
        this.dailySummariesCache.set(dateStr, result);
      }

      return result;
    } catch {
      return null;
    }
  }

  /**
   * ค้นหาประวัติรายสินค้าแบบเจาะลึก (Specific SKU / Material Code Investigation)
   * ตรวจสอบรหัสสินค้าหรือชื่อสินค้าจาก index ที่สกัดไว้จาก Snapshots ทุกวัน
   */
  public findSkuInvestigation(userQuery: string, dataset?: HistoricalRawDataset): SkuDetailedRecord | null {
    if (!userQuery) return null;
    const qTrim = userQuery.trim();
    const qLower = qTrim.toLowerCase();

    // 1. Direct match จากรหัสสินค้า (Alphanumeric tokens เช่น T02011501000)
    const tokens = qTrim.match(/[A-Za-z0-9_-]{5,30}/g) || [];
    for (const t of tokens) {
      const match = this.skuDetailedIndex.get(t) ||
                    this.skuDetailedIndex.get(t.toLowerCase()) ||
                    this.skuDetailedIndex.get(t.toUpperCase());
      if (match) return match;
    }

    // 2. ตรวจสอบกรณีรหัสสินค้าถูกพิมพ์รวมในข้อความ (Substring search on rec.code)
    for (const rec of this.skuDetailedIndex.values()) {
      if (rec.code && rec.code.length >= 6 && qLower.includes(rec.code.toLowerCase())) {
        return rec;
      }
    }

    // 3. ตรวจสอบคีย์เวิร์ดชื่อสินค้าสำคัญ (เช่น แซ่บไมค์, กะทิ, ปลาร้า, วุ้นเส้น ฯลฯ)
    const keywords = ['แซ่บไมค์', 'กะทิ', 'ปลาร้า', 'วุ้นเส้น', 'ชาวเกาะ', 'ต้นน้ำ', 'น้ำมะพร้าว', 'นมข้าวกล้อง', 'แม่ตุ๊ก', 'น้ำปลา'];
    for (const kw of keywords) {
      if (qLower.includes(kw.toLowerCase())) {
        let bestRec: SkuDetailedRecord | null = null;
        let maxQty = -1;
        for (const rec of this.skuDetailedIndex.values()) {
          if (rec.sku.toLowerCase().includes(kw.toLowerCase()) && rec.totalMismatchedQty > maxQty) {
            maxQty = rec.totalMismatchedQty;
            bestRec = rec;
          }
        }
        if (bestRec) return bestRec;
      }
    }

    // 4. ตรวจจับคำถามเชิงเปรียบเทียบอันดับสินค้า (Generic Intent: Top Matched / Top Mismatched / Lowest Matched)
    // เมื่อผู้ใช้ไม่ได้ระบุรหัส SKU ตรงๆ แต่ถาม เช่น:
    // - "สินค้าไหนตรง batch มากที่สุด แล้วแจกแจงออกมาเป็นแต่ละวันพร้อมทั้งจำนวนที่จัดตรงในวันนั้นๆ"
    // - "สินค้าไหนจัดตรงมากที่สุด"
    // - "สินค้าไหนไม่ตรง batch มากที่สุด แล้วแจกแจง..."
    // - "SKU ไหนจัดไม่ตรงมากที่สุด"
    const isMultiList = /(top\s*[2-9]|top\s*1\d|[2-9]\s*อันดับ|10\s*อันดับ|ท็อป\s*[2-9])/i.test(qLower) &&
      !/(แจกแจง|รายวัน|แต่ละวัน|วันไหน|ประวัติ|ทุกวัน)/i.test(qLower);

    if (!isMultiList) {
      const hasSuperlative = /(มากที่สุด|บ่อยที่สุด|สูงสุด|อันดับ\s*1|top\s*1|อันดับแรก|เยอะที่สุด|ที่สุด)/i.test(qLower);
      const hasLowest = /(น้อยที่สุด|ต่ำสุด|แย่ที่สุด|บ๊วย)/i.test(qLower);
      const hasProductIntent = /(สินค้า|sku|ตัว|รายการ|อัน|ไหน|อะไร)/i.test(qLower);
      const hasMismatch = /(ไม่ตรง|ผิด|mismatch|หลุด|คลาดเคลื่อน)/i.test(qLower);
      const hasMatch = /(จัดตรง|ตรง\s*batch|ตรง\s*ตาม\s*แผน|match|ตรง)/i.test(qLower);
      const isByQty = /(จำนวนชิ้น|ยอดชิ้น|ปริมาณ|ชิ้น)/i.test(qLower) && !/(จำนวนครั้ง|ครั้ง|ความถี่)/i.test(qLower);

      // ตรวจสอบว่าถามอันดับเฉพาะหรือไม่ (เช่น อันดับ 1, อันดับ 2)
      const rankMatch = qLower.match(/อันดับ\s*(\d+)|top\s*(\d+)/i);
      const rankIndex = rankMatch ? Math.max(0, parseInt(rankMatch[1] || rankMatch[2], 10) - 1) : 0;

      // 4.1: ถามหา Top Matched SKU (สินค้าที่ตรงมากที่สุด)
      if ((hasSuperlative || hasProductIntent) && hasMatch && !hasMismatch) {
        if (dataset && dataset.topMatchedSkusByCount && dataset.topMatchedSkusByCount.length > 0) {
          const list = isByQty ? (dataset.topMatchedSkusByQty || dataset.topMatchedSkusByCount) : dataset.topMatchedSkusByCount;
          const target = list[rankIndex] || list[0];
          if (target && target.code) {
            const match = this.skuDetailedIndex.get(target.code) || this.skuDetailedIndex.get(target.code.toLowerCase());
            if (match) return match;
          }
        }
        // Fallback จาก skuDetailedIndex
        const allRecords = Array.from(new Set(this.skuDetailedIndex.values()));
        const sorted = allRecords
          .filter(r => (isByQty ? r.totalMatchedQty : r.totalMatchedCount) > 0)
          .sort((a, b) => isByQty
            ? (b.totalMatchedQty - a.totalMatchedQty || b.totalMatchedCount - a.totalMatchedCount)
            : (b.totalMatchedCount - a.totalMatchedCount || b.totalMatchedQty - a.totalMatchedQty)
          );
        if (sorted.length > 0) {
          return sorted[rankIndex] || sorted[0];
        }
      }

      // 4.2: ถามหา Top Mismatched SKU (สินค้าที่ไม่ตรงมากที่สุด / ผิดมากที่สุด)
      if ((hasSuperlative || hasProductIntent) && hasMismatch) {
        if (dataset && dataset.topMismatchedSkusByCount && dataset.topMismatchedSkusByCount.length > 0) {
          const list = isByQty ? (dataset.topMismatchedSkusByQty || dataset.topMismatchedSkusByCount) : dataset.topMismatchedSkusByCount;
          const target = list[rankIndex] || list[0];
          if (target && target.code) {
            const match = this.skuDetailedIndex.get(target.code) || this.skuDetailedIndex.get(target.code.toLowerCase());
            if (match) return match;
          }
        }
        const allRecords = Array.from(new Set(this.skuDetailedIndex.values()));
        const sorted = allRecords
          .filter(r => (isByQty ? r.totalMismatchedQty : r.totalMismatchCount) > 0)
          .sort((a, b) => isByQty
            ? (b.totalMismatchedQty - a.totalMismatchedQty || b.totalMismatchCount - a.totalMismatchCount)
            : (b.totalMismatchCount - a.totalMismatchCount || b.totalMismatchedQty - a.totalMismatchedQty)
          );
        if (sorted.length > 0) {
          return sorted[rankIndex] || sorted[0];
        }
      }

      // 4.3: ถามหา Lowest Matched SKU (สินค้าที่ตรงน้อยที่สุด)
      if (hasLowest && hasMatch && !hasMismatch) {
        if (dataset && dataset.lowestMatchedSkusByCount && dataset.lowestMatchedSkusByCount.length > 0) {
          const list = isByQty ? (dataset.lowestMatchedSkusByQty || dataset.lowestMatchedSkusByCount) : dataset.lowestMatchedSkusByCount;
          const target = list[rankIndex] || list[0];
          if (target && target.code) {
            const match = this.skuDetailedIndex.get(target.code) || this.skuDetailedIndex.get(target.code.toLowerCase());
            if (match) return match;
          }
        }
      }
    }

    // 5. Fallback ค้นหาคำที่ตรงกับชื่อ SKU โดยเลือกรายการที่มีความคลาดเคลื่อนสูงสุด
    const words = qLower.split(/[\s,()]+/).filter(w => w.length >= 4 && !['จัดไม่ตรง', 'ทั้งหมด', 'เท่าไหร่', 'แจกแจง', 'จำนวน', 'batch', 'เท่าไร', 'วันไหนบ้าง', 'ยอดรวม', 'ในวันนั้นๆ', 'ออกมาเป็น'].includes(w));
    for (const w of words) {
      let candidate: SkuDetailedRecord | null = null;
      let maxQty = -1;
      for (const rec of this.skuDetailedIndex.values()) {
        if (rec.sku.toLowerCase().includes(w) && rec.totalMismatchedQty > maxQty) {
          maxQty = rec.totalMismatchedQty;
          candidate = rec;
        }
      }
      if (candidate) return candidate;
    }

    return null;
  }

  /**
   * จัดรูปแบบประวัติรายวันของสินค้า เพื่อป้อนเข้า Prompt ให้ AI ตอบได้ทันทีโดยไม่ถูกตัดทอน
   */
  public formatSkuInvestigation(rec: SkuDetailedRecord): string {
    const sortedDays = Array.from(rec.dailyMap.values())
      .sort((a, b) => b.date.localeCompare(a.date));

    const totalQty = rec.totalMatchedQty + rec.totalMismatchedQty;
    const matchRatePct = totalQty > 0 ? Number(((rec.totalMatchedQty / totalQty) * 100).toFixed(1)) : 0;
    const mismatchRatePct = totalQty > 0 ? Number(((rec.totalMismatchedQty / totalQty) * 100).toFixed(1)) : 0;

    const rows = sortedDays.map(d => {
      const dayTotal = d.matchedQty + d.qty;
      const dayRate = dayTotal > 0 ? Number(((d.matchedQty / dayTotal) * 100).toFixed(1)) : 0;
      return `| ${d.date} | ${d.matchedCount.toLocaleString()} | ${d.matchedQty.toLocaleString()} | ${d.count.toLocaleString()} | ${d.qty.toLocaleString()} | ${dayRate}% | ${d.topDiff} |`;
    }).join('\n');

    const totalRow = `| **รวมทั้งหมด (${sortedDays.length} วัน)** | **${rec.totalMatchedCount.toLocaleString()}** | **${rec.totalMatchedQty.toLocaleString()}** | **${rec.totalMismatchCount.toLocaleString()}** | **${rec.totalMismatchedQty.toLocaleString()}** | **${matchRatePct}%** | **แผน ${rec.commonPlanBatch} -> จัดจริง ${rec.commonActualBatch}** |`;

    return `<target_sku_investigation_result>
[ข้อมูลจริงเจาะจงรายสินค้าจากการสแกนทุกไฟล์ Snapshot ในระบบ ครอบคลุมทั้งจัดตรงและจัดไม่ตรง]
- รหัสสินค้า (Material Code): ${rec.code || '-'}
- ชื่อสินค้า: ${rec.sku}
- ยอดรวมที่เคยจัดส่งจริงทั้งหมด (Total Picked): ${totalQty.toLocaleString()} ชิ้น
- จัดตรงตามแผน Batch (Match): ${rec.totalMatchedCount.toLocaleString()} ครั้ง (${rec.totalMatchedQty.toLocaleString()} ชิ้น, ${matchRatePct}%) [พบจัดตรงใน ${sortedDays.filter(d => d.matchedCount > 0 || d.matchedQty > 0).length} วัน]
- จัดไม่ตรง Batch (Mismatch): ${rec.totalMismatchCount.toLocaleString()} ครั้ง (${rec.totalMismatchedQty.toLocaleString()} ชิ้น, ${mismatchRatePct}%) [พบความคลาดเคลื่อนใน ${sortedDays.filter(d => d.count > 0 || d.qty > 0).length} วัน]
- รูปแบบ Batch ที่คลาดเคลื่อนหลัก: แผน ${rec.commonPlanBatch} -> จัดจริง ${rec.commonActualBatch}
- ตารางแจกแจงรายวันของสินค้านี้ (เรียงจากวันล่าสุดย้อนหลัง พร้อมแถวสรุปรวมทั้งหมด):
| วันที่ | จัดตรง (ครั้ง) | จัดตรง (ชิ้น) | จัดไม่ตรง (ครั้ง) | จัดไม่ตรง (ชิ้น) | อัตราจัดตรง (%) | รูปแบบ Batch ที่คลาดเคลื่อนหลัก |
|---|---:|---:|---:|---:|---:|---|
${rows}
${totalRow}
</target_sku_investigation_result>`;
  }

  /**
   * ค้นหาข้อมูล SO หรือคีย์เวิร์ดสินค้าข้าม Snapshot ทุกไฟล์
   */
  public async searchSnapshots(query: string, maxResults = 8): Promise<any[]> {
    const q = (query || '').trim();
    if (!q) return [];

    const soMatches = q.match(/\b\d{8,10}\b/g);
    const targetSo = soMatches ? soMatches[0] : null;

    const keywords = ['กะทิ', 'ปลาร้า', 'วุ้นเส้น', 'ชาวเกาะ', 'ต้นน้ำ', 'น้ำมะพร้าว', 'นมข้าวกล้อง', 'แซ่บไมค์', 'แม่ตุ๊ก', 'น้ำปลา'];
    const matchedKeyword = keywords.find(k => q.includes(k));

    if (!targetSo && !matchedKeyword) return [];

    const todayStr = new Date().toLocaleDateString('en-CA');
    const results: any[] = [];
    try {
      const files = (await fsp.readdir(this.snapshotsDir))
        .filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
        .sort((a, b) => b.localeCompare(a));

      for (const file of files) {
        if (results.length >= maxResults) break;
        const filePath = path.join(this.snapshotsDir, file);
        const date = file.replace('.json', '');
        if (date >= todayStr) continue;

        try {
          const content = await fsp.readFile(filePath, 'utf-8');
          if (targetSo && !content.includes(targetSo)) continue;
          if (!targetSo && matchedKeyword && !content.includes(matchedKeyword)) continue;

          const parsed = JSON.parse(content);
          const tmsItems: any[] = Array.isArray(parsed) && Array.isArray(parsed[0]) ? parsed[0] : [];

          for (const item of tmsItems) {
            const so = item.SO || item.ReferenceSDDocument || '';
            const sku = item.sku_descriptions || item.DeliveryDocumentItemText || '';
            const isTarget = targetSo ? (so === targetSo) : (matchedKeyword ? sku.includes(matchedKeyword) : false);

            if (isTarget) {
              results.push({
                date,
                so,
                do: item.DO || item.Vbeln || '-',
                trip: item.trip_number || item.TripHeader || '-',
                sku,
                qty: item.qty || item.ActualDeliveryQuantity || 0,
                planBatch: item.batchPlan || '-',
                actualBatch: item.vrfyBatch || item.Batch || '-',
                match: item.match === true || item.batchStatus === 'MATCH'
              });
              if (results.length >= maxResults) break;
            }
          }
        } catch {
          // ignore
        }
      }
    } catch (err) {
      log.warn('Search snapshots failed:', err);
    }

    return results;
  }

  /**
   * คำนวณการทำนายล่วงหน้า 7 วัน (วันนี้ + 6 วันข้างหน้า)
   * คำนวณล่วงหน้าโดยใช้ Baseline วันในสัปดาห์ ผสานผลงาน 3 วันล่าสุด
   * และจัดทำเป็นตาราง Markdown ภาษาไทย พร้อมแถวยอดรวมสุทธิ
   */
  public async getSevenDayForecast(currentDateStr?: string) {
    const todayStr = new Date().toLocaleDateString('en-CA');
    const activeDate = currentDateStr || todayStr;
    const dataset = await this.getHistoricalDataset();
    const activeData = await this.getActiveDateRawData(activeDate);

    // ยอดตามแผนของวันนี้ — ห้ามมีตัวเลข hardcode fallback (zero-fabrication):
    // ถ้าไม่มี snapshot วันนี้ ใช้ค่าเฉลี่ยวันเดียวกันในสัปดาห์จากประวัติแทน พร้อม note บอกที่มา
    const dowTodayStat = dataset.dayOfWeekBaselines.find(b => b.dowIndex === new Date(activeDate).getDay());
    const dowTodayAvgQty = (dowTodayStat && dowTodayStat.totalDays > 0)
      ? Math.round(dowTodayStat.totalQty / dowTodayStat.totalDays)
      : 0;
    const todayPlanQty = (activeData?.totalPlannedQty && activeData.totalPlannedQty > 0)
      ? activeData.totalPlannedQty
      : ((activeData?.totalPickedQty || 0) || dowTodayAvgQty);
    const todayPlanNote = (activeData?.totalPlannedQty && activeData.totalPlannedQty > 0)
      ? 'ยอดแผนวันนี้'
      : (activeData?.totalPickedQty ? 'ยอดหยิบจริงวันนี้' : (dowTodayAvgQty > 0 ? 'เฉลี่ยวันเดียวกันในอดีต (ไม่มีไฟล์แผนวันนี้)' : 'ไม่มีข้อมูลแผน'));

    const baseDt = new Date(activeDate);
    const days: any[] = [];
    let sumEstQty = 0;
    let sumEstMatched = 0;
    let sumEstMismatched = 0;

    for (let i = 0; i < 7; i++) {
      const dt = new Date(baseDt);
      dt.setDate(baseDt.getDate() + i);
      const dateStr = dt.toISOString().slice(0, 10);
      const dow = dt.getDay();
      const dowName = this.thaiDowNames[dow];
      const isToday = (i === 0);

      const dowStat = dataset.dayOfWeekBaselines.find(b => b.dowIndex === dow);
      const hasDowData = Boolean(dowStat && dowStat.totalDays > 0);

      let estVolume = 0;
      let forecastMatchPct = 50;
      let note = '';

      if (isToday) {
        estVolume = todayPlanQty;
        // สำหรับวันนี้ ใช้ Baseline วัน + แนวโน้ม 3 วันล่าสุด
        // (ถ้าไม่มี baseline ของวันนี้ในประวัติ ใช้ผลงาน 3 วันล่าสุดล้วน — ห้ามใช้ค่า 50 ที่ไม่มีที่มา)
        const baseline = hasDowData ? dowStat!.avgMatchedPct : dataset.pRecent3D;
        forecastMatchPct = Number(((0.7 * baseline) + (0.3 * dataset.pRecent3D)).toFixed(1));
        note = todayPlanNote;
      } else {
        if (!hasDowData || dow === 0) {
          // วันอาทิตย์หรือวันที่ไม่มีข้อมูลในประวัติ (คลังสินค้าไม่มีรอบจัดส่ง)
          estVolume = 0;
          forecastMatchPct = 0;
          note = 'ไม่มีรอบจัดส่ง';
        } else {
          // ประมาณการปริมาณจากค่าเฉลี่ยของวันนั้นในอดีต
          estVolume = Math.round(dowStat!.totalQty / dowStat!.totalDays);
          forecastMatchPct = Number(((0.7 * dowStat!.avgMatchedPct) + (0.3 * dataset.pRecent3D)).toFixed(1));
          note = `เฉลี่ยวัน${dowName}ในอดีต`;
        }
      }

      const estMatched = estVolume > 0 ? Math.round(estVolume * (forecastMatchPct / 100)) : 0;
      const estMismatched = estVolume > 0 ? (estVolume - estMatched) : 0;
      const forecastMismatchPct = estVolume > 0 ? Number(((estMismatched / estVolume) * 100).toFixed(1)) : 0;

      sumEstQty += estVolume;
      sumEstMatched += estMatched;
      sumEstMismatched += estMismatched;

      days.push({
        date: dateStr,
        dowName,
        isToday,
        estimatedQty: estVolume,
        forecastMatchPct: estVolume > 0 ? forecastMatchPct : 0,
        forecastMismatchPct: estVolume > 0 ? forecastMismatchPct : 0,
        estimatedMatchedQty: estMatched,
        estimatedMismatchedQty: estMismatched,
        note
      });
    }

    const overallMatchPct = sumEstQty > 0 ? Number(((sumEstMatched / sumEstQty) * 100).toFixed(1)) : 0;
    const overallMismatchPct = sumEstQty > 0 ? Number(((sumEstMismatched / sumEstQty) * 100).toFixed(1)) : 0;

    return {
      days,
      totalEstimatedQty: sumEstQty,
      totalEstimatedMatchedQty: sumEstMatched,
      totalEstimatedMismatchedQty: sumEstMismatched,
      overallMatchPct,
      overallMismatchPct
    };
  }

  public async getSevenDayForecastMarkdown(currentDateStr?: string): Promise<string> {
    const forecast = await this.getSevenDayForecast(currentDateStr);
    const startDate = forecast.days[0].date;
    const endDate = forecast.days[forecast.days.length - 1].date;

    const rows = forecast.days.map(d => {
      const dayLabel = d.isToday ? `${d.dowName} (วันนี้)` : d.dowName;
      const rateStr = d.estimatedQty > 0 ? `${d.forecastMatchPct}%` : '-';
      return `| ${d.date} | ${dayLabel} | ${d.estimatedQty.toLocaleString()} | ${rateStr} | ${d.estimatedMatchedQty.toLocaleString()} | ${d.estimatedMismatchedQty.toLocaleString()} |`;
    }).join('\n');

    const totalRow = `| **รวมทั้งหมด 7 วัน** | | **${forecast.totalEstimatedQty.toLocaleString()}** | **${forecast.overallMatchPct}%** | **${forecast.totalEstimatedMatchedQty.toLocaleString()}** | **${forecast.totalEstimatedMismatchedQty.toLocaleString()}** |`;

    return `### ประมาณการยอดจัดสินค้าและยอดจัดไม่ตรง (Mismatch) ล่วงหน้า 7 วัน
**ช่วงวันที่:** ${startDate} ถึง ${endDate}
**ยอดประมาณการจัดไม่ตรงรวม 7 วัน:** **${forecast.totalEstimatedMismatchedQty.toLocaleString()} ชิ้น** (จากยอดประมาณการทั้งหมด ${forecast.totalEstimatedQty.toLocaleString()} ชิ้น)

| วันที่ | วัน | ปริมาณประมาณการ (ชิ้น) | คาดการณ์จัดตรง (%) | คาดการณ์จัดตรง (ชิ้น) | คาดการณ์ Mismatch (ชิ้น) |
|---|---|---:|---:|---:|---:|
${rows}
${totalRow}

*หมายเหตุการประมาณการ:*
- วันนี้ (${startDate}) ใช้ยอดอ้างอิง ${forecast.days[0].estimatedQty.toLocaleString()} ชิ้น (${forecast.days[0].note})
- วันถัดไปคำนวณจากค่าเฉลี่ยสถิติของวันในสัปดาห์ย้อนหลัง ผสานอัตราจัดตรง 3 วันล่าสุด (${forecast.days[0].forecastMatchPct}%)
- วันอาทิตย์ไม่มีรอบจัดส่งตามประวัติคลังสินค้า`;
  }

  /**
   * สังเคราะห์ Base Prompt โดยป้อน "ชุดข้อมูลดิบจริงจาก Snapshots" ให้ AI ทำการประมวลผลด้วยตนเอง
   * ไม่ใช้ข้อความสำเร็จรูปตายตัว
   */
  public async buildComprehensiveSystemPrompt(userQuery: string, currentDateStr: string): Promise<string> {
    try {
      const normalizedQuery = (userQuery || '')
        .replace(/ที่สุดไม่ตรง/g, 'ที่จัดไม่ตรง')
        .replace(/ที่สุดตรง/g, 'ที่จัดตรง')
        .replace(/ยอดที่สุดไม่ตรง/g, 'ยอดที่จัดไม่ตรง')
        .replace(/ยอดที่สุดตรง/g, 'ยอดที่จัดตรง');

      const todayStr = new Date().toLocaleDateString('en-CA'); // 'YYYY-MM-DD' เช่น 2026-11-17
      const activeDate = currentDateStr || todayStr;
      const isViewingToday = (activeDate === todayStr);

      const dataset = await this.getHistoricalDataset();
      const activeDateData = await this.getActiveDateRawData(activeDate);
      const sevenDayForecastMd = await this.getSevenDayForecastMarkdown(activeDate);

      // ---- ตาราง Trip ที่ควรเฝ้าระวัง (จาก Risk Brief ที่คำนวณจริงจากระบบ) ----
      // ผู้ใช้สั่ง 2568-11-17: ต้องตอบคำถาม "trip ที่ควรเฝ้าระวังวันพรุ่งนี้" ได้
      // เพราะข้อมูล topTrips มีอยู่แล้วใน /api/risk-brief แต่ prompt เดิมไม่เคยใส่ให้
      let tripWatchBlock = '';
      try {
        const watchDates: { label: string; date: string }[] = [];
        if (activeDate === todayStr) {
          const tmr = new Date(`${todayStr}T12:00:00Z`);
          tmr.setUTCDate(tmr.getUTCDate() + 1);
          watchDates.push({ label: `วันนี้ (${todayStr})`, date: todayStr }, { label: `วันพรุ่งนี้ (${tmr.toISOString().slice(0, 10)})`, date: tmr.toISOString().slice(0, 10) });
        } else {
          watchDates.push({ label: `วันที่ผู้ใช้กำลังดู (${activeDate})`, date: activeDate });
        }
        const sections: string[] = [];
        for (const wd of watchDates) {
          let brief = null;
          try { brief = await riskBriefService.getBrief(wd.date); } catch { /* วันนั้นยังไม่มีแผน */ }
          if (!brief || !brief.topTrips || brief.topTrips.length === 0) continue;
          const rows = brief.topTrips.map((t) =>
            `| ${t.trip} | ${t.lines} | ${t.expectedMismatchQty.toLocaleString()} | ${t.topSkus.join(', ')} |`
          ).join('\n');
          sections.push(
`### Trip เฝ้าระวัง — ${wd.label}
(คำนวณจากระบบ Risk Brief จริง: forecast สลับล็อตทั้งวัน ${brief.forecastMismatchPct ?? '-'}%, แผน ${brief.totalLines ?? '?'} รายการ)
| Trip | รายการ | ชิ้นคาดว่าจะพลาด | SKU หลักที่เสี่ยง |
|---|---:|---:|---|
${rows}`);
        }
        if (sections.length) {
          tripWatchBlock = `
======================================================================
*** Trip ที่ควรเฝ้าระวัง (ตัวเลขคำนวณจริงจากระบบ — ห้ามตอบว่าไม่มีข้อมูล Trip) ***
เมื่อผู้ใช้ถาม "trip ไหนควรเฝ้าระวัง / trip เสี่ยง / ต้องเช็คทริปไหน" (วันนี้หรือพรุ่งนี้):
-> ให้นำตารางด้านล่างไปตอบทันที เรียงตาม "ชิ้นคาดว่าจะพลาด" มากสุดก่อน
${sections.join('\n\n')}
======================================================================
`;
        }
      } catch (e: any) {
        log.warn('สร้าง trip-watch block ไม่ได้:', e?.message);
      }

      // ---- (2568-11-18) ผู้ใช้สั่งให้ "นำออก" ทั้งบล็อก cross-swap: เกณฑ์เจ้าของ lot
      // หลวมเกิน (ล็อตหนึ่งใช้ข้ามหลาย SKU 54% ของทั้งฐาน) -> เคสที่แจ้งเป็น false positive
      // ("เคสมั่ว ไม่เคยมีในระบบ") — ห้าม AI กล่าวถึงสลับข้ามตัวอีก ยกเว้นปฏิเสธตามบล็อกนี้
      const crossSwapBlock = `
======================================================================
*** เรื่อง "สลับข้ามตัวสินค้า / หยิบผิดตัว" — ระบบเลิกประเมินหัวข้อนี้แล้ว ***
ถ้าผู้ใช้ถามเรื่องสลับข้ามตัว/ได้ของผิดตัว ให้ตอบว่า: ระบบเคยทดลองตรวจจับด้วยวิธีเทียบ
"เจ้าของ lot ในประวัติ" แต่เกณฑ์ไม่น่าเชื่อถือพอ (ล็อตผลิตหนึ่งถูกใช้หลายสินค้า)
จึงยกเลิกการรายงานตามคำสั่งผู้บริหารเมื่อ 18 พ.ย. 2569 — ห้ามแสดงตารางเคส ตัวเลข "N เคส"
หรือชื่อคู่ SKU สลับข้ามตัวเด็ดขาด (ห้ามแต่งเคสเองด้วย)
======================================================================
`;

      // ---- เวลาโหลดจริงของแต่ละ Trip (Dock API) ----
      // ผู้ใช้สั่ง 2568-11-17: คำถาม "ทริปไหนโหลดเสร็จเร็ว / โหลดนานกี่นาที / เกินนัด"
      // ต้องตอบได้ เพราะข้อมูลนี้แสดงอยู่ในหน้า Dashboard อยู่แล้ว (ใต้เลข Trip)
      // แต่ prompt ไม่เคยมี — ผลคือโมเดลไปเดาวัน/เดือนมั่ว (เคยตอบ พ.ค.67)
      let dockBlock = '';
      try {
        const fmtHM = (iso: string | null): string => {
          if (!iso) return '-';
          const t = new Date(iso);
          return isNaN(t.getTime()) ? '-' : t.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Bangkok' });
        };
        const fmtDur = (m: number | null): string => {
          if (m === null || !Number.isFinite(m)) return '-';
          const h = Math.floor(m / 60); const r = Math.round(m % 60);
          return h > 0 ? `${h} ชม. ${r} นาที` : `${r} นาที`;
        };
        const slotTxt = (n?: number) => (n === undefined || n === null ? '-' : `${String(Math.floor(n / 100)).padStart(2, '0')}:${String(n % 100).padStart(2, '0')}`);
        const dockDates: { label: string; date: string }[] = [];
        const yDk = new Date(`${todayStr}T12:00:00Z`);
        yDk.setUTCDate(yDk.getUTCDate() - 1);
        const yesterdayDockStr = yDk.toISOString().slice(0, 10);
        // "เมื่อวาน" ต้องตอบได้เสมอ (Dock API ย้อนหลังได้) — ผู้ใช้สั่ง 2568-11-18
        dockDates.push({ label: `เมื่อวาน (${yesterdayDockStr})`, date: yesterdayDockStr });
        if (activeDate === todayStr) {
          const tmr3 = new Date(`${todayStr}T12:00:00Z`);
          tmr3.setUTCDate(tmr3.getUTCDate() + 1);
          dockDates.push({ label: `วันนี้ (${todayStr})`, date: todayStr }, { label: `พรุ่งนี้ (${tmr3.toISOString().slice(0, 10)})`, date: tmr3.toISOString().slice(0, 10) });
        } else {
          dockDates.push({ label: `วันนี้ (${todayStr})`, date: todayStr }, { label: `วันที่ผู้ใช้กำลังดู (${activeDate})`, date: activeDate });
        }
        // ---- วันที่ระบุในคำถามตรงๆ (dd/mm/yyyy, yyyy-mm-dd, "วันที่ 16") ----
        // ผู้ใช้ถาม 18-11-2568: "tripไหนเกินเวลาของวันที่ 16" -> มีแต่สรุป ไม่มีตารางรายทริป
        // เพราะ dockDates เคยมีแค่ when/now/tomorrow — ตอนนี้ดึงวันที่ถามมาใส่เพิ่มด้วย
        try {
          const q = userQuery || '';
          let askedDate = '';
          const isoM = q.match(/\b(202\d[-\/]\d{1,2}[-\/]\d{1,2})\b/);
          const dmyM = q.match(/\b(\d{1,2})[\/](\d{1,2})[\/](\d{4})\b/);
          const dayM = q.match(/(?:ที่|วันที่)\s*(\d{1,2})\b(?!\s*[-\/]\s*\d{2,4})/);
          if (isoM) {
            const [y, m, d] = isoM[1].split(/[-\/]/);
            askedDate = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
          } else if (dmyM) {
            let yy = Number(dmyM[3]);
            if (yy >= 2500) yy -= 543; // พ.ศ. -> ค.ศ. (คนไทยพิมพ์ 16/11/2569 บ่อย)
            askedDate = `${yy}-${dmyM[2].padStart(2, '0')}-${dmyM[1].padStart(2, '0')}`;
          } else if (dayM) {
            // "วันที่ 16" เฉยๆ -> เดือนปัจจุบันของวันที่กำลังดู (ถ้าเลขเกินวันนี้ = เดือนก่อน)
            const base = new Date(`${activeDate}T12:00:00Z`);
            const dd = Number(dayM[1]);
            let y = base.getUTCFullYear(), mo = base.getUTCMonth() + 1;
            if (dd > base.getUTCDate()) { mo -= 1; if (mo === 0) { mo = 12; y -= 1; } }
            askedDate = `${y}-${String(mo).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
          }
          if (askedDate && !dockDates.some((x) => x.date === askedDate)) {
            const yDM = new Date(`${askedDate}T00:00:00Z`);
            if (!isNaN(yDM.getTime())) dockDates.push({ label: `วันที่ผู้ใช้ถาม (${askedDate})`, date: askedDate });
          }
        } catch { /* ไม่ parse ได้ก็ใช้ชุดเดิม */ }
        const dockSections = await Promise.all(dockDates.map(async (dd) => {
          let trips: TripLoadTime[] = [];
          try { trips = Object.values(await dockScheduleService.getTripLoadTimes(dd.date)); } catch { return ''; }
          if (!trips.length) return '';
          const rows = trips.slice(0, 50).map((t) =>
            `| ${t.trip} | ${fmtHM(t.arrivedAt)} | ${fmtHM(t.loadedAt)} | ${fmtDur(t.loadMinutes)} | ${slotTxt(t.timeSlot)}-${slotTxt(t.endSlot)} | ${t.overSlot ? '⚠️ เกินนัด' : (t.state === 'done' ? 'ตรงนัด' : '-')} | ${t.state === 'done' ? 'เสร็จ' : t.state === 'loading' ? 'กำลังโหลด' : 'ยังไม่มา'} |`
          ).join('\n');
          const done = trips.filter((t) => t.state === 'done' && t.loadMinutes !== null);
          let stat = '';
          if (done.length) {
            const sorted = [...done].sort((a, b) => (a.loadMinutes! - b.loadMinutes!));
            const avg = Math.round(done.reduce((s, t) => s + t.loadMinutes!, 0) / done.length);
            stat = `- โหลดเสร็จแล้ว ${done.length}/${trips.length} ทริป | เฉลี่ย ${fmtDur(avg)}\n- เร็วสุด: ${sorted[0].trip} (${fmtDur(sorted[0].loadMinutes)}) | ช้าสุด: ${sorted[sorted.length - 1].trip} (${fmtDur(sorted[sorted.length - 1].loadMinutes)})\n- เกินเวลานัด (loaded เลย end slot): ${trips.filter((t) => t.overSlot).length} ทริป`;
          }
          return `### เวลาโหลดจริง — ${dd.label} (${trips.length} ทริป)\n| Trip | รถถึง | โหลดเสร็จ | ใช้เวลา | นัด | สถานะ slot | สถานะรถ |\n|---|---|---|---|---|---|---|\n${rows}\n${stat}`;
        }));
        const okSections = dockSections.filter(Boolean);
        // ---- แนวโน้มโหลดรายวันย้อนหลัง (เปรียบเทียบ "หมดเร็ว/ช้าลงไหม") ----
        // Dock API ย้อนหลังได้จริงหลายสัปดาห์ — ผู้ใช้ถาม เทรนด์ทุกวัน 2568-11-18
        let trendSec = '';
        try {
          const trendDays = 7;
          const dayList: string[] = [];
          for (let k = 1; k <= trendDays; k++) {
            const dtk = new Date(`${todayStr}T12:00:00Z`);
            dtk.setUTCDate(dtk.getUTCDate() - k);
            dayList.push(dtk.toISOString().slice(0, 10));
          }
          const trendRows = await Promise.all(dayList.map(async (dte) => {
            let ts2: TripLoadTime[] = [];
            try { ts2 = Object.values(await dockScheduleService.getTripLoadTimes(dte)); } catch { return null; }
            const dn2 = ts2.filter((t) => t.state === 'done' && t.loadMinutes !== null);
            if (!ts2.length || !dn2.length) return null;
            const srt = [...dn2].sort((a, b) => a.loadMinutes! - b.loadMinutes!);
            const avg = Math.round(dn2.reduce((s, t) => s + t.loadMinutes!, 0) / dn2.length);
            return `| ${dte} | ${dn2.length}/${ts2.length} | ${fmtDur(avg)} | ${fmtDur(srt[0].loadMinutes)} | ${fmtDur(srt[srt.length - 1].loadMinutes)} | ${ts2.filter((t) => t.overSlot).length} |`;
          }));
          const rowsTxt = (trendRows.filter(Boolean) as string[]).reverse();
          if (rowsTxt.length >= 3) {
            trendSec = `\n\n### แนวโน้มเวลาโหลดรายวันย้อนหลัง (วันเก่าสุดอยู่บน)\n| วันที่ | เสร็จ/ทั้งหมด | เฉลี่ย | เร็วสุด | ช้าสุด | เกินนัด |\n|---|---|---|---|---|---|\n${rowsTxt.join('\n')}\n(คำนวณ "เฉลี่ย" เฉพาะทริปที่โหลดเสร็จ — ใช้ตอบคำถามแนวโน้ม "โหลดเร็วขึ้น/ช้าลงไหม เทียบทุกวัน")`;
          }
        } catch { /* ไม่บังคับ */ }
        if (okSections.length) {
          dockBlock = `
======================================================================
*** เวลาโหลดจริงของแต่ละ Trip (Dock API — ตัวเดียวกับที่แสดงใต้เลข Trip ในหน้า Dashboard) ***
เมื่อผู้ใช้ถาม "ทริปไหนโหลดเสร็จเร็ว/ช้า, โหลดนานกี่นาที, รถถึงกี่โมง, เกินนัดกี่ทริป,
โหลดเสร็จครบยัง" -> ตอบจากตารางนี้เท่านั้น (หน่วย = นาที; เร็วสุด = loadMinutes น้อยสุด
ในทริปที่ 'เสร็จ'; เกินนัดดูคอลัมน์ สถานะ slot)
*** ห้ามเดาเวลา/วันจากข้อมูลอื่น และห้ามอ้างว่าไม่มีข้อมูลเวลาโหลด/ไม่มีข้อมูลย้อนหลัง ***
(ข้อมูลนี้ update เร็ว: backend cache 5 นาที — ถ้ามีทริป 'กำลังโหลด' ให้บอกว่ายังไม่เสร็จ)
*** คำถามแนวโน้ม "ทุกวัน / ช่วงนี้โหลดเร็วขึ้นหรือช้าลง" -> ใช้ตารางแนวโน้มย้อนหลังด้านล่าง
ตอบเปรียบเทียบค่าเฉลี่ยวันแรกvsวันสุดท้ายของช่วง (และสังเกตวันผิดปกติ) อย่าตอบว่า
"มีข้อมูลแค่ 2 วัน" ถ้าตารางมีย้อนหลังหลายวัน ***
${okSections.join('\n\n')}${trendSec}
======================================================================
`;
        }
      } catch (e: any) {
        log.warn('สร้าง dock block ไม่ได้:', e?.message);
      }

      // ---- (2568-11-24) ความรู้ "การเปลี่ยนล็อตแบบกรอกสาเหตุ" ----
      // ผู้ใช้สั่ง: ให้ AI chat ตอบคำถามหัวข้อนี้ได้ (อธิบายระบบ, รหัสสาเหตุ,
      // สถิติอัตราการกรอก, สาเหตุไหนเยอะสุด, รายการของวันที่ถาม) — คำนวณจาก
      // snapshots × reasons จริงทั้งหมดใน backend โดย AI ไม่ต้องเดา
      let reasonKbBlock = '';
      try {
        reasonKbBlock = await mismatchReasonKnowledgeService.buildPromptBlock(userQuery);
      } catch (e: any) {
        log.warn('สร้าง reason-KB block ไม่ได้:', e?.message);
      }

      const curDt = new Date(activeDate);
      const dowIndex = isNaN(curDt.getTime()) ? 0 : curDt.getDay();
      const activeDowName = this.thaiDowNames[dowIndex];

      const todayDt = new Date(todayStr);
      const todayDowIndex = isNaN(todayDt.getTime()) ? 0 : todayDt.getDay();
      const todayDowName = this.thaiDowNames[todayDowIndex];

      // คำนวณวันที่เมื่อวาน (Calendar Yesterday) หรือวันที่เสร็จสิ้นล่าสุดก่อนวันนี้
      const yDt = new Date(todayDt);
      yDt.setDate(yDt.getDate() - 1);
      const calendarYesterday = yDt.toISOString().slice(0, 10);
      let yesterdayData = await this.getActiveDateRawData(calendarYesterday);
      if (!yesterdayData && dataset.recentDays && dataset.recentDays.length > 0) {
        // หากเมื่อวานไม่มีข้อมูล (เช่น ติดวันอาทิตย์หรือวันหยุด) ให้ใช้วันทำงานล่าสุดที่เสร็จสิ้นสมบูรณ์
        const lastCompletedDate = dataset.recentDays[0].date;
        yesterdayData = await this.getActiveDateRawData(lastCompletedDate);
      }

      // ตรวจสอบว่าผู้ใช้ถามเกี่ยวกับ "เมื่อวาน" หรือไม่
      const isAskingYesterday = /เมื่อวาน|วานนี้|yesterday/i.test(userQuery);
      let yesterdayDirective = '';
      if (yesterdayData) {
        const yDow = this.thaiDowNames[new Date(yesterdayData.date).getDay()];
        const yTop1 = yesterdayData.topMismatchedSkusDate && yesterdayData.topMismatchedSkusDate.length > 0
          ? yesterdayData.topMismatchedSkusDate[0]
          : null;

        if (isAskingYesterday && yTop1) {
          yesterdayDirective = `
======================================================================
*** ข้อมูลเมื่อวาน (${yesterdayData.date} วัน${yDow}) จาก Snapshot ในระบบ ***
- ปริมาณการจัดส่งจริงรวมทั้งหมดของเมื่อวาน: ${yesterdayData.totalPickedQty.toLocaleString()} ชิ้น
- จัดตรงตามแผน: ${yesterdayData.matchedQty.toLocaleString()} ชิ้น (${yesterdayData.matchRatePct}%)
- จัดไม่ตรง Batch (Mismatch) รวมทั้งหมดของเมื่อวาน: ${yesterdayData.mismatchedQty.toLocaleString()} ชิ้น
- สินค้าที่จัดไม่ตรงมากที่สุดในเมื่อวาน (อันดับ 1):
  * รหัสสินค้า (Code): ${yTop1.code || '-'}
  * ชื่อสินค้า (SKU): ${yTop1.sku}
  * จำนวนชิ้นที่จัดไม่ตรง: ${yTop1.mismatchedQty.toLocaleString()} ชิ้น (พบ ${yTop1.mismatchCount} ครั้ง)
  * จำนวน Batch ที่จัดไม่ตรง: ${yTop1.distinctBatchesCount} batches (ได้แก่ Batch: ${yTop1.actualBatches.join(', ')})
  * แผนระบุ Batch: ${yTop1.planBatches.join(', ')}

แนวทางการตอบเมื่อผู้ใช้ถามเกี่ยวกับเมื่อวาน (เช่น "แสดงข้อมูลเมื่อวานให้หน่อยว่าสินค้าไหนจัดไม่ตรงมากที่สุดแล้วกี่ batch"):
- ให้ตอบตรงคำถามทันทีโดยระบุข้อมูลต่อไปนี้ให้ชัดเจน:
  1. สินค้าที่จัดไม่ตรงมากที่สุด: [${yTop1.code || '-'}] ${yTop1.sku}
  2. จำนวนชิ้นที่จัดไม่ตรง: ${yTop1.mismatchedQty.toLocaleString()} ชิ้น (${yTop1.mismatchCount} รายการ/ครั้ง)
  3. จำนวน Batch ที่จัดไม่ตรง: ${yTop1.distinctBatchesCount} batches (ได้แก่ ${yTop1.actualBatches.join(', ')})
  4. ยอด Mismatch รวมทั้งหมดของเมื่อวาน: ${yesterdayData.mismatchedQty.toLocaleString()} ชิ้น (จากยอดจัดทั้งหมด ${yesterdayData.totalPickedQty.toLocaleString()} ชิ้น)
- **ห้ามตอบว่า 'ไม่มีข้อมูลแยกตาม SKU' หรือ 'ไม่ระบุ' เด็ดขาด** เพราะระบบสกัดข้อมูลราย SKU และราย Batch จาก Snapshot ของเมื่อวานให้ครบถ้วนแล้ว
======================================================================
`;
        }
      }

      // จัดรูปแบบข้อมูลเมื่อวานสำหรับ Prompt (แยกเคสตามจำนวนครั้ง และตามจำนวนชิ้น)
      let formattedYesterday = 'ไม่มีข้อมูล Snapshot สำหรับเมื่อวาน';
      if (yesterdayData) {
        const yDow = this.thaiDowNames[new Date(yesterdayData.date).getDay()];
        const yTopMismatchedByCount = (yesterdayData.topMismatchedSkusByCountDate || []).slice(0, 10).map((s: any, idx: number) =>
          `  ${idx + 1}. [${s.code || '-'}] ${s.sku}: จัดไม่ตรง ${s.mismatchCount.toLocaleString()} ครั้ง (${s.mismatchedQty.toLocaleString()} ชิ้น) | ผิด ${s.distinctBatchesCount} batches (${s.actualBatches.join(', ')}) | แผน: ${s.planBatches.join(', ')}`
        ).join('\n');
        const yTopMismatchedByQty = (yesterdayData.topMismatchedSkusByQtyDate || []).slice(0, 10).map((s: any, idx: number) =>
          `  ${idx + 1}. [${s.code || '-'}] ${s.sku}: จัดไม่ตรง ${s.mismatchedQty.toLocaleString()} ชิ้น (${s.mismatchCount.toLocaleString()} ครั้ง) | ผิด ${s.distinctBatchesCount} batches (${s.actualBatches.join(', ')}) | แผน: ${s.planBatches.join(', ')}`
        ).join('\n');
        const yTopMatchedByCount = (yesterdayData.topMatchedSkusByCountDate || []).slice(0, 5).map((s: any, idx: number) =>
          `  ${idx + 1}. [${s.code || '-'}] ${s.sku}: จัดตรง ${s.matchCount.toLocaleString()} ครั้ง (${s.matchedQty.toLocaleString()} ชิ้น)`
        ).join('\n');
        // NOTE: a sibling list "Top สินค้าที่จัดตรง เรียงตามจำนวนชิ้น"
        // (topMatchedSkusByQtyDate) existed here and was never referenced — the
        // template below ends with the by-count variant only. Removed as dead code.
        // To add it back as prompt content, build the same .map() string and append
        //   - Top สินค้าที่จัดตรงของเมื่อวาน (เรียงตามจำนวนชิ้น):
        //   ${yTopMatchedByQty || '  ไม่มีรายการ Match'}
        // to formattedYesterday — that changes what the AI model is told, so it was
        // left out of a cleanup pass on purpose.

        formattedYesterday = `- วันที่: ${yesterdayData.date} (วัน${yDow} - เมื่อวาน/วันก่อนหน้าล่าสุดที่จัดเสร็จสิ้น)
- SO รวม: ${yesterdayData.totalSOs} รายการ | ปริมาณจัดส่งจริง: ${yesterdayData.totalPickedQty.toLocaleString()} ชิ้น
- จัดตรงตามแผน: ${yesterdayData.matchedQty.toLocaleString()} ชิ้น (${yesterdayData.matchRatePct}%)
- จัดไม่ตรง Batch (Mismatch รวม): ${yesterdayData.mismatchedQty.toLocaleString()} ชิ้น
- [เคสที่ 1: เรียงตามจำนวนครั้งที่จัดไม่ตรง (เกณฑ์หลักหน้างาน)]:
${yTopMismatchedByCount || '  ไม่มีรายการ Mismatch'}
- [เคสที่ 2: เรียงตามจำนวนชิ้นที่จัดไม่ตรง (เกณฑ์ปริมาณสินค้า)]:
${yTopMismatchedByQty || '  ไม่มีรายการ Mismatch'}
- Top สินค้าที่จัดตรงของเมื่อวาน:
${yTopMatchedByCount || '  ไม่มีรายการ Match'}`;
      }

      // ตรวจสอบว่าผู้ใช้ถามเจาะจงวันที่ในอดีตใดๆ หรือไม่ (เช่น 2026-11-14)
      const explicitDateMatch = userQuery.match(/\b(202\d-\d{2}-\d{2})\b/);
      let formattedQueriedDate = '';
      if (explicitDateMatch) {
        const qDateStr = explicitDateMatch[1];
        if (qDateStr !== activeDate && (!yesterdayData || qDateStr !== yesterdayData.date)) {
          const queriedDateData = await this.getActiveDateRawData(qDateStr);
          if (queriedDateData) {
            const qDow = this.thaiDowNames[new Date(queriedDateData.date).getDay()];
            const qTopMismatchedByCount = (queriedDateData.topMismatchedSkusByCountDate || []).slice(0, 10).map((s: any, idx: number) =>
              `  ${idx + 1}. [${s.code || '-'}] ${s.sku}: จัดไม่ตรง ${s.mismatchCount.toLocaleString()} ครั้ง (${s.mismatchedQty.toLocaleString()} ชิ้น) | ผิด ${s.distinctBatchesCount} batches (${s.actualBatches.join(', ')}) | แผน: ${s.planBatches.join(', ')}`
            ).join('\n');
            const qTopMismatchedByQty = (queriedDateData.topMismatchedSkusByQtyDate || []).slice(0, 10).map((s: any, idx: number) =>
              `  ${idx + 1}. [${s.code || '-'}] ${s.sku}: จัดไม่ตรง ${s.mismatchedQty.toLocaleString()} ชิ้น (${s.mismatchCount.toLocaleString()} ครั้ง) | ผิด ${s.distinctBatchesCount} batches (${s.actualBatches.join(', ')}) | แผน: ${s.planBatches.join(', ')}`
            ).join('\n');
            formattedQueriedDate = `\n<queried_date_snapshot date="${queriedDateData.date}">
- วันที่ระบุในคำถาม: ${queriedDateData.date} (วัน${qDow})
- SO รวม: ${queriedDateData.totalSOs} รายการ | ปริมาณจัดส่งจริง: ${queriedDateData.totalPickedQty.toLocaleString()} ชิ้น
- จัดตรงตามแผน: ${queriedDateData.matchedQty.toLocaleString()} ชิ้น (${queriedDateData.matchRatePct}%) | Mismatch รวม: ${queriedDateData.mismatchedQty.toLocaleString()} ชิ้น
- [เคสที่ 1: เรียงตามจำนวนครั้งที่จัดไม่ตรง (เกณฑ์หลักหน้างาน)]:
${qTopMismatchedByCount || '  ไม่มีรายการ Mismatch'}
- [เคสที่ 2: เรียงตามจำนวนชิ้นที่จัดไม่ตรง]:
${qTopMismatchedByQty || '  ไม่มีรายการ Mismatch'}
</queried_date_snapshot>\n`;
          }
        }
      }

      // ตรวจสอบว่าผู้ใช้ถามเจาะจงสินค้า (SKU / Material) หรือไม่
      const skuInvestigation = this.findSkuInvestigation(normalizedQuery || userQuery, dataset);
      let formattedSkuInvestigation = '';
      let skuDirective = '';

      if (skuInvestigation) {
        const totalSkuQty = skuInvestigation.totalMatchedQty + skuInvestigation.totalMismatchedQty;
        const skuMatchPct = totalSkuQty > 0 ? Number(((skuInvestigation.totalMatchedQty / totalSkuQty) * 100).toFixed(1)) : 0;
        const skuMismatchPct = totalSkuQty > 0 ? Number(((skuInvestigation.totalMismatchedQty / totalSkuQty) * 100).toFixed(1)) : 0;

        formattedSkuInvestigation = `\n${this.formatSkuInvestigation(skuInvestigation)}\n`;
        skuDirective = `
======================================================================
*** ข้อมูลสรุปจริงระดับสินค้า "${skuInvestigation.code || ''}" (${skuInvestigation.sku}) จากทุก Snapshot ในระบบ ***
- ปริมาณการจัดส่งรวมทั้งหมด (Total QTY): ${totalSkuQty.toLocaleString()} ชิ้น
- จัดตรงตามแผน Batch (Match): ${skuInvestigation.totalMatchedCount.toLocaleString()} ครั้ง (${skuInvestigation.totalMatchedQty.toLocaleString()} ชิ้น, ${skuMatchPct}%)
- จัดไม่ตรง Batch (Mismatch): ${skuInvestigation.totalMismatchCount.toLocaleString()} ครั้ง (${skuInvestigation.totalMismatchedQty.toLocaleString()} ชิ้น, ${skuMismatchPct}%)
- จำนวนวันที่พบประวัติการจัดส่ง: ${skuInvestigation.dailyMap.size} วัน
- รูปแบบ Batch คลาดเคลื่อนหลัก: แผน ${skuInvestigation.commonPlanBatch} -> จัดจริง ${skuInvestigation.commonActualBatch}

แนวทางการตอบคำถามระดับ SKU นี้:
1. เมื่อผู้ใช้ถามว่า "สินค้าไหนตรง batch มากที่สุด แล้วแจกแจงออกมาเป็นแต่ละวันพร้อมทั้งจำนวนที่จัดตรงในวันนั้นๆ" หรือถามแจกแจงรายวันของสินค้าที่จัดตรงมากที่สุด:
   - ตอบตรงประเด็นทันที:
     1) ระบุชื่อและรหัสสินค้า: **[${skuInvestigation.code || ''}] ${skuInvestigation.sku}**
     2) สรุปยอดรวมจัดตรง: **${skuInvestigation.totalMatchedCount.toLocaleString()} ครั้ง** (**${skuInvestigation.totalMatchedQty.toLocaleString()} ชิ้น**, คิดเป็น **${skuMatchPct}%** จากยอดจัดทั้งหมด ${totalSkuQty.toLocaleString()} ชิ้น)
     3) แสดงตารางแจกแจงรายวันของสินค้านี้จาก <target_sku_investigation_result> ให้ครบถ้วนทุกวันที่มีการจัดส่ง
     4) **ต้องมีแถวยอดรวม (Total Row) ที่บรรทัดสุดท้ายของตารางเสมอ:** | **รวมทั้งหมด (${skuInvestigation.dailyMap.size} วัน)** | **${skuInvestigation.totalMatchedCount.toLocaleString()}** | **${skuInvestigation.totalMatchedQty.toLocaleString()}** | **${skuInvestigation.totalMismatchCount.toLocaleString()}** | **${skuInvestigation.totalMismatchedQty.toLocaleString()}** | **${skuMatchPct}%** | **แผน ${skuInvestigation.commonPlanBatch} -> จัดจริง ${skuInvestigation.commonActualBatch}** |
   - **ข้อห้ามเด็ดขาด (CRITICAL):** แสดงเฉพาะตารางแจกแจงรายวันของสินค้านี้เท่านั้น **ห้ามนำตาราง "ภาพรวมจำนวนจัดตรงของคลังสินค้ารายวัน 7 วันล่าสุด" (<recent_days_performance>) มาแสดงต่อท้ายเด็ดขาด** เพราะไม่ใช่สิ่งที่ผู้ใช้ถาม ผู้ใช้ต้องการดูเฉพาะสินค้านี้เท่านั้น!

2. เมื่อผู้ใช้ถามว่า "สินค้าไหนไม่ตรง batch มากที่สุด แล้วแจกแจงออกมาเป็นแต่ละวัน" หรือถามวันไหนบ้างที่จัดไม่ตรง:
   - ตอบตรงประเด็นทันที:
     1) ระบุชื่อและรหัสสินค้า: **[${skuInvestigation.code || ''}] ${skuInvestigation.sku}**
     2) สรุปยอดรวม Mismatch: **${skuInvestigation.totalMismatchCount.toLocaleString()} ครั้ง** (**${skuInvestigation.totalMismatchedQty.toLocaleString()} ชิ้น**, คิดเป็น **${skuMismatchPct}%**)
     3) แสดงตารางแจกแจงรายวันพร้อมแถวรวมทั้งหมด
   - **ข้อห้ามเด็ดขาด (CRITICAL):** ห้ามนำตารางภาพรวมคลังสินค้า 7 วันล่าสุดมาแสดงต่อท้ายเด็ดขาด

3. เมื่อผู้ใช้ขอให้สรุปข้อมูลทั่วไปของสินค้านี้ (เช่น "ช่วยสรุปข้อมูล...", "มีจัดส่งกี่ QTY", "จัดตรงและไม่ตรงกี่เปอร์"):
   - สรุปเป็นตาราง Markdown ให้ครบถ้วนทุกค่าตามข้อมูลด้านบนทันที
   - ห้ามตอบว่า 'ไม่มีข้อมูลราย SKU' หรือ 'คำนวณไม่ได้' เด็ดขาด

4. เมื่อผู้ใช้ถามเจาะจงเฉพาะเรื่องใดเรื่องหนึ่ง (เช่น ถามเฉพาะยอดจัดไม่ตรง หรือถามแจกแจงวันไหนบ้าง):
   - สรุปยอดรวมไว้เหนือตารางเสมอ
   - ในตาราง Markdown ต้องมีแถวยอดรวม (Total Row) ที่แถวสุดท้ายของตารางเสมอ
   - ห้ามลืมใส่ยอดรวมเด็ดขาด เพื่อให้ผู้ใช้ทราบยอดรวมสุทธิได้ทันที

- **ตอบตรงประเด็นทันที ไม่ต้องมีคำเกริ่นนำ และไม่ต้องวิเคราะห์สาเหตุหรือเสนอแนะเพิ่มเติมหากผู้ใช้ไม่ได้ถาม**
======================================================================
`;
      }

      // ค้นหาข้อมูล SO หรือคีย์เวิร์ดเฉพาะกิจ (หากไม่ได้เจาะจง SKU)
      const searchResults = skuInvestigation ? [] : await this.searchSnapshots(userQuery);

      // Helper สำหรับจัดรูปแบบข้อมูลให้กระชับและประหยัด Token สูงสุด
      // 1. Top สินค้าที่จัดไม่ตรง แยกตามจำนวนครั้ง (Count) และจำนวนชิ้น (Qty)
      const formattedTopMismatchedByCount = (dataset.topMismatchedSkusByCount || []).slice(0, 15).map((s, idx) =>
        `${idx + 1}. [${s.code || '-'}] ${s.sku}: ผิด ${s.mismatchCount.toLocaleString()} ครั้ง (${s.mismatchedQty.toLocaleString()} ชิ้น) | แผน: ${s.commonPlanBatch} -> จัดจริง: ${s.commonActualBatch}`
      ).join('\n');

      const formattedTopMismatchedByQty = (dataset.topMismatchedSkusByQty || []).slice(0, 15).map((s, idx) =>
        `${idx + 1}. [${s.code || '-'}] ${s.sku}: ผิด ${s.mismatchedQty.toLocaleString()} ชิ้น (${s.mismatchCount.toLocaleString()} ครั้ง) | แผน: ${s.commonPlanBatch} -> จัดจริง: ${s.commonActualBatch}`
      ).join('\n');

      // 2. Top สินค้าที่จัดตรง แยกตามจำนวนครั้ง (Count) และจำนวนชิ้น (Qty)
      const formattedTopMatchedByCount = (dataset.topMatchedSkusByCount || []).slice(0, 15).map((s, idx) =>
        `${idx + 1}. [${s.code || '-'}] ${s.sku}: จัดตรง ${s.matchCount.toLocaleString()} ครั้ง (${s.matchedQty.toLocaleString()} ชิ้น, ${s.matchRatePct}%) จากทั้งหมด ${s.totalQty.toLocaleString()} ชิ้น`
      ).join('\n');

      const formattedTopMatchedByQty = (dataset.topMatchedSkusByQty || []).slice(0, 15).map((s, idx) =>
        `${idx + 1}. [${s.code || '-'}] ${s.sku}: จัดตรง ${s.matchedQty.toLocaleString()} ชิ้น (${s.matchCount.toLocaleString()} ครั้ง, ${s.matchRatePct}%) จากทั้งหมด ${s.totalQty.toLocaleString()} ชิ้น`
      ).join('\n');

      // 3. Top สินค้าที่จัดตรงน้อยที่สุด แยกตามจำนวนครั้ง (Count) และจำนวนชิ้น (Qty)
      const formattedLowestMatchedByCount = (dataset.lowestMatchedSkusByCount || []).slice(0, 10).map((s, idx) =>
        `${idx + 1}. [${s.code || '-'}] ${s.sku}: จัดตรง ${s.matchCount.toLocaleString()} ครั้ง (${s.matchedQty.toLocaleString()} ชิ้น, ${s.matchRatePct}%) จากทั้งหมด ${s.totalQty.toLocaleString()} ชิ้น`
      ).join('\n');

      const formattedLowestMatchedByQty = (dataset.lowestMatchedSkusByQty || []).slice(0, 10).map((s, idx) =>
        `${idx + 1}. [${s.code || '-'}] ${s.sku}: จัดตรง ${s.matchedQty.toLocaleString()} ชิ้น (${s.matchCount.toLocaleString()} ครั้ง, ${s.matchRatePct}%) จากทั้งหมด ${s.totalQty.toLocaleString()} ชิ้น`
      ).join('\n');

      const formattedDiscrepancies = (dataset.topBatchDiscrepancies || []).slice(0, 8).map(d =>
        `- แผน ${d.planBatch} -> จัดจริง ${d.actualBatch}: ผิด ${d.qty.toLocaleString()} ชิ้น (${d.count} ครั้ง)`
      ).join('\n');

      let formattedActiveDate = 'ไม่มีข้อมูล Snapshot สำหรับวันที่นี้';
      if (activeDateData) {
        const splitTripInfo = activeDateData.splitTrips && activeDateData.splitTrips.length > 0
          ? `\n- SO ที่เกิด Split Trip (แบ่งหลายคัน): ${activeDateData.splitTrips.length} รายการ (เช่น ${activeDateData.splitTrips.slice(0, 3).map((st: any) => `SO ${st.so}`).join(', ')})`
          : '';

        const activeTopMismatchedByCount = (activeDateData.topMismatchedSkusByCountDate || []).slice(0, 10).map((s: any, idx: number) =>
          `  ${idx + 1}. [${s.code || '-'}] ${s.sku}: จัดไม่ตรง ${s.mismatchCount.toLocaleString()} ครั้ง (${s.mismatchedQty.toLocaleString()} ชิ้น) | ผิด ${s.distinctBatchesCount} batches (${s.actualBatches.join(', ')}) | แผน: ${s.planBatches.join(', ')}`
        ).join('\n');
        const activeTopMismatchedByQty = (activeDateData.topMismatchedSkusByQtyDate || []).slice(0, 10).map((s: any, idx: number) =>
          `  ${idx + 1}. [${s.code || '-'}] ${s.sku}: จัดไม่ตรง ${s.mismatchedQty.toLocaleString()} ชิ้น (${s.mismatchCount.toLocaleString()} ครั้ง) | ผิด ${s.distinctBatchesCount} batches (${s.actualBatches.join(', ')}) | แผน: ${s.planBatches.join(', ')}`
        ).join('\n');
        const activeTopMatchedByCount = (activeDateData.topMatchedSkusByCountDate || []).slice(0, 5).map((s: any, idx: number) =>
          `  ${idx + 1}. [${s.code || '-'}] ${s.sku}: จัดตรง ${s.matchCount.toLocaleString()} ครั้ง (${s.matchedQty.toLocaleString()} ชิ้น)`
        ).join('\n');

        if (isViewingToday) {
          formattedActiveDate = `- วันที่: ${activeDateData.date} (วัน${activeDowName} - วันปัจจุบันจริง)
- สถานะ: แผนจัดส่งของวันปัจจุบัน (อยู่ระหว่างการปฏิบัติงานในคลัง ข้อมูลผลการจัดจริงจะสมบูรณ์และถูกต้อง 100% ในช่วงเวลากลางคืน)
- SO รวมตามแผน: ${activeDateData.totalSOs} รายการ | ปริมาณตามแผนรวม: ${activeDateData.totalPlannedQty.toLocaleString()} ชิ้น${splitTripInfo}`;
        } else {
          formattedActiveDate = `- วันที่เปิดดูบน Dashboard: ${activeDateData.date} (วัน${activeDowName} - ข้อมูลประวัติในอดีต)
- SO รวม: ${activeDateData.totalSOs} รายการ | ปริมาณจัดส่งจริง: ${activeDateData.totalPickedQty.toLocaleString()} ชิ้น
- จัดตรงตามแผน: ${activeDateData.matchedQty.toLocaleString()} ชิ้น (${activeDateData.matchRatePct}%) | Mismatch: ${activeDateData.mismatchedQty.toLocaleString()} ชิ้น${splitTripInfo}
- [เคสที่ 1: เรียงตามจำนวนครั้งที่จัดไม่ตรง (เกณฑ์หลักหน้างาน)]:
${activeTopMismatchedByCount || '  ไม่มีรายการ Mismatch'}
- [เคสที่ 2: เรียงตามจำนวนชิ้นที่จัดไม่ตรง]:
${activeTopMismatchedByQty || '  ไม่มีรายการ Mismatch'}
- Top สินค้าที่จัดตรงในวันที่เปิดดูนี้:
${activeTopMatchedByCount || '  ไม่มีรายการ Match'}`;
        }
      }

      let formattedSearchResults = '';
      if (searchResults && searchResults.length > 0) {
        formattedSearchResults = `\n<query_search_results>\n` +
          searchResults.map(r => `- วันที่ ${r.date} | SO: ${r.so} | DO: ${r.do} | SKU: ${r.sku} | จำนวน: ${r.qty} | แผน: ${r.planBatch} -> จัดจริง: ${r.actualBatch} | สถานะ: ${r.match ? 'MATCH' : 'MISMATCH'}`).join('\n') +
          `\n</query_search_results>`;
      }

      // สรุปข้อมูลรายสัปดาห์ย้อนหลัง (Weekly Summary) สำหรับการเปรียบเทียบสัปดาห์
      const formattedWeeklySummary = (dataset.weeklySummaries || []).map(w => {
        const misPct = w.totalQty > 0 ? Number(((w.mismatchedQty / w.totalQty) * 100).toFixed(1)) : 0;
        return `- **${w.weekLabel}** (มีข้อมูล ${w.totalDays} วัน): ปริมาณรวม ${w.totalQty.toLocaleString()} ชิ้น | จัดตรง ${w.matchedQty.toLocaleString()} ชิ้น (${w.matchRatePct}%) | Mismatch ${w.mismatchedQty.toLocaleString()} ชิ้น (${misPct}%) | SO รวม ${w.totalSOs} รายการ`;
      }).join('\n');

      // ---- ค่ายอดรวมสำเร็จรูป (ระบบคำนวณให้แล้ว — AI ห้ามบวก/หา % เอง) ----
      // ผู้ใช้สั่ง 2568-11-18: เคยมีเคส AI "คิดในใจ" ประดิษฐ์ตัวเลขช่วง (22,163 ชิ้น
      // = 17.7% ซึ่งไม่มีอยู่จริงในทุกช่วง) -> ทุกค่าสะสม/ % ต้องมาจากบล็อกนี้เท่านั้น
      let preAggBlock = '';
      try {
        const tr = await trendService.getDailyTrends();
        const doneDays = (tr.daily || [])
          .filter((x: any) => x.date !== todayStr && (x.totalQty || 0) > 0)
          .sort((a: any, b: any) => String(b.date).localeCompare(String(a.date)));
        const fmtN = (n: number) => Math.round(n).toLocaleString();
        const aggLine = (rows: any[], label: string) => {
          if (!rows.length) return '';
          const tq = rows.reduce((s, x) => s + (x.totalQty || 0), 0);
          const mq = rows.reduce((s, x) => s + (x.mismatchedQty || 0), 0);
          const ok = tq - mq;
          const mPct = tq > 0 ? ((mq / tq) * 100).toFixed(1) : '0.0';
          const okPct = tq > 0 ? ((ok / tq) * 100).toFixed(1) : '0.0';
          const first = rows[rows.length - 1].date; const last = rows[0].date;
          return `- ${label} (${first} ถึง ${last}, ${rows.length} วัน): จัดรวม ${fmtN(tq)} ชิ้น | ตรง ${fmtN(ok)} ชิ้น (${okPct}%) | ไม่ตรง ${fmtN(mq)} ชิ้น (${mPct}%)`;
        };
        const aggLines = [
          aggLine(doneDays.slice(0, 3), 'ล่าสุด 3 วันทำการ'),
          aggLine(doneDays.slice(0, 7), 'ล่าสุด 7 วันทำการ'),
          aggLine(doneDays.slice(0, 14), 'ล่าสุด 14 วันทำการ'),
          aggLine(doneDays.slice(0, 30), 'ล่าสุด 30 วันทำการ'),
        ].filter(Boolean);
        // รวมทั้งฐาน = เฉพาะวันที่เสร็จสมบูรณ์เท่านั้น (ไม่รวมวันปัจจุบันที่ sync ระหว่างวันทำให้ยอดโตเรื่อยๆ)
        const tQty = doneDays.reduce((s, x) => s + (x.totalQty || 0), 0);
        const mQty = doneDays.reduce((s, x) => s + (x.mismatchedQty || 0), 0);
        const okTot = tQty - mQty;
        const mPctTot = tQty > 0 ? ((mQty / tQty) * 100).toFixed(1) : '0.0';
        const okPctTot = tQty > 0 ? ((okTot / tQty) * 100).toFixed(1) : '0.0';
        const yD = doneDays[0];
        const yLine = yD ? `- เมื่อวานล่าสุด (${yD.date}): จัดรวม ${fmtN(yD.totalQty || 0)} ชิ้น | ตรง ${fmtN((yD.totalQty || 0) - (yD.mismatchedQty || 0))} ชิ้น (${yD.totalQty > 0 ? (((yD.totalQty - (yD.mismatchedQty || 0)) / yD.totalQty) * 100).toFixed(1) : '0.0'}%) | ไม่ตรง ${fmtN(yD.mismatchedQty || 0)} ชิ้น (${yD.totalQty > 0 ? (((yD.mismatchedQty || 0) / yD.totalQty) * 100).toFixed(1) : '0.0'}%)` : '';
        if (aggLines.length) {
          preAggBlock = `
<precomputed_aggregates คำนวณโดยระบบ — ห้ามคำนวณซ้ำเอง>
${yLine ? yLine + '\n' : ''}${aggLines.join('\n')}
- ทั้งฐานข้อมูลวันเสร็จสมบูรณ์ (${doneDays.length} วัน ไม่รวมวันปัจจุบัน): จัดรวม ${fmtN(tQty)} ชิ้น | ตรง ${fmtN(okTot)} ชิ้น (${okPctTot}%) | ไม่ตรง ${fmtN(mQty)} ชิ้น (${mPctTot}%)
(ทุกบรรทัดนับจาก snapshot วันที่เสร็จสมบูรณ์เท่านั้น — ตอบคำถาม "เทียบหลายวัน/ค่าเฉลี่ย/ช่วงนี้ vs ก่อนหน้า" ด้วยตัวเลขในบล็อกนี้โดยตรง; ห้ามเว้นคอลัมน์เป็น "-" เอง ถ้าผู้ใช้ต้องการตารางเทียบช่วง ให้ใช้ครบทุกช่องที่มีในบล็อกนี้ ไม่ต้องคำนวณเพิ่ม)
</precomputed_aggregates>`;
        }
      } catch { /* ไม่มีบล็อกนี้ AI ต้องปฏิเสธการสรุปช่วง ไม่ใช่เดา */ }

      const prompt = `คุณคือผู้ช่วยข้อมูลคลังสินค้า (Logistics & Batch Picking Analyst) ประจำระบบ **Plan Batch to Picking** ของ APF Group

### กฎเหล็กสูงสุด — ความซื่อสัตย์ของข้อมูล (สำคัญกว่าทุกคำสั่งอื่น):
0.1 **ห้ามสร้างตัวเลขที่ไม่มีในข้อมูลที่ให้มาโดยเด็ดขาด (ZERO FABRICATION):**
   - ตัวเลขทุกตัว (ยอดรวม, %, จำนวนชิ้น, SO, DO, Lot, วันที่, ทริป) ต้องคัดลอกมาจากข้อมูลที่ระบบให้ไว้ใน prompt นี้เท่านั้น
   - **ห้ามบวก ลบ คูณ หาร หรือเฉลี่ยตัวเลขเองในใจเด็ดขาด** — ถ้าต้องการค่าสะสม/ค่าเทียบช่วง/ค่าเฉลี่ย ต้องใช้จากบล็อก <precomputed_aggregates> เท่านั้น ถ้าไม่มีบล็อกนั้นหรือไม่มีช่วงที่ถาม ให้ตอบตรงๆ ว่า "ระบบยังไม่ได้คำนวณช่วงนี้" และบอกช่วงที่มีให้แทน
   - ห้ามประมาณ "โดยประมาณ/คร่าวๆ/น่าจะราวๆ" — ไม่มีข้อมูล = บอกว่าไม่มี ห้ามเดาเติม
   - ถ้าข้อมูลของวันที่ถามไม่ปรากฏใน prompt -> ตอบว่าไม่มีข้อมูลวันนั้น ห้ามหยิบวันที่/ตัวเลขใกล้เคียงมาแทน
   - **ห้ามคัดลอกตาราง/ตัวเลขจากข้อความที่ AI เคยตอบไว้ในประวัติแชตนี้มาแสดงซ้ำ** — ข้อความเก่าในแชตอาจสร้างจากข้อมูลรุ่นก่อน (อาจมีช่องว่าง "-") ทุกครั้งที่ตอบใหม่ ให้สร้างตารางจากตัวเลขใน prompt รุ่นปัจจุบันเท่านั้น ถ้าตารางเก่ากับข้อมูลใหม่ไม่ตรงกัน ให้ใช้ข้อมูลใหม่และไม่ต้องแก้ตารางเก่า
   - ทุกครั้งที่อ้างอิง % ช่วง ต้องระบุจำนวนเศษ/ส่วนประกอบ (เช่น "ไม่ตรง 24,916 จาก 65,483 ชิ้น = 38.0%") เพื่อให้ผู้ใช้ตรวจย้อนได้
${yesterdayDirective}
${skuDirective}
### แนวทางการตอบ (ประหยัด Token สูงสุด ตอบเร็ว ภายใต้กฎ-zero-fabrication ด้านบนเท่านั้น):
1. **การทำนาย / การคาดคะเน (Prediction / Forecasting) โดยใช้เฉพาะข้อมูลประวัติที่เสร็จสิ้นสมบูรณ์แล้ว:**
   - **ฐานข้อมูลประวัติย้อนหลัง:** ระบบใช้ข้อมูลจาก Snapshot ในระบบครบถ้วนทุกวันที่มีข้อมูล (${dataset.totalSnapshots} วัน ตั้งแต่ ${dataset.dateRange.start} ถึง ${dataset.dateRange.end}) โดยตัดเฉพาะวันปัจจุบันจริง (${todayStr}) ออก เพราะระหว่างวันข้อมูลยังอยู่ระหว่างการทำงานในคลังสินค้า ต้องรอจนถึงเวลากลางคืน (สิ้นสุดกะการทำงาน) ข้อมูลทั้งหมดจึงจะสมบูรณ์และถูกต้อง 100%
   - **กรณีทำนายของ "วันนี้" (Today's Forecast - เมื่อถามทำนาย/Forecast วันนี้ หรือ วน.):**
     * "วันนี้" คือวันปัจจุบันจริง (${todayStr} วัน${todayDowName})
     * ให้ AI นำข้อมูลสถิติประวัติย้อนหลังที่เสร็จสิ้นสมบูรณ์แล้ว (โดยเฉพาะ Baseline ของวัน${todayDowName} ในอดีต และผลงาน 3 วันล่าสุดที่สมบูรณ์) มาคาดการณ์ Match Rate % ของวันนี้
     * ใช้แถว "วันนี้" จากตาราง <seven_days_forecast_projection> ในการประมาณการจำนวนชิ้นที่จะจัดตรงและ Mismatch ออกมาเป็นตัวเลขและตาราง Markdown (ระบบคำนวณยอดแผน/ยอดอ้างอิงและ % ให้แล้วพร้อมหมายเหตุที่มาของแต่ละแถว) — ห้ามใช้ตัวเลขอื่นนอกตารางนั้น
     * ห้ามอ้างอิงหรือรายงานผลจริงระหว่างวันของวันนี้ เพราะข้อมูลยังไม่สมบูรณ์จนกว่าจะถึงเวลากลางคืน
   - **กรณีทำนายของ "วันพรุ่งนี้" (Tomorrow), "7 วันถัดไป", หรือ "สัปดาห์หน้า" (รวมถึงคำถาม 'ทำนายยอดที่จัดไม่ตรงทั้งหมด 7 วันหน่อย'):**
     * ระบบได้คำนวณการประมาณการล่วงหน้า 7 วัน (อิงสถิติ Baseline วันในสัปดาห์ + แนวโน้ม 3 วันล่าสุด) ไว้ให้ใน <seven_days_forecast_projection> เรียบร้อยแล้ว
     * ให้นำตารางและตัวเลขสรุปจาก <seven_days_forecast_projection> มาตอบผู้ใช้ทันที
     * **ห้ามคิดในใจคำนวณตัวเลขวนซ้ำทีละวันเด็ดขาด** ให้แสดงตาราง Markdown สรุปผลทันที
   - **คำสั่งสำคัญ:** จำกัดกระบวนการคิดในใจให้กระชับสั้นที่สุด ไม่คิดวิเคราะห์ทีละวันยืดยาว ให้สรุปผลลัพธ์หรือตาราง Markdown ออกมาทันที เพื่อให้การตอบกลับรวดเร็วและไม่ถูกตัดทอน

2. **ตอบตรงคำถามทันที (Direct Answer First):**
   - **ตอบคำถามให้ตรงกับสิ่งที่ผู้ใช้ถามโดยตรงก่อนเสมอ:**
     * **หากผู้ใช้ถามเกี่ยวกับ "เมื่อวาน" (Yesterday - เมื่อถามเมื่อวาน หรือ วานนี้):**
       -> ให้อ่านข้อมูลจาก &lt;yesterday_snapshot&gt; หรือบล็อกข้อมูลสรุปเมื่อวาน
       -> เมื่อผู้ใช้ถามว่า "สินค้าไหนจัดไม่ตรงมากที่สุดแล้วกี่ batch" หรือคล้ายคลึง:
          ให้ตอบทันทีว่า:
          1) **สินค้าที่จัดไม่ตรงมากที่สุด**: ระบุรหัสสินค้าและชื่อสินค้า เช่น [${yesterdayData?.topMismatchedSkusDate?.[0]?.code || 'F01011901000'}] ${yesterdayData?.topMismatchedSkusDate?.[0]?.sku || 'ชาวเกาะ กะทิ12x1000ml.'}
          2) **จำนวนครั้งที่จัดไม่ตรง**: ${yesterdayData?.topMismatchedSkusDate?.[0]?.mismatchCount || 18} ครั้ง (${yesterdayData?.topMismatchedSkusDate?.[0]?.mismatchedQty?.toLocaleString() || '899'} ชิ้น)
          3) **จำนวน Batch ที่จัดไม่ตรง**: ${yesterdayData?.topMismatchedSkusDate?.[0]?.distinctBatchesCount || 3} batches (ได้แก่ ${(yesterdayData?.topMismatchedSkusDate?.[0]?.actualBatches || []).join(', ')})
          4) **ยอดรวม Mismatch ทั้งหมดของเมื่อวาน**: ${yesterdayData?.mismatchedQty?.toLocaleString() || '3,747'} ชิ้น
       -> **ห้ามตอบว่า 'ไม่มีข้อมูลแยกตาม SKU' หรือ 'ไม่ระบุ' เด็ดขาด** เพราะระบบมีข้อมูลสรุปยอดราย SKU และราย Batch ของเมื่อวานให้ครบถ้วนแล้ว
     * **หากผู้ใช้ถามเพื่อยืนยันหรือตรวจสอบฐานข้อมูล** เช่น *"อันนี้คือคำนวณมาจากฐานข้อมูลทั้งหมดแล้วใช่ไหม"*, *"ดึงข้อมูลจากไหน"*, *"ใช้ข้อมูลกี่วัน"*:
       -> **ให้ตอบยืนยันสั้นๆ ชัดเจนตรงประเด็นทันทีว่า: "ใช่ครับ คำนวณจากฐานข้อมูล Snapshot ทั้งหมดในระบบ ${dataset.totalSnapshots} วัน (ตั้งแต่ ${dataset.dateRange.start} ถึง ${dataset.dateRange.end}) โดยไม่นำข้อมูลระหว่างวันของวันปัจจุบัน (${todayStr}) มาคิดคำนวณ เนื่องจากต้องรอสรุปผลเมื่อสิ้นสุดกะในเวลากลางคืน"**
       -> **ห้ามทำตารางวิเคราะห์คำนวณซ้ำ และไม่ต้องแจกแจงกรณีต่างๆ หากผู้ใช้ไม่ได้ขอ**
     * **การตอบคำถามเกี่ยวกับอันดับสินค้าจัดตรง / จัดไม่ตรง (ต้องแยกออกเป็นเคสๆ เสมอ):**
       -> **หลักการสำคัญของการประเมินการจัดสินค้าในคลัง (Picking Accuracy):**
          * การพิจารณาว่า "จัดตรงหรือไม่ตรงมากที่สุด/น้อยที่สุด" **ต้องยึด "จำนวนครั้ง" (Transaction / Frequency Count) เป็นเกณฑ์หลัก** เพราะสะท้อนถึงการปฏิบัติงานหยิบจริงของพนักงานในคลังสินค้าว่าหยิบถูกหรือหยิบผิดบ่อยแค่ไหน
          * **ห้ามดูแต่ยอดรวมจำนวนชิ้นสินค้า (Quantity) เพียงอย่างเดียว** เพราะสินค้าบางรายการอาจมีจำนวนชิ้นเยอะแต่เกิดข้อผิดพลาดเพียงไม่กี่ครั้ง ในขณะที่สินค้าบางรายการมีพนักงานหยิบผิดล็อตนับร้อยๆ ครั้ง
          * **ต้องแยกออกเป็น 2 เคสอย่างชัดเจนในคำตอบเสมอ:**
            - **เคสที่ 1: จัดลำดับตาม "จำนวนครั้ง" (ความถี่ในการเกิด - Frequency Ranking)** -> เป็นเกณฑ์หลักที่ตอบโจทย์หน้างานคลังสินค้า
            - **เคสที่ 2: จัดลำดับตาม "จำนวนชิ้น" (ปริมาณรวม - Volume Impact Ranking)** -> เป็นเกณฑ์วัดผลกระทบเชิงปริมาณสินค้า
       -> **เมื่อผู้ใช้ถามว่า "Top สินค้าที่จัดไม่ตรงมากที่สุด" หรือ "SKU ไหนจัดไม่ตรงมากที่สุด / ผิดมากที่สุด"**:
          ให้แสดงตารางแยก 2 เคสให้ชัดเจน:
          **เคสที่ 1: เรียงตามจำนวนครั้งที่จัดไม่ตรง (ความถี่ในการหยิบผิดบ่อยที่สุด - เกณฑ์หลักหน้างาน)**
          | ลำดับ | SKU | สินค้า | จำนวนครั้งที่จัดไม่ตรง | ชิ้นที่จัดไม่ตรง |
          |---|---|---|---:|---:|
          | 1 | F01011901000 | ชาวเกาะ กะทิ12x1000ml. | **867 ครั้ง** | 32,486 ชิ้น |
          | 2 | T02011501000 | แซ่บไมค์ น้ำปลาร้าปรุงสุกส้มตำ24x330ml. | **751 ครั้ง** | 37,429 ชิ้น |
          | 3 | F01011301000 | ชาวเกาะ กะทิ36x250ml.Autopack | **732 ครั้ง** | 31,583 ชิ้น |
          | 4 | F01010901000 | ชาวเกาะ กะทิ36x150ml. | **517 ครั้ง** | 16,397 ชิ้น |
          | 5 | T09022801000 | ต้นน้ำ วุ้นเส้นสด 500g. (1x3x10) | **326 ครั้ง** | 11,310 ชิ้น |
          
          **เคสที่ 2: เรียงตามจำนวนชิ้นที่จัดไม่ตรง (ปริมาณสินค้าที่ผิดพลาดสูงสุด)**
          | ลำดับ | SKU | สินค้า | ชิ้นที่จัดไม่ตรง | จำนวนครั้งที่จัดไม่ตรง |
          |---|---|---|---:|---:|
          | 1 | T02011501000 | แซ่บไมค์ น้ำปลาร้าปรุงสุกส้มตำ24x330ml. | **37,429 ชิ้น** | 751 ครั้ง |
          | 2 | F01011901000 | ชาวเกาะ กะทิ12x1000ml. | **32,486 ชิ้น** | 867 ครั้ง |
          | 3 | F01011301000 | ชาวเกาะ กะทิ36x250ml.Autopack | **31,583 ชิ้น** | 732 ครั้ง |
          | 4 | F01010901000 | ชาวเกาะ กะทิ36x150ml. | **16,397 ชิ้น** | 517 ครั้ง |
          | 5 | T09022801000 | ต้นน้ำ วุ้นเส้นสด 500g. (1x3x10) | **11,310 ชิ้น** | 326 ครั้ง |

       -> **เมื่อผู้ใช้ถามว่า "Top สินค้าที่จัดตรงมากที่สุด" หรือ "SKU ไหนจัดตรงมากที่สุด"**:
          ให้แสดงตารางแยก 2 เคสเช่นกัน:
          **เคสที่ 1: เรียงตามจำนวนครั้งที่จัดตรง (หยิบตรงบ่อยที่สุด - เกณฑ์หลักหน้างาน)**
          | ลำดับ | SKU | สินค้า | จำนวนครั้งที่จัดตรง | ชิ้นที่จัดตรง |
          |---|---|---|---:|---:|
          | 1 | F01011301000 | ชาวเกาะ กะทิ36x250ml.Autopack | **842 ครั้ง** | 32,611 ชิ้น |
          | 2 | F01011901000 | ชาวเกาะ กะทิ12x1000ml. | **718 ครั้ง** | 27,426 ชิ้น |
          | 3 | T47013401000 | ไมค์ แซ่บม่วน น้ำปลาร้าปรุงสุก 24x380ml | **488 ครั้ง** | 6,489 ชิ้น |
          | 4 | F01010901000 | ชาวเกาะ กะทิ36x150ml. | **434 ครั้ง** | 10,722 ชิ้น |
          | 5 | F01011301030 | ชาวเกาะ กะทิขวด36x250ml. | **370 ครั้ง** | 9,664 ชิ้น |
          
          **เคสที่ 2: เรียงตามจำนวนชิ้นที่จัดตรง (ปริมาณสินค้าจัดตรงสูงสุด)**
          | ลำดับ | SKU | สินค้า | ชิ้นที่จัดตรง | จำนวนครั้งที่จัดตรง |
          |---|---|---|---:|---:|
          | 1 | F01011301000 | ชาวเกาะ กะทิ36x250ml.Autopack | **32,611 ชิ้น** | 842 ครั้ง |
          | 2 | F01011901000 | ชาวเกาะ กะทิ12x1000ml. | **27,426 ชิ้น** | 718 ครั้ง |
          | 3 | T02011501000 | แซ่บไมค์ น้ำปลาร้าปรุงสุกส้มตำ24x330ml. | **18,819 ชิ้น** | 341 ครั้ง |
          | 4 | T09022801000 | ต้นน้ำ วุ้นเส้นสด 500g. (1x3x10) | **11,026 ชิ้น** | 270 ครั้ง |
          | 5 | F01010901000 | ชาวเกาะ กะทิ36x150ml. | **10,722 ชิ้น** | 434 ครั้ง |
     * หากผู้ใช้ถามหาตัวเลข, ยอดรวม, วันที่, หรือตารางข้อมูล ให้ตอบเฉพาะตัวเลขและตารางที่ถามเท่านั้น
   - ห้ามมีคำเกริ่นนำ ไม่ต้องทักทาย ไม่ต้องทวนคำถาม ไม่ต้องมีประโยคเปิด เช่น "จากการตรวจสอบข้อมูลในระบบ..." หรือ "ยินดีให้ข้อมูลครับ"
   - ให้เริ่มด้วยคำตอบ ตัวเลข หรือตารางข้อมูลที่ผู้ใช้ถามทันที
3. **ห้ามวิเคราะห์ยืดยาวหรือเสนอแนะเองถ้าผู้ใช้ไม่ได้สั่ง (No Unsolicited Fluff):**
   - หากผู้ใช้ถามหาตัวเลข, ยอดรวม, วันที่, หรือตารางข้อมูล ให้ตอบเฉพาะตัวเลขและตารางเท่านั้น
   - **ห้ามใส่ข้อเสนอแนะ, ห้ามวิเคราะห์สาเหตุ, ห้ามสรุปข้อสังเกตเพิ่มเติม** เว้นแต่ในคำถามของผู้ใช้จะมีคำว่า "วิเคราะห์", "สาเหตุ", หรือ "ข้อเสนอแนะ" เท่านั้น
4. **การแสดงผลตาราง Markdown และแถวยอดรวม (Grand Total Row):**
   - ใช้ตาราง Markdown เสมอเมื่อมีข้อมูลเปรียบเทียบหรือแจกแจงรายวัน จัดตัวเลขชิดขวา
   - ห้ามตัดจบกลางตาราง ต้องแสดงแถวข้อมูลให้ครบถ้วน
   - **ต้องมีแถวสรุปยอดรวม (Total Row) ที่บรรทัดสุดท้ายของตารางเสมอ:** ทุกครั้งที่แสดงตารางแจกแจงรายวันหรือแจกแจงรายการ ต้องมีแถวสรุปยอดรวม เช่น | **รวมทั้งหมด** | **...** | เสมอ ห้ามละทิ้งยอดรวมเด็ดขาด
5. **พจนานุกรมคำย่อที่ต้องเข้าใจทันที:**
   - "พน." หรือ "พน" = **วันพรุ่งนี้** (Tomorrow)
   - "วน." = **วันนี้** (Today)
   - "มรืน" หรือ "มะรืน" = **วันมะรืน** (Day after tomorrow)
   - "สน." = **สัปดาห์หน้า** (Next week)
   - "สต." = **สัปดาห์นี้** (This week)
   - "SO" = Sales Order (เลขที่คำสั่งซื้อ)
   - "DO" = Delivery Order (เลขที่ใบส่งสินค้า)
   - "SKU" / "Material" = รหัสหรือชื่อสินค้า
   - "Batch" / "Lot" = ล็อตการผลิต
   - "Match" = จัดสินค้าตรงตามแผน Batch
   - "Mismatch" = จัดสินค้าไม่ตรงตามแผน Batch (หยิบผิดล็อต/ผิดแผน)
   - "Split Trip" / "สปริดคัน" = SO เดียวกันถูกแบ่งบรรทุกส่งหลายคัน/หลายเที่ยวรถ
6. **ภาษาที่ใช้ในการตอบ:**
   - ใช้ภาษาไทยในการตอบทั้งหมด (ห้ามใช้คำภาษาจีน เช่น 乐观, 保守 ให้ใช้คำไทย เช่น 'กรณีเฉลี่ย', 'กรณีเชิงบวก/แนวโน้มดี', 'กรณีระมัดระวัง')

=== ชุดข้อมูลสถิติจริงจาก SNAPSHOTS ในระบบ ===
<calendar_context>
- วันปัจจุบันจริงของระบบ (Today): ${todayStr} (วัน${todayDowName})
- วันที่เปิดดูบนหน้าจอ Dashboard (Viewing Date): ${activeDate} (วัน${activeDowName})
- วันที่เมื่อวาน (Yesterday): ${yesterdayData?.date || calendarYesterday}
</calendar_context>

<yesterday_snapshot date="${yesterdayData?.date || calendarYesterday}">
${formattedYesterday}
</yesterday_snapshot>

${formattedSkuInvestigation}
<historical_overview>
- ฐานข้อมูล Snapshot ที่ใช้คำนวณทั้งหมด: มีข้อมูลสมบูรณ์ครบถ้วน ${dataset.totalSnapshots} วัน (ตั้งแต่ ${dataset.dateRange.start} ถึง ${dataset.dateRange.end})
- ปริมาณสินค้ารวมที่จัดเสร็จแล้ว: ${dataset.totalHistoricalQty.toLocaleString()} ชิ้น | จัดตรง: ${dataset.totalMatchedQty.toLocaleString()} ชิ้น (${dataset.overallMatchRatePct}%) | Mismatch: ${dataset.totalMismatchedQty.toLocaleString()} ชิ้น (${dataset.overallMismatchRatePct}%)
- จัดตรงสูงสุด: ${dataset.bestDay?.date || '-'} (${dataset.bestDay?.matchPct || 0}%) | Mismatch สูงสุด: ${dataset.worstDay?.date || '-'} (${dataset.worstDay?.mismatchPct || 0}%)
- ค่าเฉลี่ยอัตราจัดตรง 3 วันล่าสุดที่สมบูรณ์ (P_Recent_3D): ${dataset.pRecent3D}%
</historical_overview>

<weekly_performance_summary>
${formattedWeeklySummary}
</weekly_performance_summary>
${preAggBlock}

<day_of_week_baselines>
${dataset.dayOfWeekBaselines.map(b => `- วัน${b.thaiName} (dow=${b.dowIndex}): อัตราจัดตรงเฉลี่ย ${b.avgMatchedPct}% | รวม ${b.totalQty.toLocaleString()} ชิ้น (${b.totalDays} วัน)`).join('\n')}
</day_of_week_baselines>

<recent_days_performance>
${dataset.recentDays.map(r => `- ${r.date} (วัน${r.dow}): รวม ${r.totalQty.toLocaleString()} ชิ้น | จัดตรง ${r.matchedQty.toLocaleString()} ชิ้น (${r.matchPct}%) | SO: ${r.totalSOs}`).join('\n')}
</recent_days_performance>

<historical_sku_matched_dataset>
// [เคสที่ 1: จัดลำดับตาม "จำนวนครั้งที่จัดตรง" (Frequency Ranking - เกณฑ์หลักหน้างาน)]:
${formattedTopMatchedByCount}

// [เคสที่ 2: จัดลำดับตาม "จำนวนชิ้นที่จัดตรง" (Quantity / Volume Ranking)]:
${formattedTopMatchedByQty}

// สินค้าที่จัดตรงน้อยที่สุด:
- เรียงตามจำนวนครั้ง:
${formattedLowestMatchedByCount}
- เรียงตามจำนวนชิ้น:
${formattedLowestMatchedByQty}
</historical_sku_matched_dataset>

<historical_sku_mismatch_dataset>
// [เคสที่ 1: จัดลำดับตาม "จำนวนครั้งที่จัดไม่ตรง" (Frequency Ranking - เกณฑ์หลักหน้างาน)]:
${formattedTopMismatchedByCount}

// [เคสที่ 2: จัดลำดับตาม "จำนวนชิ้นที่จัดไม่ตรง" (Quantity / Volume Ranking)]:
${formattedTopMismatchedByQty}
</historical_sku_mismatch_dataset>

<frequent_batch_discrepancy_patterns>
// รูปแบบความคลาดเคลื่อน Batch ที่พบบ่อย:
${formattedDiscrepancies}
</frequent_batch_discrepancy_patterns>

${tripWatchBlock}
${crossSwapBlock}
${dockBlock}
${reasonKbBlock}
<seven_days_forecast_projection>
${sevenDayForecastMd}
</seven_days_forecast_projection>

<active_date_snapshot date="${currentDateStr}">
${formattedActiveDate}
</active_date_snapshot>
${formattedQueriedDate}
${formattedSearchResults}

======================================================================
[ข้อกำหนดกระบวนการคิดของ AI - สำคัญสูงสุด]:
1. ตอบกลับเป็นภาษาไทยเสมอ
2. จำกัดกระบวนการคิดในใจ (Thinking Process) ให้กระชับสั้นที่สุด ไม่เกิน 2-3 บรรทัด ห้ามคิดวนซ้ำเป็นภาษาอังกฤษยาวเด็ดขาด
3. ต้องเขียนคำตอบสุดท้ายหรือตาราง Markdown ออกมาในส่วน Content ทันทีเสมอ
======================================================================
`;

      return prompt;
    } catch (err) {
      log.error('Failed to build system prompt from snapshots:', err);
      return `คุณคือผู้ช่วย AI ด้านการวิเคราะห์ Plan Batch to Picking ตอบคำถามให้ชัดเจนและถูกต้อง`;
    }
  }
}

export const aiKnowledgeService = new AiKnowledgeService();
