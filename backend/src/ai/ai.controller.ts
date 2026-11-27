import { Request, Response } from 'express';
import fsp from 'fs/promises';
import path from 'path';
import { config } from '../config/config.js';
import { createLogger } from '../utils/logger.js';
import { normalizeDateParam } from '../utils/date.js';
import { aiKnowledgeService } from './ai-knowledge.service.js';
import { runAgentChat } from './ai-agent.service.js';

const log = createLogger('ai-controller');

/**
 * Audit log ของ AI Chat (JSONL ต่อบรรทัด) — ผู้ใช้สั่ง 2568-11-17:
 * เก็บ "คำถาม + คำตอบ + ช่องทาง + tool ที่เรียก + เวลา" ไว้ตรวจสอบย้อนหลัง
 * และใช้พัฒนา agent ต่อ (ไฟล์โตช้า, append-only, ตัดข้อความยาวเกิน 1,500 ตัว)
 */
const CHAT_LOG_DIR = path.join(path.dirname(config.snapshotsDir), 'logs');
const CHAT_LOG_FILE = path.join(CHAT_LOG_DIR, 'ai_chat_log.jsonl');
let chatLogReady = false;

async function writeChatAudit(entry: Record<string, unknown>): Promise<void> {
  try {
    if (!chatLogReady) {
      await fsp.mkdir(CHAT_LOG_DIR, { recursive: true });
      chatLogReady = true;
    }
    await fsp.appendFile(CHAT_LOG_FILE, JSON.stringify(entry) + '\n', 'utf-8');
  } catch (e: any) {
    log.warn('เขียน audit log AI Chat ไม่ได้:', e?.message); // ห้ามทำให้ chat ล้มเพราะ log
  }
}

function clip(s: unknown, max = 1500): string {
  const t = String(s ?? '');
  return t.length > max ? t.slice(0, max) + '…[ตัด]' : t;
}

/**
 * Guard a number that arrived from req.body before it is forwarded upstream.
 * Non-numbers and non-finite values fall back (same rule the old inline ternary
 * used), and anything out of range is pulled to the edge rather than rejected — a
 * client sending an odd temperature should still get an answer, not a 400.
 */
function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function resolveChatCompletionsUrl(inputUrl: string): string {
  let url = (inputUrl || '').trim().replace(/\/+$/, '');
  if (!url) {
    return 'http://192.168.11.133:8000/v1/chat/completions';
  }

  // Remove any accidental duplicate /chat occurrences
  url = url.replace(/\/chat\/chat/g, '/chat');

  if (url.endsWith('/chat/completions')) {
    return url;
  }
  if (url.endsWith('/chat')) {
    return `${url}/completions`;
  }
  if (url.endsWith('/v1')) {
    return `${url}/chat/completions`;
  }
  if (!url.includes('/v1')) {
    return `${url}/v1/chat/completions`;
  }
  return `${url}/chat/completions`;
}

export class AiController {
  /** circuit breaker: ถ้า vLLM ไม่รองรับ tools จะไม่ลองใหม่จนกว่าจะครบเวลา */
  private static agentCooldownUntil = 0;

  private static agentEnabledFor(endpoint: string): boolean {
    if (!config.ai.agent) return false;
    // agent ใช้ได้เฉพาะ endpoint ของเราเอง (LAN vLLM) และต้องพ้น cooldown แล้ว
    return Date.now() >= AiController.agentCooldownUntil
      && /192\.168\.|127\.0\.0\.1|localhost/.test(endpoint);
  }

  /**
   * GET /api/ai/config
   * ส่งคืนค่า Config ของ AI Local (Base_URL, Model) จาก backend/.env
   */
  getConfig = (req: Request, res: Response) => {
    try {
      res.json({
        success: true,
        baseUrl: config.ai.baseUrl,
        // (privacy) ไม่ส่งชื่อ model ให้ browser แสดง — backend ใช้ค่าจาก .env เอง
        model: '',
        hasApiKey: Boolean(config.ai.apiKey),
        provider: 'vLLM Local AI'
      });
    } catch (err: any) {
      log.error('Failed to get AI config:', err);
      res.status(500).json({ success: false, error: err?.message || 'Failed to get AI config' });
    }
  };

  /**
   * POST /api/ai/chat
   * ส่งคำขอสนทนาไปยัง AI Local (Base_URL จาก .env หรือกำหนดเอง)
   * ผสาน Base/System Prompt อัจฉริยะที่อ่านข้อมูลจาก snapshots ทั้งหมดและโมเดลการทำนาย
   */
  chat = async (req: Request, res: Response) => {
    // NOTE: customBaseUrl/customApiKey ถูกถอดออกถาวร (ปิด SSRF — browser สั่งให้
    // server ยิง URL ใดก็ได้) — endpoint/key/model ใช้จาก backend/.env เท่านั้น
    const { messages, temperature, max_tokens, currentDate } = req.body;

    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ success: false, error: 'messages array is required' });
    }

    const completionsEndpoint = resolveChatCompletionsUrl(config.ai.baseUrl || 'http://192.168.11.133:8000/v1');
    const targetApiKey = config.ai.apiKey;
    const targetModel = config.ai.model || 'qwen3.8';

    // 1. สกัดคำถามล่าสุดจากผู้ใช้และระบุวันที่กำลังเปิดดู
    const lastUserMsg = [...messages].reverse().find((m: any) => m.role === 'user')?.content || '';
    // validate แบบเดียวกับ dateGuard (POST body ไม่ผ่าน middleware) —
    // กัน path traversal ผ่าน currentDate (ค่าถูกเอาไปต่อ path snapshot .json ตรงๆ)
    let activeDate: string;
    try {
      activeDate = currentDate ? normalizeDateParam(currentDate) : new Date().toISOString().slice(0, 10);
    } catch {
      return res.status(400).json({ success: false, error: 'currentDate must be YYYY-MM-DD' });
    }
    const auditBase = {
      // เวลาไทย (ISO +07:00) — ง่ายต่อการตรวจสอบแบบไม่ต้องบวกชั่วโมง
      ts: new Date(Date.now() + 7 * 3_600_000).toISOString().replace('Z', '+07:00'),
      ip: req.ip || req.socket?.remoteAddress || '',
      activeDate,
      question: clip(lastUserMsg),
    };

    // 1.5 AI Agent mode (tool-calling) — โมเดลเรียก API จริงเอง ตัวเลขไม่ถูกแต่ง
    //     พัง/ปิด (AI_AGENT=false) -> flow เดิมด้านล่าง (knowledge prompt) อัตโนมัติ
    if (AiController.agentEnabledFor(completionsEndpoint)) {
      try {
        const agent = await runAgentChat({
          endpoint: completionsEndpoint,
          apiKey: targetApiKey,
          model: targetModel,
          messages,
          temperature,
          activeDate,
        });
        log.info(`[agent] ตอบสำเร็จ: ${agent.toolCalls} tools, ${agent.ms}ms`);
        void writeChatAudit({ ...auditBase, via: 'agent', ms: agent.ms, toolCalls: agent.toolCalls, toolNames: agent.toolNames, answer: clip(agent.answer) });
        return res.json({ success: true, content: agent.answer, via: 'agent' });
      } catch (err: any) {
        const msgTxt = String(err?.message || '');
        void writeChatAudit({ ...auditBase, via: 'agent-fallback', fallbackReason: clip(msgTxt, 300) });
        // ถ้า server ไม่รองรับ tools จริง -> circuit breaker 10 นาที กันหน่วงทุก request
        if (/HTTP 400|not support|tool|invalid/i.test(msgTxt)) {
          AiController.agentCooldownUntil = Date.now() + 10 * 60_000;
          log.warn(`[agent] ไม่รองรับ/ผิดรูป (${msgTxt.slice(0, 120)}) — สลับใช้โหมดเดิมชั่วคราว 10 นาที`);
        } else {
          log.warn(`[agent] ไม่สำเร็จ (${msgTxt.slice(0, 120)}) — fallback โหมดเดิมรอบนี้`);
        }
      }
    }

    // 2. สร้าง System Prompt พื้นฐานจากข้อมูลใน snapshots ทั้งหมด + โมเดลทำนาย
    let knowledgePrompt = '';
    try {
      knowledgePrompt = await aiKnowledgeService.buildComprehensiveSystemPrompt(lastUserMsg, activeDate);
    } catch (e: any) {
      log.warn('Could not build comprehensive prompt, using fallback:', e?.message);
      knowledgePrompt = 'คุณคือผู้ช่วย AI อัจฉริยะสำหรับระบบ Plan Batch to Picking';
    }

    // 3. รวม System Prompt เข้าไปใน outgoingMessages โดยใส่ใน system role เพียงจุดเดียว
    // ไม่ duplicate เข้า user message อีก เพื่อลด Token ลง >50% และเปิดทางให้ vLLM ทำ Prefix Caching ได้
    const recentMessages = messages.slice(-6).map((m: any) => ({ ...m }));
    const systemIdx = recentMessages.findIndex((m: any) => m.role === 'system');

    if (systemIdx >= 0) {
      const existingContent = recentMessages[systemIdx].content || '';
      recentMessages[systemIdx].content = `${knowledgePrompt}\n\n---\n### คำสั่งเฉพาะเพิ่มเติม:\n${existingContent}`;
    } else {
      recentMessages.unshift({
        role: 'system',
        content: knowledgePrompt
      });
    }

    const outgoingMessages = recentMessages;

    log.info(`Sending chat completion to ${completionsEndpoint} (model: ${targetModel}, msgs: ${outgoingMessages.length})`);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json'
    };
    if (targetApiKey) {
      headers['Authorization'] = `Bearer ${targetApiKey}`;
    }

    log.info(`[chat] Q: ${clip(lastUserMsg, 120)} | วันที่ที่ดู: ${activeDate}`);
    const tLegacy = Date.now();
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 120000); // 120s timeout

      const aiResponse = await fetch(completionsEndpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: targetModel,
          messages: outgoingMessages,
          // CLAMP: both values come straight from req.body and were forwarded
          // untouched. {"max_tokens":1000000000} is a cheap denial-of-service on the
          // one shared vLLM box - the 120s abort below only stops US waiting, the
          // upstream generation keeps burning the GPU other people's questions need.
          temperature: clampNumber(temperature, 0, 2, 0.3),
          max_tokens: clampNumber(max_tokens, 1, 8192, 8192),
          // Qwen บน vLLM เปิด thinking ไว้ก่อน -> คิดในใจยาวชน max_tokens ทุกคำถาม
          // (วัดจริง: 83.6 วิตอนเปิด vs 4.9 วิตอนปิด ทั้งที่คำตอบตรงข้อมูลเดียวกัน)
          // งานนี้เป็นการ "คัดลอกตัวเลขที่ระบบคำนวณไว้ให้" ไม่ใช่โจทย์ reasoning -> ปิดไว้
          // ตั้ง AI_THINKING=true ใน .env ถ้านาคตอยากเปิดเทียบ
          ...(String(process.env.AI_THINKING || '').toLowerCase() !== 'true'
            ? { chat_template_kwargs: { enable_thinking: false } }
            : {})
        }),
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      if (!aiResponse.ok) {
        const errorText = await aiResponse.text();
        log.error(`AI Server returned error ${aiResponse.status}: ${errorText}`);
        void writeChatAudit({ ...auditBase, via: 'legacy', ms: Date.now() - tLegacy, error: `HTTP ${aiResponse.status}`, detail: clip(errorText, 300) });
        // The full upstream body is already in the log and the chat audit above.
        // ECHO-FIX: it used to be concatenated into the response too, which handed any
        // caller (see the CORS '*' / no-auth notes) vLLM's own error text - that often
        // carries model paths, served-model names and queue/config detail, none of
        // which an operator's chat bubble needs.
        return res.status(502).json({
          success: false,
          error: `AI Server ตอบกลับมาเป็นข้อผิดพลาด (${aiResponse.status}) — กรุณาลองใหม่ หรือติดต่อผู้ดูแลระบบ`
        });
      }

      const data: any = await aiResponse.json();
      let content = data.choices?.[0]?.message?.content || '';

      // จัดการกรณีที่โมเดลใช้โทเคนไปกับการคิด (reasoning) จนหมด หรือ content ส่งมาเป็นค่าว่าง
      if (!content || content.trim() === '') {
        log.warn('AI response content is empty. Checking reasoning or fallback.');
        const isPredict7Days = /ทำนาย|คาดการณ์|forecast|predict/i.test(lastUserMsg) && /7\s*วัน|สัปดาห์/i.test(lastUserMsg);
        if (isPredict7Days) {
          content = await aiKnowledgeService.getSevenDayForecastMarkdown(activeDate);
        } else if (data.choices?.[0]?.message?.reasoning) {
          const reasoningText = data.choices[0].message.reasoning;
          // ตรวจสอบว่าใน reasoning มีตาราง Markdown หรือข้อความสรุปหรือไม่
          const mdTableMatch = reasoningText.match(/(\|.+?\|\n\|[-:| ]+\|\n(?:\|.+?\|\n?)+)/s);
          if (mdTableMatch) {
            content = mdTableMatch[1].trim();
          }
        }

        // หากยังคงว่างอยู่ ให้จัดส่งข้อความสรุปช่วยเหลือแทนที่จะส่งค่าว่าง
        if (!content || content.trim() === '') {
          content = 'ขออภัยครับ ขณะนี้ระบบประมวลผลคำตอบใช้เวลานานเกินกำหนด กรุณาระบุคำถามที่เจาะจงหรือลองใหม่อีกครั้ง';
        }
      }

      res.json({
        success: true,
        content,
        // (privacy) ไม่ส่งชื่อ model / raw body กลับให้ browser — ผู้ใช้สั่งไม่ให้แสดง
        // ตัวเชื่อมต่อ qwen ที่เชื่อมอยู่ (ค่าจริงอยู่แค่ backend/.env + log server)
      });
      void writeChatAudit({ ...auditBase, via: 'legacy', ms: Date.now() - tLegacy, promptSource: knowledgePrompt ? 'knowledge' : 'fallback', answer: clip(content) });
    } catch (err: any) {
      log.error('AI chat request failed:', err);
      const isTimeout = err?.name === 'AbortError';
      void writeChatAudit({ ...auditBase, via: 'legacy', ms: Date.now() - tLegacy, error: isTimeout ? 'timeout-120s' : clip(err?.message, 300) });
      res.status(500).json({
        success: false,
        error: isTimeout
          ? 'การประมวลผลของ AI เกินเวลาที่กำหนด (Timeout 120s)'
          : (err?.message || 'ไม่สามารถเชื่อมต่อไปยัง AI Local Server ได้')
      });
    }
  };
}

export const aiController = new AiController();
