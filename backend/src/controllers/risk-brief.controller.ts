/**
 * Morning Risk Brief Controller
 * GET /api/risk-brief?date=YYYY-MM-DD  -> brief ของวันนั้น (คำนวณ+caching ใน service)
 * GET /api/risk-brief/backtest         -> ตรวจความแม่นของโมเดลด้วยข้อมูลจริงย้อนหลัง
 *
 * ตัวเลขทั้งหมดคำนวณ deterministic จาก snapshot — LLM มีหน้าที่เรียบเรียงเท่านั้น
 */
import { Request, Response } from 'express';
import { riskBriefService } from '../services/risk-brief.service.js';
import { runBacktest } from '../services/risk-backtest.service.js';
import { yesterdayReviewService } from '../services/yesterday-review.service.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('risk-controller');

/** YYYY-MM-DD -> วันก่อนหน้า (ใช้ "วันนี้-1" ตาม requirement งาน review) */
function previousDay(iso: string): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export class RiskBriefController {
  getBrief = async (req: Request, res: Response) => {
    try {
      const date = (req.query.date as string) || undefined;
      const force = req.query.force === 'true';
      const brief = await riskBriefService.getBriefTodayOrParam(date, force);
      res.json({ success: true, data: brief });
    } catch (err: any) {
      log.warn(`สร้าง risk brief ไม่สำเร็จ: ${err?.message}`);
      res.status(503).json({ success: false, error: err?.message || 'ไม่สามารถสร้าง Morning Risk Brief ได้' });
    }
  };

  backtest = async (req: Request, res: Response) => {
    try {
      const days = Math.min(40, Math.max(5, parseInt(String(req.query.days ?? ''), 10) || 15));
      const result = await runBacktest(days);
      res.json({ success: true, data: result });
    } catch (err: any) {
      log.warn(`backtest ไม่สำเร็จ: ${err?.message}`);
      res.status(503).json({ success: false, error: err?.message || 'รัน backtest ไม่ได้' });
    }
  };

  /**
   * GET /api/yesterday-review?date=YYYY-MM-DD
   * ค่า default = เมื่อเทียบ "วันนี้" ย้อนหลัง 1 วัน — สรุปรายการที่หยิบสลับล็อตจริงของวันนั้น
   * (post-mortem สำหรับเจ้าหน้าที่: สินค้าไหนสลับเยอะสุด + หลักฐานคู่ล็อตไปหาสาเหตุ)
   */
  getReview = async (req: Request, res: Response) => {
    try {
      const nowBkk = new Date(Date.now() + 7 * 3_600_000);
      const todayBkk = nowBkk.toISOString().slice(0, 10);
      const target = (req.query.date as string) || previousDay(todayBkk);
      const review = await yesterdayReviewService.getReview(target);
      res.json({ success: true, data: review });
    } catch (err: any) {
      log.warn(`yesterday-review ไม่สำเร็จ: ${err?.message}`);
      res.status(503).json({ success: false, error: err?.message || 'สรุปย้อนหลังไม่พร้อม (ยังไม่มี snapshot ของวันนั้น)' });
    }
  };
}

export const riskBriefController = new RiskBriefController();
