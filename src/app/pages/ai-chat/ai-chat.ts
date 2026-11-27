import {
  Component,
  inject,
  signal,
  ElementRef,
  ViewChild,
  AfterViewChecked,
  OnInit
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DateFilterService } from '../../services/date-filter.service';
import { AiChatHistoryService, ChatMessage } from '../../services/ai-chat-history.service';
import { getApiUrl } from '../../config/api.config';

export type { ChatMessage };

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function normalizeThaiQuery(input: string): string {
  if (!input) return '';
  let text = input;
  // พน. หรือ พน (หมายถึง วันพรุ่งนี้)
  text = text.replace(/(^|[\s,.\-?!(\[])(พน\.|พน)(?=[\s,.\-?!(\])]|$)/gi, '$1วันพรุ่งนี้');
  // วน. (หมายถึง วันนี้)
  text = text.replace(/(^|[\s,.\-?!(\[])(วน\.)(?=[\s,.\-?!(\])]|$)/gi, '$1วันนี้');
  // สน. (หมายถึง สัปดาห์หน้า)
  text = text.replace(/(^|[\s,.\-?!(\[])(สน\.)(?=[\s,.\-?!(\])]|$)/gi, '$1สัปดาห์หน้า');
  // สต. (หมายถึง สัปดาห์นี้)
  text = text.replace(/(^|[\s,.\-?!(\[])(สต\.)(?=[\s,.\-?!(\])]|$)/gi, '$1สัปดาห์นี้');
  // มรืน หรือ มะรืน
  text = text.replace(/(^|[\s,.\-?!(\[])(มรืน|มะรืน)(?=[\s,.\-?!(\])]|$)/gi, '$1วันมะรืน');
  // แก้คำสะกดผิดที่พบบ่อย
  text = text.replace(/ที่สุดไม่ตรง/g, 'ที่จัดไม่ตรง');
  text = text.replace(/ที่สุดตรง/g, 'ที่จัดตรง');
  return text;
}

export function parseMarkdownToHtml(markdown: string): string {
  if (!markdown) return '';

  const codeBlocks: string[] = [];
  // 1. Extract fenced code blocks
  let text = markdown.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    const cleanLang = (lang || 'text').trim();
    const escapedCode = escapeHtml(code.trim());
    codeBlocks.push(
      `<div class="chat-code-card">
        <div class="chat-code-header">
          <span class="chat-code-lang">${cleanLang}</span>
        </div>
        <pre class="chat-code-content"><code>${escapedCode}</code></pre>
      </div>`
    );
    return `@@CODE_BLOCK_${idx}@@`;
  });

  // 2. Extract inline code
  const inlineCodes: string[] = [];
  text = text.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code class="chat-inline-badge">${escapeHtml(code)}</code>`);
    return `@@INLINE_CODE_${idx}@@`;
  });

  // 3. Line by line processing
  const lines = text.split('\n');
  const output: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      output.push('<div class="chat-line-gap"></div>');
      i++;
      continue;
    }

    if (/^@@CODE_BLOCK_\d+@@$/.test(trimmed)) {
      output.push(trimmed);
      i++;
      continue;
    }

    // Horizontal Divider
    if (/^(\-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      output.push('<hr class="chat-divider"/>');
      i++;
      continue;
    }

    // Headings
    if (/^###\s+(.*)/.test(trimmed)) {
      output.push(`<h4 class="chat-h3">${trimmed.replace(/^###\s+/, '')}</h4>`);
      i++;
      continue;
    }
    if (/^##\s+(.*)/.test(trimmed)) {
      output.push(`<h3 class="chat-h2">${trimmed.replace(/^##\s+/, '')}</h3>`);
      i++;
      continue;
    }
    if (/^#\s+(.*)/.test(trimmed)) {
      output.push(`<h2 class="chat-h1">${trimmed.replace(/^#\s+/, '')}</h2>`);
      i++;
      continue;
    }

    // Markdown Table
    if (trimmed.startsWith('|') && i + 1 < lines.length && /^\s*\|?\s*[-:]+[-| :]*\|\s*$/.test(lines[i + 1])) {
      const tableLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        tableLines.push(lines[i].trim());
        i++;
      }

      if (tableLines.length >= 2) {
        const headerRow = tableLines[0];
        const separatorRow = tableLines[1];
        const dataRows = tableLines.slice(2);

        const parseCells = (rowStr: string) => {
          return rowStr
            .replace(/^\|/, '')
            .replace(/\|$/, '')
            .split('|')
            .map(c => c.trim());
        };

        const headers = parseCells(headerRow);
        const alignments = parseCells(separatorRow).map(s => {
          if (s.startsWith(':') && s.endsWith(':')) return 'center';
          if (s.endsWith(':')) return 'right';
          return 'left';
        });

        let tableHtml = '<div class="chat-table-wrapper"><table class="chat-table"><thead><tr>';
        headers.forEach((h, idx) => {
          const align = alignments[idx] || 'left';
          tableHtml += `<th class="align-${align}">${h}</th>`;
        });
        tableHtml += '</tr></thead><tbody>';

        dataRows.forEach(rowStr => {
          const cells = parseCells(rowStr);
          tableHtml += '<tr>';
          headers.forEach((_, idx) => {
            const val = cells[idx] !== undefined ? cells[idx] : '';
            const align = alignments[idx] || 'left';
            tableHtml += `<td class="align-${align}">${val}</td>`;
          });
          tableHtml += '</tr>';
        });

        tableHtml += '</tbody></table></div>';
        output.push(tableHtml);
        continue;
      }
    }

    // Unordered lists
    if (/^[-*•]\s+(.*)/.test(trimmed)) {
      let listHtml = '<ul class="chat-ul">';
      while (i < lines.length && /^[-*•]\s+(.*)/.test(lines[i].trim())) {
        const itemContent = lines[i].trim().replace(/^[-*•]\s+/, '');
        listHtml += `<li class="chat-li">${itemContent}</li>`;
        i++;
      }
      listHtml += '</ul>';
      output.push(listHtml);
      continue;
    }

    // Ordered lists
    if (/^\d+\.\s+(.*)/.test(trimmed)) {
      let listHtml = '<ol class="chat-ol">';
      while (i < lines.length && /^\d+\.\s+(.*)/.test(lines[i].trim())) {
        const itemContent = lines[i].trim().replace(/^\d+\.\s+/, '');
        listHtml += `<li class="chat-li">${itemContent}</li>`;
        i++;
      }
      listHtml += '</ol>';
      output.push(listHtml);
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const qText = trimmed.replace(/^>\s*/, '');
      output.push(`<blockquote class="chat-quote">${qText}</blockquote>`);
      i++;
      continue;
    }

    // Normal paragraph
    output.push(`<p class="chat-p">${trimmed}</p>`);
    i++;
  }

  let finalHtml = output.join('\n');

  // Format Bold & Italic
  finalHtml = finalHtml.replace(/\*\*(.*?)\*\*/g, '<strong class="chat-bold">$1</strong>');
  finalHtml = finalHtml.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em class="chat-em">$1</em>');

  // Restore placeholders
  codeBlocks.forEach((block, idx) => {
    finalHtml = finalHtml.replace(`@@CODE_BLOCK_${idx}@@`, block);
  });
  inlineCodes.forEach((badge, idx) => {
    finalHtml = finalHtml.replace(`@@INLINE_CODE_${idx}@@`, badge);
  });

  return finalHtml;
}

@Component({
  selector: 'app-ai-chat',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './ai-chat.html',
  styleUrl: './ai-chat.scss'
})
export class AiChatComponent implements OnInit, AfterViewChecked {
  readonly dateService = inject(DateFilterService);
  readonly chatHistory = inject(AiChatHistoryService);

  @ViewChild('messagesContainer') private messagesContainer?: ElementRef<HTMLDivElement>;
  @ViewChild('chatInput') private chatInputElement?: ElementRef<HTMLTextAreaElement>;

  // Form State Signals
  readonly userInput = signal<string>('');
  readonly isTyping = this.chatHistory.isTyping;
  readonly showSettings = signal<boolean>(false);
  readonly copyAllSuccess = signal<boolean>(false);

  // Settings / API Config Signals (Default from backend/.env: Base_URL, Model, ApiKey)
  // NOTE (privacy): ไม่แสดง/ไม่เก็บชื่อ model จริงในฝั่ง browser — ค่าจริงอยู่ใน
  // backend/.env เท่านั้น; เว้นว่างไว้ = backend ใช้ค่าจาก .env เอง
  readonly envBaseUrl = signal<string>('http://192.168.11.133:8000/v1');
  readonly envModel = signal<string>('');
  readonly apiEndpoint = signal<string>('http://192.168.11.133:8000/v1');
  readonly selectedModel = signal<string>('');
  readonly apiKey = signal<string>('');
  readonly customSystemPrompt = signal<string>(
    'คุณคือผู้ช่วย AI อัจฉริยะสำหรับระบบ Plan Batch to Picking และระบบคลังสินค้า APF Group ตอบคำถามให้ชัดเจน กระชับ ตรงประเด็น'
  );
  readonly showApiKey = signal<boolean>(false);

  // Conversation history signal (Synced with AiChatHistoryService & localStorage)
  readonly messages = this.chatHistory.messages;

  private shouldScrollBottom = false;

  async ngOnInit(): Promise<void> {
    if (this.messages().length > 0) {
      this.shouldScrollBottom = true;
    }

    try {
      const configUrl = getApiUrl('/ai/config');
      const res = await fetch(configUrl);
      if (res.ok) {
        const data = await res.json();
        if (data.baseUrl) {
          this.envBaseUrl.set(data.baseUrl);
          if (!localStorage.getItem('ai_chat_api_endpoint')) {
            this.apiEndpoint.set(data.baseUrl);
          }
        }
        // (privacy) ไม่ดึงชื่อ model จริงมาแสดงใน browser — ปล่อยว่าง ให้ backend
        // ใช้ Model จาก .env เอง เว้นแต่ผู้ใช้พิมพ์ override เองในหน้าตั้งค่า
      }
    } catch (e) {
      console.warn('Could not load AI config from backend, using default .env fallback:', e);
    }

    try {
      const savedKey = localStorage.getItem('ai_chat_api_key');
      const savedEndpoint = localStorage.getItem('ai_chat_api_endpoint');
      if (savedKey) this.apiKey.set(savedKey);
      if (savedEndpoint) this.apiEndpoint.set(savedEndpoint);
      // (privacy) ล้างชื่อ model ที่เวอร์ชันเก่าเคยเก็บไว้ในเครื่อง — ไม่ restore อีก
      localStorage.removeItem('ai_chat_selected_model');
    } catch (e) {
      // Ignore localStorage errors
    }
  }

  ngAfterViewChecked(): void {
    if (this.shouldScrollBottom) {
      this.scrollToBottom();
      this.shouldScrollBottom = false;
    }
  }

  scrollToBottom(): void {
    if (this.messagesContainer) {
      const el = this.messagesContainer.nativeElement;
      el.scrollTop = el.scrollHeight;
    }
  }

  focusInput(): void {
    setTimeout(() => {
      this.chatInputElement?.nativeElement.focus();
    }, 50);
  }

  async sendMessage(): Promise<void> {
    const text = this.userInput().trim();
    if (!text || this.isTyping()) return;

    // 1. Add user message
    const userMsg: ChatMessage = {
      id: 'msg-' + Date.now(),
      sender: 'user',
      text: text,
      timestamp: new Date(),
      status: 'sent'
    };

    this.chatHistory.addMessage(userMsg);
    this.userInput.set('');
    this.shouldScrollBottom = true;
    this.isTyping.set(true);

    if (this.chatInputElement) {
      this.chatInputElement.nativeElement.style.height = 'auto';
    }

    try {
      // 2. Call AI API
      const replyText = await this.callAiApi(text);

      const aiMsg: ChatMessage = {
        id: 'msg-' + (Date.now() + 1),
        sender: 'assistant',
        text: replyText,
        timestamp: new Date(),
        status: 'sent'
      };

      this.chatHistory.addMessage(aiMsg);
    } catch (err: any) {
      const errorMsg: ChatMessage = {
        id: 'msg-' + (Date.now() + 1),
        sender: 'assistant',
        text: `⚠️ เกิดข้อผิดพลาด: ${err?.message || 'ไม่สามารถเชื่อมต่อได้'}`,
        timestamp: new Date(),
        status: 'error'
      };
      this.chatHistory.addMessage(errorMsg);
    } finally {
      this.isTyping.set(false);
      this.shouldScrollBottom = true;
    }
  }

  async callAiApi(userQuery: string): Promise<string> {
    const selectedDate = this.dateService.isoDate();
    const chatProxyUrl = getApiUrl('/ai/chat');

    // ดึงประวัติการสนทนาล่าสุด (ไม่รวมข้อความ Error) - จำกัด 6 ข้อความล่าสุดเพื่อประหยัด Token และความเร็ว
    const conversationHistory: { role: string; content: string }[] = [];
    const validPastMsgs = this.messages().filter(m => m.status !== 'error');
    const recentMsgs = validPastMsgs.slice(-6);
    for (const msg of recentMsgs) {
      conversationHistory.push({
        role: msg.sender === 'user' ? 'user' : 'assistant',
        content: msg.sender === 'user' ? normalizeThaiQuery(msg.text) : msg.text
      });
    }

    const normalizedQuery = normalizeThaiQuery(userQuery);

    const payload: any = {
      messages: conversationHistory.length > 0 ? conversationHistory : [{ role: 'user', content: normalizedQuery }],
      currentDate: selectedDate,
      model: this.selectedModel().trim() || undefined,
      temperature: 0.3,
      max_tokens: 4096
    };

    // NOTE (security): ไม่มีหน้าตั้งค่า override อีกต่อไป — ทุก request ใช้
    // Base_URL/Key/Model จาก backend/.env เท่านั้น (ปิดช่องทาง customBaseUrl ไปด้วย)

    const response = await fetch(chatProxyUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${response.status}`);
    }

    const data = await response.json();
    return data.content || 'ไม่พบข้อความตอบกลับจากโมเดล';
  }

  onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      this.sendMessage();
    }
  }

  onInputChange(target: EventTarget | null): void {
    const el = target as HTMLTextAreaElement;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 140) + 'px';
  }

  clearChat(): void {
    this.chatHistory.clear();
  }

  copyMessage(msg: ChatMessage): void {
    navigator.clipboard.writeText(msg.text).then(() => {
      msg.copied = true;
      setTimeout(() => {
        msg.copied = false;
      }, 2000);
    });
  }

  copyAllChat(): void {
    const transcript = this.messages()
      .map(m => `[${m.sender === 'user' ? 'คุณ' : 'AI'} - ${m.timestamp.toLocaleTimeString('th-TH')}]:\n${m.text}`)
      .join('\n\n');

    navigator.clipboard.writeText(transcript).then(() => {
      this.copyAllSuccess.set(true);
      setTimeout(() => {
        this.copyAllSuccess.set(false);
      }, 2500);
    });
  }

  saveSettings(): void {
    try {
      localStorage.setItem('ai_chat_api_key', this.apiKey().trim());
      localStorage.setItem('ai_chat_api_endpoint', this.apiEndpoint().trim());
      localStorage.setItem('ai_chat_selected_model', this.selectedModel().trim());
      this.showSettings.set(false);
    } catch (e) {
      console.error('Failed to save settings to localStorage:', e);
    }
  }

  resetToEnvDefaults(): void {
    try {
      localStorage.removeItem('ai_chat_api_key');
      localStorage.removeItem('ai_chat_api_endpoint');
      localStorage.removeItem('ai_chat_selected_model');
      this.apiEndpoint.set(this.envBaseUrl());
      this.selectedModel.set(this.envModel());
      this.apiKey.set('');
    } catch (e) {
      console.error('Failed to reset to env defaults:', e);
    }
  }

  formatMessage(text: string): string {
    return parseMarkdownToHtml(text);
  }
}
