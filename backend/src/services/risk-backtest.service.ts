/**
 * =============================================================================
 * Morning Risk Brief — Backtest (walk-forward)
 * =============================================================================
 * ถามคำถามเดียว: "ถ้าโมเดล risk บอกว่า trip/บรรทัดนี้เสี่ยง เมื่อถึงเวลาจริง
 * มันพลาด (MISMATCH) จริงกี่ %"
 *
 * วิธี: เลื่อน "วันทำนาย" ทีละวันตลอดช่วงข้อมูล —
 *   1. ใช้ snapshot แค่ "ก่อนหน้า" วันนั้น (<= 28 วัน) สร้างสถิติ
 *   2. ให้คะแนนบรรทัดของวันนั้น (ตามสูตรเดียวกับ risk-brief.service)
 *   3. เทียบคะแนนกับ batchStatus จริงของบรรทัดเดียวกัน
 * วัด: AUC-style lift (命中率ของ top-risk เทียบ baseline), precision@top25%
 * =============================================================================
 */
import fsp from 'fs/promises';
import path from 'path';
import { config } from '../config/config.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('risk-backtest');
const DATE_FILE_RE = /^\d{4}-\d{2}-\d{2}\.json$/;
// FULL-HISTORY MODE: history = ทุกวันก่อนหน้า (ตรงกับ risk-brief.service ที่ผู้ใช้สั่ง)
const LOOKBACK_DAYS = Infinity;
const RECENCY_DAYS = 5;
const PRIOR_N = 20;

interface DayData {
  date: string;
  /** key = sku|province */
  lines: Array<{ key: string; sku: string; province: string; qty: number; outcome: 0 | 1 | null }>;
}

async function loadAllDays(): Promise<DayData[]> {
  const dir = config.snapshotsDir;
  const files = (await fsp.readdir(dir)).filter((f) => DATE_FILE_RE.test(f));
  const out: DayData[] = [];
  for (const f of files.sort()) {
    const date = f.replace('.json', '');
    try {
      const parsed = JSON.parse(await fsp.readFile(path.join(dir, f), 'utf8'));
      let items: any[] = [];
      if (Array.isArray(parsed)) items = parsed.length > 0 && Array.isArray(parsed[0]) ? parsed[0] : parsed;
      else if (parsed && typeof parsed === 'object') items = parsed.data || parsed.items || [];
      const lines = items
        .filter((i: any) => i.batchStatus === 'MATCH' || i.batchStatus === 'MISMATCH')
        .map((i: any) => {
          const sku = String(i.sku_descriptions || i.Material || '').trim().slice(0, 45);
          const province = String(i.province || '?');
          const qty = (() => { const n = typeof i.qty === 'number' ? i.qty : parseFloat(String(i.qty ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : 0; })();
          return { key: `${sku}\u0000${province}`, sku, province, qty, outcome: i.batchStatus === 'MISMATCH' ? 1 as const : 0 as const };
        });
      if (lines.length > 0) out.push({ date, lines });
    } catch { /* ข้ามวันที่อ่านไม่ได้ */ }
  }
  return out;
}

function smooth(m: number, n: number, prior: number): number {
  return (m + prior * PRIOR_N) / (n + PRIOR_N);
}

export interface BacktestDayResult {
  date: string;
  lines: number;
  actualMismatchPct: number;
  /** เฉพาะบรรทัดที่โมเดลให้คะแนนเสี่ยงสูง (top quartile ของวัน) */
  topQuartileLines: number;
  topQuartileMismatchPct: number;
  /** precision ของการทาย "เสี่ยง" = risk >= 0.5 */
  predictedRiskLines: number;
  predictedRiskActualMismatchPct: number;
}

export interface BacktestResult {
  days: BacktestDayResult[];
  summary: {
    daysTested: number;
    overallBaselinePct: number;
    topQuartilePct: number;      // ความแม่นยำจริงของบรรทัด top-risk
    lift: number;                // topQuartilePct / baseline — โมเดลมีค่าแค่ไหน (>1 = มีสัญญาณจริง)
    predictedRiskPrecisionPct: number;
    randomBaselinePct: number;
  };
}

export async function runBacktest(maxDays: number): Promise<BacktestResult> {
  const all = await loadAllDays();
  if (all.length < 8) throw new Error(`ข้อมูลย้อนหลังไม่พอ backtest (มี ${all.length} วัน ต้องการอย่างน้อย 8)`);

  const dayResults: BacktestDayResult[] = [];

  // วันแรกที่พอมี history: index >= 5 (อย่างน้อย 5 วันย้อนหลัง จึงพอมีความหมาย)
  const startIdx = Math.max(5, all.length - 1 - maxDays);
  for (let idx = startIdx; idx < all.length; idx++) {
    const target = all[idx];
    const history = all.slice(Math.max(0, idx - LOOKBACK_DAYS), idx);
    if (history.length < 3) continue;

    // สถิติจาก history เท่านั้น (walk-forward — ห้ามมองเห็นอนาคต)
    const sku = new Map<string, [number, number]>();   // [mismatch, total]
    const skuDay = new Map<string, Map<string, [number, number]>>();
    const prov = new Map<string, [number, number]>();
    let gM = 0; let gN = 0;
    const recentSet = new Set(history.slice(-RECENCY_DAYS).map((d) => d.date));

    for (const d of history) {
      for (const l of d.lines) {
        gM += l.outcome ?? 0; gN += 1;
        const s = sku.get(l.sku) || [0, 0]; s[0] += l.outcome!; s[1] += 1; sku.set(l.sku, s);
        const p = prov.get(l.province) || [0, 0]; p[0] += l.outcome!; p[1] += 1; prov.set(l.province, p);
        let dd = skuDay.get(l.sku); if (!dd) { dd = new Map(); skuDay.set(l.sku, dd); }
        if (recentSet.has(d.date)) {
          const dn = dd.get(d.date) || [0, 0]; dn[0] += l.outcome!; dn[1] += 1; dd.set(d.date, dn);
        } else {
          const dn = dd.get('ALL') || [0, 0]; dn[0] += l.outcome!; dn[1] += 1; dd.set('ALL', dn);
        }
      }
    }
    const g = gN ? gM / gN : 0.3;

    // ให้คะแนน target
    const scored = target.lines.map((l) => {
      const [sm, sn] = sku.get(l.sku) || [0, 0];
      const [pm, pn] = prov.get(l.province) || [0, 0];
      let recM = 0; let recN = 0;
      const dd = skuDay.get(l.sku);
      if (dd) {
        for (const [dk, [m, n]] of dd) if (dk !== 'ALL') { recM += m; recN += n; }
        if (recN === 0 && dd.has('ALL')) { recM = dd.get('ALL')![0]; recN = Math.min(dd.get('ALL')![1], sn); }
      }
      return { l, risk: 0.5 * smooth(sm, sn, g) + 0.3 * smooth(recM, recN, g) + 0.2 * smooth(pm, pn, g) };
    });

    const sorted = [...scored].sort((a, b) => b.risk - a.risk);
    const q = Math.max(1, Math.floor(sorted.length * 0.25));
    const top = sorted.slice(0, q);
    const predictedRisk = sorted.filter((x) => x.risk >= 0.5);

    const pct = (arr: { l: { outcome: 0 | 1 | null } }[]) =>
      arr.length ? (arr.reduce((s, x) => s + (x.l.outcome ?? 0), 0) / arr.length) * 100 : 0;

    dayResults.push({
      date: target.date,
      lines: target.lines.length,
      actualMismatchPct: Number(pct(target.lines.map((l) => ({ l }))).toFixed(1)),
      topQuartileLines: top.length,
      topQuartileMismatchPct: Number(pct(top).toFixed(1)),
      predictedRiskLines: predictedRisk.length,
      predictedRiskActualMismatchPct: Number(pct(predictedRisk).toFixed(1)),
    });
  }

  if (dayResults.length === 0) throw new Error('backtest ไม่ได้ผล — ข้อมูลไม่พอ');

  const totalLines = dayResults.reduce((s, d) => s + d.lines, 0);
  const wAvg = (pick: (d: BacktestDayResult) => number) =>
    Number((dayResults.reduce((s, d) => s + pick(d) * d.lines, 0) / Math.max(1, totalLines)).toFixed(1));

  const baseline = wAvg((d) => d.actualMismatchPct);
  const tq = wAvg((d) => d.topQuartileMismatchPct);
  const pr = wAvg((d) => d.predictedRiskActualMismatchPct);

  const result: BacktestResult = {
    days: dayResults,
    summary: {
      daysTested: dayResults.length,
      overallBaselinePct: baseline,
      topQuartilePct: tq,
      lift: Number((tq / Math.max(0.1, baseline)).toFixed(2)),
      predictedRiskPrecisionPct: pr,
      randomBaselinePct: baseline,
    },
  };
  log.info(`[Backtest] ${result.summary.daysTested} วัน — baseline ${baseline}% vs top-quartile ${tq}% (lift ${result.summary.lift}x)`);
  return result;
}
