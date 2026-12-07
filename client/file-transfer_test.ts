// client/file-transfer_test.ts
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import {
  type ChunkSink,
  FileReceiveJob,
  FileSendJob,
  SEND_HIGH_WATER_BYTES,
  validateOffer,
} from "./file-transfer.ts";
import {
  base64urlToBytes,
  BinaryFrameError,
  bytesToBase64url,
  decryptFileChunk,
  encryptFileChunk,
  generateMessageId,
  sha256Base64url,
} from "./crypto.ts";
import {
  CHUNK_BYTES,
  chunkCountFor,
  type FileOffer,
  MAX_FILE_BYTES,
  type Payload,
} from "../shared/wire.ts";
import { flushAsync } from "./test-fakes.ts";

function keyOf(offer: Payload): Promise<CryptoKey> {
  assert(offer.type === "file-offer");
  return crypto.subtle.importKey(
    "raw",
    base64urlToBytes(offer.key),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
}

class FakeSink implements ChunkSink {
  frames: ArrayBuffer[] = [];
  bufferedAmount = 0;
  private lowListeners = new Set<() => void>();

  sendBinary(data: ArrayBuffer): void {
    this.frames.push(data);
  }
  onBufferedAmountLow(listener: () => void): () => void {
    this.lowListeners.add(listener);
    return () => this.lowListeners.delete(listener);
  }
  fireBufferedAmountLow(): void {
    for (const l of [...this.lowListeners]) l();
  }
}

function makeJob(bytes: Uint8Array, sink = new FakeSink()) {
  const controls: Payload[] = [];
  const progress: number[] = [];
  const job = new FileSendJob({
    id: generateMessageId(),
    bytes,
    name: "data.bin",
    mime: "application/octet-stream",
    sink,
    sendControl: (p) => {
      controls.push(p);
      return Promise.resolve();
    },
    onProgress: (done) => progress.push(done),
  });
  return { job, sink, controls, progress };
}

Deno.test("FileSendJob: offer carrying the key, in-order chunks that decrypt back under it, done with hash, progress", async () => {
  const bytes = crypto.getRandomValues(new Uint8Array(CHUNK_BYTES * 2 + 5));
  const { job, sink, controls, progress } = makeJob(bytes);
  assertEquals(await job.run(), true);
  const key = await keyOf(controls[0]);

  assertEquals(controls.length, 2);
  const offer = controls[0];
  assert(offer.type === "file-offer");
  assertEquals(offer.id, job.id);
  assertEquals(offer.size, bytes.length);
  assertEquals(offer.chunkSize, CHUNK_BYTES);
  assertEquals(offer.chunkCount, 3);
  const done = controls[1];
  assert(done.type === "file-done");
  assertEquals(done.id, job.id);

  assertEquals(sink.frames.length, 3);
  const reassembled = new Uint8Array(bytes.length);
  let offset = 0;
  for (let seq = 0; seq < 3; seq++) {
    const out = await decryptFileChunk(key, sink.frames[seq]);
    assertEquals(out.transferId, job.id);
    assertEquals(out.seq, seq);
    reassembled.set(out.bytes, offset);
    offset += out.bytes.length;
  }
  assertEquals(reassembled, bytes);
  assertEquals(progress, [CHUNK_BYTES, CHUNK_BYTES * 2, bytes.length]);
});

Deno.test("FileSendJob: pauses at high water and resumes on the low event", async () => {
  const bytes = new Uint8Array(CHUNK_BYTES * 2);
  const { job, sink } = makeJob(bytes);
  sink.bufferedAmount = SEND_HIGH_WATER_BYTES + 1;
  const running = job.run();
  await flushAsync();
  assertEquals(sink.frames.length, 0); // parked before the first chunk
  sink.bufferedAmount = 0;
  sink.fireBufferedAmountLow();
  assertEquals(await running, true);
  assertEquals(sink.frames.length, 2);
});

Deno.test("FileSendJob: stop() while parked ends the run without file-done", async () => {
  const { job, sink, controls } = makeJob(new Uint8Array(CHUNK_BYTES));
  sink.bufferedAmount = SEND_HIGH_WATER_BYTES + 1;
  const running = job.run();
  await flushAsync();
  job.stop("cancelled");
  assertEquals(await running, false);
  assertEquals(job.stopReason, "cancelled");
  assertEquals(sink.frames.length, 0);
  assertEquals(controls.filter((c) => c.type === "file-done"), []);
});

function offerFor(bytes: Uint8Array, id: string): FileOffer {
  return {
    type: "file-offer",
    id,
    name: "data.bin",
    mime: "application/octet-stream",
    size: bytes.length,
    chunkSize: CHUNK_BYTES,
    chunkCount: chunkCountFor(bytes.length),
    key: bytesToBase64url(crypto.getRandomValues(new Uint8Array(32))),
  };
}

async function framesFor(
  bytes: Uint8Array,
  id: string,
  key: CryptoKey,
): Promise<ArrayBuffer[]> {
  const frames: ArrayBuffer[] = [];
  for (let seq = 0; seq < chunkCountFor(bytes.length); seq++) {
    const end = Math.min(bytes.length, (seq + 1) * CHUNK_BYTES);
    frames.push(
      await encryptFileChunk(
        key,
        id,
        seq,
        bytes.subarray(seq * CHUNK_BYTES, end),
      ),
    );
  }
  return frames;
}

Deno.test("validateOffer: accepts a sane offer, rejects each violation", () => {
  const good = offerFor(new Uint8Array(100), generateMessageId());
  assertEquals(validateOffer(good), null);
  assertEquals(validateOffer({ ...good, size: 0 }), "empty");
  assertEquals(
    validateOffer({ ...good, size: MAX_FILE_BYTES + 1 }),
    "too-large",
  );
  assertEquals(validateOffer({ ...good, name: "" }), "bad-name");
  assertEquals(validateOffer({ ...good, name: "x".repeat(256) }), "bad-name");
  assertEquals(validateOffer({ ...good, chunkSize: 1024 }), "bad-chunking");
  assertEquals(validateOffer({ ...good, chunkCount: 99 }), "bad-chunking");
  const { key: _, ...keyless } = good;
  assertEquals(validateOffer(keyless as FileOffer), "bad-key");
  assertEquals(
    validateOffer({ ...good, key: bytesToBase64url(new Uint8Array(16)) }),
    "bad-key",
  );
  assertEquals(validateOffer({ ...good, key: "not base64url!" }), "bad-key");
});

Deno.test("FileReceiveJob: reassembles, verifies hash, builds the Blob", async () => {
  const id = generateMessageId();
  const bytes = crypto.getRandomValues(new Uint8Array(CHUNK_BYTES + 7));
  const offer = offerFor(bytes, id);
  const key = await keyOf(offer);
  const job = await FileReceiveJob.create(offer);
  const progress: number[] = [];
  for (const frame of await framesFor(bytes, id, key)) {
    progress.push(await job.acceptFrame(frame));
  }
  assertEquals(progress, [CHUNK_BYTES, bytes.length]);
  const blob = await job.finish(await sha256Base64url(bytes));
  assertEquals(new Uint8Array(await blob.arrayBuffer()), bytes);
  assertEquals(blob.type, "application/octet-stream");
});

Deno.test("per-transfer keys: two transfers get different keys, and a chunk from one fails to decrypt in the other", async () => {
  const bytes = new Uint8Array(10);
  const a = makeJob(bytes);
  const b = makeJob(bytes);
  await a.job.run();
  await b.job.run();
  const offerA = a.controls[0];
  const offerB = b.controls[0];
  assert(offerA.type === "file-offer" && offerB.type === "file-offer");
  assertNotEquals(offerA.key, offerB.key);
  const receiveB = await FileReceiveJob.create(offerB);
  const err = await assertRejects(
    () => receiveB.acceptFrame(a.sink.frames[0]),
    BinaryFrameError,
  );
  assertEquals(err.code, "bad-frame");
});

Deno.test("FileReceiveJob: out-of-order seq throws", async () => {
  const id = generateMessageId();
  const bytes = new Uint8Array(CHUNK_BYTES * 2);
  const offer = offerFor(bytes, id);
  const job = await FileReceiveJob.create(offer);
  const frames = await framesFor(bytes, id, await keyOf(offer));
  await assertRejects(() => job.acceptFrame(frames[1])); // expected seq 0
});

Deno.test("FileReceiveJob: finish with a wrong hash throws; finish incomplete throws", async () => {
  const id = generateMessageId();
  const bytes = crypto.getRandomValues(new Uint8Array(64));
  const offer = offerFor(bytes, id);
  const key = await keyOf(offer);
  const job = await FileReceiveJob.create(offer);
  await assertRejects(() =>
    job.finish("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
  );
  for (const frame of await framesFor(bytes, id, key)) {
    await job.acceptFrame(frame);
  }
  await assertRejects(() =>
    job.finish("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
  );
});
