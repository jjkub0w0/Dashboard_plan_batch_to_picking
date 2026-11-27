import { Component, inject, signal, computed, effect, HostListener } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Router, RouterModule } from '@angular/router';
import { DateFilterService } from '../../services/date-filter.service';
import { getApiUrl } from '../../config/api.config';
import { cleanReasonLabel } from '../../constants/mismatch-reasons';

export type DashboardSortColumn = 'so' | 'do' | 'trip' | 'type' | 'sku' | 'qty' | 'match' | 'qtyMismatch' | 'mismatch' | 'rate' | 'status';
export type SortDirection = 'asc' | 'desc' | 'default';

export interface BatchSummaryItem {
  batchCode: string;
  soNumber?: string;
  doNumber?: string;
  route: string;
  customer?: string;
  orderType: 'SO' | 'POSTO';
  soCount: number;
  doCount: number;
  totalQty: number;
  totalQtyCAR?: number;
  totalQtyPAC?: number;
  skusCount: number;
  matchedLines: number;
  qtyMismatchedLines?: number;
  mismatchedLines: number;
  pendingLines?: number;
  matchedQty: number;
  matchedQtyCAR?: number;
  matchedQtyPAC?: number;
  qtyMismatchedQty?: number;
  qtyMismatchedQtyCAR?: number;
  qtyMismatchedQtyPAC?: number;
  mismatchedQty: number;
  mismatchedQtyCAR?: number;
  mismatchedQtyPAC?: number;
  pendingQty?: number;
  pendingQtyCAR?: number;
  pendingQtyPAC?: number;
  matchRate: number;
  status: 'COMPLETED' | 'IN_PROGRESS' | 'PLANNED';
  qtyByUnit?: Record<string, number>;
}

export interface MismatchReasonSummaryItem {
  key: string;
  reasonId: string;
  reasonLabel: string;
  isCustom: boolean;
  totalQty: number;
  lineCount: number;
  soCount: number;
  soList: string[];
  soColumns: string[][];
  percentage: number;
  colorShade: string;
  gradientShade: string;
}

export const SKY_BLUE_PALETTE = [
  { solid: '#0284c7', gradient: 'linear-gradient(90deg, #0284c7 0%, #38bdf8 100%)' },
  { solid: '#0ea5e9', gradient: 'linear-gradient(90deg, #0ea5e9 0%, #7dd3fc 100%)' },
  { solid: '#2563eb', gradient: 'linear-gradient(90deg, #2563eb 0%, #60a5fa 100%)' },
  { solid: '#0891b2', gradient: 'linear-gradient(90deg, #0891b2 0%, #22d3ee 100%)' },
  { solid: '#0369a1', gradient: 'linear-gradient(90deg, #0369a1 0%, #38bdf8 100%)' },
  { solid: '#3b82f6', gradient: 'linear-gradient(90deg, #3b82f6 0%, #93c5fd 100%)' },
  { solid: '#06b6d4', gradient: 'linear-gradient(90deg, #06b6d4 0%, #67e8f9 100%)' },
  { solid: '#1d4ed8', gradient: 'linear-gradient(90deg, #1d4ed8 0%, #60a5fa 100%)' },
];

@Component({
  selector: 'app-dashboard',
  standalone: true,
  imports: [RouterModule],
  templateUrl: './dashboard.html',
  styleUrl: './dashboard.scss',
})
export class DashboardComponent {
  readonly dateService = inject(DateFilterService);
  private readonly http = inject(HttpClient);
  private readonly router = inject(Router);

  // NOTE: date is NOT reset when entering this page anymore.
  // The global default (yesterday) applies only on first page load/refresh
  // (DateFilterService initial value). Navigating here keeps whatever date
  // the user picked, same as the other menus. Data loads via effect() below.

  readonly selectedTab = signal<'ALL' | 'SO' | 'POSTO'>('ALL');
  readonly isLoading = signal<boolean>(false);
  readonly isExporting = signal<boolean>(false);
  readonly syncStatus = signal<any>(null);
  readonly isFromCache = signal<boolean>(false);
  private currentDataDate: string | null = null;

  // โครงสร้างค่าเริ่มต้นของแดชบอร์ด
  private readonly defaultMetrics = {
    totalSO: 0,
    totalDO: 0,
    totalQty: 0,
    totalQtyCAR: 0,
    totalQtyPAC: 0,
    totalQtyOther: 0,
    totalSKU: 0,
    totalBatches: 0,
    totalLines: 0,
    matchedLines: 0,
    qtyMismatchedLines: 0,
    mismatchedLines: 0,
    pendingLines: 0,
    matchedQty: 0,
    matchedQtyCAR: 0,
    matchedQtyPAC: 0,
    qtyMismatchedQty: 0,
    qtyMismatchedQtyCAR: 0,
    qtyMismatchedQtyPAC: 0,
    mismatchedQty: 0,
    mismatchedQtyCAR: 0,
    mismatchedQtyPAC: 0,
    pendingQty: 0,
    pendingQtyCAR: 0,
    pendingQtyPAC: 0,
    matchedPct: 0,
    qtyMismatchedPct: 0,
    mismatchedPct: 0,
    pendingPct: 0,
    swapInPlan: 0,
    swapOutPlan: 0,
  };

  // โครงสร้างตัวแปรของ Framework แดชบอร์ด
  readonly currentData = signal({ ...this.defaultMetrics });

  // รายการ Batch
  readonly batchesList = signal<BatchSummaryItem[]>([]);

  // สาเหตุการเปลี่ยนล็อตและรายการเปลี่ยนล็อต (สำหรับแสดงผลที่การ์ดสลับล็อต)
  readonly mismatchReasons = signal<Record<string, any>>({});
  readonly mismatchDetailsList = signal<any[]>([]);

  // ── เวลาจัดโหลดจริงจาก Ampolfood Dock API (จับกับคอลัมน์ Trip) ──
  readonly dockTrips = signal<Record<string, any>>({});

  /** "1 ชม. 23 นาที" / "45 นาที" — null เมื่อข้อมูลเวลายังไม่ครบ */
  loadTimeLabel(trip: string): string | null {
    const t = this.dockTrips()[trip];
    if (!t || t.loadMinutes == null) return null;
    const h = Math.floor(t.loadMinutes / 60);
    const m = t.loadMinutes % 60;
    return h > 0 ? `${h} ชม. ${m} นาที` : `${m} นาที`;
  }

  dockState(trip: string): string | null {
    const t = this.dockTrips()[trip];
    return t ? (t.loadMinutes != null ? 'done' : t.state) : null;
  }

  dockTip(trip: string): string {
    const t = this.dockTrips()[trip];
    if (!t) return '';
    const hhmm = (iso: string | null) =>
      iso ? new Date(iso).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Bangkok' }) : '-';
    const lines = [`Dock ${t.dockId || '-'} · นัด ${this.slotLabel(t.timeSlot)}-${this.slotLabel(t.endSlot)}`,
      `รถเข้า ${hhmm(t.arrivedAt)} · โหลดเสร็จ ${hhmm(t.loadedAt)}`];
    if (t.overSlot) lines.push('⚠️ โหลดเสร็จเกินเวลานัด');
    return lines.join('\n');
  }

  slotLabel(min?: number): string {
    if (min == null) return '-';
    return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
  }

  fetchDockSchedule(dateStr: string): void {
    this.http.get<any>(getApiUrl('/dock-schedule', { date: dateStr })).subscribe({
      next: (res) => {
        const currentSelected = this.dateService.isoDate();
        if (currentSelected && currentSelected !== dateStr) return;
        this.dockTrips.set(res?.success ? res.trips || {} : {});
      },
      error: () => {
        // RACE-FIX: the error path had no date guard while next: did, so a slow failing
        // dock request for the previous date wiped the badges of the date the user had
        // already switched to.
        const currentSelected = this.dateService.isoDate();
        if (currentSelected && currentSelected !== dateStr) return;
        this.dockTrips.set({}); // Dock API ล่ม = ซ่อน badge เฉยๆ ไม่กระทบตาราง
      },
    });
  }

  // ควบคุมการแสดงผลคอลัมน์บนจอแท็บเล็ต/มือถือ (Responsive Columns)
  // ค่าเริ่มต้นแสดงเฉพาะ จำนวนรวม (qty) และ สถานะ (status) เหมือนหน้า SO
  readonly mobileCols = signal<{
    do: boolean;
    trip: boolean;
    type: boolean;
    sku: boolean;
    qty: boolean;
    match: boolean;
    qtyMismatch: boolean;
    mismatch: boolean;
    rate: boolean;
    status: boolean;
  }>({
    do: false,
    trip: false,
    type: false,
    sku: false,
    qty: true,
    match: false,
    qtyMismatch: false,
    mismatch: false,
    rate: true,
    status: true,
  });

  toggleMobileCol(col: 'do' | 'trip' | 'type' | 'sku' | 'qty' | 'match' | 'qtyMismatch' | 'mismatch' | 'rate' | 'status') {
    this.mobileCols.update(cols => ({
      ...cols,
      [col]: !cols[col]
    }));
  }

  // State สำหรับ Modal แสดงรายละเอียดทั้งหมดของคำสั่งซื้อเมื่อกดจุดไข่ปลา
  readonly selectedBatchDetail = signal<BatchSummaryItem | null>(null);

  openBatchDetail(batch: BatchSummaryItem): void {
    this.selectedBatchDetail.set(batch);
  }

  closeBatchDetail(): void {
    this.selectedBatchDetail.set(null);
  }

  @HostListener('document:keydown.escape')
  onEscapeHandler() {
    if (this.selectedBatchDetail()) {
      this.closeBatchDetail();
    }
  }

  // การจัดเรียงข้อมูลตาราง (Column Sorting)
  readonly sortColumn = signal<DashboardSortColumn | null>(null);
  readonly sortDirection = signal<SortDirection>('default');

  toggleSort(col: DashboardSortColumn): void {
    if (this.sortColumn() !== col) {
      this.sortColumn.set(col);
      this.sortDirection.set('asc');
    } else {
      const current = this.sortDirection();
      if (current === 'asc') {
        this.sortDirection.set('desc');
      } else if (current === 'desc') {
        this.sortDirection.set('default');
        this.sortColumn.set(null);
      } else {
        this.sortDirection.set('asc');
      }
    }
  }

  readonly filteredBatches = computed(() => {
    let list = [...this.batchesList()];
    const tab = this.selectedTab();
    if (tab !== 'ALL') {
      list = list.filter(b => b.orderType === tab);
    }

    const col = this.sortColumn();
    const dir = this.sortDirection();

    if (!col || dir === 'default') {
      // Default Sort: SO first, then POSTO; same SO together, then by route
      return list.sort((a, b) => {
        if (a.orderType !== b.orderType) {
          return a.orderType === 'SO' ? -1 : 1;
        }
        const soA = a.soNumber || a.batchCode || '';
        const soB = b.soNumber || b.batchCode || '';
        if (soA !== soB) {
          return soA.localeCompare(soB, undefined, { numeric: true });
        }
        return (a.route || '').localeCompare(b.route || '', undefined, { numeric: true });
      });
    }

    const multiplier = dir === 'asc' ? 1 : -1;

    return list.sort((a, b) => {
      let cmp = 0;
      switch (col) {
        case 'so': {
          const valA = a.soNumber || a.batchCode || '';
          const valB = b.soNumber || b.batchCode || '';
          cmp = valA.localeCompare(valB, undefined, { numeric: true });
          break;
        }
        case 'do': {
          const valA = a.doNumber || '';
          const valB = b.doNumber || '';
          cmp = valA.localeCompare(valB, undefined, { numeric: true });
          break;
        }
        case 'trip': {
          const valA = a.route || '';
          const valB = b.route || '';
          cmp = valA.localeCompare(valB, undefined, { numeric: true });
          break;
        }
        case 'type': {
          cmp = (a.orderType || '').localeCompare(b.orderType || '');
          break;
        }
        case 'sku': {
          cmp = (a.skusCount || 0) - (b.skusCount || 0);
          break;
        }
        case 'qty': {
          cmp = (a.totalQty || 0) - (b.totalQty || 0);
          break;
        }
        case 'match': {
          cmp = (a.matchedQty || 0) - (b.matchedQty || 0);
          break;
        }
        case 'qtyMismatch': {
          cmp = (a.qtyMismatchedQty || 0) - (b.qtyMismatchedQty || 0);
          break;
        }
        case 'mismatch': {
          cmp = (a.mismatchedQty || 0) - (b.mismatchedQty || 0);
          break;
        }
        case 'rate': {
          cmp = (a.matchRate || 0) - (b.matchRate || 0);
          break;
        }
        case 'status': {
          const statusOrder: Record<string, number> = { COMPLETED: 1, IN_PROGRESS: 2, PLANNED: 3 };
          cmp = (statusOrder[a.status] || 99) - (statusOrder[b.status] || 99);
          break;
        }
      }

      if (cmp !== 0) {
        return cmp * multiplier;
      }

      const soA = a.soNumber || a.batchCode || '';
      const soB = b.soNumber || b.batchCode || '';
      return soA.localeCompare(soB, undefined, { numeric: true });
    });
  });

  /**
   * Share of the day weighted by QTY instead of by row count.
   */
  // FOOTER-FIX: the footer row-count respected the active tab but every total cell
  // showed whole-day metrics - the POSTO tab printed "(3)" next to the day's grand
  // totals, numbers that match no row on screen. Filtered tabs now sum the rows.
  readonly footerTotals = computed(() => {
    if (this.selectedTab() === 'ALL') {
      const d = this.currentData();
      return {
        totalSKU: d.totalSKU || 0,
        totalQty: d.totalQty || 0,
        matchedQty: d.matchedQty || 0,
        qtyMismatchedQty: d.qtyMismatchedQty || 0,
        mismatchedQty: d.mismatchedQty || 0,
        rate: this.matchedQtyPct(),
      };
    }
    const list = this.filteredBatches();
    const sum = (f: (b: BatchSummaryItem) => number | undefined) =>
      list.reduce((acc, b) => acc + (f(b) || 0), 0);
    const totalQty = sum(b => b.totalQty);
    const matchedQty = sum(b => b.matchedQty);
    return {
      totalSKU: sum(b => b.skusCount),
      totalQty,
      matchedQty,
      qtyMismatchedQty: sum(b => b.qtyMismatchedQty),
      mismatchedQty: sum(b => b.mismatchedQty),
      rate: this.getSharePct(matchedQty, totalQty, 1),
    };
  });

  readonly matchedQtyPct = computed(() => {
    const d = this.currentData();
    return this.getSharePct(d.matchedQty, d.totalQty, 1);
  });

  readonly qtyMismatchedQtyPct = computed(() => {
    const d = this.currentData();
    return this.getSharePct(d.qtyMismatchedQty, d.totalQty, 1);
  });

  readonly mismatchedQtyPct = computed(() => {
    const d = this.currentData();
    return this.getSharePct(d.mismatchedQty, d.totalQty, 1);
  });

  readonly pendingQtyPct = computed(() => {
    const d = this.currentData();
    return this.getSharePct(d.pendingQty, d.totalQty, 1);
  });

  /**
   * สรุปสถิติสาเหตุการเปลี่ยนล็อต: กรอกสาเหตุแล้ว (รวมยอด QTY) / ยังไม่กรอกสาเหตุ (รวมยอด QTY)
   */
  readonly mismatchReasonStats = computed(() => {
    const items = this.mismatchDetailsList();
    const reasons = this.mismatchReasons();
    const d = this.currentData();

    if (items.length === 0) {
      return {
        resolvedLines: 0,
        resolvedQty: 0,
        unresolvedLines: d.mismatchedLines || 0,
        unresolvedQty: d.mismatchedQty || 0,
      };
    }

    let resolvedLines = 0;
    let resolvedQty = 0;

    for (const it of items) {
      const doNo = it.do || it.doNumber || '';
      const mat = it.material || it.itemCode || '';
      const item = it.item || '';
      const k1 = `${doNo}|${mat}|${item}`;
      const k2 = `${doNo}|${mat}`;
      const k3 = `${doNo}|${mat}|`;
      const rec = reasons[k1] || reasons[k3] || reasons[k2];
      if (rec && rec.reasonId) {
        resolvedLines++;
        resolvedQty += (it.qty || 0);
      }
    }

    const totalLines = d.mismatchedLines || items.length;
    const totalQty = d.mismatchedQty || items.reduce((s, x) => s + (x.qty || 0), 0);

    const unresolvedLines = Math.max(0, totalLines - resolvedLines);
    const unresolvedQty = Math.max(0, totalQty - resolvedQty);

    return {
      resolvedLines,
      resolvedQty,
      unresolvedLines,
      unresolvedQty,
    };
  });

  readonly mismatchResolvedQtyPct = computed(() => {
    const d = this.currentData();
    const stats = this.mismatchReasonStats();
    return this.getSharePct(stats.resolvedQty, d.totalQty, 1);
  });

  readonly mismatchUnresolvedQtyPct = computed(() => {
    const d = this.currentData();
    const stats = this.mismatchReasonStats();
    return this.getSharePct(stats.unresolvedQty, d.totalQty, 1);
  });

  /**
   * สรุปสาเหตุการหยิบสลับล็อตประจำวัน:
   * นำข้อมูลสาเหตุที่บันทึกไว้ในแต่ละวันมาแจกแจง
   * - สาเหตุ (reasonLabel หรือ customText หากเป็นอื่นๆ)
   * - จำนวน SO ทั้งหมด
   * - ยอดรวม QTY ของแต่ละสาเหตุ
   * - กราฟหลอด % (qty ของสาเหตุนั้นๆ / qty ของที่ระบุสาเหตุทั้งหมด * 100) สีฟ้าแต่ละเฉด
   */
  readonly mismatchReasonBreakdown = computed<MismatchReasonSummaryItem[]>(() => {
    const items = this.mismatchDetailsList();
    const reasons = this.mismatchReasons();

    if (items.length === 0 || !reasons || Object.keys(reasons).length === 0) {
      return [];
    }

    const groupMap = new Map<string, {
      reasonId: string;
      reasonLabel: string;
      isCustom: boolean;
      totalQty: number;
      lineCount: number;
      soSet: Set<string>;
    }>();

    let totalResolvedQty = 0;

    for (const it of items) {
      const doNo = it.do || it.doNumber || '';
      const mat = it.material || it.itemCode || '';
      const item = it.item || '';
      const k1 = `${doNo}|${mat}|${item}`;
      const k2 = `${doNo}|${mat}`;
      const k3 = `${doNo}|${mat}|`;
      const rec = reasons[k1] || reasons[k3] || reasons[k2];

      if (rec && rec.reasonId) {
        let label = '';
        let isCustom = false;
        if (rec.reasonId === 'OTHER') {
          isCustom = true;
          label = (rec.customText && rec.customText.trim()) ? rec.customText.trim() : (rec.reasonLabel || 'อื่นๆ (ระบุเอง)');
        } else {
          label = cleanReasonLabel(rec.reasonLabel || rec.reasonId, rec.reasonId);
        }

        const groupKey = `${rec.reasonId}__${label}`;
        if (!groupMap.has(groupKey)) {
          groupMap.set(groupKey, {
            reasonId: rec.reasonId,
            reasonLabel: label,
            isCustom,
            totalQty: 0,
            lineCount: 0,
            soSet: new Set<string>(),
          });
        }

        const entry = groupMap.get(groupKey)!;
        const qty = Number(it.qty) || 0;
        entry.totalQty += qty;
        entry.lineCount += 1;
        totalResolvedQty += qty;

        const so = it.so || it.soNumber || it.orderNum || it.batchCode || '';
        if (so) {
          entry.soSet.add(so);
        }
      }
    }

    if (groupMap.size === 0) {
      return [];
    }

    const list = Array.from(groupMap.entries()).map(([key, data]) => {
      const soList = Array.from(data.soSet);
      const soColumns: string[][] = [];
      for (let i = 0; i < soList.length; i += 7) {
        soColumns.push(soList.slice(i, i + 7));
      }

      return {
        key,
        reasonId: data.reasonId,
        reasonLabel: data.reasonLabel,
        isCustom: data.isCustom,
        totalQty: data.totalQty,
        lineCount: data.lineCount,
        soCount: soList.length || 1,
        soList,
        soColumns,
        percentage: totalResolvedQty > 0 ? Math.round((data.totalQty / totalResolvedQty) * 1000) / 10 : 0,
      };
    }).sort((a, b) => b.totalQty - a.totalQty);

    return list.map((item, index) => {
      const shade = SKY_BLUE_PALETTE[index % SKY_BLUE_PALETTE.length];
      return {
        ...item,
        colorShade: shade.solid,
        gradientShade: shade.gradient,
      };
    });
  });

  /**
   * สรุปยอดรวมสำหรับส่วนสาเหตุการเปลี่ยนล็อต
   */
  readonly mismatchReasonSummaryTotal = computed(() => {
    const list = this.mismatchReasonBreakdown();
    const totalQty = list.reduce((sum, item) => sum + item.totalQty, 0);
    const totalLines = list.reduce((sum, item) => sum + item.lineCount, 0);
    const allSos = new Set<string>();
    list.forEach(item => item.soList.forEach(so => allSos.add(so)));
    return {
      totalReasons: list.length,
      totalQty,
      totalLines,
      totalSos: allSos.size,
    };
  });

  /**
   * Proportional split for states in the ratio barometer.
   */
  readonly matchBarSplit = computed(() => {
    const d = this.currentData();
    if (!d.totalQty || d.totalQty <= 0) {
      return { match: 0, qtyMismatch: 0, mismatch: 0, mismatchResolved: 0, mismatchUnresolved: 0, pending: 0 };
    }
    const match = (Math.max(0, d.matchedQty) / d.totalQty) * 100;
    const qtyMismatch = (Math.max(0, d.qtyMismatchedQty) / d.totalQty) * 100;
    const stats = this.mismatchReasonStats();
    const mismatchResolved = (Math.max(0, stats.resolvedQty) / d.totalQty) * 100;
    const mismatchUnresolved = (Math.max(0, stats.unresolvedQty) / d.totalQty) * 100;
    const mismatch = mismatchResolved + mismatchUnresolved;
    const pending = Math.max(0, 100 - match - qtyMismatch - mismatch);
    return { match, qtyMismatch, mismatch, mismatchResolved, mismatchUnresolved, pending };
  });

  /**
   * รูปแบบการแสดงผลกราฟ ('bar' = หลอดแนวนอน 100%, 'donut' = กราฟวงกลม)
   */
  readonly chartViewMode = signal<'bar' | 'donut'>(
    (() => {
      try {
        const saved = localStorage.getItem('barometer_chart_view_mode');
        return (saved === 'donut' || saved === 'bar') ? saved : 'bar';
      } catch {
        return 'bar';
      }
    })()
  );

  setChartViewMode(mode: 'bar' | 'donut'): void {
    this.chartViewMode.set(mode);
    try {
      localStorage.setItem('barometer_chart_view_mode', mode);
    } catch {
      // ignore
    }
  }

  /**
   * คำนวณค่าสำหรับวาด SVG Donut Chart (รัศมี r = 70, เส้นรอบวง C = 2 * PI * 70 ≈ 439.823)
   */
  readonly donutChartData = computed(() => {
    const split = this.matchBarSplit();
    const circumference = 2 * Math.PI * 70; // 439.8229715
    
    const matchLen = (split.match / 100) * circumference;
    const qtyMismatchLen = (split.qtyMismatch / 100) * circumference;
    const mismatchResolvedLen = (split.mismatchResolved / 100) * circumference;
    const mismatchUnresolvedLen = (split.mismatchUnresolved / 100) * circumference;
    const mismatchLen = (split.mismatch / 100) * circumference;
    const pendingLen = (split.pending / 100) * circumference;

    const matchOffset = 0;
    const qtyMismatchOffset = -matchLen;
    const mismatchResolvedOffset = -(matchLen + qtyMismatchLen);
    const mismatchUnresolvedOffset = -(matchLen + qtyMismatchLen + mismatchResolvedLen);
    const mismatchOffset = -(matchLen + qtyMismatchLen);
    const pendingOffset = -(matchLen + qtyMismatchLen + mismatchResolvedLen + mismatchUnresolvedLen);

    return {
      circumference,
      match: {
        len: matchLen,
        dashArray: `${matchLen} ${circumference}`,
        offset: matchOffset
      },
      qtyMismatch: {
        len: qtyMismatchLen,
        dashArray: `${qtyMismatchLen} ${circumference}`,
        offset: qtyMismatchOffset
      },
      mismatchResolved: {
        len: mismatchResolvedLen,
        dashArray: `${mismatchResolvedLen} ${circumference}`,
        offset: mismatchResolvedOffset
      },
      mismatchUnresolved: {
        len: mismatchUnresolvedLen,
        dashArray: `${mismatchUnresolvedLen} ${circumference}`,
        offset: mismatchUnresolvedOffset
      },
      mismatch: {
        len: mismatchLen,
        dashArray: `${mismatchLen} ${circumference}`,
        offset: mismatchOffset
      },
      pending: {
        len: pendingLen,
        dashArray: `${pendingLen} ${circumference}`,
        offset: pendingOffset
      }
    };
  });

  constructor() {
    // เมื่อมีการเปลี่ยนวันในหน้าเว็บ หรือมีการกดดึงข้อมูลใหม่จาก Header จะตรวจจับและดึงข้อมูลทันที
    effect(() => {
      const selectedIso = this.dateService.isoDate();
      const trigger = this.dateService.refreshTrigger();
      if (selectedIso) {
        this.fetchDataForDate(selectedIso);
      }
    });

    // Real-time SSE sync: ซิงค์สาเหตุทันทีเมื่อมีการกรอก/ล้างสาเหตุจากหน้า SO หรือ Browser อื่น
    effect(() => {
      const update = this.dateService.mismatchReasonsUpdated();
      if (!update) return;
      const curDate = this.currentDataDate || this.dateService.isoDate();
      if (curDate === update.date) {
        const next = update.reasons || {};
        this.mismatchReasons.set(next);
        try {
          localStorage.setItem(`plan_batch_reasons_${update.date}`, JSON.stringify(next));
        } catch {}
      }
    });
  }

  @HostListener('window:focus')
  onWindowFocus(): void {
    const cleanDate = this.currentDataDate || this.dateService.isoDate();
    if (cleanDate && !this.isLoading()) {
      this.loadReasons(cleanDate);
    }
  }

  private loadReasons(dateStr: string): void {
    const cleanDate = dateStr.includes('T') ? dateStr.split('T')[0] : dateStr.trim();
    try {
      const storageKey = `plan_batch_reasons_${cleanDate}`;
      const saved = localStorage.getItem(storageKey);
      if (saved) {
        this.mismatchReasons.set(JSON.parse(saved));
      }
    } catch {}

    this.http.get<any>(getApiUrl('/mismatch-reasons', { date: cleanDate })).subscribe({
      next: (res) => {
        // RACE-FIX: this side-fetch can land after the user has switched dates; without
        // the guard the previous date's reasons overwrote the new date's (wrong labels
        // in the table + reason popover). Same guard the main fetch already uses.
        const currentSelected = this.dateService.isoDate();
        if (currentSelected && currentSelected !== cleanDate) return;
        if (res && res.success && res.reasons) {
          this.mismatchReasons.set(res.reasons);
          try {
            localStorage.setItem(`plan_batch_reasons_${cleanDate}`, JSON.stringify(res.reasons));
          } catch {}
        }
      },
      error: () => {},
    });
  }

  fetchDataForDate(dateStr: string): void {
    const cleanDate = dateStr.includes('T') ? dateStr.split('T')[0] : dateStr.trim();
    this.isLoading.set(true);

    // หากเปลี่ยนวันที่: ให้รีเซ็ตค่าแสดงผลเก่าออกทันที เพื่อไม่ให้ข้อมูลของวันเดิมค้างอยู่บนหน้าจอ
    if (this.currentDataDate !== cleanDate) {
      this.currentData.set({ ...this.defaultMetrics });
      this.batchesList.set([]);
      this.mismatchDetailsList.set([]);
      this.mismatchReasons.set({});
      this.syncStatus.set(null);
      this.isFromCache.set(false);
    }

    const apiUrl = getApiUrl('/sync', { date: cleanDate });
    this.fetchDockSchedule(cleanDate);
    this.loadReasons(cleanDate);

    this.http.get<any>(apiUrl).subscribe({
      next: (res) => {
        // Race condition guard: หากผู้ใช้เปลี่ยนวันไปแล้ว ข้ามผลลัพธ์ของคำขอเดิม
        const currentSelected = this.dateService.isoDate();
        if (currentSelected && currentSelected !== cleanDate) {
          return;
        }

        this.isLoading.set(false);
        this.currentDataDate = cleanDate;
        this.syncStatus.set(res?.sources || null);
        this.isFromCache.set(Boolean(res?.fromCache));

        if (res && res.dashboard && res.dashboard.metrics) {
          const m = res.dashboard.metrics;
          this.currentData.set({
            totalSO: m.totalSO || 0,
            totalDO: m.totalDO || 0,
            totalQty: m.totalQty || 0,
            totalQtyCAR: m.totalQtyCAR || 0,
            totalQtyPAC: m.totalQtyPAC || 0,
            totalQtyOther: m.totalQtyOther || 0,
            totalSKU: m.totalSKU || 0,
            totalBatches: m.totalBatches || 0,
            totalLines: m.totalLines || 0,
            matchedLines: m.matchedLines || 0,
            qtyMismatchedLines: m.qtyMismatchedLines || 0,
            mismatchedLines: m.mismatchedLines || 0,
            pendingLines: m.pendingLines || 0,
            matchedQty: m.matchedQty || 0,
            matchedQtyCAR: m.matchedQtyCAR || 0,
            matchedQtyPAC: m.matchedQtyPAC || 0,
            qtyMismatchedQty: m.qtyMismatchedQty || 0,
            qtyMismatchedQtyCAR: m.qtyMismatchedQtyCAR || 0,
            qtyMismatchedQtyPAC: m.qtyMismatchedQtyPAC || 0,
            mismatchedQty: m.mismatchedQty || 0,
            mismatchedQtyCAR: m.mismatchedQtyCAR || 0,
            mismatchedQtyPAC: m.mismatchedQtyPAC || 0,
            pendingQty: m.pendingQty || 0,
            pendingQtyCAR: m.pendingQtyCAR || 0,
            pendingQtyPAC: m.pendingQtyPAC || 0,
            matchedPct: m.matchedPct || 0,
            qtyMismatchedPct: m.qtyMismatchedPct || 0,
            mismatchedPct: m.mismatchedPct || 0,
            pendingPct: m.pendingPct || 0,
            swapInPlan: m.swapInPlanCount || 0,
            swapOutPlan: m.swapOutPlanCount || 0,
          });

          if (Array.isArray(res.dashboard.batches)) {
            this.batchesList.set(res.dashboard.batches);
          } else {
            this.batchesList.set([]);
          }

          let rawSoBatches: any[] = [];
          if (Array.isArray(res.dashboard.soBatchDetails)) {
            rawSoBatches = res.dashboard.soBatchDetails.filter((it: any) => it.batchStatus === 'MISMATCH');
          } else if (Array.isArray(res.dashboard.mismatchedLines)) {
            rawSoBatches = res.dashboard.mismatchedLines;
          }
          this.mismatchDetailsList.set(rawSoBatches);
        } else {
          this.currentData.set({ ...this.defaultMetrics });
          this.batchesList.set([]);
          this.mismatchDetailsList.set([]);
        }
      },
      error: (err) => {
        const currentSelected = this.dateService.isoDate();
        if (currentSelected && currentSelected !== cleanDate) return;

        this.isLoading.set(false);
        this.currentDataDate = cleanDate;
        this.currentData.set({ ...this.defaultMetrics });
        this.batchesList.set([]);
        this.mismatchDetailsList.set([]);
        // This used to also do mismatchReasons.set({}) — but the reason map belongs to
        // loadReasons(), which fires as its own independent /mismatch-reasons request.
        // A hiccup on THIS request therefore wiped reasons that had loaded fine: the
        // reason chips/labels vanished from the table for data that was still on the
        // server, until a manual refresh. Its own error path handles its own signal.
        this.syncStatus.set(null);
        this.isFromCache.set(false);
        console.error(`[ERROR] [Frontend] เกิดข้อผิดพลาดในการดึงข้อมูลวันที่ "${cleanDate}":`, err);
      },
    });
  }

  selectSo(soNumber: string): void {
    const sel = typeof window !== 'undefined' ? window.getSelection()?.toString().trim() : '';
    if (sel && sel.length > 0) {
      // ผู้ใช้กำลังลากคลุมข้อความเพื่อก๊อปปี้ ไม่เปลี่ยนหน้า
      return;
    }
    this.router.navigate(['/so-batches'], { queryParams: { so: soNumber } });
  }

  /**
   * Percentage of `val` over `total`. `decimals` defaults to 0 so every existing
   * call site keeps printing whole numbers; the QTY share displays pass 1 to line
   * up with the one-decimal percentages the backend already sends.
   */
  getSharePct(val: number, total: number, decimals = 0): number {
    if (!total || total === 0) return 0;
    const factor = Math.pow(10, Math.max(0, decimals));
    return Math.round((Math.max(0, val) / total) * 100 * factor) / factor;
  }

  /**
   * ส่งออกรายงานแดชบอร์ดในรูปแบบ Excel (.xlsx) ที่คำนวณและจัดรูปแบบด้วย Python
   * โดยใช้ข้อมูลตามวันที่ที่เลือกในปฏิทิน
   */
  exportExcel(): void {
    const selectedIso = this.dateService.isoDate();
    const cleanDate = selectedIso
      ? (selectedIso.includes('T') ? selectedIso.split('T')[0] : selectedIso.trim())
      : new Date().toISOString().split('T')[0];

    this.isExporting.set(true);
    const exportUrl = getApiUrl('/export/excel', { date: cleanDate });

    this.http.get(exportUrl, { responseType: 'blob' }).subscribe({
      next: (blob) => {
        this.isExporting.set(false);
        const fileName = `Batch_Dashboard_Report_${cleanDate}.xlsx`;
        const blobUrl = window.URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = blobUrl;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        window.URL.revokeObjectURL(blobUrl);
      },
      error: (err) => {
        this.isExporting.set(false);
        console.error('[ERROR] [Frontend] Export Excel error:', err);
        alert('เกิดข้อผิดพลาดในการดาวน์โหลดรายงาน Excel กรุณาลองใหม่อีกครั้ง');
      },
    });
  }
}
