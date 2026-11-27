import { Injectable, signal, computed } from '@angular/core';
import { getApiUrl } from '../config/api.config';

/**
 * Morning Risk Brief — ตัวกลางระหว่างหน้า UI กับ /api/risk-brief
 * ตัวเลขทั้งหมดคำนวณจาก backend (deterministic) — ฝั่งนี้แค่วาด
 */
export interface RiskSkuItem {
  sku: string;
  linesToday: number;
  riskQty: number;
  histMismatch: number;
  histTotal: number;
  histRatePct: number;
  riskScore: number;
  topProvince?: string;
}

export interface RiskTripItem {
  trip: string;
  lines: number;
  totalQty: number;
  expectedMismatchQty: number;
  riskScore: number;
  topSkus: string[];
}

export interface RiskBrief {
  date: string;
  generatedAt: string;
  lookbackDays: number;
  baselinePct: number;
  totalLines: number;
  scoredLines: number;
  expectedMismatchQty: number;
  forecastMismatchPct: number;
  highRiskLines: number;
  topSkus: RiskSkuItem[];
  topTrips: RiskTripItem[];
  dowNote?: string;
  narrative: string;
  narrativeSource: 'llm' | 'template';
  markdown: string;
}

@Injectable({ providedIn: 'root' })
export class RiskBriefService {
  readonly brief = signal<RiskBrief | null>(null);
  readonly loading = signal<boolean>(false);
  readonly error = signal<string | null>(null);

  /** ตั้งเมื่อได้รับ SSE RISK_BRIEF_READY จาก backend (เช้าวันใหม่) */
  readonly morningAlert = signal<RiskBrief | null>(null);
  private alertClearTimer?: any;

  readonly hasBrief = computed(() => this.brief() !== null);

  /** dismiss เอง (ปุ่มปิดบน chip) */
  dismissMorningAlert(): void {
    this.morningAlert.set(null);
    if (this.alertClearTimer) { clearTimeout(this.alertClearTimer); this.alertClearTimer = undefined; }
  }

  /** เรียกโดย SSE handler — เด้ง chip เตือนบน header เมื่อบrief ใหม่โหลดสำเร็จ */
  onRiskBriefReady(): void {
    this.pendingAlert = true;
    this.load();
  }
  private pendingAlert = false;

  /** โหลด brief ของวันที่ระบุ (ไม่ระบุ = วันนี้ตาม backend) */
  load(dateIso?: string, force = false): void {
    this.loading.set(true);
    this.error.set(null);
    const clean = dateIso && dateIso.includes('T') ? dateIso.split('T')[0] : dateIso;
    const url = getApiUrl('/risk-brief', { date: clean, force: force ? 'true' : undefined });

    fetch(url)
      .then((res) => res.json())
      .then((data) => {
        if (data && data.success && data.data) {
          this.brief.set(data.data as RiskBrief);
          if (this.pendingAlert) {
            this.pendingAlert = false;
            this.morningAlert.set(data.data as RiskBrief);
            if (this.alertClearTimer) clearTimeout(this.alertClearTimer);
            // chip อยู่ 10 นาทีแล้วค่อยเงียบ (ข้อมูลยังดูต่อได้ที่หน้า risk-brief)
            this.alertClearTimer = setTimeout(() => this.morningAlert.set(null), 600_000);
          }
        } else {
          this.error.set(data?.error || 'ไม่สามารถสร้าง Morning Risk Brief ได้');
          this.brief.set(null);
          this.pendingAlert = false;
        }
      })
      .catch((e) => {
        this.error.set(e?.message || 'เชื่อมต่อ backend ไม่สำเร็จ');
        this.brief.set(null);
      })
      .finally(() => this.loading.set(false));
  }
}
