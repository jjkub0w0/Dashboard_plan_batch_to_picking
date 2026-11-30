# AI Chat (`src/ai`) — ระบบ AI ทั้งหมดอยู่ที่เดียว

| ไฟล์ | หน้าที่ |
|---|---|
| `ai.controller.ts` | ENDPOINT `/api/ai/chat` — เลือกโหมด (agent/legacy), ส่งไป vLLM (ปิด thinking = เร็ว 8-20x), audit log |
| `ai-knowledge.service.ts` | สร้าง system prompt จากข้อมูลจริง: snapshot, precomputed_aggregates, dock 7 วัน, trip watch + **ZERO FABRICATION rules** (โมเดลคัดลอกตัวเลขเท่านั้น ห้ามคำนวณเอง) |
| `ai-agent.service.ts` | โหมด tool-calling (ปิดไว้โดย.default, เปิดด้วย AI_AGENT=true) |

กฎสำคัญ: ตัวเลขทุกตัวที่ AI ตอบ ต้องมาจากบล็อกที่ระบบคำนวณไว้ให้ใน prompt เท่านั้น
