export class Emitter {
  constructor() { this.listeners = new Map(); }
  on(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
    return () => this.off(type, handler);
  }
  off(type, handler) {
    const set = this.listeners.get(type);
    if (set) set.delete(handler);
  }
  emit(type, payload) {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const handler of Array.from(set)) {
      try { handler(payload); } catch (error) { console.error("[Cross Messaging] listener failed", error); }
    }
  }
}

export const bus = new Emitter();

export const EVENTS = {
  MESSAGES: "messages:changed",
  SELECTION: "selection:changed",
  FRAMES: "frames:changed",
  FILTERS: "filters:changed",
  CONNECTION: "connection:changed",
  STATUS: "status:changed",
  LISTENERS: "listeners:changed",
  PAUSED: "paused:changed",
  TABS: "tabs:changed"
};
