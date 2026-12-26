package main

import (
	"bytes"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var mediaHTTP = &http.Client{Timeout: 12 * time.Second}

func httpGetBytes(rawURL string) ([]byte, error) {
	req, err := http.NewRequest("GET", rawURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)")
	resp, err := mediaHTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("http %d", resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, 24<<20))
}

// trySaveEmoji downloads the original sticker (plaintext gif/png/jpg/webp) from the
// cdnurl embedded in the message XML (or looked up in emoticon.db) and stores it.
func (a *Archiver) trySaveEmoji(chat, shard string, id int64) bool {
	var ts int64
	var extraStr sql.NullString
	if err := a.db.QueryRow(`SELECT ts, extra FROM messages WHERE chat_id=? AND shard=? AND local_id=?`, chat, shard, id).Scan(&ts, &extraStr); err != nil {
		return false
	}
	extra := map[string]any{}
	json.Unmarshal([]byte(extraStr.String), &extra)
	if a.hasSavedMarker(extra) {
		return true
	}
	md5v, _ := extra["emoji_md5"].(string)
	urlStr, _ := extra["emoji_url"].(string)
	if md5v == "" || urlStr == "" {
		// 旧归档里可能只有 md5 没存 XML 里的 cdnurl，回微信源库重读一遍
		a.recoverExtra(chat, shard, id, ts, "emoji", extra)
		md5v, _ = extra["emoji_md5"].(string)
		urlStr, _ = extra["emoji_url"].(string)
	}
	if md5v == "" {
		extra["saved_skip"] = "emoji_no_md5"
		a.updateExtra(chat, shard, id, extra)
		return true
	}
	if urlStr == "" {
		urlStr = a.store.EmojiCDNURL(md5v)
	}
	if urlStr == "" {
		extra["saved_skip"] = "emoji_no_url"
		a.updateExtra(chat, shard, id, extra)
		return true
	}
	data, err := httpGetBytes(urlStr)
	if err != nil {
		log.Printf("emoji dl fail md5=%s err=%v", md5v, err)
		return false
	}
	ext := detectImageExt(data)
	if ext == ".wxgf" {
		if jpg, ok := decodeWXGF(data); ok {
			data, ext = jpg, ".jpg"
		} else {
			return false
		}
	}
	if ext == "" || ext == ".bmp" {
		log.Printf("emoji bad format md5=%s len=%d ext=%q", md5v, len(data), ext)
		return false
	}
	rel := filepath.ToSlash(filepath.Join("emoji", md5v+ext))
	if err := writeFileAtomic(filepath.Join(mediaDir, rel), data); err != nil {
		return false
	}
	// 清掉旧的加密 .dat/.thumb 占位文件
	for _, old := range []string{md5v + ".dat", md5v + ".thumb"} {
		_ = os.Remove(filepath.Join(mediaDir, "emoji", old))
	}
	delete(extra, "saved_emoji_thumb")
	delete(extra, "saved_emoji_raw")
	delete(extra, "saved_skip")
	extra["saved_emoji"] = rel
	a.updateExtra(chat, shard, id, extra)
	return true
}

func pcmToWav(pcm []byte, sampleRate int) []byte {
	out := &bytes.Buffer{}
	out.WriteString("RIFF")
	binary.Write(out, binary.LittleEndian, uint32(36+len(pcm)))
	out.WriteString("WAVEfmt ")
	binary.Write(out, binary.LittleEndian, uint32(16))
	binary.Write(out, binary.LittleEndian, uint16(1)) // PCM
	binary.Write(out, binary.LittleEndian, uint16(1)) // mono
	binary.Write(out, binary.LittleEndian, uint32(sampleRate))
	binary.Write(out, binary.LittleEndian, uint32(sampleRate*2))
	binary.Write(out, binary.LittleEndian, uint16(2))
	binary.Write(out, binary.LittleEndian, uint16(16))
	out.WriteString("data")
	binary.Write(out, binary.LittleEndian, uint32(len(pcm)))
	out.Write(pcm)
	return out.Bytes()
}

// silkToWav decodes a Tencent SILK v3 blob into a 24kHz mono WAV via bundled silk_v3_decoder.exe.
func silkToWav(silk []byte) ([]byte, error) {
	dec := filepath.Join(rootDir, "silk_v3_decoder.exe")
	if _, err := os.Stat(dec); err != nil {
		return nil, fmt.Errorf("missing silk_v3_decoder.exe")
	}
	tmpDir := filepath.Join(dataDir, "tmp")
	if err := os.MkdirAll(tmpDir, 0o755); err != nil {
		return nil, err
	}
	inF, err := os.CreateTemp(tmpDir, "v*.silk")
	if err != nil {
		return nil, err
	}
	inName := inF.Name()
	if _, err := inF.Write(silk); err != nil {
		inF.Close()
		_ = os.Remove(inName)
		return nil, err
	}
	inF.Close()
	outF, err := os.CreateTemp(tmpDir, "v*.pcm")
	if err != nil {
		_ = os.Remove(inName)
		return nil, err
	}
	outName := outF.Name()
	outF.Close()
	defer os.Remove(inName)
	defer os.Remove(outName)
	// 统一前缀 0x02（微信语音库里的 blob 已经是 0x02 #!SILK_V3，这里做一次兜底）
	if len(silk) > 0 && silk[0] != 0x02 && bytes.HasPrefix(silk, []byte("#!SILK")) {
		s2 := append([]byte{0x02}, silk...)
		_ = os.WriteFile(inName, s2, 0o644)
	}
	cmd := exec.Command(dec, inName, outName)
	cmd.Dir = tmpDir
	// 绝不弹出控制台窗口
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
	if out, err := cmd.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("silk decoder: %v %s", err, strings.TrimSpace(string(out)))
	}
	pcm, err := os.ReadFile(outName)
	if err != nil {
		return nil, err
	}
	if len(pcm) < 32 {
		return nil, fmt.Errorf("empty pcm")
	}
	return pcmToWav(pcm, 24000), nil
}

// trySaveVoice extracts SILK audio from VoiceInfo, decodes to WAV and stores it.
func (a *Archiver) trySaveVoice(chat, shard string, id int64) bool {
	var ts int64
	var extraStr sql.NullString
	if err := a.db.QueryRow(`SELECT ts, extra FROM messages WHERE chat_id=? AND shard=? AND local_id=?`, chat, shard, id).Scan(&ts, &extraStr); err != nil {
		return false
	}
	extra := map[string]any{}
	json.Unmarshal([]byte(extraStr.String), &extra)
	if a.hasSavedMarker(extra) {
		return true
	}
	svrID := int64(0)
	if s, ok := extra["svr_id"].(string); ok {
		svrID, _ = strconv.ParseInt(s, 10, 64)
	}
	if _, ok := extra["voice_ms"]; !ok || svrID == 0 {
		a.recoverExtra(chat, shard, id, ts, "voice", extra)
		if s, ok := extra["svr_id"].(string); ok {
			svrID, _ = strconv.ParseInt(s, 10, 64)
		}
	}
	silk := a.store.VoiceData(svrID, id, chat)
	if len(silk) == 0 {
		log.Printf("voice data missing chat=%s id=%d svr=%d", chat, id, svrID)
		return false
	}
	wav, err := silkToWav(silk)
	if err != nil {
		log.Printf("voice decode fail chat=%s id=%d err=%v", chat, id, err)
		extra["saved_skip"] = "voice_decode_failed"
		a.updateExtra(chat, shard, id, extra)
		return true
	}
	rel := filepath.ToSlash(filepath.Join("voice", safeName(chat), time.Unix(ts, 0).Format("2006-01"), fmt.Sprintf("%d.wav", id)))
	if err := writeFileAtomic(filepath.Join(mediaDir, rel), wav); err != nil {
		return false
	}
	delete(extra, "saved_skip")
	extra["saved_voice"] = rel
	a.updateExtra(chat, shard, id, extra)
	return true
}