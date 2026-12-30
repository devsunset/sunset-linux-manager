package server

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base32"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"strings"
	"time"
)

// Node판 totp.ts: RFC 6238 TOTP 자체 구현 + 복구 코드 + AES-256-GCM 비밀 암호화.

var base32NoPad = base32.StdEncoding.WithPadding(base32.NoPadding)

func base32Encode(raw []byte) string {
	return base32NoPad.EncodeToString(raw)
}

func base32Decode(text string) ([]byte, error) {
	cleaned := strings.Map(func(ch rune) rune {
		if ch == ' ' || ch == '=' || ch == '-' || ch == '\t' || ch == '\n' || ch == '\r' {
			return -1
		}
		return ch
	}, strings.ToUpper(text))
	return base32NoPad.DecodeString(cleaned)
}

// generateTotpSecret은 160비트 무작위 비밀을 base32 문자열로 만든다.
func generateTotpSecret() string {
	raw := make([]byte, 20)
	if _, err := rand.Read(raw); err != nil {
		panic(err)
	}
	return base32Encode(raw)
}

func otpauthURL(secret, accountName string) string {
	issuer := "SUNSET Linux Manager"
	label := encodePathSegment(issuer + ":" + accountName)
	return fmt.Sprintf("otpauth://totp/%s?secret=%s&issuer=%s&algorithm=SHA1&digits=6&period=30",
		label, secret, strings.ReplaceAll(issuer, " ", "+"))
}

// hotp는 RFC 4226 HOTP다.
func hotp(secretBytes []byte, counter int64, digits int) string {
	var counterBuffer [8]byte
	binary.BigEndian.PutUint64(counterBuffer[:], uint64(counter))
	mac := hmac.New(sha1.New, secretBytes)
	mac.Write(counterBuffer[:])
	digest := mac.Sum(nil)
	offset := digest[len(digest)-1] & 0x0f
	binaryCode := (uint32(digest[offset]&0x7f) << 24) |
		(uint32(digest[offset+1]) << 16) |
		(uint32(digest[offset+2]) << 8) |
		uint32(digest[offset+3])
	mod := uint32(1)
	for i := 0; i < digits; i++ {
		mod *= 10
	}
	return fmt.Sprintf("%0*d", digits, binaryCode%mod)
}

func totpAt(secretBase32 string, timeMs int64, digits int) (string, error) {
	secretBytes, err := base32Decode(secretBase32)
	if err != nil {
		return "", err
	}
	return hotp(secretBytes, timeMs/1000/30, digits), nil
}

// verifyTotp는 현재 시각 기준 ±1 스텝까지 허용하고 상수 시간으로 비교한다.
func verifyTotp(secretBase32, code string, at time.Time) bool {
	normalized := strings.Map(func(ch rune) rune {
		if ch == ' ' || ch == '-' || ch == '\t' || ch == '\n' || ch == '\r' {
			return -1
		}
		return ch
	}, code)
	if len(normalized) != 6 {
		return false
	}
	for _, ch := range normalized {
		if ch < '0' || ch > '9' {
			return false
		}
	}
	secretBytes, err := base32Decode(secretBase32)
	if err != nil {
		return false
	}
	counter := at.Unix() / 30
	matched := false
	for _, delta := range []int64{-1, 0, 1} {
		expected := hotp(secretBytes, counter+delta, 6)
		if subtle.ConstantTimeCompare([]byte(expected), []byte(normalized)) == 1 {
			matched = true
		}
	}
	return matched
}

// generateRecoveryCodes는 base32 4-4-4 형식 복구 코드를 만든다. 해시만 저장한다.
func generateRecoveryCodes(count int) []string {
	codes := make([]string, 0, count)
	for i := 0; i < count; i++ {
		raw := make([]byte, 8)
		if _, err := rand.Read(raw); err != nil {
			panic(err)
		}
		encoded := base32Encode(raw)
		if len(encoded) > 12 {
			encoded = encoded[:12]
		}
		codes = append(codes, encoded[0:4]+"-"+encoded[4:8]+"-"+encoded[8:12])
	}
	return codes
}

func hashRecoveryCode(code string) string {
	normalized := strings.Map(func(ch rune) rune {
		if ch == ' ' || ch == '-' || ch == '\t' || ch == '\n' || ch == '\r' {
			return -1
		}
		return ch
	}, strings.ToUpper(code))
	sum := sha256.Sum256([]byte(normalized))
	return hex.EncodeToString(sum[:])
}

const encryptedPrefix = "enc:v1:"

func encryptionKey(rawKey string) ([]byte, error) {
	if rawKey == "" {
		return nil, nil
	}
	key, err := base64.StdEncoding.DecodeString(rawKey)
	if err != nil || len(key) != 32 {
		return nil, fmt.Errorf("[server] SECRET_ENCRYPTION_KEY는 base64로 인코딩한 32바이트 키여야 합니다.")
	}
	return key, nil
}

// encryptSecret은 SECRET_ENCRYPTION_KEY가 있으면 AES-256-GCM으로 감싼다.
func encryptSecret(plain, rawKey string) (string, error) {
	key, err := encryptionKey(rawKey)
	if err != nil {
		return "", err
	}
	if key == nil {
		return plain, nil
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	iv := make([]byte, 12)
	if _, err := rand.Read(iv); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nil, iv, []byte(plain), nil)
	// Node판 형식: iv.tag.ciphertext (tag는 암호문과 분리 저장)
	tag := sealed[len(sealed)-16:]
	ciphertext := sealed[:len(sealed)-16]
	encode := base64.RawURLEncoding.EncodeToString
	return encryptedPrefix + encode(iv) + "." + encode(tag) + "." + encode(ciphertext), nil
}

func decryptSecret(stored, rawKey string) (string, error) {
	if !strings.HasPrefix(stored, encryptedPrefix) {
		return stored, nil
	}
	key, err := encryptionKey(rawKey)
	if err != nil {
		return "", err
	}
	if key == nil {
		return "", fmt.Errorf("[server] 암호화된 TOTP 비밀이 있으나 SECRET_ENCRYPTION_KEY가 없습니다.")
	}
	parts := strings.Split(stored[len(encryptedPrefix):], ".")
	if len(parts) != 3 {
		return "", fmt.Errorf("[server] TOTP 비밀 형식이 손상되었습니다.")
	}
	decode := base64.RawURLEncoding.DecodeString
	iv, err := decode(parts[0])
	if err != nil {
		return "", fmt.Errorf("[server] TOTP 비밀 형식이 손상되었습니다.")
	}
	tag, err := decode(parts[1])
	if err != nil {
		return "", fmt.Errorf("[server] TOTP 비밀 형식이 손상되었습니다.")
	}
	ciphertext, err := decode(parts[2])
	if err != nil {
		return "", fmt.Errorf("[server] TOTP 비밀 형식이 손상되었습니다.")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	plain, err := gcm.Open(nil, iv, append(ciphertext, tag...), nil)
	if err != nil {
		return "", fmt.Errorf("[server] TOTP 비밀 복호화에 실패했습니다.")
	}
	return string(plain), nil
}
