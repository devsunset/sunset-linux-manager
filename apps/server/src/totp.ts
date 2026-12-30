import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

/**
 * TOTP(RFC 6238) 자체 구현. 외부 의존성 없이 HMAC-SHA1 기반 표준 알고리즘만 쓴다.
 * 비밀은 base32(RFC 4648)로 인코딩해 인증 앱과 주고받는다.
 */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(text: string): Buffer {
  const cleaned = text.toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of cleaned) {
    const index = BASE32_ALPHABET.indexOf(ch);
    if (index === -1) throw new Error("base32 형식이 올바르지 않습니다.");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** 160비트 무작위 비밀을 base32 문자열로 만든다. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function otpauthUrl(secret: string, accountName: string, issuer = "SUNSET Linux Manager"): string {
  const label = encodeURIComponent(`${issuer}:${accountName}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: "6",
    period: "30",
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/** RFC 4226 HOTP. digits 기본 6, 테스트 벡터 검증용으로 8도 지원한다. */
export function hotp(secretBytes: Buffer, counter: number, digits = 6): string {
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", secretBytes).update(counterBuffer).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  const binary =
    (((digest[offset] ?? 0) & 0x7f) << 24) |
    (((digest[offset + 1] ?? 0) & 0xff) << 16) |
    (((digest[offset + 2] ?? 0) & 0xff) << 8) |
    ((digest[offset + 3] ?? 0) & 0xff);
  return String(binary % 10 ** digits).padStart(digits, "0");
}

export function totpAt(secretBase32: string, timeMs: number, digits = 6): string {
  const counter = Math.floor(timeMs / 1000 / 30);
  return hotp(base32Decode(secretBase32), counter, digits);
}

/** 현재 시각 기준 ±1 스텝(±30초 시계 오차)까지 허용하고 상수 시간으로 비교한다. */
export function verifyTotp(secretBase32: string, code: string, timeMs = Date.now()): boolean {
  const normalized = code.replace(/[\s-]/g, "");
  if (!/^\d{6}$/.test(normalized)) return false;
  let secretBytes: Buffer;
  try {
    secretBytes = base32Decode(secretBase32);
  } catch {
    return false;
  }
  const counter = Math.floor(timeMs / 1000 / 30);
  const provided = Buffer.from(normalized, "utf8");
  let matched = false;
  for (const delta of [-1, 0, 1]) {
    const expected = Buffer.from(hotp(secretBytes, counter + delta), "utf8");
    if (expected.length === provided.length && timingSafeEqual(expected, provided)) {
      matched = true;
    }
  }
  return matched;
}

/** 복구코드: 사람이 적기 쉬운 base32 4-4-4 형식. 해시만 저장한다. */
export function generateRecoveryCodes(count = 8): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const raw = base32Encode(randomBytes(8)).slice(0, 12);
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`);
  }
  return codes;
}

export function hashRecoveryCode(code: string): string {
  const normalized = code.toUpperCase().replace(/[\s-]/g, "");
  return createHash("sha256").update(normalized).digest("hex");
}

/**
 * TOTP 비밀 저장 암호화(선택). SECRET_ENCRYPTION_KEY(base64 32바이트)가 있으면
 * AES-256-GCM으로 감싸고, 없으면 평문 그대로 둔다(DB 파일 0600이 1차 방어).
 */
const ENCRYPTED_PREFIX = "enc:v1:";

function encryptionKey(rawKey: string | undefined): Buffer | null {
  if (!rawKey) return null;
  const key = Buffer.from(rawKey, "base64");
  if (key.length !== 32) {
    throw new Error("[server] SECRET_ENCRYPTION_KEY는 base64로 인코딩한 32바이트 키여야 합니다.");
  }
  return key;
}

export function encryptSecret(plain: string, rawKey: string | undefined): string {
  const key = encryptionKey(rawKey);
  if (!key) return plain;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENCRYPTED_PREFIX}${iv.toString("base64url")}.${tag.toString("base64url")}.${ciphertext.toString("base64url")}`;
}

export function decryptSecret(stored: string, rawKey: string | undefined): string {
  if (!stored.startsWith(ENCRYPTED_PREFIX)) return stored;
  const key = encryptionKey(rawKey);
  if (!key) {
    throw new Error("[server] 암호화된 TOTP 비밀이 있으나 SECRET_ENCRYPTION_KEY가 없습니다.");
  }
  const parts = stored.slice(ENCRYPTED_PREFIX.length).split(".");
  if (parts.length !== 3) throw new Error("[server] TOTP 비밀 형식이 손상되었습니다.");
  const [ivPart, tagPart, dataPart] = parts as [string, string, string];
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivPart, "base64url"));
  decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataPart, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}
