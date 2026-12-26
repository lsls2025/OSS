package main

import (
	"bytes"
	"crypto/aes"
	"encoding/binary"
	"errors"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

var (
	v1Magic = []byte{0x07, 0x08, 'V', '1', 0x08, 0x07}
	v2Magic = []byte{0x07, 0x08, 'V', '2', 0x08, 0x07}
	v1Key   = []byte("cfcd208495d565ef")
)

func detectImageExt(data []byte) string {
	pre := func(m ...byte) bool { return len(data) >= len(m) && bytes.HasPrefix(data, m) }
	switch {
	case pre(0xff, 0xd8, 0xff):
		return ".jpg"
	case pre(0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a):
		return ".png"
	case pre('G', 'I', 'F', '8'):
		return ".gif"
	case pre('R', 'I', 'F', 'F') && len(data) >= 12 && string(data[8:12]) == "WEBP":
		return ".webp"
	case pre('w', 'x', 'g', 'f'):
		return ".wxgf"
	case pre('B', 'M'):
		return ".bmp"
	}
	return ""
}

func unpadPKCS7(d []byte) []byte {
	if len(d) == 0 {
		return d
	}
	pad := int(d[len(d)-1])
	if pad >= 1 && pad <= 16 && len(d) >= pad {
		ok := true
		for _, b := range d[len(d)-pad:] {
			if int(b) != pad {
				ok = false
				break
			}
		}
		if ok {
			return d[:len(d)-pad]
		}
	}
	return d
}

func decryptV4Dat(raw, aesKey []byte, xorKey byte) ([]byte, string, bool) {
	if len(raw) < 15 {
		return nil, "", false
	}
	aesSize := int(binary.LittleEndian.Uint32(raw[6:10]))
	xorSize := int(binary.LittleEndian.Uint32(raw[10:14]))
	aesPadded := 0
	if aesSize > 0 {
		aesPadded = ((aesSize / 16) + 1) * 16
	}
	off := 15
	if off+aesPadded > len(raw) {
		return nil, "", false
	}
	var out []byte
	if aesPadded > 0 {
		block, err := aes.NewCipher(aesKey)
		if err != nil {
			return nil, "", false
		}
		if aesPadded%aes.BlockSize != 0 {
			return nil, "", false
		}
		dec := make([]byte, aesPadded)
		for i := 0; i+16 <= aesPadded; i += 16 {
			block.Decrypt(dec[i:i+16], raw[off+i:off+i+16])
		}
		out = append(out, unpadPKCS7(dec)...)
		off += aesPadded
	}
	midEnd := len(raw) - xorSize
	if midEnd > off {
		out = append(out, raw[off:midEnd]...)
		off = midEnd
	}
	if xorSize > 0 && off < len(raw) {
		tail := make([]byte, len(raw)-off)
		copy(tail, raw[off:])
		for i := 0; i < len(tail) && i < xorSize; i++ {
			tail[i] ^= xorKey
		}
		out = append(out, tail...)
	}
	ext := detectImageExt(out)
	if ext != "" {
		return out, ext, true
	}
	return nil, "", false
}

func guessXorKey(raw []byte) byte {
	if len(raw) >= 2 {
		k1 := raw[len(raw)-2] ^ 0xFF
		k2 := raw[len(raw)-1] ^ 0xD9
		if k1 == k2 {
			return k1
		}
	}
	return 0x1C
}

// decodeWXGF converts a WeChat WXGF (HEVC) image into JPEG via bundled ffmpeg.exe.
func decodeWXGF(data []byte) ([]byte, bool) {
	idx := bytes.Index(data, []byte{0, 0, 0, 1, 0x40, 0x01})
	if idx < 0 {
		idx = bytes.Index(data, []byte{0, 0, 0, 1, 0x42, 0x01})
	}
	if idx < 0 {
		idx = bytes.Index(data, []byte{0, 0, 0, 1})
	}
	if idx < 0 {
		log.Printf("wxgf no startcode len=%d head=%x", len(data), data[:16])
		return nil, false
	}
	hevc := data[idx:]
	if _, err := os.Stat(ffmpegPath); err != nil {
		log.Printf("wxgf ffmpeg missing path=%q err=%v", ffmpegPath, err)
		return nil, false
	}
	cmd := exec.Command(ffmpegPath, "-hide_banner", "-loglevel", "error", "-f", "hevc", "-i", "pipe:0", "-frames:v", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1")
	// CRITICAL: never let ffmpeg create a console window (it would flash and steal focus)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000} // CREATE_NO_WINDOW
	cmd.Stdin = bytes.NewReader(hevc)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		log.Printf("wxgf ffmpeg start fail err=%v", err)
		return nil, false
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		if err == nil && bytes.HasPrefix(stdout.Bytes(), []byte{0xff, 0xd8, 0xff}) {
			return stdout.Bytes(), true
		}
		log.Printf("wxgf ffmpeg fail err=%v stderr=%s stdout=%d inlen=%d", err, strings.TrimSpace(stderr.String()), stdout.Len(), len(hevc))
	case <-time.After(20 * time.Second):
		_ = cmd.Process.Kill()
		log.Printf("wxgf ffmpeg timeout inlen=%d", len(hevc))
	}
	return nil, false
}

var errDecodeFail = errors.New("decode failed")

// DecodeDatImage decrypts a WeChat .dat image into standard image bytes. Returns bytes+ext.
func (s *Store) DecodeDatImage(datPath string) ([]byte, string, error) {
	// reuse decoded cache produced by the earlier python tool if present
	if home, err := os.UserHomeDir(); err == nil {
		h := md5Hex(datPath)[:16]
		for _, ext := range []string{".jpg", ".png", ".gif", ".webp"} {
			p := filepath.Join(home, ".wechat-readonly-mcp", "db_cache", "decoded_images", h+ext)
			if fi, err := os.Stat(p); err == nil && fi.Size() > 0 {
				if b, err := os.ReadFile(p); err == nil {
					if e := detectImageExt(b); e != "" && e != ".wxgf" {
						return b, e, nil
					}
				}
			}
		}
	}
	raw, err := os.ReadFile(datPath)
	if err != nil {
		return nil, "", err
	}
	if ext := detectImageExt(raw); ext != "" {
		return finalizeImage(raw, ext)
	}
	if bytes.HasPrefix(raw, v1Magic) {
		xk := guessXorKey(raw)
		for _, k := range []byte{xk, 0x37, 0x1C} {
			if img, ext, ok := decryptV4Dat(raw, v1Key, k); ok {
				return finalizeImage(img, ext)
			}
		}
	}
	if bytes.HasPrefix(raw, v2Magic) && len(s.v2Key) > 0 {
		if img, ext, ok := decryptV4Dat(raw, s.v2Key, s.v2Xor); ok {
			return finalizeImage(img, ext)
		}
		if xk := guessXorKey(raw); xk != s.v2Xor {
			if img, ext, ok := decryptV4Dat(raw, s.v2Key, xk); ok {
				return finalizeImage(img, ext)
			}
		}
	}
	return nil, "", errDecodeFail
}

func finalizeImage(img []byte, ext string) ([]byte, string, error) {
	if ext == ".wxgf" {
		jpg, ok := decodeWXGF(img)
		if !ok {
			return nil, "", errors.New("wxgf-needs-ffmpeg")
		}
		return jpg, ".jpg", nil
	}
	if ext == ".bmp" {
		return nil, "", errDecodeFail
	}
	return img, ext, nil
}

var _ = strings.TrimSpace