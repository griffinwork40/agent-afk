/**
 * A bounded copy of the chat room, kept while no view is open so the next view
 * can be caught up. In memory only: never written to disk, model context, or
 * the terminal.
 *
 * Contract: `GlobalChatClient` emits each message once per client, so a view
 * that subscribes late cannot get earlier messages from the client itself.
 *
 * @module global-chat/retained-room
 */

import type { ChatClient, ChatClientEvents, ChatConnectionStatus, ChatWelcome } from './client-types.js';
import type { Msg } from './protocol.js';

/** Oldest messages are dropped first. Each one is at most MAX_TEXT_CHARS long. */
export const MAX_RETAINED_MESSAGES = 200;

export class RetainedRoom {
  readonly #unsubscribe: () => void;
  #status: ChatConnectionStatus | null = null;
  /** The last welcome, kept current by later presence and mode events. */
  #welcome: ChatWelcome | null = null;
  #messages: Msg[] = [];

  constructor(client: ChatClient) {
    this.#unsubscribe = client.subscribe({
      onStatus: (status) => { this.#status = status; },
      onWelcome: (welcome) => {
        this.#welcome = { ...welcome, backlog: [] };
        this.#add(welcome.backlog);
      },
      onMessage: (message) => { this.#add([message]); },
      onDeleted: (id) => { this.#messages = this.#messages.filter((m) => m.id !== id); },
      onPresence: (online) => { if (this.#welcome) this.#welcome.online = online; },
      onMode: (mode) => { if (this.#welcome) this.#welcome.mode = mode; },
    });
  }

  /** Bring a new subscriber up to date. Silent for anything not yet received. */
  replay(events: Partial<ChatClientEvents>): void {
    if (this.#welcome) events.onWelcome?.({ ...this.#welcome, backlog: [...this.#messages] });
    if (this.#status) events.onStatus?.(this.#status);
  }

  dispose(): void {
    this.#unsubscribe();
    this.#messages = [];
    this.#welcome = null;
    this.#status = null;
  }

  #add(messages: readonly Msg[]): void {
    this.#messages = [...this.#messages, ...messages].slice(-MAX_RETAINED_MESSAGES);
  }
}
