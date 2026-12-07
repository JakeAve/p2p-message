import { assertEquals, assertThrows } from "@std/assert";
import {
  CHUNK_BYTES,
  chunkCountFor,
  MAX_FILE_BYTES,
  parseFrame,
  WIRE_VERSION,
  WireError,
} from "./wire.ts";

Deno.test("WIRE_VERSION is 3", () => {
  assertEquals(WIRE_VERSION, 3);
});

Deno.test("parseFrame accepts a valid pubkey frame", () => {
  const raw = JSON.stringify({ v: 3, type: "pubkey", key: "abc", kem: "def" });
  assertEquals(parseFrame(raw), {
    v: 3,
    type: "pubkey",
    key: "abc",
    kem: "def",
  });
});

Deno.test("parseFrame accepts a valid kem-ct frame", () => {
  const raw = JSON.stringify({ v: 3, type: "kem-ct", ct: "Y3Q" });
  assertEquals(parseFrame(raw), { v: 3, type: "kem-ct", ct: "Y3Q" });
});

Deno.test("parseFrame accepts a valid enc frame", () => {
  const raw = JSON.stringify({
    v: 3,
    type: "enc",
    h: "aA",
    iv: "aXY",
    ct: "Y3Q",
  });
  assertEquals(parseFrame(raw), {
    v: 3,
    type: "enc",
    h: "aA",
    iv: "aXY",
    ct: "Y3Q",
  });
});

Deno.test("parseFrame ignores unknown extra fields on valid frames", () => {
  const raw = JSON.stringify({ v: 3, type: "kem-ct", ct: "c", junk: true });
  assertEquals(parseFrame(raw), { v: 3, type: "kem-ct", ct: "c" });
});

Deno.test("parseFrame throws bad-json on invalid JSON", () => {
  const err = assertThrows(() => parseFrame("{not json"), WireError);
  assertEquals(err.code, "bad-json");
});

Deno.test("parseFrame throws bad-version on unknown version", () => {
  // v1 = pre-ML-KEM peer (ECDH-only handshake)
  const rawV1 = JSON.stringify({ v: 1, type: "pubkey", key: "abc" });
  const err = assertThrows(() => parseFrame(rawV1), WireError);
  assertEquals(err.code, "bad-version");

  const rawV0 = JSON.stringify({ v: 0, type: "enc", iv: "a", ct: "b" });
  const err0 = assertThrows(() => parseFrame(rawV0), WireError);
  assertEquals(err0.code, "bad-version");

  // v2 = static-key peer (no ratchet)
  const rawV2 = JSON.stringify({ v: 2, type: "enc", iv: "a", ct: "b" });
  const err2 = assertThrows(() => parseFrame(rawV2), WireError);
  assertEquals(err2.code, "bad-version");
});

Deno.test("parseFrame throws bad-frame on missing or wrong fields", () => {
  const cases = [
    JSON.stringify({ type: "pubkey", key: "abc" }), // v missing
    JSON.stringify({ v: "1", type: "pubkey", key: "abc" }), // v not a number
    JSON.stringify({ v: 3, type: "pubkey", kem: "k" }), // key missing
    JSON.stringify({ v: 3, type: "pubkey", key: 7, kem: "k" }), // key wrong type
    JSON.stringify({ v: 3, type: "pubkey", key: "abc" }), // kem missing
    JSON.stringify({ v: 3, type: "kem-ct" }), // ct missing
    JSON.stringify({ v: 3, type: "kem-ct", ct: 7 }), // ct wrong type
    JSON.stringify({ v: 3, type: "enc", h: "aA", iv: "aXY" }), // ct missing
    JSON.stringify({ v: 3, type: "enc", h: "aA", ct: "Y3Q" }), // iv missing
    JSON.stringify({ v: 3, type: "enc", iv: "aXY", ct: "Y3Q" }), // h missing
    JSON.stringify({ v: 3, type: "chat", content: "hi" }), // unknown type
    JSON.stringify(null),
    JSON.stringify([1, 2]),
    JSON.stringify("pubkey"),
    JSON.stringify(42),
  ];
  for (const raw of cases) {
    const err = assertThrows(() => parseFrame(raw), WireError);
    assertEquals(err.code, "bad-frame");
  }
});

Deno.test("chunkCountFor: exact multiples, remainders, and the 50 MB cap", () => {
  assertEquals(chunkCountFor(1), 1);
  assertEquals(chunkCountFor(CHUNK_BYTES), 1);
  assertEquals(chunkCountFor(CHUNK_BYTES + 1), 2);
  assertEquals(chunkCountFor(3 * CHUNK_BYTES), 3);
  assertEquals(chunkCountFor(MAX_FILE_BYTES), 3200);
});
