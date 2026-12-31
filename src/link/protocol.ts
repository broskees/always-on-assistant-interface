// What both halves of a link share. The format itself is spec/v1/link.schema.json.

import { LinkFrameSchema } from "../generated/link.ts";
import type { LinkFrame } from "../generated/link.ts";

/** Raise it when an older half could misread a frame. */
export const LINK_PROTOCOL = 1;

/**
 * Sends one frame to the other half. Frames must arrive whole and in order. A
 * frame may be lost only when the link ends.
 */
export type SendFrame = (frame: string) => void | Promise<void>;

/** One link, as the app that owns the transport sees it. */
export interface Link {
  /** Pass every frame from the other half here. */
  receive(frame: string): void;
  /**
   * Call it when the transport is gone. AAI cannot see that by itself, so use a
   * heartbeat if the transport can die silently.
   */
  detach(): void;
}

/** Undefined for anything that is not a frame this version knows. */
export function parseFrame(text: string): LinkFrame | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return LinkFrameSchema.is(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The current link of one half. Attaching a new link replaces the old one, whose late frames are ignored. */
export class LinkSlot {
  #send: SendFrame | undefined;
  #closed = false;
  readonly #onFrame: (frame: LinkFrame) => void;
  readonly #onDetach: () => void;
  readonly #hello: () => LinkFrame;

  constructor(options: { hello: () => LinkFrame; onFrame: (frame: LinkFrame) => void; onDetach?: () => void }) {
    const { hello, onFrame, onDetach = () => undefined } = options;
    this.#hello = hello;
    this.#onFrame = onFrame;
    this.#onDetach = onDetach;
  }

  attach(send: SendFrame): Link {
    // Reconnecting often races with closing, inside a socket callback where an error would end the process.
    if (this.#closed) return { receive: () => undefined, detach: () => undefined };
    this.detach();
    this.#send = send;
    // Later, so that the caller has the `Link` before an answer can arrive.
    queueMicrotask(() => {
      if (this.#send === send) this.send(this.#hello());
    });
    return {
      receive: (text) => {
        if (this.#send !== send) return;
        const frame = parseFrame(text);
        if (frame !== undefined) this.#onFrame(frame);
      },
      detach: () => {
        if (this.#send === send) this.detach();
      },
    };
  }

  close(): void {
    this.#closed = true;
    this.detach();
  }

  detach(): void {
    if (this.#send === undefined) return;
    this.#send = undefined;
    this.#onDetach();
  }

  /** Does nothing without a link. A transport that fails to send is gone. */
  send(frame: LinkFrame): void {
    const send = this.#send;
    if (send === undefined) return;
    const failed = (): void => {
      if (this.#send === send) this.detach();
    };
    try {
      Promise.resolve(send(JSON.stringify(frame))).catch(failed);
    } catch {
      failed();
    }
  }
}
