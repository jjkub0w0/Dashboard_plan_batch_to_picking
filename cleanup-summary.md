# สรุปงาน Clean Code + Code Review ทั้งระบบ

**สาขา:** `chore/cleanup-unused-code` · ** Baseline:** `main @ 2c12e03` (ไม่ถูกแตะเลย)
**งานนี้จบแล้ว** — ผ่านขั้นตอน 0–5 ครบ ทุกตัวเลขข้างล่างคือผลที่รันจริง ไม่ใช่ค่าที่คาด

| commit | ประเภท | เนื้อหา |
|---|---|---|
| `d945977` | *ไม่ใช่ของ Claude* | เก็บงานค้าง QTY_MISMATCH ของผู้ใช้ที่ checkpoint `893e86a` ตกหล่น (แยกออกมาก่อน) |
| `3a2eb32` | ลบของไม่ใช้ | dead code ล้วน (revert เดี่ยว ๆ ได้โดยไม่กลืน bug fix) |
| `afc8788` | แก้ issue (backend) | security + ความถูกต้องข้อมูล + perf |
| `e768a62` | แก้ issue (frontend) | race condition / signal ถูกลบ / leak |
| `73b8646` | แก้ issue (backend) | cache เน่าหลัง sync ซ้ำ + workbook เสียทำ API พังทั้งวัน |

---

## 1. ผลก่อน / หลัง (รันจริงทั้งสองข้าง)

| รายการ | Baseline | หลังแก้ |
|---|---|---|
| `npx ng build --configuration production` | ✅ exit 0 · Initial total **339.78 kB** · warning 1 รายการ (so-batches.scss เกิน budget +996 bytes) | ✅ exit 0 · Initial total **340.74 kB** · warning เดิม 1 รายการ (ตัวเลขเท่าเดิม: +996 bytes) |
| `npx tsc --noEmit -p backend/tsconfig.json` | ✅ **0 errors** | ✅ **0 errors** |
| `python -m py_compile backend/scripts/generate_excel_dashboard.py` | ✅ | ✅ |
| `noUnusedLocals` / `noUnusedParameters` (backend) | 11 รายการ | **8 รายการ** (ลดลง; เหลือแต่ `(req, res)` ของ Express ทั้งหมด — ไม่มี orphan จากการลบ) |
| Lint | ไม่มี script `lint` | ไม่เปลี่ยน |
| Test | **ไม่มี test suite ทั้ง repo** | ไม่เปลี่ยน |

> ⚠️ **ข้อจำกัดของ proof:** เมื่อไม่มี test/lint เลย "build + typecheck ผ่าน" คือพยานที่บางที่สุดที่เป็นไปได้
> การแก้ที่กระทบ *ตัวเลขบนหน้าจอ* (SAP guard, trend cache, SQL fallback, race guards) ควรให้คนเปิดหน้าเว็บเทียบก่อน–หลังจริงอย่างน้อย 1 วันก่อน merge
>
> **ทำไม bundle โตขึ้น +0.96 kB:** โค้ด guard ที่เพิ่ม (reload-once, DestroyRef teardown, reqSeq, date guard 4 จุด, index ของ sapIndex) ใหญ่กว่าของตายที่ลบออก ตัวเลขนี้ไม่ควรทำให้ตกใจ แต่ไม่ได้ "สะอาดขึ้น" ในแง่ขนาด

### เครื่องมือที่ใช้ตรวจ
- import graph ทั้งโปรเจกต์ (`.ts/.js/.html/.scss` + config + Dockerfile + scripts) → **ไม่พบไฟล์ orphan 0 รายการ**
- `tsc --noUnusedLocals --noUnusedParameters`, `ngc` แยกตรวจ frontend (รู้ template)
- grep ตรงชื่อทุกจุดที่จะลบ รวม template / route / script / config
- `knip` — **ไม่ใช้ผล "unused files"** เพราะไม่รู้จัก entry point ของ backend แล้วฟ้อง `backend/src` ทั้งโฟลเดอร์ (false positive ทั้งชุด)
- สแกน CSS class รายไฟล์ (ดูหัวข้อ 5 — ไม่ลบอัตโนมัติ)

---

## 2. สิ่งที่ลบ

**ไฟล์ที่ลบ: 0 ไฟล์ · dependency ที่ลบ: 0 ตัว** — นี่คือข้อสรุปที่มีหลักฐาน ไม่ใช่ "ยังไม่ได้หา"

- **ไฟล์:** import graph ไม่พบไฟล์ที่ไม่มีคนอ้างอิงเลย แม้ชุดที่ย้ายเข้าใหม่ (`backend/src/ai/*`, `risk-brief`, `dock-schedule`, `yesterday-review`, `ai-chat`, `constants/mismatch-reasons.ts`) ถูกรันถึงหมด
- **dependency:** ใช้งานครบทุกตัว (`cors` `dotenv` `exceljs` `express` `mssql` `node-cron`; frontend `@angular/*` `rxjs`) — `tslib` ไม่โผล่ใน source แต่ `importHelpers: true` ต้องเก็บไว้
- **asset:** `public/` มีแค่ `favicon.ico` + `logo.png` ซึ่งถูกใช้จริง
- **comment ค้าง / debug:** `TODO|FIXME|XXX|HACK` = 0 · `console.*` ใน `backend/src` = 0 (ใช้ `createLogger`) · stub console ใน `main.ts` เป็นเจตนา

**โค้ดที่ลบจริง (commit `3a2eb32` + ส่วนที่ปนอยู่ใน commit แก้ issue)**

| ที่ | สิ่งที่ลบ | เหตุผล |
|---|---|---|
| `out-dhl.ts` | signal `isFromCache`, `syncStatus` + จุด reset | out-dhl.html ไม่เคยอ้างถึง (ตรวจแล้วว่ามีจริงใน dashboard/so-batches ซึ่ง *ต้องใช้* — ไม่ได้แตะสองไฟล์นั้น) |
| `ai-chat.ts` | settings cluster ทั้งก้อน: `showSettings` `apiEndpoint` `apiKey` `customSystemPrompt` `showApiKey` `envBaseUrl` `envModel` + `saveSettings()` + `resetToEnvDefaults()` + fetch `/ai/config` ใน `ngOnInit` | ไม่มีที่อ้างถึงเลยทั้ง repo; ผลพลอยได้: เข้าหน้า chat แล้วไม่ restore API key จาก localStorage อีก (เหลือ `removeItem` ไว้ล้างค่าเก่า) |
| `so-batches.ts` | import ที่แค่ re-export ต่อ (`REASON_LABEL_MAP`, `MismatchReasonOption`) | ไม่มีใคร import จาก `./so-batches`; ผู้ใช้จริงรับจาก `constants/mismatch-reasons` ตรง ๆ |
| `so-batches.ts`/`.html` | param `reasonLabel` ของ `onCardClick` + arg ใน template | body ไม่เคยอ่าน (label เก็บโดย `setSkuReason` คนละ handler) — แก้คู่กันเพราะ revert ต้องไปด้วยกัน |
| `scheduler.service.ts` | field `dataLoader` + ctor param + import | ไม่มี caller; comment ที่อ้างว่า "clear cache" ไม่จริงแล้ว → เปลี่ยนเป็น comment ที่ชี้ `afterSnapshotWrite` |
| `ai-knowledge.service.ts` | import ไม่ถูกใช้ + `yTopMatchedByQty` | คำนวณ string พร้อมแสดงแต่ไม่เคย interpolate เข้า prompt (เหลือ NOTE วิธีต่อสายไว้) |
| `utils/promise.ts` | option `detach` | ไม่มี caller ใส่ค่าอื่น → `if (detach)` เป็นจริงเสมอ |
| `yesterday-review.service.ts` | `dashMismatchKeys` | คำนวณแล้วไม่เคยถูกอ่าน |
| `trend.service.ts` `data-loader.service.ts` | `existsAsync()` สำเนาซ้ำ 2 เวอร์ชัน | รวมเป็น `backend/src/utils/fs.ts` ตัวเดียว (สองสำเนา drift กันแล้ว) |
| `.gitignore` | — (เพิ่ม `__pycache__/`, `*.pyc`) | ไฟล์ที่ Python สร้างตอนรันสคริปต์ Excel |
| `tsconfig.deadcheck.json` | ลบ (ไฟล์ที่ Claude สร้างเองเพื่อวิเคราะห์) | ไม่ใช่ของโปรเจกต์ |

**สิ่งที่ยังไม่ได้ลบ (ตั้งใจ — ห้ามลบตาม):** `const trigger = this.dateService.refreshTrigger();` ใน 3 หน้า — compiler บอกว่าตัวแปรไม่ถูกใช้ แต่ **การอ่าน signal ใน `effect()` คือตัวลงทะเบียน dependency** ถ้าลบทั้งบรรทัด ปุ่ม "ดึงข้อมูลใหม่" จะไม่ทำให้ page re-fetch อีก

---

## 3. Issue ที่พบและแก้แล้ว (17 จุด, 12 ไฟล์)

### ความปลอดภัย
1. **Formula injection ในไฟล์ Excel** (`generate_excel_dashboard.py`) — ค่าจาก snapshot/reason ที่ลงเซลถูก `safe_cell()` กัน prefix `= + @` tab CR (ของเดิมเปิดไฟล์บนเครื่อง operator แล้วรันสูตรได้)
2. **Prompt injection ผ่านช่องสาเหตุที่คลังกรอก** (`mismatch-reason-knowledge.service.ts`) — `oneLine()` ตัดขึ้นตอนก่อนแปะลง markdown table ใน system prompt (แก้ที่จุดรวมข้อมูล เพราะการขึ้นบรรทัดใหม่ใน tooltip/เซล Excel ยังต้องใช้จริง)
3. **AI request ไม่ถูก validate** (`ai.controller.ts`) — `clampNumber()` บีบ temperature 0–2, max_tokens 1–8192 ด้วย type check จริง + `Number.isFinite` (ของเดิมผ่านทั้ง NaN/สตริง/ค่ามหาศาล) และหยุด echo request body ของ client กลับไปใน error
4. **XSS ผ่าน markdown renderer** (`ai-chat.ts`) — `escapeHtml` ทุก text run ที่ออกจาก parser (เดิม escape แค่ code block ทำให้ข้อความ model/ข้อมูลที่คลังกรอกเข้า `[innerHTML]` เป็น markup จริง มี sanitizer ของ Angular กันชั้นเดียว)
5. **API key เคยถูก restore จาก localStorage ทุกครั้งที่เปิดหน้า chat** — หายไปพร้อม settings cluster (หัวข้อ 2)

### ความถูกต้องของข้อมูล (กระทบตัวเลขบนหน้าจอ)
6. **SAP ล่มบางส่วนแล้วทับ snapshot ดี ๆ ทิ้ง** (`sap-api.service.ts`) — ตัวนับ `failedDOs` ที่ `sync.service` ใช้ตัดสินใจ **เป็น no-op**: `stats` ไม่เคยถูกเขียน และ timeout ไม่เคยถูกนับ → SAP ที่ตอบกลับเป็น PENDING ทั้งวันยังเขียนทับ snapshot ที่ดีได้ (SQL มี `sqlBlipPoisoned` กันไว้ ฝั่ง SAP ไม่มี) — **นี่คือจุดที่กระทบหน้าจอรุนแรงที่สุดที่พบ**
7. **`/api/trends` ค้างตัวเลขก่อน sync** (`trend.service.ts`) — `clearCache()` ไม่ล้าง loader ของตัวเอง `scanSnapshots()` เอารายการเก่ามาคำนวณ "ของใหม่" ผิดถาวรจน restart
8. **workbook เสีย/ถูก lock ทำให้ API พังทั้งวัน** (`data-loader.service.ts`) — `readFile` อยู่นอก try/catch และเพราะ "หาไฟล์เจอ" SQL fallback จึงถูกข้าม → `/dashboard` `/batches` `/mismatched` ตอบ 500 ทั้งที่ข้อมูลมีใน SQL; ตอนนี้ degrade ไป SQL และ **ไม่ cache ผลว่าง**
9. **`saveReasonsToDisk()` คืน void แม้เขียนไม่สำเร็จ** (`excel-export.service.ts` + `dashboard.controller.ts`) — server เคยแจ้ง client ว่าบันทึกแล้วทั้งที่ไม่ได้อยู่บนดิสก์ (ทุกจอขึ้นว่า "หาย" เมื่อ reload) + เพิ่ม tmp+rename ให้ atomic แบบเดียวกับ snapshot
10. **brief ของอีกวันมาทับกัน** (`risk-brief.service.ts` + `date-filter.service.ts` + หน้า `risk-brief.ts`) — `load()` เรียกเปล่า = backend ตอบ "วันนี้" ของตัวเอง ตอนนี้รับวันที่ที่จอใช้จริง
11. **brief chip เด้งจากเหตุการณ์ที่ผ่านไปนานแล้ว** (`risk-brief.service.ts`) — `pendingAlert` ไม่ถูก reset ใน catch
12. **คำตอบวันเก่ามาทับวันใหม่** — เพิ่ม date guard 4 จุด: dashboard dock error path, dashboard side-fetch reasons, so-batches side-fetch reasons, poll mtime ของ `date-filter` (ตัวสุดท้ายร้ายกว่าเพื่อน: mtime วันเก่าไป set baseline ของวันใหม่ ทำให้ **auto-refresh ของวันนั้นไม่ทำงานอีกเลย**)
13. **ป้ายสาเหตุหายทั้ง map เมื่อบาง request พัง** (`dashboard.ts`) — `mismatchReasons.set({})` ใน error path ของ request หลัก ทั้งที่ map เป็นของ `loadReasons()` คนละ request
14. **`toLocaleString` ของ copy button ไม่เคยเปลี่ยน** (`ai-chat.ts/.html`) — `msg.copied` เป็น mutable โดยไม่มี zone.js → ใช้ signal `copiedMsgId`; และป้าย `AI ()` ว่าง ๆ
15. **race ตอนเขียนไฟล์ snapshot** — ยืนยันแล้วว่า atomic ที่มีอยู่ (tmp+rename) ใช้ได้ ไม่ได้แตะ

### ประสิทธิภาพ / ความเสถียร
16. **O(fill × sapdata) แบบ synchronous ดึง event loop ค้าง** (`sync.service.ts`) — step 5.1/5.2 `filter()` ทับ sapdata ต่อทุก 1 แถวที่ fill (คืน pattern ที่ PERF-FIX เคยเอาออก) → ใช้ `sapIndex` ตัวเดียวสร้างครั้งเดียว ผลลัพธ์เหมือนเดิมทุกประการ (predicate เป็น conjunction, bucket คงลำดับ `sapdata` ที่ `resolveBatchPlan` ใช้)
17. **`fs.existsSync()` บน request path** (`sync.service.ts`) — `data/` อยู่บน network share stat ช้าครั้งเดียวหยุดทุก request รวมทั้ง `/api/health` ที่ process manager ดูอยู่ → เปลี่ยนเป็น `await existsAsync()`
18. **เขียน SSE ไม่ถูกป้องกัน ทำให้ process ล่มได้** (`events.service.ts`) — การเขียน framing ครั้งแรกใน `addClient` ไม่เคยอยู่ใน try/catch → write ที่พังลากขึ้น `uncaughtException` ซึ่ง `server.ts` ตัดสินใจ **shutdown ทั้ง process**
19. **chunk พังแล้วหน้ากระพริวนิ่ง** (`main.ts`) — reload เคยทำแบบไม่มีเงื่อนไข ถ้า error เป็นแบบถาวร (deploy กิน chunk / proxy ตอบ HTML 200) จะ reload ไปเรื่อย ๆ ตอนนี้ reload ครั้งเดียวต่อ tab + มี `console.error` บอกสาเหตุ
20. **timer/EventSource ไม่เคยถูกปล่อย** (`date-filter.service.ts`) — root singleton สร้าง `pollTimer` `toastClearTimer` `sseSource` แล้วไม่มี teardown เลย → เพิ่ม `DestroyRef.onDestroy`
21. **`sapLimit` ถูกเขียนลง snapshot** — ยืนยันแล้วว่าถูกกันไว้แล้ว (`SAP-LIMIT-FIX` ที่ `sync.service.ts:865` ข้ามการเขียน) และ **`emptyDateCache` ใช้งานไม่ได้** เพราะ `sapSuccess` เป็น false ใน else-branch — ถูกแก้แล้ว (`:638`) เช่นกัน (สองข้อนี้พบเป็น issue จากการรีวิวและมีการแก้จริงในโค้ดแล้ว)

---

## 4. เรื่องที่รายงานผิด — ตรวจแล้วว่า "ไม่มีอยู่จริง" ห้ามแก้ซ้ำ

- **`data-loader.service.ts` operator precedence:** ไม่มีจริง โค้ดมีวงเล็บถูกต้องแล้ว ยืนยัน 2 ทาง (อ่านโค้ดจริง + `git diff` ว่างตอนนั้น)
- **knip ฟ้อง `backend/src` ทั้งโฟลเดอร์ (30 ไฟล์) เป็น unused:** เพราะไม่มี `knip.json` ระบุ entry (`backend/src/server.ts`) — **ห้ามลบตามรายการนี้เด็ดขาด** นี่คือ core ทั้งนั้น
- **CSS ที่ "ตายจริง" แล้วไม่ตาย:** `cat-ibd` `cat-other` `cat-return` ใน `out-dhl.scss` ถูกสร้างแบบ dynamic ที่ `out-dhl.html:434` → `[class]="'cat-' + soGroup.category.toLowerCase()"` สคริปต์ scan มองไม่เห็น string ที่ต่อกันแบบนี้ — นี่คือเหตุผลที่ไม่ลบ CSS แบบ automation ล้วน
- **`(req, res)` ที่ไม่ถูกใช้ 8 จุด** (`app.ts` `server.ts` `api.routes.ts` `ai.controller.ts`) — Express idiom ตำแหน่งพารามิเตอร์จำเป็นต้องคงไว้ **ตัดสินใจไม่แก้**

## 5. เรื่องที่ตรวจแล้ว "ผ่าน" (ไม่ต้องกลับไปหาซ้ำ)

- ไม่มี credential hardcoded (`password|secret|api_key|token` = 0 ใน source; `backend/.env` **ไม่ถูก track**)
- **MSSQL:** parameter binding (`@loadingDate`) + regex `YYYY-MM-DD` ก่อนเสมอ ไม่มี string-interpolated SQL เหลือ
- **SAP OData:** `safeVbeln` escape `'` + จำกัด `[0-9A-Za-z]`, วันที่ผ่าน regex ก่อนเข้า `$filter` → `123' or '1'='1` ถูก reject ไม่ใช่ถูก inject
- **Path traversal จาก `?date=`:** ทุกทางผ่าน `normalizeDateParam`/`toPlainDate` ก่อน `path.join`; ฟีเจอร์ `?date=<path>` ล็อกด้วย resolve+prefix check
- **Python export:** `execFile` (no shell), `--date` ผ่าน validation, `finally` ลบไฟล์ชั่วคราว
- **SSE:** client ถูก prune ตอน `req close` → ไม่มี set ที่โตเรื่อย ๆ
- fix เดิมที่ spot-check แล้วจริง: qty-before-TDZ, atomic tmp+rename, `envInt` NaN-proof, step-3 index, `withTimeout` zombie-promise, `sqlBlipPoisoned`

---

## 6. รายการที่ไม่แน่ใจ — ไม่ได้ลบ/ไม่ได้แก้ ขอให้อาธีตัดสินใจ

### 6.1 ความปลอดภัยและการ authenticate (สำคัญสุดในรายการนี้)
| เรื่อง | สถานะ | ทางเลือก |
|---|---|---|
| **`/api` ทุก route ไม่มี auth เลย** + `CORS` เป็น `*` โดย default | ใครก็เรียก `POST /api/sync` `POST /api/mismatch-reasons` `GET /api/ai/chat` ได้ ถ้าเครื่อง server โผล่ออกนอกวง LAN | (ก) ผูก `HOST=127.0.0.1`/วง LAN อย่างเดียว (ข) ใส่ bearer key (ค) ยอมรับเพราะ "ในโรงงานปิด" — **เป็นการเปลี่ยน behavior ที่ทำเองเงียบ ๆ ไม่ได้** |
| `ai_chat_log.jsonl` โตไม่มีขีดจำกัด | ทุกแชทถูก append ไม่มี rotation | ตั้ง rotate/size cap? |
| `POST /api/mismatch-reasons` ไม่ตรวจรูปร่าง payload (รับ JSON อิสระ ≤2MB) และ UI **ยิงทั้ง map ทุกครั้งที่พิมพ์** (per-keystroke, ทั้ง map) | server ยอมให้ key/value อะไรก็ได้ + โหลดหนักตอนพิมพ์ | เพิ่ม validation + debounce/patch ราย key = เปลี่ยน API → ขอดีกว่า |
| ปุ่ม force-sync (`header.ts:1065–1083`) error handler ทำเหมือนสำเร็จ | ผู้ใช้ไม่รู้ว่า sync พัง | เพิ่ม toast error = เปลี่ยนสิ่งที่ผู้ใช้เห็น |
| หน้า `out-dhl`/`dashboard` แสดง request ที่พังเป็น "ไม่มีข้อมูล" | มองไม่ออกว่า "ไม่มี" กับ "พัง" | แสดงสถานะ error แทน? |
| in-flight join ของ sync ไม่สน `force` + หลัง watchdog timeout มี pipeline 2 ตัววิ่งพร้อมกัน | ยิง SAP ซ้ำซ้อน | แก้ให้ join เดียว + abort ของเก่า (กระทบจังหวะ sync) |
| `defaultExcelPath` บังทางตกไป MS SQL fallback (ตอนนี้ไม่กระทบเพราะ `.env` ไม่มี `DATA_EXCEL_PATH`) | footgun เงียบ ๆ | ลบ option หรือคงไว้พร้อม guard? |

### 6.2 พฤติกรรมการจับคู่ล็อต (ตัวเลขบนหน้าจอเปลี่ยน)
| เรื่อง | รายละเอียด |
|---|---|
| step 3 ใช้ `sqlList.splice()` จับคู่ 1:1 แบบทำลายรายการ | แถว S3 ที่เกินคู่จะถูกส่งลง `plan_out_DHL` — **เป็นการเปลี่ยน semantics ของตัวเลข** จึงไม่แตะ ถ้าจะแก้ต้องดูข้อมูลจริงประกอบ |
| `s3FbQty` ใช้ `Number()` ไม่ใช้ `parseQty` ที่ตัด comma | ค่าที่มี `,` จะเป็น `NaN` → อาจทำให้เทียบยอดผิด — แก้แล้วตัวเลขเปลี่ยน ขอ consent |
| `CONCURRENCY` ใน `backend/.env` **ไม่มีผลจริง** | sync ส่ง literal `2` เข้า `fetchSapDataByVbeln` เสมอ ต่อสายเมื่อไหร่ = ความขนานที่ยิง SAP บริษัทเปลี่ยนทันที |
| TZ: `trend.service.ts:148` `dock-schedule.service.ts:147` ใช้ `toLocaleDateString('en-CA')` + `getHours()` ของเครื่อง ขณะที่ส่วนอื่น fix +7 | พังเฉพาะ server ที่ TZ ไม่ใช่ `Asia/Bangkok` (Dockerfile ตั้ง Bangkok ไว้) — ขอยืนยันค่า `TZ` ของเครื่อง deploy จริง |
| `yTopMatchedByQty` (AI prompt) | ลบไปแล้ว (ของตาย) แต่ถ้าตั้งใจจะให้ AI ใช้จริง = เปลี่ยนคำตอบ AI → บอกให้ต่อสายใหม่ |
| `GET /api/ai/config` ไม่เหลือผู้เรียกแล้ว (หลังลบ settings ในหน้า chat) | ไม่ได้ลบเพราะเป็นการตัด API surface — เก็บหรือตัด? |
| label "กำลังประมวลผลจาก {{ selectedModel() }}" แสดงชื่อ model ว่าง ๆ | `selectedModel` เป็น `''` ถาวร (UI ไม่แสดง/ไม่เก็บชื่อ model ตามนโยบาย privacy) — sender-name แก้ออกแล้ว typing-label ยังไม่ได้ออก เป็นข้อความบนจอเลยขอ consent |
| `out-dhl` มี route 2 path (`out-dhl` + `non-tms`) ชี้ component เดียว | เก็บ alias กัน link เก่าพัง หรือตัด? |
| `toLocaleString()` ไม่มี locale 80 จุด vs 5 จุดระบุ `'th-TH'` | ตัวเลขอาจแสดงทศนิยมไม่ตรงกันข้ามหน้า — เปลี่ยน 80 จุด = ตัวเลขบนจอเปลี่ยนขอก่อน |

### 6.3 ไฟล์ / repo hygiene
| รายการ | สถานะ | ทางเลือก |
|---|---|---|
| `backend/data/snapshots/*.json` `reasons/*.json` `logs/` | **ถูก track ใน git อยู่แล้ว** (pattern เริ่มมาก่อนงานนี้) และ diff ทุกวันที่ sync — งานนี้ **ไม่ได้ commit** ไฟล์ข้อมูลพวกนี้ไว้ | เก็บไว้เป็นประวัติ หรือ ignore + ออกจาก index? (นี่คือการลบประวัติข้อมูล จึงไม่ตัดสินใจแทน) |
| ไฟล์นำเสนอที่ root (`...pptx` `...html` `...docx`) | untracked, ไม่ได้ commit | ย้ายไป `docs/` นอก repo หรือ ignore? |
| `/scripts/*.py` (5 ไฟล์ ~350 KB) | ถูก `.gitignore` ด้วยบรรทัด `/scripts/` อยู่แล้ว | เครื่องมือสร้างเอกสาร — เก็บ/ย้าย/ลบ? |
| `prettier` ใน root `devDependencies` | มี `.prettierrc` แต่ไม่มี script เรียก | เพิ่ม script `format`/`format:check` หรือถอนทิ้ง? |
| `backend/.env.example` | `.gitignore` เผื่อ `!backend/.env.example` ไว้แต่ **ไฟล์ไม่มีจริง** | สร้าง template (ชื่อ key, value ว่าง) ให้เครื่องใหม่ setup ได้? |
| dead CSS ที่วัดไว้ (ไม่ได้ลบสักรายการ) | `ai-chat.scss` **32 จาก 102** (settings drawer เก่า — ตอนนี้ markup ตายไปแล้วจริง), `trends.scss` 10, `dashboard.scss` 6, `so-batches.scss` 6, `out-dhl.scss` 3 (=ตายจริง 0) | SCSS 12,000 จาก 30,386 บรรทัด และพลาดแล้ว 1 กลุ่มกับ dynamic class — build จับ error CSS ไม่ได้ จึงขอให้คนตรวจทีละชื่อ |
| `express` ที่ `backend/server.js` import | resolve จาก `backend/node_modules` — ทำงานจริง แต่ไม่ประกาศใน root `package.json` | เพิ่มที่ root หรือปล่อยพร้อม comment? |
| `isNoPlanBatchCode` เป็น `export` แต่ใช้ในไฟล์เดียว | de-export ไร้ความเสี่ยง แต่ไม่อยู่ในวิสัย "ต้องลบ" | เล็กน้อย ทิ้งไว้ก็ได้ |

---

## 7. วิธี rollback

```bash
git log --oneline main..chore/cleanup-unused-code   # ดูทั้งงาน (5 commit)
git diff main..chore/cleanup-unused-code            # ทั้งงาน cleanup
git status                                          # ไฟล์ข้อมูล/untracked ยังอยู่ตามเดิม

# ถอยทีละส่วน — commit แยกตามประเภทไว้แล้ว
git revert 73b8646   # backend: cache/workbook
git revert e768a62   # frontend fixes
git revert afc8788   # backend fixes
git revert 3a2eb32   # ลบของไม่ใช้ (revert แล้วของตายกลับมา แต่ไม่กลืน bug fix)

# หรือทิ้งทั้ง branch (main ยังอยู่ครบที่ 2c12e03)
git checkout main && git branch -D chore/cleanup-unused-code
```

- **ทำไมจัด commit แบบนี้:** commit "ลบของไม่ใช้" มีแต่การลบจริง ๆ จึง revert ได้โดยไม่เผลอยกเลิก bug fix; ไฟล์ที่งานลบปนกับการแก้ (ai-chat/so-batches/yesterday-review) ย้ายไปอยู่ commit แก้ issue แทน พร้อมระบุรายการลบไว้ใน message — ถ้าจะ revert เฉพาะงานลบของไฟล์พวกนั้นให้อ่าน message ของ `e768a62`
- **จุดปลอดภัย:** `893e86a` checkpoint (งานค้างชุดใหญ่ก่อนเริ่ม) ห้ามหาย · `d945977` เก็บงาน QTY_MISMATCH ของผู้ใช้ที่ checkpoint ตกหล่น · `main @ 2c12e03` ไม่ถูกแตะและไม่มีการ push ใด ๆ
- **ไม่ได้ commit ไว้ (ตั้งใจ):** `backend/data/reasons/2026-11-26.json` `backend/data/snapshots/2026-11-27.json` (แก้) และ `backend/data/reasons/2026-11-27.json` (ใหม่) — เป็น output ตอน app รัน ไม่ใช่โค้ด + ไฟล์นำเสนอ 3 ไฟล์ที่ root
