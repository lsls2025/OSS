package main

import (
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

type dbState struct {
	rel      string
	src      string
	dst      string
	key      []byte
	fullSize int64
	modTime  int64
	walSize  int64
	walMod   int64
	plain    bool
	changed  bool
	tables   map[string]bool
}

type Store struct {
	accountDir string
	dbDir      string
	msgDir     string
	attachDir  string
	wxid       string

	mu            sync.Mutex
	keyBySalt     map[string][]byte
	states        map[string]*dbState
	contacts      map[string]string
	contactsDirty bool
	shardByTable  map[string]string // Msg_xxx -> shard id (cache basename)
	v2Key         []byte
	v2Xor         byte
	lastScanAt    time.Time
	warn          string

	videoMu    sync.Mutex
	videoIdx   map[string]string // lower file name in msg/video -> full path
	videoIdxAt time.Time
}

func cacheName(rel string) string {
	norm := strings.ReplaceAll(rel, "\\", "/")
	h := md5Hex(norm)[:12]
	base := filepath.Base(norm)
	stem := strings.TrimSuffix(base, filepath.Ext(base))
	return stem + "_" + h + ".db"
}

func (s *Store) cachePath(rel string) string {
	return filepath.Join(cacheDir, cacheName(rel))
}

func (s *Store) relKey(rel string) string {
	return strings.ReplaceAll(rel, "\\", "/")
}

// ---------------- account discovery ----------------

func findAccountDir() string {
	home, _ := os.UserHomeDir()
	candidates := []string{
		filepath.Join(home, "Documents", "xwechat_files"),
		filepath.Join(home, "xwechat_files"),
	}
	var best string
	var bestMod int64
	for _, root := range candidates {
		ents, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		for _, e := range ents {
			if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			p := filepath.Join(root, e.Name())
			if st, err := os.Stat(filepath.Join(p, "db_storage", "message")); err == nil && st.IsDir() {
				mod := int64(0)
				if fi, err := os.Stat(filepath.Join(p, "db_storage")); err == nil {
					mod = fi.ModTime().UnixNano()
				}
				if mod >= bestMod {
					best = p
					bestMod = mod
				}
			}
		}
	}
	return best
}

func inferWxid(accountDir string) string {
	name := filepath.Base(accountDir)
	// e.g. wxid_xxx_f997 -> strip trailing _xxxx (4 hex)
	if i := strings.LastIndex(name, "_"); i > 0 && len(name)-i-1 == 4 {
		if _, err := hex.DecodeString(name[i+1:]); err == nil {
			return name[:i]
		}
	}
	return name
}

func NewStore(accountDir string) *Store {
	s := &Store{
		accountDir:    accountDir,
		dbDir:         filepath.Join(accountDir, "db_storage"),
		msgDir:        filepath.Join(accountDir, "msg"),
		attachDir:     filepath.Join(accountDir, "msg", "attach"),
		wxid:          inferWxid(accountDir),
		keyBySalt:     map[string][]byte{},
		states:        map[string]*dbState{},
		contacts:      map[string]string{},
		contactsDirty: true,
		shardByTable:  map[string]string{},
		v2Xor:         0x1C,
	}
	s.loadKeysFromFiles()
	s.loadV2Keys()
	return s
}

func (s *Store) loadV2Keys() {
	paths := []string{mediaKeysPath}
	if home, err := os.UserHomeDir(); err == nil {
		paths = append(paths, filepath.Join(home, ".wechat-readonly-mcp", "media_keys.json"))
	}
	for _, p := range paths {
		b, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var mk struct {
			AesKey string `json:"v2_aes_key"`
			XorKey *int   `json:"v2_xor_key"`
		}
		if json.Unmarshal(b, &mk) == nil && len(mk.AesKey) > 0 {
			s.v2Key = []byte(mk.AesKey)
			if mk.XorKey != nil {
				s.v2Xor = byte(*mk.XorKey)
			}
			return
		}
	}
}

// ---------------- decrypt cache maintenance ----------------

// ensureAll scans the WeChat db dir, decrypts changed DB files and replays WALs.
// Returns true if any database content changed since the previous call.
func (s *Store) ensureAll() bool {
	if s.dbDir == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	anyChanged := false
	var unresolved = map[string][]byte{}
	saltOf := map[string]string{}
	seen := map[string]bool{}

	filepath.WalkDir(s.dbDir, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		name := d.Name()
		lower := strings.ToLower(name)
		if !strings.HasSuffix(lower, ".db") || strings.HasSuffix(lower, "-wal") || strings.HasSuffix(lower, "-shm") {
			return nil
		}
		fi, err := d.Info()
		if err != nil || fi.Size() < pageSz {
			return nil
		}
		rel, _ := filepath.Rel(s.dbDir, p)
		rel = s.relKey(rel)
		seen[rel] = true
		st, ok := s.states[rel]
		if !ok {
			st = &dbState{rel: rel, src: p}
			s.states[rel] = st
		}
		fullChanged := fi.Size() != st.fullSize || fi.ModTime().UnixNano() != st.modTime || st.dst == ""
		if !fullChanged {
			return nil
		}
		f, err := os.Open(p)
		if err != nil {
			return nil
		}
		p1 := make([]byte, pageSz)
		_, rerr := f.ReadAt(p1, 0)
		f.Close()
		if rerr != nil {
			return nil
		}
		if string(p1[:16]) == string(sqliteHdr) {
			st.plain = true
			st.dst = p
			st.key = nil
			st.fullSize = fi.Size()
			st.modTime = fi.ModTime().UnixNano()
			st.walSize, st.walMod = 0, 0
			st.changed = true
			return nil
		}
		salt := hex.EncodeToString(p1[:16])
		key := s.keyBySalt[salt]
		if key == nil || !verifyEncKey(key, p1) {
			if key != nil {
				delete(s.keyBySalt, salt)
			}
			unresolved[salt] = p1
			saltOf[salt] = rel
			return nil
		}
		dst := s.cachePath(rel)
		if err := fullDecryptDB(p, dst, key); err != nil {
			s.warn = "decrypt " + rel + ": " + err.Error()
			return nil
		}
		st.plain = false
		st.key = key
		st.dst = dst
		st.fullSize = fi.Size()
		st.modTime = fi.ModTime().UnixNano()
		st.walSize, st.walMod = 0, 0
		st.changed = true
		return nil
	})

	if len(unresolved) > 0 && time.Since(s.lastScanAt) > 20*time.Second {
		s.lastScanAt = time.Now()
		if n := s.tryMemoryKeys(unresolved); n > 0 {
			s.saveKeys()
			// redo unresolved ones that now have keys
			for salt := range saltOf {
				if _, still := unresolved[salt]; !still {
					if st := s.states[saltOf[salt]]; st != nil {
						st.fullSize = -1 // force retry next round
					}
				}
			}
			anyChanged = true
		}
	} else if len(unresolved) > 0 {
		// mark unresolved as needing retry soon
		for salt := range unresolved {
			if st := s.states[saltOf[salt]]; st != nil {
				st.fullSize = -1
			}
		}
	}

	// WAL replay
	for _, st := range s.states {
		if st.plain || st.key == nil || st.dst == "" {
			continue
		}
		walPath := st.src + "-wal"
		wfi, err := os.Stat(walPath)
		if err != nil {
			continue
		}
		if wfi.Size() == st.walSize && wfi.ModTime().UnixNano() == st.walMod {
			continue
		}
		if n, err := replayWAL(walPath, st.dst, st.key); err == nil {
			st.walSize = wfi.Size()
			st.walMod = wfi.ModTime().UnixNano()
			if n > 0 {
				st.changed = true
			}
		}
	}
	for _, st := range s.states {
		if st.changed {
			anyChanged = true
			st.changed = false
			if strings.HasPrefix(st.rel, "message/") && strings.Contains(filepath.Base(st.rel), "message_") {
				s.refreshTables(st)
			}
			if strings.HasPrefix(st.rel, "contact/") {
				s.contactsDirty = true
			}
		}
	}
	return anyChanged
}

func openRO(path string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.Exec("PRAGMA busy_timeout=3000")
	return db, nil
}

func openRW(path string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.Exec("PRAGMA busy_timeout=10000")
	db.Exec("PRAGMA journal_mode=WAL")
	return db, nil
}

func (s *Store) refreshTables(st *dbState) {
	if st.dst == "" {
		return
	}
	db, err := openRO(st.dst)
	if err != nil {
		return
	}
	defer db.Close()
	rows, err := db.Query("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'")
	if err != nil {
		return
	}
	defer rows.Close()
	shard := filepath.Base(st.dst)
	tables := map[string]bool{}
	for rows.Next() {
		var n string
		if rows.Scan(&n) == nil {
			tables[n] = true
			s.shardByTable[n] = shard
		}
	}
	st.tables = tables
}

// ShardRef identifies one message shard database that holds a chat's Msg_ table.
type ShardRef struct {
	Name string // cache file basename, e.g. message_1_d47da4a79799.db
	Dst  string // decrypted path
}

// ShardsForTable returns ALL shards that contain the given Msg_ table.
// 同一会话的 Msg_<md5> 表可能同时存在于多个 message_*.db 分片里（微信迁移/切分时会这样），
// 只取其中一个分片会漏消息、也会误判“已到最早”。
func (s *Store) ShardsForTable(tbl string) []ShardRef {
	s.mu.Lock()
	defer s.mu.Unlock()
	// lazily refresh table lists if needed
	for _, st := range s.states {
		if st.dst == "" || !strings.HasPrefix(st.rel, "message/") || st.tables != nil {
			continue
		}
		base := filepath.Base(st.rel)
		if strings.HasPrefix(base, "message_") && !strings.Contains(base, "fts") && !strings.Contains(base, "resource") {
			s.refreshTables(st)
		}
	}
	var out []ShardRef
	for _, st := range s.states {
		if st.dst == "" || !strings.HasPrefix(st.rel, "message/") {
			continue
		}
		base := filepath.Base(st.dst)
		if !strings.HasPrefix(base, "message_") || strings.Contains(base, "fts") || strings.Contains(base, "resource") {
			continue
		}
		if st.tables != nil && st.tables[tbl] {
			out = append(out, ShardRef{Name: base, Dst: st.dst})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// ShardForTable resolves Msg_xxx -> (cache file basename, decrypted path).
func (s *Store) ShardForTable(tbl string) (string, string, bool) {
	s.mu.Lock()
	shard, ok := s.shardByTable[tbl]
	s.mu.Unlock()
	if !ok {
		// maybe tables not refreshed yet: try refresh all message states
		s.mu.Lock()
		for _, st := range s.states {
			if strings.HasPrefix(st.rel, "message/") && st.tables == nil && st.dst != "" {
				s.refreshTables(st)
			}
		}
		shard, ok = s.shardByTable[tbl]
		s.mu.Unlock()
	}
	if !ok {
		return "", "", false
	}
	for _, st := range s.states {
		if st.dst != "" && filepath.Base(st.dst) == shard {
			return shard, st.dst, true
		}
	}
	return "", "", false
}

// ---------------- contacts & sessions ----------------

func (s *Store) ensureContacts() {
	s.mu.Lock()
	if !s.contactsDirty {
		s.mu.Unlock()
		return
	}
	var rels []string
	for _, st := range s.states {
		if strings.HasPrefix(st.rel, "contact/") && st.dst != "" {
			rels = append(rels, st.dst)
		}
	}
	s.contactsDirty = false
	s.mu.Unlock()
	names := map[string]string{}
	for _, dst := range rels {
		db, err := openRO(dst)
		if err != nil {
			continue
		}
		rows, err := db.Query("SELECT username, remark, nick_name, alias FROM contact")
		if err == nil {
			for rows.Next() {
				var u, remark, nick, alias sql.NullString
				if rows.Scan(&u, &remark, &nick, &alias) != nil {
					continue
				}
				if !u.Valid || u.String == "" {
					continue
				}
				name := ""
				for _, c := range []sql.NullString{remark, nick, alias} {
					if c.Valid && strings.TrimSpace(c.String) != "" {
						name = strings.TrimSpace(c.String)
						break
					}
				}
				if name != "" {
					names[u.String] = name
				}
			}
			rows.Close()
		}
		db.Close()
	}
	s.mu.Lock()
	if len(names) > 0 || len(s.contacts) == 0 {
		s.contacts = names
	}
	s.mu.Unlock()
}

// MsgTableUsers returns usernames whose Msg_<md5> table exists in WeChat message shards,
// including dissolved groups / deleted conversations that no longer appear in session.db.
func (s *Store) MsgTableUsers() []string {
	s.mu.Lock()
	tableHashes := map[string]bool{}
	for tbl := range s.shardByTable {
		if strings.HasPrefix(tbl, "Msg_") && len(tbl) > 4 {
			tableHashes[strings.ToLower(tbl[4:])] = true
		}
	}
	var msgDsts, contactDsts []string
	var sessDst string
	for _, st := range s.states {
		if st.dst == "" {
			continue
		}
		base := filepath.Base(st.dst)
		switch {
		case strings.HasPrefix(st.rel, "message/") && strings.HasPrefix(base, "message_") && !strings.Contains(base, "fts") && !strings.Contains(base, "resource"):
			msgDsts = append(msgDsts, st.dst)
		case strings.HasPrefix(st.rel, "contact/") && strings.HasPrefix(base, "contact_") && !strings.Contains(base, "fts"):
			contactDsts = append(contactDsts, st.dst)
		case st.rel == "session/session.db":
			sessDst = st.dst
		}
	}
	s.mu.Unlock()
	if len(tableHashes) == 0 {
		return nil
	}
	names := map[string]bool{}
	addQ := func(dst, q string) {
		db, err := openRO(dst)
		if err != nil {
			return
		}
		defer db.Close()
		rows, err := db.Query(q)
		if err != nil {
			return
		}
		for rows.Next() {
			var u sql.NullString
			if rows.Scan(&u) == nil && u.Valid && u.String != "" {
				names[u.String] = true
			}
		}
		rows.Close()
	}
	for _, dst := range msgDsts {
		addQ(dst, "SELECT user_name FROM Name2Id")
	}
	for _, dst := range contactDsts {
		addQ(dst, "SELECT username FROM contact")
		addQ(dst, "SELECT username FROM chat_room")
		addQ(dst, "SELECT username FROM name2id")
	}
	if sessDst != "" {
		addQ(sessDst, "SELECT username FROM Name2Id")
		addQ(sessDst, "SELECT username FROM SessionTable")
	}
	var out []string
	for u := range names {
		if tableHashes[strings.ToLower(md5Hex(u))] {
			out = append(out, u)
		}
	}
	sort.Strings(out)
	return out
}

func (s *Store) DisplayName(u string) string {
	if u == "" {
		return ""
	}
	if u == s.wxid {
		return "我"
	}
	s.mu.Lock()
	if n, ok := s.contacts[u]; ok && n != "" {
		s.mu.Unlock()
		return n
	}
	s.mu.Unlock()
	if strings.HasSuffix(u, "@chatroom") {
		return "群聊 " + strings.TrimSuffix(u, "@chatroom")
	}
	return u
}

type Session struct {
	Username string
	Unread   int64
	LastTS   int64
}

func (s *Store) sessionDB() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, st := range s.states {
		if st.rel == "session/session.db" && st.dst != "" {
			return st.dst
		}
	}
	return ""
}

func (s *Store) Sessions() []Session {
	dst := s.sessionDB()
	if dst == "" {
		return nil
	}
	db, err := openRO(dst)
	if err != nil {
		return nil
	}
	defer db.Close()
	rows, err := db.Query(`SELECT username, unread_count, last_timestamp FROM SessionTable WHERE last_timestamp > 0 ORDER BY last_timestamp DESC LIMIT 500`)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []Session
	for rows.Next() {
		var u sql.NullString
		var unread, ts sql.NullInt64
		if rows.Scan(&u, &unread, &ts) != nil {
			continue
		}
		out = append(out, Session{Username: u.String, Unread: unread.Int64, LastTS: ts.Int64})
	}
	return out
}

// ---------------- messages ----------------

type RawMsg struct {
	LocalID      int64
	LocalType    int64
	CreateTime   int64
	ServerID     sql.NullInt64
	RealSenderID sql.NullInt64
	Content      any
	CT           sql.NullInt64
}

func (s *Store) nameMap(db *sql.DB) map[int64]string {
	idToUser := map[int64]string{}
	if r, err := db.Query("SELECT rowid, user_name FROM Name2Id"); err == nil {
		for r.Next() {
			var id int64
			var u sql.NullString
			if r.Scan(&id, &u) == nil {
				idToUser[id] = u.String
			}
		}
		r.Close()
	}
	return idToUser
}

func (s *Store) FetchMessages(dst, tbl string, since int64, limit int) ([]RawMsg, map[int64]string, error) {
	db, err := openRO(dst)
	if err != nil {
		return nil, nil, err
	}
	defer db.Close()
	idToUser := s.nameMap(db)
	q := fmt.Sprintf("SELECT local_id, local_type, create_time, server_id, real_sender_id, message_content, WCDB_CT_message_content FROM [%s] WHERE create_time >= ? ORDER BY create_time ASC, local_id ASC LIMIT ?", tbl)
	rows, err := db.Query(q, since, limit)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	var out []RawMsg
	for rows.Next() {
		var m RawMsg
		if rows.Scan(&m.LocalID, &m.LocalType, &m.CreateTime, &m.ServerID, &m.RealSenderID, &m.Content, &m.CT) != nil {
			continue
		}
		out = append(out, m)
	}
	return out, idToUser, nil
}

// RowBaseType returns the base (low 16-bit) local_type of one local_id in a chat's Msg_ table.
func (s *Store) RowBaseType(dst, tbl string, id int64) (int64, bool, error) {
	db, err := openRO(dst)
	if err != nil {
		return 0, false, err
	}
	defer db.Close()
	var lt int64
	err = db.QueryRow(fmt.Sprintf("SELECT local_type FROM [%s] WHERE local_id=? LIMIT 1", tbl), id).Scan(&lt)
	if err == sql.ErrNoRows {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	return lt & 0xFFFF, true, nil
}

// RecentSystemIDs returns local_ids of recent system rows (local_type=10000) newer than since.
func (s *Store) RecentSystemIDs(dst, tbl string, since int64) []int64 {
	db, err := openRO(dst)
	if err != nil {
		return nil
	}
	defer db.Close()
	rows, err := db.Query(fmt.Sprintf("SELECT local_id FROM [%s] WHERE local_type=10000 AND create_time >= ? ORDER BY create_time DESC LIMIT 50", tbl), since)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []int64
	for rows.Next() {
		var id int64
		if rows.Scan(&id) == nil {
			out = append(out, id)
		}
	}
	return out
}

// FetchMessagesBefore returns older messages (descending scan) before the (beforeTs, beforeID) key.
// If beforeTs == 0 it returns the newest rows of the table.
func (s *Store) FetchMessagesBefore(dst, tbl string, beforeTs, beforeID int64, limit int) ([]RawMsg, map[int64]string, error) {
	db, err := openRO(dst)
	if err != nil {
		return nil, nil, err
	}
	defer db.Close()
	idToUser := s.nameMap(db)
	var q string
	var args []any
	if beforeTs > 0 {
		q = fmt.Sprintf("SELECT local_id, local_type, create_time, server_id, real_sender_id, message_content, WCDB_CT_message_content FROM [%s] WHERE (create_time < ? OR (create_time = ? AND local_id < ?)) AND create_time > 0 ORDER BY create_time DESC, local_id DESC LIMIT ?", tbl)
		args = []any{beforeTs, beforeTs, beforeID, limit}
	} else {
		q = fmt.Sprintf("SELECT local_id, local_type, create_time, server_id, real_sender_id, message_content, WCDB_CT_message_content FROM [%s] WHERE create_time > 0 ORDER BY create_time DESC, local_id DESC LIMIT ?", tbl)
		args = []any{limit}
	}
	rows, err := db.Query(q, args...)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	var out []RawMsg
	for rows.Next() {
		var m RawMsg
		if rows.Scan(&m.LocalID, &m.LocalType, &m.CreateTime, &m.ServerID, &m.RealSenderID, &m.Content, &m.CT) != nil {
			continue
		}
		out = append(out, m)
	}
	return out, idToUser, nil
}

// HasOlderRaw reports whether the source WeChat table has messages older than beforeTs.
func (s *Store) HasOlderRaw(dst, tbl string, beforeTs int64) bool {
	db, err := openRO(dst)
	if err != nil {
		return false
	}
	defer db.Close()
	var one int
	var err2 error
	if beforeTs > 0 {
		err2 = db.QueryRow(fmt.Sprintf("SELECT 1 FROM [%s] WHERE create_time < ? AND create_time > 0 LIMIT 1", tbl), beforeTs).Scan(&one)
	} else {
		err2 = db.QueryRow(fmt.Sprintf("SELECT 1 FROM [%s] WHERE create_time > 0 LIMIT 1", tbl)).Scan(&one)
	}
	return err2 == nil && one == 1
}

// VoiceData reads raw SILK audio from WeChat media_*.db VoiceInfo table.
func (s *Store) VoiceData(svrID, localID int64, chat string) []byte {
	s.mu.Lock()
	var dsts []string
	for _, st := range s.states {
		if st.dst == "" {
			continue
		}
		if strings.HasPrefix(st.rel, "message/media_") || strings.HasPrefix(st.rel, "media/") {
			dsts = append(dsts, st.dst)
		}
	}
	s.mu.Unlock()
	for _, dst := range dsts {
		db, err := openRO(dst)
		if err != nil {
			continue
		}
		if svrID != 0 {
			var b []byte
			if err := db.QueryRow(`SELECT voice_data FROM VoiceInfo WHERE svr_id=? AND length(voice_data)>0 LIMIT 1`, svrID).Scan(&b); err == nil && len(b) > 0 {
				db.Close()
				return b
			}
		}
		if chat != "" && localID > 0 {
			var id int64
			if err := db.QueryRow(`SELECT rowid FROM Name2Id WHERE user_name=? LIMIT 1`, chat).Scan(&id); err == nil {
				var b []byte
				if err := db.QueryRow(`SELECT voice_data FROM VoiceInfo WHERE chat_name_id=? AND local_id=? AND length(voice_data)>0 LIMIT 1`, id, localID).Scan(&b); err == nil && len(b) > 0 {
					db.Close()
					return b
				}
			}
		}
		db.Close()
	}
	return nil
}

// EmojiCDNURL looks up the original sticker URL in the local emoticon database.
func (s *Store) EmojiCDNURL(md5hex string) string {
	s.mu.Lock()
	var dst string
	for _, st := range s.states {
		if st.dst != "" && strings.HasPrefix(st.rel, "emoticon/") {
			dst = st.dst
			break
		}
	}
	s.mu.Unlock()
	if dst == "" {
		return ""
	}
	db, err := openRO(dst)
	if err != nil {
		return ""
	}
	defer db.Close()
	var cdn, ext, thumb, tp sql.NullString
	err = db.QueryRow(`SELECT cdn_url, extern_url, thumb_url, tp_url FROM kNonStoreEmoticonTable WHERE lower(md5)=lower(?) LIMIT 1`, md5hex).Scan(&cdn, &ext, &thumb, &tp)
	if err != nil {
		return ""
	}
	for _, v := range []sql.NullString{cdn, thumb, tp, ext} {
		if v.Valid && strings.HasPrefix(strings.TrimSpace(v.String), "http") {
			return strings.TrimSpace(v.String)
		}
	}
	return ""
}

// ---------------- media resolution ----------------

func (s *Store) LookupHardlink(md5hex string) string {
	s.mu.Lock()
	var dst string
	for _, st := range s.states {
		if strings.HasPrefix(st.rel, "hardlink/") && st.dst != "" {
			dst = st.dst
			break
		}
	}
	s.mu.Unlock()
	if dst == "" {
		return ""
	}
	db, err := openRO(dst)
	if err != nil {
		return ""
	}
	defer db.Close()
	rows, err := db.Query(`SELECT file_name, dir1, dir2, file_size FROM image_hardlink_info_v4 WHERE LOWER(md5)=LOWER(?) ORDER BY file_size DESC, type ASC`, md5hex)
	if err != nil {
		return ""
	}
	type cand struct {
		fn       string
		d1, d2   int64
		fsz      int64
	}
	var cands []cand
	for rows.Next() {
		var c cand
		if rows.Scan(&c.fn, &c.d1, &c.d2, &c.fsz) == nil {
			cands = append(cands, c)
		}
	}
	rows.Close()
	if len(cands) == 0 {
		return ""
	}
	d2i := map[int64]string{}
	if r, err := db.Query("SELECT rowid, username FROM dir2id"); err == nil {
		for r.Next() {
			var id int64
			var u sql.NullString
			if r.Scan(&id, &u) == nil {
				d2i[id] = u.String
			}
		}
		r.Close()
	}
	bestPath := ""
	bestRank := -1
	var bestSize int64
	for _, c := range cands {
		d1, d2 := d2i[c.d1], d2i[c.d2]
		if d1 == "" || d2 == "" {
			continue
		}
		for _, sub := range []string{"Img", ""} {
			dir := filepath.Join(s.attachDir, d1, d2)
			if sub != "" {
				dir = filepath.Join(dir, sub)
			}
			p := filepath.Join(dir, c.fn)
			fi, err := os.Stat(p)
			if err != nil || fi.IsDir() {
				continue
			}
			up, rank := upgradeDatVariant(p)
			if rank > bestRank || (rank == bestRank && fi.Size() > bestSize) {
				bestRank = rank
				bestSize = fi.Size()
				bestPath = up
			}
			break
		}
	}
	return bestPath
}

// parseRecDir extracts the 16-hex record-image directory name from
// image_hardlink_info_v4.extra_buffer (protobuf field 1, length-delimited string).
func parseRecDir(b []byte) string {
	isHex16 := func(s string) bool {
		if len(s) != 16 {
			return false
		}
		for i := 0; i < len(s); i++ {
			c := s[i]
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
				return false
			}
		}
		return true
	}
	for i := 0; i < len(b); {
		tag := int(b[i])
		i++
		field, wire := tag>>3, tag&7
		switch wire {
		case 0:
			for i < len(b) && b[i]&0x80 != 0 {
				i++
			}
			i++
		case 1:
			i += 8
		case 5:
			i += 4
		case 2:
			ln, shift := 0, uint(0)
			for i < len(b) {
				c := b[i]
				i++
				ln |= int(c&0x7f) << shift
				if c&0x80 == 0 {
					break
				}
				shift += 7
			}
			if ln < 0 || i+ln > len(b) {
				return ""
			}
			if field == 1 {
				if s := string(b[i : i+ln]); isHex16(s) {
					return strings.ToLower(s)
				}
			}
			i += ln
		default:
			return ""
		}
	}
	return ""
}

// LookupRecImage resolves an image inside a merged-forward record. WeChat 4.x keeps
// these under msg/attach/<chatHash>/<YYYY-MM>/Rec/<recDir>/Img/<name>, indexed in
// image_hardlink_info_v4 (type 4, extra_buffer carries recDir, file_name is the name).
func (s *Store) LookupRecImage(md5hex string) string {
	md5hex = strings.ToLower(strings.TrimSpace(md5hex))
	if len(md5hex) != 32 {
		return ""
	}
	s.mu.Lock()
	var dst string
	for _, st := range s.states {
		if strings.HasPrefix(st.rel, "hardlink/") && st.dst != "" {
			dst = st.dst
			break
		}
	}
	s.mu.Unlock()
	if dst == "" {
		return ""
	}
	db, err := openRO(dst)
	if err != nil {
		return ""
	}
	defer db.Close()
	rows, err := db.Query(`SELECT file_name, dir1, dir2, extra_buffer FROM image_hardlink_info_v4 WHERE LOWER(md5)=LOWER(?) ORDER BY file_size DESC`, md5hex)
	if err != nil {
		return ""
	}
	type cand struct {
		fn    string
		d1    int64
		d2    int64
		extra []byte
	}
	var cands []cand
	for rows.Next() {
		var c cand
		if rows.Scan(&c.fn, &c.d1, &c.d2, &c.extra) == nil {
			cands = append(cands, c)
		}
	}
	rows.Close()
	if len(cands) == 0 {
		return ""
	}
	d2i := map[int64]string{}
	if r, err := db.Query("SELECT rowid, username FROM dir2id"); err == nil {
		for r.Next() {
			var id int64
			var u sql.NullString
			if r.Scan(&id, &u) == nil {
				d2i[id] = u.String
			}
		}
		r.Close()
	}
	for _, c := range cands {
		recDir := parseRecDir(c.extra)
		if recDir == "" {
			continue
		}
		fn := filepath.Base(strings.TrimSpace(c.fn))
		if fn == "" || fn == "." || fn == string(filepath.Separator) {
			continue
		}
		var bases []string
		if d1, d2 := d2i[c.d1], d2i[c.d2]; d1 != "" && d2 != "" {
			bases = append(bases, filepath.Join(s.attachDir, d1, d2))
		}
		if m, _ := filepath.Glob(filepath.Join(s.attachDir, "*", "*", "Rec", recDir)); len(m) > 0 {
			bases = append(bases, m...)
		}
		for _, base := range bases {
			for _, sub := range []string{filepath.Join(base, "Rec", recDir, "Img"), filepath.Join(base, "Rec", recDir)} {
				for _, name := range []string{fn, fn + "_t"} {
					p := filepath.Join(sub, name)
					if fi, err := os.Stat(p); err == nil && !fi.IsDir() && fi.Size() > 0 {
						return p
					}
				}
			}
		}
	}
	return ""
}

func datStemTier(name string) (string, int, bool) {
	lower := strings.ToLower(name)
	if !strings.HasSuffix(lower, ".dat") {
		return "", 0, false
	}
	stem := name[:len(name)-4]
	lstem := strings.ToLower(stem)
	if strings.HasSuffix(lstem, "_h") {
		return stem[:len(stem)-2], 3, true
	}
	if strings.HasSuffix(lstem, "_t") {
		return stem[:len(stem)-2], 1, true
	}
	return stem, 2, true
}

func upgradeDatVariant(p string) (string, int) {
	base, rank, ok := datStemTier(filepath.Base(p))
	if !ok {
		return p, 2
	}
	dir := filepath.Dir(p)
	for _, v := range []struct {
		n string
		r int
	}{{base + "_h.dat", 3}, {base + ".dat", 2}, {base + "_t.dat", 1}} {
		fp := filepath.Join(dir, v.n)
		if fi, err := os.Stat(fp); err == nil && !fi.IsDir() && fi.Size() > 0 {
			return fp, v.r
		}
	}
	return p, rank
}

// videoIndex returns a filename -> full path map of msg/video, refreshed at most every 15s.
func (s *Store) videoIndex() map[string]string {
	s.videoMu.Lock()
	defer s.videoMu.Unlock()
	if s.videoIdx != nil && time.Since(s.videoIdxAt) < 15*time.Second {
		return s.videoIdx
	}
	idx := map[string]string{}
	root := filepath.Join(s.msgDir, "video")
	filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		idx[strings.ToLower(d.Name())] = p
		return nil
	})
	s.videoIdx = idx
	s.videoIdxAt = time.Now()
	return idx
}

// FindVideo locates the plaintext mp4 & thumbnail of a video message in msg/video/<YYYY-MM>/.
// WeChat names files by a different hash than the message md5, so we resolve via the
// video_hardlink db (md5 -> file_name) and fall back to a direct md5-prefixed name match.
func (s *Store) FindVideo(md5hex string) (mp4, thumb string) {
	md5hex = strings.ToLower(strings.TrimSpace(md5hex))
	if md5hex == "" {
		return "", ""
	}
	idx := s.videoIndex()
	var names []string
	// 1) hardlink db mapping
	s.mu.Lock()
	hlDst := ""
	for _, st := range s.states {
		if strings.HasPrefix(st.rel, "hardlink/") && st.dst != "" {
			hlDst = st.dst
			break
		}
	}
	s.mu.Unlock()
	if hlDst != "" {
		if db, err := openRO(hlDst); err == nil {
			rows, err := db.Query(`SELECT file_name FROM video_hardlink_info_v4 WHERE LOWER(md5)=?`, md5hex)
			if err == nil {
				for rows.Next() {
					var fn sql.NullString
					if rows.Scan(&fn) == nil && fn.String != "" {
						names = append(names, strings.ToLower(fn.String))
					}
				}
				rows.Close()
			}
			db.Close()
		}
	}
	// 2) direct name guesses
	names = append(names, md5hex+".mp4", md5hex+"_raw.mp4", md5hex+".mov")
	// prefer a normal (non _raw) mp4, then raw
	var rawHit string
	for _, n := range names {
		p, ok := idx[n]
		if !ok {
			continue
		}
		if strings.HasSuffix(n, "_raw.mp4") {
			if rawHit == "" {
				rawHit = p
			}
			continue
		}
		if strings.HasSuffix(n, ".mp4") || strings.HasSuffix(n, ".mov") {
			mp4 = p
			break
		}
	}
	if mp4 == "" {
		mp4 = rawHit
	}
	if mp4 == "" {
		return "", ""
	}
	stem := strings.TrimSuffix(strings.TrimSuffix(filepath.Base(mp4), filepath.Ext(mp4)), "_raw")
	dir := filepath.Dir(mp4)
	for _, tn := range []string{stem + "_thumb.jpg", stem + "_thumb.png", stem + "_thumb.webp", stem + ".jpg", stem + ".png"} {
		if p, ok := idx[strings.ToLower(tn)]; ok {
			thumb = p
			break
		}
		if p := filepath.Join(dir, tn); fileExists(p) {
			thumb = p
			break
		}
	}
	return mp4, thumb
}

// FindFile locates a received file under msg/file/<YYYY-MM>/.
func (s *Store) FindFile(title string, ts int64) string {
	if title == "" {
		return ""
	}
	root := filepath.Join(s.msgDir, "file")
	ents, err := os.ReadDir(root)
	if err != nil {
		return ""
	}
	var months []string
	if ts > 0 {
		ym := time.Unix(ts, 0).Format("2006-01")
		months = append(months, ym)
	}
	for i := len(ents) - 1; i >= 0; i-- {
		if ents[i].IsDir() {
			m := ents[i].Name()
			found := false
			for _, x := range months {
				if x == m {
					found = true
				}
			}
			if !found {
				months = append(months, m)
			}
		}
	}
	fl := strings.ToLower(title)
	for _, m := range months {
		mdir := filepath.Join(root, m)
		exact := filepath.Join(mdir, title)
		if fi, err := os.Stat(exact); err == nil && !fi.IsDir() {
			return exact
		}
		des, err := os.ReadDir(mdir)
		if err != nil {
			continue
		}
		for _, de := range des {
			if de.IsDir() {
				continue
			}
			ln := strings.ToLower(de.Name())
			if ln == fl || strings.Contains(fl, ln) || strings.Contains(ln, fl) {
				return filepath.Join(mdir, de.Name())
			}
		}
	}
	return ""
}

// FindEmojiExact locates cached sticker files (encrypted by WeChat) by md5.
func (s *Store) FindEmojiExact(md5hex string) (full, thumb string) {
	md5hex = strings.ToLower(md5hex)
	if len(md5hex) < 2 {
		return "", ""
	}
	pre := md5hex[:2]
	cands := []string{
		filepath.Join(s.accountDir, "business", "emoticon", "Persist", pre, md5hex),
		filepath.Join(s.accountDir, "business", "emoticon", "Thumb", pre, md5hex+".thumb"),
	}
	if fi, err := os.Stat(cands[0]); err == nil && !fi.IsDir() {
		full = cands[0]
	}
	if fi, err := os.Stat(cands[1]); err == nil && !fi.IsDir() {
		thumb = cands[1]
	}
	// cache/<YYYY-MM>/Emoticon/<pre>/<md5>
	if cacheRoot := filepath.Join(s.accountDir, "cache"); full == "" {
		if months, err := os.ReadDir(cacheRoot); err == nil {
			sort.Slice(months, func(i, j int) bool { return months[i].Name() > months[j].Name() })
			for _, m := range months {
				if !m.IsDir() {
					continue
				}
				p := filepath.Join(cacheRoot, m.Name(), "Emoticon", pre, md5hex)
				if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
					full = p
					break
				}
			}
		}
	}
	return full, thumb
}