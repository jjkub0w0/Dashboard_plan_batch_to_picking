/**
 * AI Agent Service — ให้ chat เรียกข้อมูลจริงผ่าน tool (read-only) แทนการเดา
 * ---------------------------------------------------------------------------
 * ผ่าน backtest ใน sandbox (2568-11-17): vLLM ฝั่ง LAN รองรับ native tool-calling,
 * loop "ถาม → tool → สรุป" ให้ตัวเลขตรงจาก API จริง (เช่น 176 รายการ/3,517 ชิ้น)
 *
 * หลักการ (ตามข้อกำหนดผู้ใช้):
 *  - ตัวเลขทุกตัวต้องมาจาก API — system prompt ห้ามโมเดลแต่งเลข
 *  - tool ทั้งหมด read-only (GET เท่านั้น) — ไม่มี tool เขียนข้อมูล
 *  - ฉีดวันที่จริง (วันนี้/เมื่อวาน/thai) เข้า prompt — ห้ามโมเดลเดา "เมื่อวาน = วันไหน"
 *  - hybrid: ถ้า loop พัง ให้ controller fallback กลับระบบ knowledge-prompt เดิม
 */
import { config } from '../config/config.js';
import { createLogger } from '../utils/logger.js';
import { yesterdayReviewService } from '../services/yesterday-review.service.js';
import { mismatchReasonKnowledgeService } from './mismatch-reason-knowledge.service.js';

const log = createLogger('ai-agent');

const MAX_TOOL_TURNS = 3;
const CALL_TIMEOUT_MS = 45_000;

function apiBase(): string {
  const host = config.host === '0.0.0.0' || !config.host ? '127.0.0.1' : config.host;
  return `http://${host}:${config.port}/api`;
}

async function localGet(pathAndQuery: string): Promise<any> {
  const r = await fetch(`${apiBase()}${pathAndQuery}`, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  const j = await r.json().catch(() => ({ success: false, error: `HTTP ${r.status}` }));
  if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`);
  return j;
}

/** ตัด output ไม่ให้ใหญ่ล้น context ของโมเดล */
function clip(obj: unknown, max = 5500): string {
  const s = JSON.stringify(obj, null, 0);
  if (s.length <= max) return s;
  return s.slice(0, max) + `...{"truncated":true,"note":"ข้อมูลยาวเกิน ตัดเหลือ ${max} อักขระ first part"}`;
}

const DATE_ARG = { type: 'object', properties: { date: { type: 'string', description: 'วันที่รูปแบบ YYYY-MM-DD' } }, required: ['date'] };

const TOOLS: any[] = [
  { type: 'function', function: { name: 'get_dashboard', description: 'สรุปภาพรวมวันนั้น: จำนวน SO/DO/ชิ้น, อัตราหยิบตรงล็อต, trip ทั้งหมด', parameters: DATE_ARG } },
  { type: 'function', function: { name: 'get_mismatched', description: 'รายการหยิบสลับล็อตวันนั้น (SO/DO/SKU/แผน→จริง/จำนวน/ทริป/ลูกค้า) กรองตาม SKU หรือ SO/DO ได้', parameters: { type: 'object', properties: { date: { type: 'string' }, sku: { type: 'string', description: '(ไม่บังคับ) กรองชื่อ SKU บางส่วน' }, so: { type: 'string', description: '(ไม่บังคับ) เลข SO หรือ DO' } }, required: ['date'] } } },
  { type: 'function', function: { name: 'get_risk_brief', description: 'ความเสี่ยงวันนี้: forecast % สลับ, จำนวนชิ้นคาดพลาด, SKU เสี่ยงสูงสุด', parameters: DATE_ARG } },
  { type: 'function', function: { name: 'get_yesterday_review', description: 'สรุปย้อนหลังวันที่ระบุ: SKU ไหนสลับเยอะสุด + คู่ล็อต + pattern สาเหตุ', parameters: DATE_ARG } },
  { type: 'function', function: { name: 'get_trends', description: 'แนวโน้มหลายวัน: % สลับล็อตแต่ละวัน (ย้อนหลังกี่วันก็ได้ ไม่เกิน 60)', parameters: { type: 'object', properties: { days: { type: 'number', description: 'จำนวนวันย้อนหลัง' } }, required: [] } } },
  { type: 'function', function: { name: 'get_dock_schedule', description: 'เวลาโหลดจริงของแต่ละ trip วันนั้น (arrived/loaded/เกินนัด)', parameters: DATE_ARG } },
  { type: 'function', function: { name: 'get_mismatch_reasons', description: 'ความรู้+สถิติ "การเปลี่ยนล็อตแบบกรอกสาเหตุ": อธิบายรหัสสาเหตุ 5 แบบ, อัตราการกรอกสาเหตุทั้งฐาน/รายวัน, สาเหตุไหนเยอะสุด, และรายการพร้อมสาเหตุของวันที่ระบุ', parameters: { type: 'object', properties: { date: { type: 'string', description: '(ไม่บังคับ) YYYY-MM-DD — ถ้าให้จะแนบรายการเปลี่ยนล็อต+สาเหตุของวันนั้น' } }, required: [] } } },
  { type: 'function', function: { name: 'list_dates', description: 'รายชื่อวันที่ระบบมีข้อมูล (snapshots)', parameters: { type: 'object', properties: {}, required: [] } } },
];

async function runTool(name: string, args: any): Promise<string> {
  const date = String(args?.date || '').slice(0, 10);
  switch (name) {
    case 'get_dashboard': {
      const j = await localGet(`/dashboard?date=${date}`);
      const d = j.data || j;
      // เอาเฉพาะ summary หลัก ไม่ดึงทั้งตาราง
      const pick = d.summary || d.stats || d;
      const slim = Array.isArray(pick) ? pick : (() => {
        const o: any = {};
        for (const k of Object.keys(pick)) {
          const v = pick[k];
          if (v === null || typeof v !== 'object' || Array.isArray(v)) {
            if (!Array.isArray(v) || (v as any[]).length < 40) o[k] = v;
            else o[k] = `(array ${v.length} รายการ — ใช้ get_mismatched/dock เพื่อดู detail)`;
          } else if (typeof v === 'object') o[k] = Object.keys(v).length <= 12 ? v : `(object ${Object.keys(v).length} keys)`;
        }
        return o;
      })();
      return clip({ date, summary: slim });
    }
    case 'get_mismatched': {
      const j = await localGet(`/mismatched?date=${date}`);
      let items: any[] = j.items || [];
      if (args?.so) items = items.filter((i) => String(i.orderNum || '').includes(args.so) || String(i.do || '').includes(args.so));
      if (args?.sku) items = items.filter((i) => String(i.stdDesc || '').toLowerCase().includes(String(args.sku).toLowerCase()));
      const qty = items.reduce((s, i) => s + Number(i.qty || 0), 0);
      // สรุป top SKU + detail (filter แล้ว ≤ 40 บรรทัดแรก)
      const bySku: Record<string, { lines: number; qty: number }> = {};
      for (const i of items) {
        const k = i.stdDesc || i.itemCode || '?';
        bySku[k] = bySku[k] || { lines: 0, qty: 0 };
        bySku[k].lines += 1; bySku[k].qty += Number(i.qty || 0);
      }
      return clip({
        date,
        total_items: j.total ?? items.length,
        returned: items.length,
        total_qty: qty,
        by_sku: Object.entries(bySku).sort((a, b) => b[1].qty - a[1].qty).slice(0, 15),
        detail: items.slice(0, 40).map((i) => ({ so: i.orderNum, do: i.do, sku: i.stdDesc, plan: i.batchPlan, actual: i.vrfyBatch, qty: i.qty, trip: i.route, customer: i.customer })),
      });
    }
    case 'get_risk_brief': {
      const j = await localGet(`/risk-brief?date=${date}`);
      const d = j.data || {};
      return clip({
        date,
        planLines: d.planLines, forecastMismatchPct: d.forecastMismatchPct,
        baselinePct: d.baselinePct, expectedMismatchQty: d.expectedMismatchQty,
        highRiskLines: d.highRiskLines ?? d.highRisk?.length,
        topSkus: (d.topSkus || d.highRisk || []).slice(0, 8),
      });
    }
    case 'get_yesterday_review': {
      const rv = await yesterdayReviewService.getReview(date);
      return clip({ date: rv.date, mismatchLines: rv.mismatchLines, totalLines: rv.totalLines, mismatchPct: rv.mismatchPct, mismatchQty: rv.mismatchQty, dayPatterns: rv.dayPatterns, topSkus: rv.topSkus.map((s) => ({ sku: s.sku, lines: s.lines, qty: s.qty, pctOfSkuLines: s.pctOfSkuLines, topPairs: s.topPairs.slice(0, 2), topTrips: s.topTrips, topCustomer: s.topCustomer })) });
    }
    case 'get_trends': {
      const days = Math.min(60, Math.max(2, Number(args?.days) || 14));
      const j = await localGet(`/trends?days=${days}`);
      const d = j.data || j;
      return clip(d, 4500);
    }
    case 'get_dock_schedule': {
      const j = await localGet(`/dock-schedule?date=${date}`);
      const tripsObj = j.trips || {};
      const trips = Object.values(tripsObj).map((t: any) => ({ trip: t.trip, arrived: t.arrivedAt, loaded: t.loadedAt, loadMinutes: t.loadMinutes, state: t.state, overSlot: t.overSlot }));
      return clip({ date, count: trips.length, trips: trips.slice(0, 60) }, 4500);
    }
    case 'get_mismatch_reasons': {
      const kb = await mismatchReasonKnowledgeService.getKnowledge();
      const reasonRank = Object.entries(kb.byReasonTotal)
        .sort((a, b) => b[1].lines - a[1].lines)
        .slice(0, 10)
        .map(([rid, v]) => ({ reason: rid, lines: v.lines, qty: v.qty }));
      const out: any = {
        catalog: await import('./mismatch-reason-knowledge.service.js').then((m) => m.REASON_CATALOG.map((r) => `${r.id}: ${r.label} — ${r.explain}`)),
        totals: {
          mismatch_lines: kb.totalMismatchLines, resolved: kb.totalResolvedLines,
          unresolved: kb.totalUnresolvedLines, resolved_pct: kb.overallResolvedPct,
        },
        reason_ranking: reasonRank,
        recent_days: kb.days.slice(0, 10).map((d) => ({ date: d.date, mismatch: d.mismatchLines, resolved: d.resolvedLines, unresolved: d.unresolvedLines, resolved_pct: d.resolvedPct })),
        reason_files_dates: kb.datesCovered,
      };
      if (date) {
        const { rows } = await mismatchReasonKnowledgeService.getDayRows(date);
        out.date = date;
        out.items_count = rows.length;
        out.items = rows.slice(0, 40);
      }
      return clip(out, 6000);
    }
    case 'list_dates': {
      const fs = await import('fs/promises');
      const files = await fs.readdir(config.snapshotsDir);
      const dates = files.filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map((f) => f.slice(0, 10)).sort();
      return clip({ dates, count: dates.length, first: dates[0], last: dates[dates.length - 1] }, 2500);
    }
    default:
      return JSON.stringify({ error: `ไม่รู้จัก tool: ${name}` });
  }
}

export interface AgentResult { answer: string; toolCalls: number; toolNames: string[]; ms: number }

/**
 * วน loop: โมเดลขอ tool → backend รัน (GET ภายในตัว) → ป้อนผลกลับ → สรุป
 * โยน error ให้ controller จัดการ (fallback ระบบเดิม)
 */
export async function runAgentChat(opts: {
  endpoint: string; apiKey?: string; model: string;
  messages: any[]; temperature?: number; activeDate: string;
}): Promise<AgentResult> {
  const t0 = Date.now();
  const bkk = new Date(Date.now() + 7 * 3_600_000);
  const today = bkk.toISOString().slice(0, 10);
  const yest = new Date(bkk.getTime() - 86_400_000).toISOString().slice(0, 10);

  const sys = {
    role: 'system',
    content:
`คุณคือผู้ช่วยข้อมูลของระบบ Plan-Batch-to-Picking (คลังสินค้า)
ข้อมูลอ้างอิงเวลาจริงของระบบ: วันนี้ = ${today}, เมื่อวาน = ${yest}, วันที่ผู้ใช้เปิดดูในหน้า dashboard = ${opts.activeDate}
ถ้าผู้ใช้พูดว่า "วันนี้/เมื่อวาน" ให้ใช้วันที่ข้างบน ห้ามเดาเอง

กฎเหล็ก:
1. ห้ามแต่งตัวเลขเอง — ตัวเลขทุกตัวต้องมาจากผลลัพธ์ของ tool เท่านั้น
2. ถ้าต้องใช้ข้อมูล ให้เรียก tool ก่อนตอบเสมอ (เรียกหลายตัวพร้อมกันได้)
3. ถ้าข้อมูลไม่มีจริง ให้ตอบตรงๆ ว่าไม่มีข้อมูลวันนั้น
4. ตอบภาษาไทย กระชับ อ่านง่าย จัดบรรทัดดี
5. คำถามเรื่อง "การเปลี่ยนล็อตแบบกรอกสาเหตุ / สาเหตุที่เปลี่ยนล็อต / ยังไม่กรอกสาเหตุ / FEFO STOCK_OUT DAMAGED SHELF_LIFE ฯลฯ" -> เรียก get_mismatch_reasons ก่อนตอบเสมอ (ใส่ date ถ้าผู้ใช้ระบุวัน)`,
  };

  let messages: any[] = [sys, ...opts.messages.slice(-6).filter((m: any) => m.role === 'user' || m.role === 'assistant')];
  let toolCalls = 0;
  const toolNames: string[] = [];

  for (let turn = 0; turn <= MAX_TOOL_TURNS; turn++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
    let msg: any;
    try {
      const r = await fetch(opts.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}) },
        body: JSON.stringify({
          model: opts.model,
          messages,
          temperature: typeof opts.temperature === 'number' ? opts.temperature : 0.2,
          max_tokens: 2500,
          ...(turn < MAX_TOOL_TURNS ? { tools: TOOLS, tool_choice: 'auto' } : {}),
        }),
        signal: controller.signal,
      });
      if (!r.ok) {
        const t = await r.text();
        // เครื่องไม่รองรับ tools / model rejects -> ส่ง error ให้ fallback ทั้ง loop
        throw new Error(`vLLM HTTP ${r.status}: ${t.slice(0, 160)}`);
      }
      const j: any = await r.json();
      msg = j.choices?.[0]?.message || {};
    } finally {
      clearTimeout(timer);
    }

    if (msg.tool_calls?.length && turn < MAX_TOOL_TURNS) {
      messages = [...messages, msg];
      for (const tc of msg.tool_calls) {
        let args: any = {};
        try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { /* ignore */ }
        let result: string;
        try {
          result = await runTool(tc.function?.name || '', args);
        } catch (e: any) {
          result = JSON.stringify({ error: `ดึงข้อมูลไม่สำเร็จ: ${e?.message?.slice(0, 120)}` });
        }
        toolCalls += 1;
        toolNames.push(String(tc.function?.name || '?'));
        log.info(`tool ${tc.function?.name}(${JSON.stringify(args)}) -> ${result.length} chars`);
        messages.push({ role: 'tool', tool_call_id: tc.id, content: result });
      }
      continue;
    }

    const content = (msg.content || '').trim();
    if (content) return { answer: content, toolCalls, toolNames, ms: Date.now() - t0 };

    // content ว่าง (reasoning กิน token หมด) — ลองขอใหม่ 1 รอบแบบไม่แจก tools
    if (turn < MAX_TOOL_TURNS) {
      messages = [...messages, { role: 'user', content: 'จากข้อมูลที่ได้ สรุปตอบสั้นๆ ห้ามมีข้อความอื่น' }];
      continue;
    }
    throw new Error('agent-empty-content');
  }
  throw new Error('agent-loop-exhausted');
}
