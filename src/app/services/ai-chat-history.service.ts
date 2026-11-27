import { Injectable, signal } from '@angular/core';

export interface ChatMessage {
  id: string;
  sender: 'user' | 'assistant';
  text: string;
  timestamp: Date;
  status?: 'sending' | 'sent' | 'error';
  copied?: boolean;
}

const STORAGE_KEY = 'ai_chat_messages_history';
const MAX_STORED_MESSAGES = 100;

@Injectable({
  providedIn: 'root'
})
export class AiChatHistoryService {
  readonly messages = signal<ChatMessage[]>([]);
  readonly isTyping = signal<boolean>(false);

  constructor() {
    this.loadFromStorage();
  }

  private loadFromStorage(): void {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return;
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;

      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const restored: ChatMessage[] = parsed.map((m: any) => ({
          id: m.id || 'msg-' + Date.now(),
          sender: m.sender === 'user' ? 'user' : 'assistant',
          text: String(m.text || ''),
          timestamp: m.timestamp ? new Date(m.timestamp) : new Date(),
          status: m.status || 'sent',
          copied: false
        }));
        this.messages.set(restored);
      }
    } catch (err) {
      console.warn('[AiChatHistoryService] Could not load chat history from localStorage:', err);
    }
  }

  private saveToStorage(): void {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return;
      const current = this.messages();
      // Keep only up to MAX_STORED_MESSAGES latest messages
      const toPersist = current.slice(-MAX_STORED_MESSAGES).map(m => ({
        id: m.id,
        sender: m.sender,
        text: m.text,
        timestamp: m.timestamp instanceof Date ? m.timestamp.toISOString() : m.timestamp,
        status: m.status
      }));
      localStorage.setItem(STORAGE_KEY, JSON.stringify(toPersist));
    } catch (err) {
      console.warn('[AiChatHistoryService] Could not persist chat history to localStorage:', err);
    }
  }

  addMessage(msg: ChatMessage): void {
    this.messages.update(prev => [...prev, msg]);
    this.saveToStorage();
  }

  clear(): void {
    this.messages.set([]);
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        localStorage.removeItem(STORAGE_KEY);
      }
    } catch (err) {
      // ignore
    }
  }
}
