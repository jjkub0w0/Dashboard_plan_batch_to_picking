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

  /**
   * เรียกโดย SSE handler — เด้ง chip เตือนบน header เมื่อบrief ใหม่โหลดสำเร็จ
   *
   * DATE-FIX: this used to call load() with no date, which omits the ?date= param and
   * makes the backend answer for ITS today — then `brief.set(...)` replaced whatever
   * brief the operator was looking at. The page shows no date of its own, so an
   * operator reading 2026-11-25 silently got 2026-11-26's numbers while every other
   * page still showed the 25th. The caller (DateFilterService, which owns the selected
   * date) now passes it; the date is a parameter rather than an injected service
   * because DateFilterService already injects this one.
   */
  onRiskBriefReady(dateIso?: string): void {
    this.pendingAlert = true;
    this.load(dateIso);
  }
  private pendingAlert = false;
  private reqSeq = 0;

  /** โหลด brief ของวันที่ระบุ (ไม่ระบุ = วันนี้ตาม backend) */
  load(dateIso?: string, force = false): void {
    this.loading.set(true);
    this.error.set(null);
    const clean = dateIso && dateIso.includes('T') ? dateIso.split('T')[0] : dateIso;
    const url = getApiUrl('/risk-brief', { date: clean, force: force ? 'true' : undefined });

    // RACE-FIX: only the newest request may write the signals. Switching dates twice
    // quickly used to let the first (older) reply land on top of the second.
    const seq = ++this.reqSeq;

    fetch(url)
      .then((res) => res.json())
      .then((data) => {
        if (seq !== this.reqSeq) return;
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
        if (seq !== this.reqSeq) return;
        this.error.set(e?.message || 'เชื่อมต่อ backend ไม่สำเร็จ');
        this.brief.set(null);
        // ALERT-FIX: the "success:false" branch above already reset pendingAlert, but
        // this one did not. A RISK_BRIEF_READY that landed during a backend blip left
        // the flag armed, so the next unrelated action (pressing "คำนวณใหม่" hours
        // later) popped the "brief เช้าพร้อมแล้ว" chip for an event long since consumed.
        this.pendingAlert = false;
      })
      .finally(() => { if (seq === this.reqSeq) this.loading.set(false); });
  }
}
