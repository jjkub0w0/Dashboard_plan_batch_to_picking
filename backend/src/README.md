# Backend โครงสร้าง (`src/`)

```
server.ts            จุดเริ่มต้น: process safety nets, listen 1726, warm dock cache
app.ts + routes/     Express + รวม route ทุก module ไว้ที่ api.routes.ts
controllers/         endpoint เดิม (dashboard) + risk-brief
services/            งานหลัก: sync/scheduler/data-loader/calculation/trend (data engine),
                     s3/sap/dock API (integrations), risk/yesterday-review, ai-agent
ai/                  [NEW] AI Chat ทั้งหมดอยู่ที่นี่:
                       ai.controller.ts        endpoint /api/ai/chat (ปิด thinking = เร็ว 8-20x, audit log)
                       ai-knowledge.service.ts system prompt ข้อมูลจริง + ZERO FABRICATION rules
                       ai-agent.service.ts     โหมด tool-calling (default ปิด, AI_AGENT=true เพื่อเปิด)
                       ดูรายละเอียดใน ai/README.md
config/ utils/ types/ config, date/http/logger/batch-labels, type รวม
```

งานภายนอก repo (Hermes): สคริปต์ LINE/mail/watchdog อยู่ที่
`%LOCALAPPDATA%/hermes/profiles/dashboard/scripts/` (cron 08:30, ทุกชั่วโมง :05, ทุก 10 นาที)
