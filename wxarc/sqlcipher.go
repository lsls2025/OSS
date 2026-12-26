package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/md5"
	"crypto/sha512"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	pageSz       = 4096
	keySz        = 32
	saltSz       = 16
	reserveSz    = 80
	walHeaderSz  = 32
	walFrameSz   = 24
	configNeedle = "com.Tencent.WCDB.Config.Cipher"
)

var (
	sqliteHdr     = []byte("SQLite format 3\x00")
	configXorMask = mustHex("d2c7442458020000004889442450488b450048844c2448488944254048584c24")
	literalRe     = regexp.MustCompile(`[xX]'([0-9a-fA-F]{64,192})'`)
)

func mustHex(s string) []byte {
	b, _ := hex.DecodeString(s)
	return b
}

// ---------------- key derivation / verification ----------------

func pbkdf2SHA512(key, salt []byte, iter, dkLen int) []byte {
	out := make([]byte, 0, dkLen+64)
	for block := 1; len(out) < dkLen; block++ {
		mac := hmac.New(sha512.New, key)
		mac.Write(salt)
		var b [4]byte
		binary.BigEndian.PutUint32(b[:], uint32(block))
		mac.Write(b[:])
		u := mac.Sum(nil)
		t := append([]byte{}, u...)
		for i := 1; i < iter; i++ {
			m2 := hmac.New(sha512.New, key)
			m2.Write(u)
			u = m2.Sum(nil)
			for j := range t {
				t[j] ^= u[j]
			}
		}
		out = append(out, t...)
	}
	return out[:dkLen]
}

func verifyEncKey(key, page1 []byte) bool {
	if len(page1) < pageSz || len(key) != keySz {
		return false
	}
	macSalt := make([]byte, saltSz)
	for i := 0; i < saltSz; i++ {
		macSalt[i] = page1[i] ^ 0x3A
	}
	macKey := pbkdf2SHA512(key, macSalt, 2, keySz)
	h := hmac.New(sha512.New, macKey)
	h.Write(page1[saltSz : pageSz-reserveSz+16])
	var pg [4]byte
	binary.LittleEndian.PutUint32(pg[:], 1)
	h.Write(pg[:])
	got := h.Sum(nil)
	stored := page1[pageSz-64 : pageSz]
	return bytes.Equal(got, stored)
}

func cbcDecrypt(block cipher.Block, iv, src []byte) []byte {
	n := len(src) - len(src)%aes.BlockSize
	out := make([]byte, n)
	prev := make([]byte, aes.BlockSize)
	copy(prev, iv)
	tmp := make([]byte, aes.BlockSize)
	for i := 0; i < n; i += aes.BlockSize {
		block.Decrypt(tmp, src[i:i+aes.BlockSize])
		for j := 0; j < aes.BlockSize; j++ {
			out[i+j] = tmp[j] ^ prev[j]
		}
		copy(prev, src[i:i+aes.BlockSize])
	}
	return out
}

func decryptPage(key, page []byte, pgno uint32) []byte {
	iv := page[pageSz-reserveSz : pageSz-reserveSz+16]
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil
	}
	out := make([]byte, pageSz)
	if pgno == 1 {
		dec := cbcDecrypt(block, iv, page[saltSz:pageSz-reserveSz])
		copy(out, sqliteHdr)
		copy(out[saltSz:], dec)
		return out
	}
	dec := cbcDecrypt(block, iv, page[:pageSz-reserveSz])
	copy(out, dec)
	return out
}

func fullDecryptDB(srcPath, dstPath string, key []byte) error {
	f, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return err
	}
	total := st.Size() / pageSz
	tmp := dstPath + ".tmp"
	of, err := os.Create(tmp)
	if err != nil {
		return err
	}
	buf := make([]byte, pageSz)
	for pg := int64(1); pg <= total; pg++ {
		if _, err := f.ReadAt(buf, (pg-1)*pageSz); err != nil {
			of.Close()
			os.Remove(tmp)
			return err
		}
		dec := decryptPage(key, buf, uint32(pg))
		if dec == nil {
			of.Close()
			os.Remove(tmp)
			return errors.New("aes init failed")
		}
		if _, err := of.Write(dec); err != nil {
			of.Close()
			os.Remove(tmp)
			return err
		}
	}
	of.Close()
	// close readers before replace
	time.Sleep(1 * time.Millisecond)
	if err := os.Rename(tmp, dstPath); err != nil {
		// destination may be locked; fall back to copy-over
		data, rerr := os.ReadFile(tmp)
		if rerr == nil {
			werr := os.WriteFile(dstPath, data, 0o644)
			os.Remove(tmp)
			if werr == nil {
				return nil
			}
		}
		return err
	}
	return nil
}

// replayWAL applies all valid frames of an encrypted WAL to decrypted dst.
func replayWAL(walPath, dstPath string, key []byte) (int, error) {
	wf, err := os.Open(walPath)
	if err != nil {
		return 0, err
	}
	defer wf.Close()
	st, err := wf.Stat()
	if err != nil {
		return 0, err
	}
	sz := st.Size()
	if sz <= walHeaderSz {
		return 0, nil
	}
	hdr := make([]byte, walHeaderSz)
	if _, err := wf.ReadAt(hdr, 0); err != nil {
		return 0, err
	}
	s1 := binary.BigEndian.Uint32(hdr[16:20])
	s2 := binary.BigEndian.Uint32(hdr[20:24])
	df, err := os.OpenFile(dstPath, os.O_RDWR, 0)
	if err != nil {
		return 0, err
	}
	defer df.Close()
	frame := make([]byte, walFrameSz+pageSz)
	patched := 0
	for pos := int64(walHeaderSz); pos+int64(len(frame)) <= sz; pos += int64(len(frame)) {
		if _, err := wf.ReadAt(frame, pos); err != nil {
			break
		}
		pgno := binary.BigEndian.Uint32(frame[0:4])
		fs1 := binary.BigEndian.Uint32(frame[8:12])
		fs2 := binary.BigEndian.Uint32(frame[12:16])
		if pgno == 0 || pgno > 2_000_000 {
			continue
		}
		if fs1 != s1 || fs2 != s2 {
			continue
		}
		dec := decryptPage(key, frame[walFrameSz:], pgno)
		if dec == nil {
			continue
		}
		df.WriteAt(dec, int64(pgno-1)*pageSz)
		patched++
	}
	return patched, nil
}

// ---------------- key file persistence ----------------

type keyEntry struct {
	EncKey string `json:"enc_key"`
	Salt   string `json:"salt"`
}

type keyFile struct {
	Keys map[string]keyEntry `json:"keys"`
}

func (s *Store) saveKeys() {
	kf := keyFile{Keys: map[string]keyEntry{}}
	for salt, key := range s.keyBySalt {
		kf.Keys[salt] = keyEntry{EncKey: hex.EncodeToString(key), Salt: salt}
	}
	b, _ := json.MarshalIndent(kf, "", "  ")
	os.WriteFile(keysPath, b, 0o600)
}

// loadKeysFromFiles tries our keys.json then the python tool's all_keys.json.
func (s *Store) loadKeysFromFiles() {
	if b, err := os.ReadFile(keysPath); err == nil {
		var kf keyFile
		if json.Unmarshal(b, &kf) == nil {
			for salt, e := range kf.Keys {
				if k, err := hex.DecodeString(e.EncKey); err == nil && len(k) == keySz && len(salt) == 32 {
					s.keyBySalt[strings.ToLower(salt)] = k
				}
			}
		}
	}
	home, _ := os.UserHomeDir()
	pyKeys := filepath.Join(home, ".wechat-readonly-mcp", "all_keys.json")
	if b, err := os.ReadFile(pyKeys); err == nil {
		var raw map[string]map[string]any
		if json.Unmarshal(b, &raw) == nil {
			for _, v := range raw {
				salt, _ := v["salt"].(string)
				ek, _ := v["enc_key"].(string)
				if len(salt) == 32 && len(ek) == 64 {
					if _, ok := s.keyBySalt[strings.ToLower(salt)]; !ok {
						if k, err := hex.DecodeString(ek); err == nil {
							s.keyBySalt[strings.ToLower(salt)] = k
						}
					}
				}
			}
		}
	}
}

// ---------------- Windows memory key scanner (read-only) ----------------

var (
	k32                      = syscall.NewLazyDLL("kernel32.dll")
	procOpenProcess          = k32.NewProc("OpenProcess")
	procReadProcessMemory    = k32.NewProc("ReadProcessMemory")
	procVirtualQueryEx       = k32.NewProc("VirtualQueryEx")
	procCloseHandle          = k32.NewProc("CloseHandle")
	procCreateToolhelp32     = k32.NewProc("CreateToolhelp32Snapshot")
	procProcess32FirstW      = k32.NewProc("Process32FirstW")
	procProcess32NextW       = k32.NewProc("Process32NextW")
)

type processEntry32W struct {
	Size            uint32
	CntUsage        uint32
	ProcessID       uint32
	DefaultHeapID   uintptr
	ModuleID        uint32
	CntThreads      uint32
	ParentProcessID uint32
	PriClassBase    int32
	Flags           uint32
	ExeFile         [260]uint16
}

type mbi64 struct {
	BaseAddress       uint64
	AllocationBase    uint64
	AllocationProtect uint32
	_                 uint32
	RegionSize        uint64
	State             uint32
	Protect           uint32
	Type              uint32
	_                 uint32
}

func findWeixinPIDs() []uint32 {
	var out []uint32
	snap, _, _ := procCreateToolhelp32.Call(2 /*TH32CS_SNAPPROCESS*/, 0)
	if snap == 0 || snap == uintptr(syscall.InvalidHandle) {
		return out
	}
	defer procCloseHandle.Call(snap)
	var pe processEntry32W
	pe.Size = uint32(unsafe.Sizeof(pe))
	r, _, _ := procProcess32FirstW.Call(snap, uintptr(unsafe.Pointer(&pe)))
	for r != 0 {
		name := syscall.UTF16ToString(pe.ExeFile[:])
		if strings.EqualFold(name, "Weixin.exe") {
			out = append(out, pe.ProcessID)
		}
		pe.Size = uint32(unsafe.Sizeof(pe))
		r, _, _ = procProcess32NextW.Call(snap, uintptr(unsafe.Pointer(&pe)))
	}
	return out
}

func readMem(h, addr, size uintptr) []byte {
	if size == 0 {
		return nil
	}
	buf := make([]byte, size)
	var n uintptr
	r, _, _ := procReadProcessMemory.Call(h, addr, uintptr(unsafe.Pointer(&buf[0])), size, uintptr(unsafe.Pointer(&n)))
	if r == 0 || n == 0 {
		return nil
	}
	return buf[:n]
}

func enumRegions(h uintptr) [][2]uintptr {
	var res [][2]uintptr
	var mbi mbi64
	addr := uintptr(0)
	for addr < 0x7FFFFFFFFFFF {
		r, _, _ := procVirtualQueryEx.Call(h, addr, uintptr(unsafe.Pointer(&mbi)), unsafe.Sizeof(mbi))
		if r == 0 {
			break
		}
		readable := map[uint32]bool{0x02: true, 0x04: true, 0x08: true, 0x10: true, 0x20: true, 0x40: true, 0x80: true}
		if mbi.State == 0x1000 && readable[mbi.Protect] && mbi.RegionSize > 0 && mbi.RegionSize < 500*1024*1024 {
			res = append(res, [2]uintptr{uintptr(mbi.BaseAddress), uintptr(mbi.RegionSize)})
		}
		nxt := uintptr(mbi.BaseAddress + mbi.RegionSize)
		if nxt <= addr {
			break
		}
		addr = nxt
	}
	return res
}

func u64(b []byte, off int) uint64 {
	if off < 0 || off+8 > len(b) {
		return 0
	}
	return binary.LittleEndian.Uint64(b[off : off+8])
}

func probableKey(k []byte) bool {
	if len(k) != keySz {
		return false
	}
	seen := map[byte]bool{}
	for _, b := range k {
		seen[b] = true
	}
	if len(seen) < 15 {
		return false
	}
	allZero, allFF := true, true
	for _, b := range k {
		if b != 0 {
			allZero = false
		}
		if b != 0xff {
			allFF = false
		}
	}
	return !allZero && !allFF
}

// scanKeysFromMemory reads Weixin.exe memory (read-only) to extract SQLCipher keys.
func scanKeysFromMemory() []string {
	var keys []string
	pids := findWeixinPIDs()
	needle := []byte(configNeedle)
	needleLen := uint64(len(needle))
	seenCand := map[string]bool{}
	for _, pid := range pids {
		h, _, _ := procOpenProcess.Call(0x0410, 0, uintptr(pid))
		if h == 0 {
			continue
		}
		regs := enumRegions(h)
		needleSet := map[uint64]bool{}
		for _, reg := range regs {
			data := readMem(h, reg[0], reg[1])
			if len(data) == 0 {
				continue
			}
			for pos := 0; ; {
				i := bytes.Index(data[pos:], needle)
				if i < 0 {
					break
				}
				needleSet[uint64(reg[0])+uint64(pos+i)] = true
				pos += i + 1
			}
		}
		if len(needleSet) == 0 {
			procCloseHandle.Call(h)
			continue
		}
		addrs := make([]uint64, 0, len(needleSet))
		for a := range needleSet {
			addrs = append(addrs, a)
		}
		sort.Slice(addrs, func(i, j int) bool { return addrs[i] < addrs[j] })
		patterns := make([][]byte, 0, len(addrs))
		for _, a := range addrs {
			p := make([]byte, 16)
			binary.LittleEndian.PutUint64(p[0:8], a)
			binary.LittleEndian.PutUint64(p[8:16], needleLen)
			patterns = append(patterns, p)
		}
		for _, reg := range regs {
			data := readMem(h, reg[0], reg[1])
			if len(data) == 0 {
				continue
			}
			for _, pat := range patterns {
				for pos := 0; ; {
					i := bytes.Index(data[pos:], pat)
					if i < 0 {
						break
					}
					off := pos + i
					if uintptr(off) >= 0x10 {
						node := readMem(h, reg[0]+uintptr(off)-0x10, 0x50)
						if len(node) >= 0x40 && needleSet[u64(node, 0x10)] && u64(node, 0x18) == needleLen {
							cfgPtr := u64(node, 0x28)
							if cfgPtr >= 0x10000 && cfgPtr < 0x0000_8000_0000_0000 {
								obj := readMem(h, uintptr(cfgPtr+0x88), 0x28)
								if len(obj) >= 0x18 {
									dptr := u64(obj, 8)
									dlen := u64(obj, 0x10)
									if dlen > 0 && dlen <= 1024 && dptr >= 0x10000 && dptr < 0x0000_8000_0000_0000 {
										blob := readMem(h, uintptr(dptr), uintptr(dlen))
										if uint64(len(blob)) == dlen {
											dec := make([]byte, len(blob))
											for j := range blob {
												dec[j] = blob[j] ^ configXorMask[j%len(configXorMask)]
											}
											for _, m := range literalRe.FindAllSubmatch(dec, -1) {
												run := strings.ToLower(string(m[1]))
												if len(run) < 64 {
													continue
												}
												khex := run[:64]
												if seenCand[khex] {
													continue
												}
												seenCand[khex] = true
												kb, err := hex.DecodeString(khex)
												if err != nil || !probableKey(kb) {
													continue
												}
												keys = append(keys, khex)
											}
										}
									}
								}
							}
						}
					}
					pos += i + 1
				}
			}
		}
		procCloseHandle.Call(h)
	}
	return keys
}

// tryMemoryKeys verifies candidate keys against unresolved db page1s.
func (s *Store) tryMemoryKeys(unresolved map[string][]byte) int {
	cands := scanKeysFromMemory()
	matched := 0
	for _, khex := range cands {
		kb, err := hex.DecodeString(khex)
		if err != nil {
			continue
		}
		for salt, p1 := range unresolved {
			if verifyEncKey(kb, p1) {
				s.keyBySalt[salt] = kb
				delete(unresolved, salt)
				matched++
			}
		}
	}
	return matched
}

func md5Hex(s string) string {
	h := md5.Sum([]byte(s))
	return hex.EncodeToString(h[:])
}

func fatal(format string, a ...any) error {
	return fmt.Errorf(format, a...)
}