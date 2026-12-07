// client/file-transfer.ts
// Pure file-transfer logic (spec §3): chunking/pacing on the send side,
// validation/reassembly on the receive side. No session or DOM knowledge;
// session.ts owns wiring these to the transport and its event stream.
import {
  CHUNK_BYTES,
  chunkCountFor,
  type FileOffer,
  MAX_FILE_BYTES,
  MAX_FILE_NAME_CHARS,
  type Payload,
} from "../shared/wire.ts";
import {
  base64urlToBytes,
  bytesToBase64url,
  decryptFileChunk,
  encryptFileChunk,
  sha256Base64url,
} from "./crypto.ts";

export type FileFailReason = "cancelled" | "error" | "disconnected";

/** What a send job needs from the transport (Transport satisfies this). */
export interface ChunkSink {
  sendBinary(data: ArrayBuffer): void;
  readonly bufferedAmount: number;
  onBufferedAmountLow(listener: () => void): () => void;
}

/** Sender pauses above this many buffered bytes (spec §2). */
export const SEND_HIGH_WATER_BYTES = 1_048_576; // 1 MB

export interface FileSendOptions {
  id: string;
  bytes: Uint8Array;
  name: string;
  mime: string;
  sink: ChunkSink;
  /** Encrypts and sends a JSON control payload (offer/done). */
  sendControl: (p: Payload) => Promise<void>;
  onProgress: (bytesDone: number, bytesTotal: number) => void;
  highWater?: number;
}

const FILE_KEY_BYTES = 32;

function importFileKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

export class FileSendJob {
  readonly id: string;
  private readonly opts: FileSendOptions;
  private stopped: FileFailReason | null = null;
  private drainResolve: (() => void) | null = null;
  private drainUnsub: (() => void) | null = null;

  constructor(opts: FileSendOptions) {
    this.opts = opts;
    this.id = opts.id;
  }

  get stopReason(): FileFailReason | null {
    return this.stopped;
  }

  /** Resolves true when file-done was sent, false when stopped early. */
  async run(): Promise<boolean> {
    const { bytes, sink, name, mime } = this.opts;
    const highWater = this.opts.highWater ?? SEND_HIGH_WATER_BYTES;
    const total = bytes.length;
    const count = chunkCountFor(total);
    const sha256 = await sha256Base64url(bytes as Uint8Array<ArrayBuffer>);
    const rawKey = crypto.getRandomValues(new Uint8Array(FILE_KEY_BYTES));
    const key = await importFileKey(rawKey);
    if (this.stopped) return false;
    await this.opts.sendControl({
      type: "file-offer",
      id: this.id,
      name,
      mime,
      size: total,
      chunkSize: CHUNK_BYTES,
      chunkCount: count,
      key: bytesToBase64url(rawKey),
    });
    for (let seq = 0; seq < count; seq++) {
      if (this.stopped) return false;
      if (sink.bufferedAmount > highWater) await this.waitForDrain();
      if (this.stopped) return false;
      const end = Math.min(total, (seq + 1) * CHUNK_BYTES);
      const frame = await encryptFileChunk(
        key,
        this.id,
        seq,
        bytes.subarray(seq * CHUNK_BYTES, end),
      );
      if (this.stopped) return false;
      sink.sendBinary(frame);
      this.opts.onProgress(end, total);
    }
    if (this.stopped) return false;
    await this.opts.sendControl({ type: "file-done", id: this.id, sha256 });
    return true;
  }

  /** Local cancel, remote file-cancel, or disconnect: ends the loop. */
  stop(reason: FileFailReason): void {
    if (this.stopped !== null) return;
    this.stopped = reason;
    this.releaseDrain();
  }

  private waitForDrain(): Promise<void> {
    return new Promise((resolve) => {
      this.drainResolve = resolve;
      this.drainUnsub = this.opts.sink.onBufferedAmountLow(() =>
        this.releaseDrain()
      );
    });
  }

  private releaseDrain(): void {
    this.drainUnsub?.();
    this.drainUnsub = null;
    const resolve = this.drainResolve;
    this.drainResolve = null;
    resolve?.();
  }
}

export type OfferProblem =
  | "empty"
  | "too-large"
  | "bad-name"
  | "bad-chunking"
  | "bad-key";

/** Receiver-side offer validation (spec §3) — defense in depth. */
export function validateOffer(offer: FileOffer): OfferProblem | null {
  if (!Number.isInteger(offer.size) || offer.size <= 0) return "empty";
  if (offer.size > MAX_FILE_BYTES) return "too-large";
  if (offer.name.length === 0 || offer.name.length > MAX_FILE_NAME_CHARS) {
    return "bad-name";
  }
  if (
    offer.chunkSize !== CHUNK_BYTES ||
    offer.chunkCount !== chunkCountFor(offer.size)
  ) {
    return "bad-chunking";
  }
  try {
    if (
      typeof offer.key !== "string" ||
      base64urlToBytes(offer.key).length !== FILE_KEY_BYTES
    ) {
      return "bad-key";
    }
  } catch {
    return "bad-key";
  }
  return null;
}

export class FileReceiveJob {
  readonly id: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  private readonly key: CryptoKey;
  private chunks: Uint8Array[] = [];
  private bytesReceived = 0;
  private nextSeq = 0;

  private constructor(offer: FileOffer, key: CryptoKey) {
    this.id = offer.id;
    this.name = offer.name;
    this.mime = offer.mime;
    this.size = offer.size;
    this.key = key;
  }

  /** The offer must have passed validateOffer. */
  static async create(offer: FileOffer): Promise<FileReceiveJob> {
    return new FileReceiveJob(
      offer,
      await importFileKey(base64urlToBytes(offer.key)),
    );
  }

  /**
   * Decrypt and store one binary frame; resolves to the bytes received so
   * far. Throws on decrypt failure, a foreign transfer id, out-of-order seq,
   * or byte overflow — all fatal for this transfer.
   */
  async acceptFrame(frame: ArrayBuffer): Promise<number> {
    const { transferId, seq, bytes } = await decryptFileChunk(this.key, frame);
    if (transferId !== this.id) throw new Error("chunk for another transfer");
    if (seq !== this.nextSeq) {
      throw new Error(
        `chunk out of order: got ${seq}, expected ${this.nextSeq}`,
      );
    }
    if (this.bytesReceived + bytes.length > this.size) {
      throw new Error("received more bytes than offered");
    }
    this.chunks.push(bytes);
    this.nextSeq++;
    this.bytesReceived += bytes.length;
    return this.bytesReceived;
  }

  /** Verify completeness + hash, assemble the Blob. Throws on mismatch. */
  async finish(sha256: string): Promise<Blob> {
    if (
      this.bytesReceived !== this.size ||
      this.nextSeq !== chunkCountFor(this.size)
    ) {
      throw new Error("file-done before all chunks arrived");
    }
    const all = new Uint8Array(this.size);
    let offset = 0;
    for (const chunk of this.chunks) {
      all.set(chunk, offset);
      offset += chunk.length;
    }
    if ((await sha256Base64url(all)) !== sha256) {
      throw new Error("file hash mismatch");
    }
    return new Blob([all], { type: this.mime });
  }

  /** Drop buffered bytes immediately (cancel/disconnect — spec §3). */
  discard(): void {
    this.chunks = [];
  }
}
