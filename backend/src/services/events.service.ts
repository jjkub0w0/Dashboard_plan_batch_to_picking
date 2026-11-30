import { Response } from 'express';
import { createLogger } from '../utils/logger.js';

const log = createLogger('events');

export interface DataUpdateEvent {
  type: 'DATA_SYNC_COMPLETED';
  date: string;
  isDataChanged: boolean;
  timestamp: number;
}

/** เหตุการณ์แจ้งเตือนช่วงเช้า: brief ความเสี่ยงหยิบผิดล็อตของวันนี้พร้อมแล้ว */
export interface RiskBriefEvent {
  type: 'RISK_BRIEF_READY';
  date: string;
  expectedMismatchQty: number;
  highRiskLines: number;
  baselinePct: number;
  timestamp: number;
}

/** เหตุการณ์แจ้งเตือน: มีการอัปเดตสาเหตุเปลี่ยนล็อต (เช่น เลือกสาเหตุ, แก้ไขข้อความ, ล้างเป็นไม่ระบุ) */
export interface MismatchReasonsUpdateEvent {
  type: 'MISMATCH_REASONS_UPDATED';
  date: string;
  reasons: Record<string, any>;
  timestamp: number;
}

export class EventsService {
  private clients = new Set<Response>();

  constructor() {
    // ส่ง Ping Keep-Alive ทุกๆ 25 วินาที เพื่อไม่ให้ Proxy/Firewall ตัดการเชื่อมต่อ SSE
    // unref(): the interval must not be the reason a closing process stays alive.
    setInterval(() => {
      this.sendKeepAlive();
    }, 25000).unref();
  }

  /**
   * Single guarded write path for every outbound SSE frame.
   *
   * WRITE-FIX: each of the four broadcast loops used to carry its own copy of this
   * try/catch, while addClient()'s welcome frame wrote unprotected - and a throw
   * here is not a dropped frame: this process treats uncaughtException as a reason
   * to shut down gracefully (server.ts), so one unlucky write to a socket that died
   * at that exact moment would have taken the backend down for every user, not just
   * the tab that disconnected. Most socket deaths surface asynchronously instead of
   * as a throw, so this guard is rarely what saves us - the point of the helper is
   * that no call site can forget it (or differ from the others) again.
   *
   * Removing the client from the set is safe to do while a broadcast loop is
   * iterating it: a Set iterator never revisits a dropped entry and does not
   * invalidate on deletion of the current one.
   */
  private writeSafely(client: Response, message: string): void {
    try {
      client.write(message);
    } catch {
      this.clients.delete(client);
    }
  }

  /** broadcast one frame to every connected client */
  private broadcast(message: string): void {
    for (const client of this.clients) this.writeSafely(client, message);
  }

  /**
   * เพิ่ม client SSE เข้าสู่ระบบ
   */
  public addClient(res: Response): void {
    this.clients.add(res);
    log.info(`Client เชื่อมต่อ SSE สำเร็จ (จำนวน Client ปัจจุบัน: ${this.clients.size})`);

    // ส่งข้อความต้อนรับยืนยันการเชื่อมต่อ
    this.writeSafely(res, `data: ${JSON.stringify({ type: 'CONNECTED', message: 'SSE Connection Established' })}\n\n`);
  }

  /**
   * ลบ client ออกเมื่อตัดการเชื่อมต่อ
   */
  public removeClient(res: Response): void {
    this.clients.delete(res);
  }

  /**
   * ส่ง Keep-Alive Ping
   */
  private sendKeepAlive(): void {
    if (this.clients.size === 0) return;
    this.broadcast(': ping\n\n');
  }

  /**
   * กระจายแจ้งเตือนเหตุการณ์ไปยังทุก Client ที่เชื่อมต่ออยู่
   */
  public broadcastDataUpdate(date: string, isDataChanged: boolean): void {
    const eventData: DataUpdateEvent = {
      type: 'DATA_SYNC_COMPLETED',
      date,
      isDataChanged,
      timestamp: Date.now(),
    };

    const message = `data: ${JSON.stringify(eventData)}\n\n`;
    log.info(`บรอดแคสต์แจ้งเตือนข้อมูลอัปเดต (${date}, changed=${isDataChanged}) ไปยัง ${this.clients.size} clients`);
    this.broadcast(message);
  }

  /**
   * แจ้งช่วงเช้า: Morning Risk Brief ของวันนี้พร้อมแล้ว (header จะเด้ง badge)
   */
  public broadcastRiskBrief(brief: { date: string; expectedMismatchQty: number; highRiskLines: number; baselinePct: number }): void {
    const eventData: RiskBriefEvent = { type: 'RISK_BRIEF_READY', ...brief, timestamp: Date.now() };
    const message = `data: ${JSON.stringify(eventData)}\n\n`;
    log.info(`บรอดแคสต์ RISK_BRIEF_READY (${brief.date}) ไปยัง ${this.clients.size} clients`);
    this.broadcast(message);
  }

  /**
   * กระจายแจ้งเตือนเมื่อมีการบันทึกหรือเปลี่ยนแปลงสาเหตุเปลี่ยนล็อต
   */
  public broadcastReasonsUpdate(date: string, reasons: Record<string, any>): void {
    const eventData: MismatchReasonsUpdateEvent = {
      type: 'MISMATCH_REASONS_UPDATED',
      date,
      reasons,
      timestamp: Date.now(),
    };
    const message = `data: ${JSON.stringify(eventData)}\n\n`;
    log.info(`บรอดแคสต์ MISMATCH_REASONS_UPDATED (${date}, count=${Object.keys(reasons || {}).length}) ไปยัง ${this.clients.size} clients`);
    this.broadcast(message);
  }
}

export const eventsService = new EventsService();
