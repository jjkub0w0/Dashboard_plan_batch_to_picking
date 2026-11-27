import { Request, Response } from 'express';
import { DataLoaderService } from '../services/data-loader.service.js';
import { CalculationService } from '../services/calculation.service.js';
import { databaseService } from '../services/database.service.js';
import { syncService } from '../services/sync.service.js';
import { trendService } from '../services/trend.service.js';
import { ExcelExportService, sanitizeMismatchReasons } from '../services/excel-export.service.js';
import { eventsService } from '../services/events.service.js';
import { getTodayDateStr, tryNormalizeDate } from '../utils/date.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('dashboard-api');

/**
 * Date the caller asked for: `date`, else `loading_datetime`, else today.
 * Replaces the identical 3-term expression that was copy-pasted into every handler.
 */
function requestedDate(req: Request): string {
  return (req.query.date as string) || (req.query.loading_datetime as string) || getTodayDateStr();
}

/** Same date reduced to YYYY-MM-DD (the route guard already rejected malformed input). */
function toPlainDate(dateParam: string): string {
  return tryNormalizeDate(dateParam) || getTodayDateStr();
}

/**
 * SHAPE-FIX: `reasons` used to be handed to the export/save path exactly as the browser
 * sent it. Returns the payload reduced to the single shape every reader assumes, or
 * undefined when the request carries nothing usable — undefined matters to the export
 * endpoints, which read a *supplied* object as "save this and use it instead of the file
 * on disk", so a malformed payload would have overwritten the date's saved notes with {}.
 */
function reasonsFromBody(req: Request): Record<string, Record<string, string>> | undefined {
  const raw = (req.body as any)?.reasons;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const clean = sanitizeMismatchReasons(raw);
  // records were sent but none survived validation -> treat as "no reasons supplied"
  if (Object.keys(raw).length > 0 && Object.keys(clean).length === 0) return undefined;
  return clean;
}

export class DashboardController {
  private excelExportService: ExcelExportService;

  constructor(
    private dataLoader: DataLoaderService,
    private calculator: CalculationService,
    excelExportService?: ExcelExportService
  ) {
    this.excelExportService = excelExportService || new ExcelExportService(dataLoader, calculator);
  }

  /**
   * GET /api/dashboard
   * ดึงข้อมูลภาพรวมแดชบอร์ดทั้งหมด (SO, DO, QTY, SKU, Batch, Matched, Mismatched)
   */
  getDashboardData = async (req: Request, res: Response): Promise<void> => {
    try {
      const dateParam = requestedDate(req);
      const rawItems = await this.dataLoader.loadPickingData(dateParam);
      const result = this.calculator.calculateDashboard(rawItems, dateParam);

      res.json({
        success: true,
        data: result,
      });
    } catch (err: any) {
      log.error('Error in getDashboardData:', err);
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  };

  /**
   * GET /api/batches
   * ดึงรายการรอบ Batch ทั้งหมด พร้อมตัวกรองประเภทคำสั่งซื้อ (SO, POSTO)
   */
  getBatches = async (req: Request, res: Response): Promise<void> => {
    try {
      const dateParam = requestedDate(req);
      const typeFilter = req.query.type as string | undefined;

      const rawItems = await this.dataLoader.loadPickingData(dateParam);
      const result = this.calculator.calculateDashboard(rawItems, dateParam);

      let batches = result.batches;
      if (typeFilter && ['SO', 'POSTO'].includes(typeFilter.toUpperCase())) {
        batches = batches.filter(b => b.orderType === typeFilter.toUpperCase());
      }

      res.json({
        success: true,
        total: batches.length,
        batches,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  };

  /**
   * GET /api/mismatched
   * ดึงรายการสินค้าที่มีการหยิบสลับล็อต (Mismatched Batches)
   */
  getMismatched = async (req: Request, res: Response): Promise<void> => {
    try {
      const dateParam = requestedDate(req);
      const rawItems = await this.dataLoader.loadPickingData(dateParam);
      const result = this.calculator.calculateDashboard(rawItems, dateParam);

      res.json({
        success: true,
        total: result.mismatchedLines.length,
        items: result.mismatchedLines,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  };

/**
   * GET /api/planning
   * ดึงข้อมูลแผนการจัดส่งจาก MS SQL Server (tms_dhl_planning) ตามวันที่เลือกในปฏิทิน
   * Query: SELECT order_no,sales_order,sku,sku_descriptions,loading_datetime,province,qty,TripHeader,trip_number FROM tms_dhl_planning WHERE loading_datetime = '{date}' AND delivery_type = 'Delivery'
   */
  getPlanningData = async (req: Request, res: Response): Promise<void> => {
    try {
      const dateParam = requestedDate(req);
      const cleanDate = toPlainDate(dateParam);

      const rows = await databaseService.getTmsPlanningByDate(cleanDate);
      const uniqueSOs = Array.from(new Set(rows.map(r => r.sales_order).filter(Boolean)));
      const totalQty = rows.reduce((sum, r) => sum + (Number(r.qty) || 0), 0);
      const uniqueSkus = new Set(rows.map(r => r.sku).filter(Boolean)).size;

      res.json({
        success: true,
        loadingDate: cleanDate,
        totalRows: rows.length,
        totalQty,
        uniqueSalesOrdersCount: uniqueSOs.length,
        uniqueSkusCount: uniqueSkus,
        uniqueSalesOrders: uniqueSOs,
        data: rows,
      });
    } catch (err: any) {
      log.error('Error in getPlanningData:', err);
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  };

  /**
   * GET /api/sync
   * GET /api/sync/date
   * ดึงและเชื่อมต่อข้อมูล 3 ระบบ (MS SQL / S3 / SAP Fiori) ตามวันที่ที่ระบุ พร้อมแสดง log และคำนวณแดชบอร์ด
   */
  syncDataByDate = async (req: Request, res: Response): Promise<void> => {
    try {
      const dateParam = requestedDate(req);
      const sapLimit = req.query.sapLimit ? parseInt(req.query.sapLimit as string, 10) : undefined;
      const force = req.query.force === 'true' || req.query.refresh === 'true';

      if (force) {
        this.dataLoader.clearCache(dateParam);
      }

      const result = await syncService.syncAllByDate(dateParam, sapLimit, force);
      res.json(result);
    } catch (err: any) {
      log.error('Error in syncDataByDate:', err);
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  };

  /**
   * GET/POST /api/export/excel
   * ส่งออกรายงานแดชบอร์ดในรูปแบบ Excel (.xlsx) ที่คำนวณและจัดรูปแบบด้วย Python
   * โดยดึงข้อมูลตามวันที่ที่เลือกในระบบ (READ-ONLY) พร้อมแนบสาเหตุการเปลี่ยนล็อต
   */
  exportExcel = async (req: Request, res: Response): Promise<void> => {
    try {
      const dateParam = (req.body && req.body.date) ? req.body.date : requestedDate(req);
      const cleanDate = toPlainDate(dateParam);
      const customReasons = reasonsFromBody(req);

      log.info(`Requesting Excel export for date: ${cleanDate}${customReasons ? ` with ${Object.keys(customReasons).length} reasons` : ''}`);
      const result = await this.excelExportService.generateDashboardExcel(cleanDate, customReasons);

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
      res.setHeader('Content-Length', result.buffer.length);
      res.send(result.buffer);
    } catch (err: any) {
      log.error('Error in exportExcel:', err);
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  };

  /**
   * GET /api/out-dhl
   * ดึงข้อมูลภาพรวมและรายละเอียดข้อมูลนอกเหนือจากระบบ TMS
   */
  getOutDhlData = async (req: Request, res: Response): Promise<void> => {
    try {
      const dateParam = requestedDate(req);
      let rawItems = await this.dataLoader.loadOutDhlData(dateParam);

      // หากยังไม่มีข้อมูล snapshot ในเครื่อง และมีการระบุวันที่ ให้ลองเรียก sync pipeline อัตโนมัติ
      if (rawItems.length === 0 && dateParam) {
        try {
          const syncRes = await syncService.syncAllByDate(dateParam, undefined, false);
          if (syncRes && syncRes.outDhl && syncRes.outDhl.totalSnapshotItems > 0) {
            rawItems = await this.dataLoader.loadOutDhlData(dateParam);
          }
        } catch (syncErr: any) {
          log.warn(`Auto sync for out-dhl (${dateParam}) failed: ${syncErr?.message || syncErr}`);
        }
      }

      const result = this.calculator.calculateDashboard(rawItems, dateParam);

      res.json({
        success: true,
        data: result,
      });
    } catch (err: any) {
      log.error('Error in getOutDhlData:', err);
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  };

  /**
   * GET/POST /api/export/excel/out-dhl
   * ส่งออกรายงาน Excel (.xlsx) สำหรับรายการข้อมูลนอกเหนือจากระบบ TMS
   */
  exportOutDhlExcel = async (req: Request, res: Response): Promise<void> => {
    try {
      const dateParam = (req.body && req.body.date) ? req.body.date : requestedDate(req);
      const cleanDate = toPlainDate(dateParam);
      const customReasons = reasonsFromBody(req);

      log.info(`Requesting Non-TMS Excel export for date: ${cleanDate}${customReasons ? ` with ${Object.keys(customReasons).length} reasons` : ''}`);
      const result = await this.excelExportService.generateOutDhlDashboardExcel(cleanDate, customReasons);

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
      res.setHeader('Content-Length', result.buffer.length);
      res.send(result.buffer);
    } catch (err: any) {
      log.error('Error in exportOutDhlExcel:', err);
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  };

  /**
   * GET /api/mismatch-reasons
   * ดึงรายการสาเหตุการเปลี่ยนล็อตที่บันทึกไว้สำหรับวันที่ระบุ
   */
  getMismatchReasons = async (req: Request, res: Response): Promise<void> => {
    try {
      const dateParam = requestedDate(req);
      const cleanDate = toPlainDate(dateParam);
      const reasons = await this.excelExportService.loadReasonsFromDisk(cleanDate);
      res.json({
        success: true,
        date: cleanDate,
        reasons,
      });
    } catch (err: any) {
      log.error('Error in getMismatchReasons:', err);
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  };

  /**
   * POST /api/mismatch-reasons
   * บันทึกรายการสาเหตุการเปลี่ยนล็อตลงดิสก์
   */
  saveMismatchReasons = async (req: Request, res: Response): Promise<void> => {
    try {
      const dateParam = req.body?.date ? req.body.date : requestedDate(req);
      const cleanDate = toPlainDate(dateParam);
      const rawReasons = (req.body as any)?.reasons;
      const isArrayOrPrimitive = rawReasons === undefined || rawReasons === null
        ? false
        : (typeof rawReasons !== 'object' || Array.isArray(rawReasons));
      const reasons = sanitizeMismatchReasons(rawReasons);
      const sentCount = isArrayOrPrimitive ? 0 : Object.keys(rawReasons as object).length;
      if (isArrayOrPrimitive || (sentCount > 0 && Object.keys(reasons).length === 0)) {
        // 400 instead of persisting: writing the sanitized {} here would erase the notes
        // already saved for this date, which is worse than rejecting the request.
        res.status(400).json({
          success: false,
          error: 'รูปแบบ reasons ไม่ถูกต้อง — ต้องเป็น { "<DO>|<material>|<item>": { reasonId, reasonLabel, customText, updatedAt } }',
        });
        return;
      }
      const saved = await this.excelExportService.saveReasonsToDisk(cleanDate, reasons);
      if (!saved) {
        // Answering success here is what made a silent write failure look like a saved
        // note: the browser replaced its copy, the SSE broadcast told every other
        // operator the same, and the data was simply not there. No broadcast either —
        // peers must keep showing what is actually on disk.
        res.status(500).json({
          success: false,
          error: `บันทึกสาเหตุลงดิสก์ไม่สำเร็จ (${cleanDate}) — ข้อมูลยังไม่ได้เก็บ กรุณาลองใหม่`,
        });
        return;
      }
      eventsService.broadcastReasonsUpdate(cleanDate, reasons);
      res.json({
        success: true,
        date: cleanDate,
        count: Object.keys(reasons).length,
      });
    } catch (err: any) {
      log.error('Error in saveMismatchReasons:', err);
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  };

  /**
   * GET /api/trends
   * ดึงข้อมูลสรุปแนวโน้มความถูกต้องของ Batch รายวันจากไฟล์ JSON Snapshot ทั้งหมด
   */
  getTrendsData = async (req: Request, res: Response): Promise<void> => {
    try {
      const force = req.query.force === 'true' || req.query.force === '1';
      const trends = await trendService.getDailyTrends(force);

      res.json({
        success: true,
        data: trends,
      });
    } catch (err: any) {
      log.error(`Error in getTrendsData: ${err.message}`);
      res.status(500).json({
        success: false,
        error: err.message,
      });
    }
  };
}
