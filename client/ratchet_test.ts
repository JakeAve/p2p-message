import { assertEquals, assertRejects } from "@std/assert";
import {
  base64urlToBytes,
  bytesToBase64url,
  generateEcdhKeyPair,
} from "./crypto.ts";
import {
  deriveRootKey,
  Ratchet,
  RatchetError,
  type RatchetMessage,
} from "./ratchet.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const AD = enc("transcript|v3");

async function pair(bobAd: Uint8Array = AD) {
  const rk = await deriveRootKey(
    crypto.getRandomValues(new Uint8Array(32)),
    crypto.getRandomValues(new Uint8Array(64)).buffer,
  );
  const bobKeys = await generateEcdhKeyPair();
  const alice = await Ratchet.initAlice(rk, bobKeys.publicKey, AD);
  const bob = await Ratchet.initBob(rk, bobKeys, bobAd);
  return { alice, bob };
}

async function assertRatchetError(p: Promise<unknown>, code: string) {
  const err = await assertRejects(() => p, RatchetError);
  assertEquals(err.code, code);
}

function tamper(
  msg: RatchetMessage,
  field: "h" | "ct",
  index: number,
): RatchetMessage {
  const bytes = base64urlToBytes(msg[field]);
  bytes[index] ^= 0x01;
  return { ...msg, [field]: bytesToBase64url(bytes) };
}

const dhPub = (msg: RatchetMessage) =>
  bytesToBase64url(base64urlToBytes(msg.h).slice(0, 65));

Deno.test("ratchet: ping-pong round trip over several turns", async () => {
  const { alice, bob } = await pair();
  for (let turn = 0; turn < 4; turn++) {
    const a = await alice.encrypt(enc(`a${turn}`));
    assertEquals(dec(await bob.decrypt(a)), `a${turn}`);
    const b = await bob.encrypt(enc(`b${turn}`));
    assertEquals(dec(await alice.decrypt(b)), `b${turn}`);
  }
});

Deno.test("ratchet: crossing messages when both sides send before receiving", async () => {
  const { alice, bob } = await pair();
  assertEquals(dec(await bob.decrypt(await alice.encrypt(enc("a0")))), "a0");

  const a1 = await alice.encrypt(enc("a1"));
  const a2 = await alice.encrypt(enc("a2"));
  const b0 = await bob.encrypt(enc("b0"));
  const b1 = await bob.encrypt(enc("b1"));
  assertEquals(dec(await alice.decrypt(b0)), "b0");
  assertEquals(dec(await bob.decrypt(a1)), "a1");
  assertEquals(dec(await alice.decrypt(b1)), "b1");
  assertEquals(dec(await bob.decrypt(a2)), "a2");

  // Next turn's DH step checks pn == Nr with non-zero counts (3 and 2).
  const a3 = await alice.encrypt(enc("a3"));
  const b2 = await bob.encrypt(enc("b2"));
  assertEquals(dec(await bob.decrypt(a3)), "a3");
  assertEquals(dec(await alice.decrypt(b2)), "b2");
});

Deno.test("ratchet: skipped n throws out-of-order and the next correct message still decrypts", async () => {
  const { alice, bob } = await pair();
  const m0 = await alice.encrypt(enc("m0"));
  const m1 = await alice.encrypt(enc("m1"));
  const m2 = await alice.encrypt(enc("m2"));
  await bob.decrypt(m0);
  await assertRatchetError(bob.decrypt(m2), "out-of-order");
  assertEquals(dec(await bob.decrypt(m1)), "m1");
  assertEquals(dec(await bob.decrypt(m2)), "m2");
});

Deno.test("ratchet: a message lost before a DH step throws out-of-order (pn != Nr)", async () => {
  const { alice, bob } = await pair();
  await bob.decrypt(await alice.encrypt(enc("a0")));
  await alice.encrypt(enc("a1 (lost)"));
  await alice.decrypt(await bob.encrypt(enc("b0")));
  await assertRatchetError(
    bob.decrypt(await alice.encrypt(enc("a2"))),
    "out-of-order",
  );
});

Deno.test("ratchet: a flipped pn byte on a same-chain message throws bad-tag", async () => {
  const { alice, bob } = await pair();
  await bob.decrypt(await alice.encrypt(enc("m0")));
  const m1 = await alice.encrypt(enc("m1"));
  await assertRatchetError(bob.decrypt(tamper(m1, "h", 68)), "bad-tag");
  assertEquals(dec(await bob.decrypt(m1)), "m1");
});

Deno.test("ratchet: a flipped ciphertext byte throws bad-tag", async () => {
  const { alice, bob } = await pair();
  const m0 = await alice.encrypt(enc("m0"));
  await assertRatchetError(bob.decrypt(tamper(m0, "ct", 0)), "bad-tag");
  assertEquals(dec(await bob.decrypt(m0)), "m0");
});

Deno.test("ratchet: mismatched AD throws bad-tag", async () => {
  const { alice, bob } = await pair(enc("other|v3"));
  await assertRatchetError(
    bob.decrypt(await alice.encrypt(enc("m0"))),
    "bad-tag",
  );
});

Deno.test("ratchet: a bad header length or invalid point throws bad-header", async () => {
  const { alice, bob } = await pair();
  const m0 = await alice.encrypt(enc("m0"));
  const h = base64urlToBytes(m0.h);
  await assertRatchetError(
    bob.decrypt({ ...m0, h: bytesToBase64url(h.slice(1)) }),
    "bad-header",
  );
  await assertRatchetError(bob.decrypt(tamper(m0, "h", 64)), "bad-header");
  assertEquals(dec(await bob.decrypt(m0)), "m0");
});

Deno.test("ratchet: Bob encrypting before his first receive throws cannot-send", async () => {
  const { bob } = await pair();
  await assertRatchetError(bob.encrypt(enc("too early")), "cannot-send");
});

Deno.test("ratchet: a new DH public key appears in the header after each turn", async () => {
  const { alice, bob } = await pair();
  const seen = new Set<string>();
  for (let turn = 0; turn < 3; turn++) {
    const a = [await alice.encrypt(enc("x")), await alice.encrypt(enc("y"))];
    assertEquals(dhPub(a[0]), dhPub(a[1]));
    for (const m of a) await bob.decrypt(m);
    const b = [await bob.encrypt(enc("x")), await bob.encrypt(enc("y"))];
    assertEquals(dhPub(b[0]), dhPub(b[1]));
    for (const m of b) await alice.decrypt(m);
    for (const key of [dhPub(a[0]), dhPub(b[0])]) {
      assertEquals(seen.has(key), false);
      seen.add(key);
    }
  }
});

Deno.test("ratchet: a forged header with a fresh DH key throws bad-tag and leaves state unchanged", async () => {
  const { alice, bob } = await pair();
  const m0 = await alice.encrypt(enc("m0"));
  const forged = base64urlToBytes(m0.h);
  const mallory = await generateEcdhKeyPair();
  forged.set(
    new Uint8Array(await crypto.subtle.exportKey("raw", mallory.publicKey)),
  );
  await assertRatchetError(
    bob.decrypt({ ...m0, h: bytesToBase64url(forged) }),
    "bad-tag",
  );
  assertEquals(dec(await bob.decrypt(m0)), "m0");
});
