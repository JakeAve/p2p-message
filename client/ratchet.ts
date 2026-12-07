// Double Ratchet (Signal spec §3) for a reliable, ordered channel: no
// skipped-key store, so any gap is a hard error. Not safe for concurrent
// calls; the caller serializes encrypt/decrypt.
import {
  base64urlToBytes,
  bytesToBase64url,
  deriveSharedSecret,
  generateEcdhKeyPair,
} from "./crypto.ts";

export type RatchetMessage = { h: string; iv: string; ct: string };

export type RatchetErrorCode =
  | "bad-header"
  | "out-of-order"
  | "bad-tag"
  | "cannot-send";

export class RatchetError extends Error {
  code: RatchetErrorCode;

  constructor(code: RatchetErrorCode) {
    super(`ratchet error: ${code}`);
    this.name = "RatchetError";
    this.code = code;
  }
}

type Bytes = Uint8Array<ArrayBuffer>;

type State = {
  dhs: CryptoKeyPair;
  dhsRaw: Bytes;
  dhrRaw: Bytes | null;
  rk: Bytes;
  cks: Bytes | null;
  ckr: Bytes | null;
  ns: number;
  nr: number;
  pn: number;
};

const PUB_BYTES = 65;
const HEADER_BYTES = PUB_BYTES + 8;
const label = (purpose: string) =>
  new TextEncoder().encode(`p2p-msg/${purpose}/v1`);

async function hkdf(
  salt: Bytes,
  ikm: ArrayBuffer | Bytes,
  purpose: string,
  bits: number,
): Promise<Bytes> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info: label(purpose) },
      key,
      bits,
    ),
  );
}

export function deriveRootKey(
  fragmentSecret: Bytes,
  hybridShared: ArrayBuffer,
): Promise<Bytes> {
  return hkdf(fragmentSecret, hybridShared, "ratchet-root", 256);
}

async function kdfRk(rk: Bytes, dh: ArrayBuffer): Promise<[Bytes, Bytes]> {
  const out = await hkdf(rk, dh, "ratchet-rk", 512);
  return [out.slice(0, 32), out.slice(32)];
}

/** Returns [message key, next chain key]. */
async function kdfCk(ck: Bytes): Promise<[Bytes, Bytes]> {
  const key = await crypto.subtle.importKey(
    "raw",
    ck,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = async (b: number) =>
    new Uint8Array(await crypto.subtle.sign("HMAC", key, new Uint8Array([b])));
  return [await mac(0x01), await mac(0x02)];
}

async function messageKey(mk: Bytes): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    await hkdf(new Uint8Array(), mk, "ratchet-msg", 256),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
}

async function newDhs(): Promise<{ dhs: CryptoKeyPair; dhsRaw: Bytes }> {
  const dhs = await generateEcdhKeyPair();
  return { dhs, dhsRaw: await exportRaw(dhs.publicKey) };
}

async function exportRaw(key: CryptoKey): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.exportKey("raw", key));
}

function concat(a: Uint8Array, b: Uint8Array): Bytes {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export class Ratchet {
  #s: State;
  #ad: Bytes;

  private constructor(s: State, ad: Uint8Array) {
    this.#s = s;
    this.#ad = new Uint8Array(ad);
  }

  static async initAlice(
    rootKey: Bytes,
    bobPublicKey: CryptoKey,
    ad: Uint8Array,
  ): Promise<Ratchet> {
    const { dhs, dhsRaw } = await newDhs();
    const [rk, cks] = await kdfRk(
      rootKey,
      await deriveSharedSecret(dhs.privateKey, bobPublicKey),
    );
    return new Ratchet({
      dhs,
      dhsRaw,
      dhrRaw: await exportRaw(bobPublicKey),
      rk,
      cks,
      ckr: null,
      ns: 0,
      nr: 0,
      pn: 0,
    }, ad);
  }

  static async initBob(
    rootKey: Bytes,
    bobKeyPair: CryptoKeyPair,
    ad: Uint8Array,
  ): Promise<Ratchet> {
    return new Ratchet({
      dhs: bobKeyPair,
      dhsRaw: await exportRaw(bobKeyPair.publicKey),
      dhrRaw: null,
      rk: rootKey,
      cks: null,
      ckr: null,
      ns: 0,
      nr: 0,
      pn: 0,
    }, ad);
  }

  async encrypt(plaintext: Uint8Array): Promise<RatchetMessage> {
    const s = this.#s;
    if (!s.cks) throw new RatchetError("cannot-send");
    const [mk, cks] = await kdfCk(s.cks);
    const h = new Uint8Array(HEADER_BYTES);
    h.set(s.dhsRaw);
    const view = new DataView(h.buffer);
    view.setUint32(PUB_BYTES, s.pn, false);
    view.setUint32(PUB_BYTES + 4, s.ns, false);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: concat(this.#ad, h) },
      await messageKey(mk),
      new Uint8Array(plaintext),
    );
    this.#s = { ...s, cks, ns: s.ns + 1 };
    return {
      h: bytesToBase64url(h),
      iv: bytesToBase64url(iv),
      ct: bytesToBase64url(new Uint8Array(ct)),
    };
  }

  async decrypt(msg: RatchetMessage): Promise<Uint8Array> {
    let h: Bytes;
    try {
      h = base64urlToBytes(msg.h);
    } catch {
      throw new RatchetError("bad-header");
    }
    if (h.length !== HEADER_BYTES) throw new RatchetError("bad-header");
    const pub = h.slice(0, PUB_BYTES);
    const view = new DataView(h.buffer);
    const pn = view.getUint32(PUB_BYTES, false);
    const n = view.getUint32(PUB_BYTES + 4, false);

    let s = { ...this.#s };
    if (!s.dhrRaw || !equal(pub, s.dhrRaw)) {
      if (pn !== s.nr) throw new RatchetError("out-of-order");
      s = await dhStep(s, pub);
    }
    if (!s.ckr || n !== s.nr) throw new RatchetError("out-of-order");
    const [mk, ckr] = await kdfCk(s.ckr);

    let iv: Bytes, ct: Bytes;
    try {
      iv = base64urlToBytes(msg.iv);
      ct = base64urlToBytes(msg.ct);
    } catch {
      throw new RatchetError("bad-tag");
    }
    let plaintext: ArrayBuffer;
    try {
      plaintext = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: concat(this.#ad, h) },
        await messageKey(mk),
        ct,
      );
    } catch {
      throw new RatchetError("bad-tag");
    }
    this.#s = { ...s, ckr, nr: s.nr + 1 };
    return new Uint8Array(plaintext);
  }
}

async function dhStep(s: State, pub: Bytes): Promise<State> {
  let dhr: CryptoKey, dh: ArrayBuffer;
  try {
    dhr = await crypto.subtle.importKey(
      "raw",
      pub,
      { name: "ECDH", namedCurve: "P-256" },
      true,
      [],
    );
    dh = await deriveSharedSecret(s.dhs.privateKey, dhr);
  } catch {
    throw new RatchetError("bad-header");
  }
  const [rk1, ckr] = await kdfRk(s.rk, dh);
  const { dhs, dhsRaw } = await newDhs();
  const [rk, cks] = await kdfRk(
    rk1,
    await deriveSharedSecret(dhs.privateKey, dhr),
  );
  return {
    dhs,
    dhsRaw,
    dhrRaw: pub,
    rk,
    cks,
    ckr,
    ns: 0,
    nr: 0,
    pn: s.ns,
  };
}
