import { Component, inject, computed } from '@angular/core';
import { DateFilterService } from '../../services/date-filter.service';
import { RiskBriefService } from '../../services/risk-brief.service';

/**
 * หน้า Morning Risk Brief — "ก่อนรถออก วันนี้ต้องกำชับอะไร"
 * ตัวเลขทุกตัวจาก /api/risk-brief (คำนวณ deterministic) — หน้านี้แค่วาดตาราง
 */
@Component({
  selector: 'app-risk-brief',
  standalone: true,
  template: `
    <div class="risk-page">
      <div class="risk-head">
        <div>
          <h1>☕ Morning Risk Brief</h1>
          <p class="sub">ประเมินความเสี่ยง "หยิบผิดล็อต" ของแผนวันนี้ จากสถิติ {{ brief()?.lookbackDays ?? 28 }} วันย้อนหลัง — อ่านก่อนรถออก เพื่อกำชับถูกจุด</p>
        </div>
        <button class="reload-btn" (click)="reload()" [disabled]="risk.loading()">
          {{ risk.loading() ? 'กำลังคำนวณ...' : 'คำนวณใหม่' }}
        </button>
      </div>

      @if (risk.loading() && !brief()) {
        <div class="state-box">กำลังคำนวณความเสี่ยงจากข้อมูลย้อนหลัง...</div>
      }
      @if (risk.error() && !brief()) {
        <div class="state-box error">⚠️ {{ risk.error() }}</div>
      }

      @if (brief(); as b) {
        <div class="kpi-row">
          <div class="kpi-card warn">
            <div class="kpi-num">{{ b.forecastMismatchPct }}%</div>
            <div class="kpi-lbl">forecast จะหยิบพลาดวันนี้ (~{{ b.expectedMismatchQty.toLocaleString('th-TH') }} ชิ้น)</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-num">{{ b.highRiskLines }}</div>
            <div class="kpi-lbl">รายการเสี่ยงสูง (จาก {{ b.totalLines.toLocaleString('th-TH') }} รายการวันนี้)</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-num">{{ b.baselinePct }}%</div>
            <div class="kpi-lbl">หยิบผิดเฉลี่ย {{ b.lookbackDays }} วันที่ผ่านมา (อดีต)</div>
          </div>
        </div>

        <div class="narrative-card">
          <span class="nar-tag">สรุป</span> {{ b.narrative }}
          @if (b.dowNote) { <div class="nar-dow">📅 {{ b.dowNote }}</div> }
        </div>

        <div class="grid-2">
          <section class="panel">
            <h2>🔴 SKU ที่ต้องกำกับการหยิบ</h2>
            <table>
              <thead><tr><th>SKU</th><th class="n">วันนี้</th><th class="n">forecast พลาดวันนี้</th><th class="n">สถิติอดีต (พลาด/ทั้งหมด)</th></tr></thead>
              <tbody>
                @for (s of b.topSkus; track s.sku) {
                  <tr>
                    <td>{{ s.sku }}@if (s.topProvince) { <span class="prov">📍{{ s.topProvince }}</span> }</td>
                    <td class="n">{{ s.linesToday }}</td>
                    <td class="n"><span class="rate" [class.hot]="s.riskScore >= 0.5" [class.warm]="s.riskScore >= 0.35 && s.riskScore < 0.5">~{{ forecastPct(s) }}%</span></td>
                    <td class="n">{{ s.histMismatch.toLocaleString('th-TH') }} / {{ s.histTotal.toLocaleString('th-TH') }}</td>
                  </tr>
                }
              </tbody>
            </table>
          </section>

          <section class="panel">
            <h2>🚚 สายส่งที่ควรสุ่มเช็คก่อนรถออก</h2>
            <table>
              <thead><tr><th>Trip</th><th class="n">รายการ</th><th class="n">ชิ้นคาดพลาด</th><th>SKU หลักที่เสี่ยง</th></tr></thead>
              <tbody>
                @for (t of b.topTrips; track t.trip) {
                  <tr>
                    <td>{{ t.trip }}</td>
                    <td class="n">{{ t.lines }}</td>
                    <td class="n">~{{ t.expectedMismatchQty.toLocaleString('th-TH') }}</td>
                    <td class="skus">{{ t.topSkus.join(', ') || '-' }}</td>
                  </tr>
                }
              </tbody>
            </table>
          </section>
        </div>

        <p class="footnote">
          * ตัวเลขทุกตัวนับจากสถิติการหยิบจริงย้อนหลัง — AI เรียบเรียงเฉพาะข้อความสรุป
          ({{ b.narrativeSource === 'llm' ? 'เรียบเรียงโดย AI' : 'เรียบเรียงโดยระบบ' }}) · สร้าง {{ bkkTime(b.generatedAt) }} น. ·
          ทดสอบกับข้อมูลจริงย้อนหลัง 41 วัน: รายการที่ระบบเตือน พลาดจริง ~58% เทียบเฉลี่ยรวม ~34% (แม่นขึ้น 1.7 เท่า)
        </p>
      }
    </div>
  `,
  styles: [`
    .risk-page { display: flex; flex-direction: column; gap: 16px; }
    .risk-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
    h1 { margin: 0; font-size: 1.4rem; color: #064e3b; }
    .sub { margin: 4px 0 0; color: #475569; font-size: 0.875rem; }
    .reload-btn { background: #047857; color: #fff; border: 1px solid #10b981; border-radius: 8px; padding: 8px 16px; font-weight: 600; cursor: pointer;
      &:hover:not(:disabled) { background: #059669; } &:disabled { opacity: .6; cursor: default; } }
    .state-box { background: #f8fafc; border: 1px dashed #cbd5e1; border-radius: 12px; padding: 28px; text-align: center; color: #64748b;
      &.error { border-color: #fca5a5; color: #b91c1c; background: #fef2f2; } }
    .kpi-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
    .kpi-card { background: linear-gradient(160deg, #ecfdf5, #f0fdf4); border: 1px solid #a7f3d0; border-radius: 12px; padding: 14px 16px;
      &.warn { background: linear-gradient(160deg, #fffbeb, #fef3c7); border-color: #fcd34d; }
      .kpi-num { font-size: 1.7rem; font-weight: 800; color: #065f46; }
      &.warn .kpi-num { color: #b45309; }
      .kpi-lbl { font-size: .78rem; color: #475569; margin-top: 2px; } }
    .narrative-card { background: #f0fdfa; border: 1px solid #99f6e4; border-radius: 12px; padding: 14px 16px; font-size: .9rem; color: #134e4a; line-height: 1.6;
      .nar-tag { display: inline-block; background: #0d9488; color: #fff; border-radius: 6px; font-size: .7rem; font-weight: 700; padding: 2px 8px; margin-right: 8px; }
      .nar-dow { margin-top: 6px; color: #6d28d9; font-size: .8rem; } }
    .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px;
      @media (max-width: 980px) { grid-template-columns: 1fr; } }
    .panel { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px 16px; overflow-x: auto;
      h2 { margin: 0 0 10px; font-size: 1rem; color: #0f172a; }
      table { width: 100%; border-collapse: collapse; font-size: .82rem; }
      th { text-align: left; color: #64748b; font-size: .72rem; text-transform: uppercase; padding: 6px 8px; border-bottom: 2px solid #e2e8f0; }
      td { padding: 7px 8px; border-bottom: 1px solid #f1f5f9; color: #1e293b; vertical-align: top; }
      .n { text-align: right; white-space: nowrap; }
      td:first-child { white-space: nowrap; }
      .prov { display: block; color: #94a3b8; font-size: .72rem; }
      .skus { color: #475569; font-size: .76rem; }
      .rate { font-weight: 700; color: #475569; &.warm { color: #d97706; } &.hot { color: #dc2626; } } }
    .footnote { color: #94a3b8; font-size: .72rem; margin: 0; }
  `],
})
export class RiskBriefComponent {
  readonly risk = inject(RiskBriefService);
  readonly dateService = inject(DateFilterService);

  readonly brief = computed(() => this.risk.brief());

  /** forecast % พลาดวันนี้ของ SKU (riskScore 0..1 ของบรรทัดนั้นวันนี้) */
  forecastPct(s: { riskScore: number }): number {
    return Math.round(s.riskScore * 100);
  }

  /** ISO (UTC) -> "HH:mm" เวลาไทย */
  bkkTime(iso: string): string {
    try {
      return new Date(iso).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Bangkok' });
    } catch { return iso.slice(11, 16); }
  }

  constructor() {
    // โหลดตอนเปิดหน้า (ใช้ snapshot cache ของ backend — ไม่ถล่ม SAP/S3)
    // DATE-FIX: load() without an argument makes the backend answer for ITS today, so
    // opening this page after picking another date showed today's brief while every
    // other page showed the selected date. reload() already passed the date correctly.
    this.risk.load(this.dateService.isoDate());
  }

  reload(): void {
    this.risk.load(this.dateService.isoDate(), true);
  }
}
