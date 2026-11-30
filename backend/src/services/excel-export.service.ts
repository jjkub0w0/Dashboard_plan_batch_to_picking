import fsp from 'fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { config } from '../config/config.js';
import { DataLoaderService } from './data-loader.service.js';
import { CalculationService } from './calculation.service.js';
import { RawPickingItem } from '../types/backend.types.js';
import { createLogger } from '../utils/logger.js';
import { getTodayDateStr, getBangkokIsoString } from '../utils/date.js';

const execFileAsync = promisify(execFile);
const log = createLogger('excel-export');

export interface ExcelExportResult {
  fileName: string;
  filePath: string;
  buffer: Buffer;
  generatedAt: string;
}

const REASON_LABEL_MAP: Record<string, string> = {
  STOCK_OUT: 'สินค้าล็อตตามแผนหมดสต็อก',
  DAMAGED: 'สินค้าล็อตตามแผนชำรุด / เสียหาย',
  FEFO_PRIORITY: 'จัดจ่ายตามหลักล็อตหมดอายุก่อน',
  SHELF_LIFE_MISMATCH: 'อายุของสินค้าไม่ตรงเกณฑ์',
};

function cleanReasonLabel(label: string, reasonId?: string): string {
  if (reasonId && REASON_LABEL_MAP[reasonId]) {
    return REASON_LABEL_MAP[reasonId];
  }
  if (!label) return '';
  return label
    .replace(/\s*\([A-Za-z\s/_-]+\)/g, '')
    .replace(/\bFEFO\b\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function resolveCategory(
  so: string,
  shipToParty?: string,
  storageLocation?: string
): { category: 'IBD' | 'RETURN' | 'OTHER'; label: string } {
  const s = String(so || '').trim();
  const p = String(shipToParty || '').trim();
  const sl = String(storageLocation || '').trim().toUpperCase();

  // 1. IBD: ถ้าเลข SO ขึ้นต้นด้วย 132
  if (s.startsWith('132')) {
    return { category: 'IBD', label: 'IBD' };
  }
  // 2. การส่งคืน (Return): ถ้า ShipToParty == 1200 หรือ StorageLocation ขึ้นต้นด้วย RT
  if (p === '1200' || sl.startsWith('RT')) {
    return { category: 'RETURN', label: 'ส่งคืน' };
  }
  // 3. อื่นๆ
  return { category: 'OTHER', label: 'อื่นๆ' };
}

/**
 * SHAPE-FIX — the only shape a reason record has ever had is the UI's
 * MismatchReasonRecord: { reasonId, reasonLabel, customText, updatedAt }, all strings.
 * Nothing enforced that. POST /api/mismatch-reasons stored req.body.reasons verbatim,
 * while every reader assumes strings (cleanReasonLabel(rec.reasonLabel), rec.customText.trim()).
 * So a single hand-made request with customText: 123 was enough to make EVERY later Excel
 * export for that date answer 500 — the bad value was persisted to data/reasons/<date>.json
 * and re-read on each export, so the date stayed broken until someone edited the file by hand.
 * The same helper runs on read, which also repairs files already poisoned that way.
 * Sizes are capped because the payload is stored verbatim and re-broadcast to every SSE client.
 */
const REASON_FIELDS = ['reasonId', 'reasonLabel', 'customText', 'updatedAt'] as const;
const MAX_REASON_RECORDS = 5000;
const MAX_REASON_FIELD_LEN = 2000;

export function sanitizeMismatchReasons(input: unknown): Record<string, Record<string, string>> {
  const clean: Record<string, Record<string, string>> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return clean;

  for (const [key, rec] of Object.entries(input).slice(0, MAX_REASON_RECORDS)) {
    if (!key || key.length > 200) continue; // keys are "DO|material|item"
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
    const fields: Record<string, string> = {};
    for (const f of REASON_FIELDS) {
      const v = (rec as Record<string, unknown>)[f];
      if (typeof v === 'string') fields[f] = v.slice(0, MAX_REASON_FIELD_LEN);
      else if (typeof v === 'number' || typeof v === 'boolean') fields[f] = String(v).slice(0, MAX_REASON_FIELD_LEN);
    }
    if (Object.keys(fields).length > 0) clean[key] = fields;
  }
  return clean;
}

export class ExcelExportService {
  constructor(
    private dataLoader: DataLoaderService,
    private calculator: CalculationService
  ) {}

  /**
   * Shared date rule for both reports: "YYYY-MM-DD", a datetime (trimmed to its
   * date part) or nothing at all (= today, UTC as before).
   */
  private normalizeDate(dateStr?: string): string {
    return dateStr
      ? (dateStr.includes('T') ? dateStr.split('T')[0] : dateStr.trim())
      : getTodayDateStr();
  }

  /**
   * Row shape the Python generator expects. Both reports used to carry their own
   * copy of this mapping (MAINT-FIX: ~15 duplicated lines that had to be edited twice).
   */
  private toExportRows(items: RawPickingItem[], isNonTms: boolean = false, reasons: Record<string, any> = {}) {
    return items.map(item => {
      const key1 = `${item.do}|${item.itemCode}|${item.item || ''}`;
      const key2 = `${item.do}|${item.itemCode}|`;
      const key3 = `${item.do}|${item.itemCode}`;
      const reasonRec = reasons[key1] || reasons[key2] || reasons[key3];
      const hasReason = Boolean(reasonRec && reasonRec.reasonId);
      const isMismatch = !item.match && item.sapBatch && item.sapBatch !== '-';

      let checkResult = 'ตรงตามแนะนำ';
      let remark = '-';
      if (isMismatch) {
        if (hasReason) {
          checkResult = 'เปลี่ยนล็อตแบบกรอกสาเหตุแล้ว';
          const cl = cleanReasonLabel(reasonRec.reasonLabel, reasonRec.reasonId);
          remark = reasonRec.reasonId === 'OTHER'
            ? (reasonRec.customText ? `อื่นๆ: ${reasonRec.customText.trim()}` : cl)
            : cl;
        } else {
          checkResult = 'เปลี่ยนล็อตแบบยังไม่กรอกสาเหตุ';
          remark = 'ยังไม่ระบุสาเหตุ';
        }
      } else if (!item.sapBatch || item.sapBatch === '-') {
        checkResult = 'รอข้อมูล SAP';
      }

      const base: Record<string, any> = {
        SO: item.orderNum,
        DO: item.do,
        Route: item.route,
        Customer: item.customer,
        Material: item.itemCode,
        Description: item.stdDesc,
        PlanBatch: item.batchPlan || '-',
        FirstBatch: item.firstBatchStr || '-',
        SapBatch: item.sapBatch || '-',
        Qty: item.qty,
        Unit: item.deliveryQuantityUnit || 'CAR',
        CheckResult: checkResult,
        Remark: remark,
      };

      if (isNonTms) {
        const cat = resolveCategory(item.orderNum, item.shipToParty, item.storageLocation);
        base.Status = cat.label;
      } else {
        base.Status = checkResult;
      }

      return base;
    });
  }

  /**
   * โหลดบันทึกสาเหตุการเปลี่ยนล็อตจากดิสก์ (backend/data/reasons/{date}.json)
   */
  async loadReasonsFromDisk(cleanDate: string): Promise<Record<string, any>> {
    try {
      const filePath = path.join(config.reasonsDir, `${cleanDate}.json`);
      const raw = await fsp.readFile(filePath, 'utf8');
      // Sanitized on read too: a file written before the write path validated its input
      // must not be able to take down every export for the date afterwards.
      return sanitizeMismatchReasons(JSON.parse(raw));
    } catch {
      return {};
    }
  }

  /**
   * บันทึกสาเหตุการเปลี่ยนล็อตลงดิสก์ (backend/data/reasons/{date}.json)
   *
   * RESULT-FIX: this used to answer void and swallow every failure, so the controller
   * could not tell "saved" from "disk full / folder read-only / AV lock" and kept
   * replying {success:true} and SSE-broadcasting the new reasons to every browser.
   * Operators saw "saved", their local copy was replaced, and nothing had reached the
   * only copy of the data — the notes then reappeared as empty on the next reload or
   * Excel export (loadReasonsFromDisk answers {} for anything it cannot read).
   * Returns whether the file now on disk really holds `reasons`.
   */
  async saveReasonsToDisk(cleanDate: string, reasons: Record<string, any>): Promise<boolean> {
    try {
      // SHAPE-FIX: never persist what the client sent as-is (see sanitizeMismatchReasons).
      const safe = sanitizeMismatchReasons(reasons);
      const sentCount = reasons && typeof reasons === 'object' ? Object.keys(reasons).length : 0;
      if (sentCount > 0 && Object.keys(safe).length === 0) {
        // Nothing survived validation. Saving {} here would erase the date's real notes
        // with a malformed request, so refuse and leave the previous file untouched.
        log.warn(`[SKIP WRITE] reasons ของ ${cleanDate} ใช้ไม่ได้ทั้งหมด (${sentCount} รายการ) — ไม่บันทึก เพื่อกันไฟล์เดิมเสียหาย`);
        return false;
      }

      // แปลง updatedAt ทุกรายการให้เป็นเวลาประเทศไทย (+07:00 Bangkok ISO string)
      for (const key of Object.keys(safe)) {
        const item = safe[key];
        if (typeof item.updatedAt === 'string' && item.updatedAt.endsWith('Z')) {
          const dt = new Date(item.updatedAt);
          if (!isNaN(dt.getTime())) {
            item.updatedAt = getBangkokIsoString(dt);
          }
        } else if (!item.updatedAt) {
          item.updatedAt = getBangkokIsoString();
        }
      }

      // ATOMIC-FIX: reasons/<date>.json is the only copy of the warehouse's reason notes.
      // writeFile truncates the target first, so a crash / disk-full in the few ms before it
      // finished left a half-written file — and loadReasonsFromDisk answers {} for anything it
      // cannot parse, which reads to the user as "every note for today disappeared".
      const filePath = path.join(config.reasonsDir, `${cleanDate}.json`);
      const tmpPath = `${filePath}.${process.pid}.tmp`;
      await fsp.writeFile(tmpPath, JSON.stringify(safe, null, 2), 'utf8');
      try {
        await fsp.rename(tmpPath, filePath);
      } catch (renameErr) {
        // Same cleanup the snapshot writer does (sync.service ATOMIC-WRITE): a failed
        // rename must not leave a .tmp lying in the reasons folder.
        await fsp.unlink(tmpPath).catch(() => undefined);
        throw renameErr;
      }
      log.info(`Saved ${Object.keys(safe).length} mismatch reasons to disk for date ${cleanDate}`);
      return true;
    } catch (err: any) {
      log.warn(`Failed to save reasons to disk for ${cleanDate}: ${err?.message}`);
      return false;
    }
  }

  /**
   * Run the Python generator once and return the finished workbook.
   *
   * STAB-FIX - three real bugs that existed in BOTH copy-pasted versions:
   *
   * 1. STALE REPORT: the output name was fixed per date and only checked with
   *    existsSync() AFTER Python ran. If the script wrote nothing but an older
   *    report for the same date was still on disk, the check passed and the user
   *    downloaded yesterday numbers while the UI said "success". The output path
   *    is now unique per call, so "the file exists" can only mean "this run made it".
   * 2. RACE: two users downloading the same date wrote the SAME .xlsx and could
   *    read each other half-written file (corrupt download, or a zip that Excel
   *    refuses to open). Unique paths remove the overlap entirely.
   * 3. DISK LEAK: every download left its .xlsx in data/exports/ forever, and the
   *    temp JSON survived any early throw. Both are removed in `finally` now - the
   *    workbook is already in `buffer`, nothing reads these files from disk again.
   *
   * The timeout comes from config.pythonTimeoutMs (was a hardcoded 120s) and a
   * missing interpreter now reports an actionable error instead of bare "ENOENT".
   */
  private async runPythonReport(
    exportData: unknown,
    cleanDate: string,
    fileStem: string
  ): Promise<ExcelExportResult> {
    const stamp = `${Date.now()}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
    const tempJsonPath = path.join(config.exportsDir, `temp_${fileStem}_${cleanDate}_${stamp}.json`);
    // Name shown to the user stays clean/stable; only the on-disk file is unique.
    const outputFileName = `${fileStem}_${cleanDate}.xlsx`;
    const outputExcelPath = path.join(config.exportsDir, `${fileStem}_${cleanDate}_${stamp}.xlsx`);

    try {
      await fsp.writeFile(tempJsonPath, JSON.stringify(exportData, null, 2), 'utf8');

      const scriptPath = path.resolve(config.backendRoot, 'scripts', 'generate_excel_dashboard.py');
      const pythonExe = process.platform === 'win32' ? 'python' : 'python3';

      log.info(`generating ${fileStem} report for ${cleanDate} via Python`);

      const scriptArgs = [scriptPath, '--input-json', tempJsonPath, '--output-path', outputExcelPath, '--date', cleanDate];
      let stdout = '';
      let stderr = '';
      try {
        ({ stdout, stderr } = await execFileAsync(pythonExe, scriptArgs, {
          timeout: config.pythonTimeoutMs,
          maxBuffer: 10 * 1024 * 1024,
        }));
      } catch (err: any) {
        // execFile sets killed+signal when the timeout fires; ENOENT means Python
        // is not on PATH (very common after a server rebuild) - say so plainly.
        if (err?.code === 'ENOENT') {
          throw new Error(
            `Python ("${pythonExe}") is not installed or not on PATH on this server - ` +
            `install Python (the Excel report generator needs it) or set PYTHON on PATH.`
          );
        }
        if (err?.killed) {
          throw new Error(
            `Excel generation for ${cleanDate} exceeded the ${Math.round(config.pythonTimeoutMs / 1000)}s ` +
            `timeout (config.pythonTimeoutMs) - the Python process was killed.`
          );
        }
        throw err;
      }

      if (stdout) log.info(`python: ${stdout.trim()}`);
      if (stderr) log.warn(`python stderr: ${stderr.trim()}`);

      let size = -1;
      try {
        size = (await fsp.stat(outputExcelPath)).size;
      } catch {
        throw new Error(`Excel report was not produced for ${cleanDate} - see the python output above.`);
      }
      if (size <= 0) {
        throw new Error(`Excel report for ${cleanDate} was created empty (0 bytes) - refusing to download it.`);
      }

      const buffer = await fsp.readFile(outputExcelPath);

      return {
        fileName: outputFileName,
        filePath: outputExcelPath,
        buffer,
        generatedAt: getBangkokIsoString(),
      };
    } finally {
      // best-effort cleanup - a failed unlink must never mask the real result
      await fsp.unlink(tempJsonPath).catch(() => undefined);
      await fsp.unlink(outputExcelPath).catch(() => undefined);
    }
  }

  /**
   * สร้างไฟล์ Excel แดชบอร์ด (.xlsx) สำหรับวันที่ที่เลือก
   * โดยใช้ข้อมูลในระบบ (READ-ONLY) ส่งให้ Python script สร้างรายงานอย่างสมบูรณ์
   */
  async generateDashboardExcel(dateStr?: string, customReasons?: Record<string, any>): Promise<ExcelExportResult> {
    const cleanDate = this.normalizeDate(dateStr);

    // จัดการข้อมูลสาเหตุการเปลี่ยนล็อต (ถ้าส่งมาจากผู้ใช้ให้บันทึกลงดิสก์ ถ้าไม่ได้ส่งให้โหลดจากดิสก์)
    let activeReasons = customReasons || {};
    if (customReasons && Object.keys(customReasons).length > 0) {
      await this.saveReasonsToDisk(cleanDate, customReasons);
    } else {
      activeReasons = await this.loadReasonsFromDisk(cleanDate);
    }

    // Fresh rows only: drop the cached date so the report reflects the latest
    // snapshot + SAP quantities instead of what an earlier request cached.
    this.dataLoader.clearCache(cleanDate);

    // 1. real rows for the selected date
    const rawItems = await this.dataLoader.loadPickingData(cleanDate);

    // 2. dashboard totals
    const dashboardResult = this.calculator.calculateDashboard(rawItems, `${cleanDate}T00:00:00`);

    // 3. ผูกข้อมูลสาเหตุและหมายเหตุเข้ากับ soBatchDetails
    const enrichedDetails = (dashboardResult.soBatchDetails || []).map(d => {
      const key1 = `${d.do}|${d.material}|${d.item || ''}`;
      const key2 = `${d.do}|${d.material}|`;
      const key3 = `${d.do}|${d.material}`;
      const reasonRec = activeReasons[key1] || activeReasons[key2] || activeReasons[key3];
      const hasReason = Boolean(reasonRec && reasonRec.reasonId);
      const isMismatch = d.batchStatus === 'MISMATCH';
      const isQtyMismatch = d.batchStatus === 'QTY_MISMATCH';

      let remark = '-';
      let reasonLabel = '';
      let reasonId = '';
      let customText = '';
      let isResolved = false;

      if (isMismatch) {
        if (hasReason) {
          reasonId = reasonRec.reasonId;
          reasonLabel = cleanReasonLabel(reasonRec.reasonLabel, reasonRec.reasonId);
          customText = reasonRec.customText || '';
          remark = reasonId === 'OTHER'
            ? (customText.trim() ? `อื่นๆ: ${customText.trim()}` : reasonLabel)
            : reasonLabel;
          isResolved = true;
        } else {
          remark = 'ยังไม่ระบุสาเหตุ';
          isResolved = false;
        }
      } else if (isQtyMismatch) {
        if (hasReason && reasonRec.customText && reasonRec.customText.trim()) {
          reasonId = 'QTY_MISMATCH';
          reasonLabel = 'ตรงตามแนะนำแต่จำนวนไม่ตรง';
          customText = reasonRec.customText.trim();
          remark = customText;
          isResolved = true;
        } else {
          remark = 'ยังไม่ระบุสาเหตุ';
          isResolved = false;
        }
      }

      return {
        ...d,
        remark,
        reasonId,
        reasonLabel,
        customText,
        isResolved,
      };
    });

    // 4. payload for the Python generator
    const exportData = {
      date: cleanDate,
      metrics: dashboardResult.metrics,
      batches: dashboardResult.batches,
      soBatchDetails: enrichedDetails,
      rawItems: this.toExportRows(rawItems, false, activeReasons),
      reasons: activeReasons,
    };

    return this.runPythonReport(exportData, cleanDate, 'Batch_Dashboard_Report');
  }

  /**
   * สร้างไฟล์ Excel สำหรับรายการข้อมูลนอกเหนือจากระบบ TMS
   */
  async generateOutDhlDashboardExcel(dateStr?: string, customReasons?: Record<string, any>): Promise<ExcelExportResult> {
    const cleanDate = this.normalizeDate(dateStr);

    let activeReasons = customReasons || {};
    if (customReasons && Object.keys(customReasons).length > 0) {
      await this.saveReasonsToDisk(cleanDate, customReasons);
    } else {
      activeReasons = await this.loadReasonsFromDisk(cleanDate);
    }

    this.dataLoader.clearCache(cleanDate);

    // 1. real Non-TMS rows for the selected date
    const rawItems = await this.dataLoader.loadOutDhlData(cleanDate);

    // 2. dashboard totals
    const dashboardResult = this.calculator.calculateDashboard(rawItems, `${cleanDate}T00:00:00`);

    // 3. Enrich batches with category info for Non-TMS
    const enrichedBatches = dashboardResult.batches.map(b => {
      const soNum = b.soNumber || b.batchCode || '';
      let cat = resolveCategory(soNum);
      if (cat.category === 'OTHER' && b.batchDetails && b.batchDetails.length > 0) {
        const anyReturn = b.batchDetails.some(d => d.shipToParty === '1200' || String(d.storageLocation || '').trim().toUpperCase().startsWith('RT'));
        if (anyReturn) {
          cat = { category: 'RETURN', label: 'ส่งคืน' };
        }
      }
      return {
        ...b,
        category: cat.category,
        categoryLabel: cat.label,
      };
    });

    // 4. Enrich soBatchDetails with category and reasons for Non-TMS
    const enrichedDetails = (dashboardResult.soBatchDetails || []).map(d => {
      const cat = resolveCategory(d.so, d.shipToParty, d.storageLocation);
      const key1 = `${d.do}|${d.material}|${d.item || ''}`;
      const key2 = `${d.do}|${d.material}|`;
      const key3 = `${d.do}|${d.material}`;
      const reasonRec = activeReasons[key1] || activeReasons[key2] || activeReasons[key3];
      const hasReason = Boolean(reasonRec && reasonRec.reasonId);
      const isMismatch = d.batchStatus === 'MISMATCH';

      let remark = '-';
      let reasonLabel = '';
      let reasonId = '';
      let customText = '';
      let isResolved = false;

      if (isMismatch) {
        if (hasReason) {
          reasonId = reasonRec.reasonId;
          reasonLabel = cleanReasonLabel(reasonRec.reasonLabel, reasonRec.reasonId);
          customText = reasonRec.customText || '';
          remark = reasonId === 'OTHER'
            ? (customText.trim() ? `อื่นๆ: ${customText.trim()}` : reasonLabel)
            : reasonLabel;
          isResolved = true;
        } else {
          remark = 'ยังไม่ระบุสาเหตุ';
          isResolved = false;
        }
      }

      return {
        ...d,
        category: cat.category,
        categoryLabel: cat.label,
        remark,
        reasonId,
        reasonLabel,
        customText,
        isResolved,
      };
    });

    // 5. payload for the Python generator
    const exportData = {
      date: cleanDate,
      isNonTms: true,
      reportTitle: `รายงานข้อมูลนอกเหนือจากระบบ TMS | ประจำวันที่: ${cleanDate}`,
      metrics: dashboardResult.metrics,
      batches: enrichedBatches,
      soBatchDetails: enrichedDetails,
      rawItems: this.toExportRows(rawItems, true, activeReasons),
      reasons: activeReasons,
    };

    return this.runPythonReport(exportData, cleanDate, 'Batch_Dashboard_Report_Non_TMS');
  }
}
