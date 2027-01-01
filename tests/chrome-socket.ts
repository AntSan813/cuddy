/**
 * A minimal Chrome extension for the bridge's socket tests: one socket to
 * `/chrome/ws` from a pinned-looking extension Origin, every message it was
 * sent kept, and a request answered by its `requestId`.
 */
import { expect } from "bun:test";
import { eventually } from "./standins";

export const EXT_ORIGIN = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

export class ExtSocket {
  readonly ws: WebSocket;
  readonly messages: Record<string, any>[] = [];
  private n = 0;

  constructor(port: number | undefined) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/chrome/ws`, { headers: { origin: EXT_ORIGIN } } as unknown as string[]);
    this.ws.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") this.messages.push(JSON.parse(ev.data));
    });
  }

  async hello(token: string): Promise<Record<string, any>> {
    if (this.ws.readyState !== WebSocket.OPEN) await new Promise((r) => this.ws.addEventListener("open", r, { once: true }));
    this.ws.send(JSON.stringify({ type: "hello", token, version: 1, extensionId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }));
    return this.next((m) => m.type === "welcome");
  }

  async next(pred: (m: Record<string, any>) => boolean): Promise<Record<string, any>> {
    let found: Record<string, any> | undefined;
    expect(await eventually(() => (found = this.messages.find(pred)) !== undefined)).toBe(true);
    return found!;
  }

  /** The last push of its kind matching `pred`, once one has come. */
  async latest(type: string, pred: (m: Record<string, any>) => boolean): Promise<Record<string, any>> {
    let found: Record<string, any> | undefined;
    expect(
      await eventually(() => {
        found = [...this.messages].reverse().find((m) => m.type === type);
        return found !== undefined && pred(found);
      }),
    ).toBe(true);
    return found!;
  }

  /** Send a `type` request with a fresh `requestId` and wait for its `resultType` answer. */
  async request(type: string, body: Record<string, unknown>, resultType: string): Promise<Record<string, any>> {
    const requestId = `req-${++this.n}`;
    this.ws.send(JSON.stringify({ type, requestId, ...body }));
    return this.next((m) => m.type === resultType && m.requestId === requestId);
  }

  close(): void {
    this.ws.close();
  }
}
