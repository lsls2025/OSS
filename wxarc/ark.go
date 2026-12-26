package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const oldArchivePath = `C:\Users\xinia\DoubaoWork\chats\2026-12-25\new-chat\wechat-archive\archive\archive.db`

type Hub struct {
	mu   sync.Mutex
	subs map[chan struct{}]bool
}

func NewHub() *Hub { return &Hub{subs: map[chan struct{}]bool{}} }

func (h *Hub) Subscribe() chan struct{} {
	ch := make(chan struct{}, 1)
	h.mu.Lock()
	h.subs[ch] = true
	h.mu.Unlock()
	return ch
}

func (h *Hub) Unsubscribe(ch chan struct{}) {
	h.mu.Lock()
	delete(h.subs, ch)
	h.mu.Unlock()
}

func (h *Hub) Notify() {
	h.mu.Lock()
	for ch := range h.subs {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
	h.mu.Unlock()
}

type mediaTask struct {
	typ     string
	key     string
	chat    string
	shard   string
	id      int64
	retryAt time.Time
	tries   int
}

type Archiver struct {
	store *Store
	db    *sql.DB
	hub   *Hub

	mu          sync.Mutex
	queue       []string
	queueSet    map[string]bool
	chatState   map[string]int64
	lastScan    time.Time
	lastOrphan  time.Time
	msgCount    int64
	statusErr   string
	mediaQ      []mediaTask
	mediaSet    map[string]bool
	lastRebuild time.Time

	// 网络下载（表情）和外部解码（语音）放到单独的后台队列，避免拖慢实时消息
	pendingCh chan mediaTask
	slowQ     chan mediaTask
	slowMu    sync.Mutex
	slowSet   map[string]bool
	slowTries map[string]int

	backfillBusy atomic.Bool
	autoBFMu     sync.Mutex
	autoBF       map[string]bool
}

func NewArchiver(store *Store) (*Archiver, error) {
	db, err := openRW(archiveDBPath)
	if err != nil {
		return nil, err
	}
	a := &Archiver{
		store:     store,
		db:        db,
		hub:       NewHub(),
		queueSet:  map[string]bool{},
		chatState: map[string]int64{},
		mediaSet:  map[string]bool{},
		pendingCh: make(chan mediaTask, 16384),
		slowQ:     make(chan mediaTask, 4096),
		slowSet:   map[string]bool{},
		slowTries: map[string]int{},
		autoBF:    map[string]bool{},
	}
	if err := a.initDB(); err != nil {
		return nil, err
	}
	// 旧版因为没回源读 XML 把一批表情标成了 emoji_no_url；清掉让它们重新尝试下载一次
	a.db.Exec(`UPDATE messages SET extra = REPLACE(extra, ',"saved_skip":"emoji_no_url"', '') WHERE type='emoji' AND raw IS NULL AND extra LIKE '%"saved_skip":"emoji_no_url"%'`)
	a.loadState()
	a.migrateOld()
	a.loadState()
	a.refreshCount()
	go a.slowWorker()
	go func() {
		// wait briefly for the source DB shards to be decrypted & indexed
		for i := 0; i < 20; i++ {
			time.Sleep(1500 * time.Millisecond)
			a.reconcileRecalls()
		}
	}()
	return a, nil
}

func (a *Archiver) initDB() error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS chats(chat_id TEXT PRIMARY KEY, name TEXT, is_group INTEGER, last_ts INTEGER, last_text TEXT)`,
		`CREATE TABLE IF NOT EXISTS messages(chat_id TEXT NOT NULL, shard TEXT NOT NULL DEFAULT '', local_id INTEGER NOT NULL, ts INTEGER, time TEXT, sender TEXT, type TEXT, text TEXT, extra TEXT, recalled INTEGER DEFAULT 0, first_seen INTEGER, raw BLOB, PRIMARY KEY(chat_id, shard, local_id))`,
		`CREATE TABLE IF NOT EXISTS chat_state(chat_id TEXT PRIMARY KEY, last_ts INTEGER)`,
		`CREATE TABLE IF NOT EXISTS pinned(chat_id TEXT PRIMARY KEY, added_ts INTEGER)`,
		`CREATE INDEX IF NOT EXISTS idx_msg_chat_ts ON messages(chat_id, ts)`,
		`CREATE INDEX IF NOT EXISTS idx_msg_ts ON messages(ts)`,
	}
	for _, s := range stmts {
		if _, err := a.db.Exec(s); err != nil {
			return err
		}
	}
	// add raw column for older archive dbs created without it
	var hasRaw bool
	rows, err := a.db.Query("PRAGMA table_info(messages)")
	if err == nil {
		for rows.Next() {
			var cid int
			var name, typ string
			var notnull, pk int
			var dflt any
			if rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk) == nil && name == "raw" {
				hasRaw = true
			}
		}
		rows.Close()
	}
	if !hasRaw {
		a.db.Exec("ALTER TABLE messages ADD COLUMN raw BLOB")
	}
	// normalize legacy Channels placeholder text left by older archiving versions
	a.db.Exec(`UPDATE messages SET text='[视频号]' WHERE type='appmsg_51' AND text LIKE '当前版本不支持展示%'`)
	a.db.Exec(`UPDATE chats SET last_text='[视频号]' WHERE last_text LIKE '当前版本不支持展示%'`)
	// repair stale chat previews caused by an earlier broken upsert
	a.db.Exec(`UPDATE chats SET last_ts = m.mx,
		last_text = COALESCE((SELECT text FROM messages WHERE chat_id=chats.chat_id ORDER BY ts DESC, local_id DESC LIMIT 1), last_text)
		FROM (SELECT chat_id, MAX(ts) AS mx FROM messages GROUP BY chat_id) m
		WHERE m.chat_id = chats.chat_id AND (chats.last_ts IS NULL OR chats.last_ts < m.mx)`)
	return nil
}

func (a *Archiver) loadState() {
	a.chatState = map[string]int64{}
	if rows, err := a.db.Query("SELECT chat_id, last_ts FROM chat_state"); err == nil {
		for rows.Next() {
			var c string
			var ts int64
			if rows.Scan(&c, &ts) == nil {
				a.chatState[c] = ts
			}
		}
		rows.Close()
	}
}

func (a *Archiver) migrateOld() {
	flag := filepath.Join(dataDir, "migrated.flag")
	if _, err := os.Stat(flag); err == nil {
		return
	}
	if _, err := os.Stat(oldArchivePath); err != nil {
		os.WriteFile(flag, []byte("none"), 0o644)
		return
	}
	var n int64
	_ = a.db.QueryRow("SELECT COUNT(*) FROM messages").Scan(&n)
	if n > 0 {
		os.WriteFile(flag, []byte("done"), 0o644)
		return
	}
	q := strings.ReplaceAll(oldArchivePath, "'", "''")
	if _, err := a.db.Exec("ATTACH DATABASE '" + q + "' AS old"); err != nil {
		log.Printf("attach old archive: %v", err)
		return
	}
	a.db.Exec(`INSERT OR IGNORE INTO messages(chat_id,shard,local_id,ts,time,sender,type,text,extra,recalled,first_seen) SELECT chat_id,shard,local_id,ts,time,sender,type,text,extra,recalled,first_seen FROM old.messages`)
	a.db.Exec(`INSERT OR IGNORE INTO chats(chat_id,name,is_group,last_ts,last_text) SELECT chat_id,name,is_group,last_ts,last_text FROM old.chats`)
	a.db.Exec(`INSERT OR IGNORE INTO chat_state(chat_id,last_ts) SELECT chat_id,last_ts FROM old.chat_state`)
	a.db.Exec("DETACH DATABASE old")
	os.WriteFile(flag, []byte("done"), 0o644)
	log.Printf("migrated old archive")
}

func (a *Archiver) refreshCount() {
	_ = a.db.QueryRow("SELECT COUNT(*) FROM messages").Scan(&a.msgCount)
}

func (a *Archiver) Status() map[string]any {
	out := map[string]any{}
	if a.store.dbDir == "" {
		out["ok"] = false
		out["state"] = "waiting"
		out["error"] = "未找到微信数据目录"
		return out
	}
	if a.store.sessionDB() == "" {
		out["ok"] = false
		if a.store.warn != "" {
			out["state"] = "error"
			out["error"] = a.store.warn
		} else {
			out["state"] = "waiting"
			out["error"] = "等待微信登录"
		}
		return out
	}
	out["ok"] = true
	out["state"] = "ok"
	out["msgs"] = a.msgCount
	return out
}

// trayLine returns a short status line for the tray tooltip / app sidebar.
func (a *Archiver) trayLine() (state, text string) {
	st := a.Status()
	if ok, _ := st["ok"].(bool); ok {
		return "ok", fmt.Sprintf("监听中 已归档 %d 条", a.msgCount)
	}
	if s, _ := st["state"].(string); s == "error" {
		e, _ := st["error"].(string)
		return "error", "未连接微信：" + e
	}
	return "waiting", "等待微信登录"
}

func (a *Archiver) enqueue(chat string) {
	if a.queueSet[chat] {
		return
	}
	a.queueSet[chat] = true
	a.queue = append(a.queue, chat)
}

func (a *Archiver) scanSessions() {
	a.lastScan = time.Now()
	sessions := a.store.Sessions()
	now := time.Now().Unix()
	for _, se := range sessions {
		if se.Username == "" {
			continue
		}
		last, ok := a.chatState[se.Username]
		if !ok {
			last = 0
			a.chatState[se.Username] = 0
		}
		if se.LastTS > last {
			a.enqueue(se.Username)
		} else if se.LastTS >= now-1800 {
			// 撤回是原地改写原消息行（local_type 1 -> 10000），会话 last_ts 不变，
			// 所以要额外探一下最近活跃会话有没有新的 revokemsg 系统行。
			a.probeRecall(se.Username)
		}
	}
	// 已在微信里解散的群聊 / 被删除的会话不在 session.db 里，
	// 但消息分片库里仍有 Msg_<md5(username)> 历史表：直接按表和用户名反查补进归档。
	if time.Since(a.lastOrphan) > 15*time.Second {
		a.lastOrphan = time.Now()
		for _, u := range a.store.MsgTableUsers() {
			if last, ok := a.chatState[u]; !ok {
				a.autoBFMu.Lock()
				a.autoBF[u] = true
				a.autoBFMu.Unlock()
				a.enqueue(u)
				_ = last
			} else if last == 0 {
				a.enqueue(u)
			}
		}
	}
}

// probeRecall marks archived messages recalled when WeChat rewrote their raw row in place
// into a type-10000 system row (same local_id / create_time), which does not bump session last_ts.
func (a *Archiver) probeRecall(chat string) {
	tbl := "Msg_" + md5Hex(chat)
	shards := a.store.ShardsForTable(tbl)
	if len(shards) == 0 {
		return
	}
	since := time.Now().Unix() - 1800
	changed := false
	for _, sh := range shards {
		ids := a.store.RecentSystemIDs(sh.Dst, tbl, since)
		for _, id := range ids {
			res, err := a.db.Exec(`UPDATE messages SET recalled=1 WHERE chat_id=? AND shard=? AND local_id=? AND type!='system' AND recalled=0`, chat, sh.Name, id)
			if err == nil {
				if aff, _ := res.RowsAffected(); aff > 0 {
					log.Printf("recall marked chat=%s id=%d (probe)", chat, id)
					changed = true
				}
			}
		}
	}
	if changed {
		a.hub.Notify()
	}
}

func (a *Archiver) Run() {
	for {
	drain:
		for {
			select {
			case t := <-a.pendingCh:
				a.routeMedia(t)
			default:
				break drain
			}
		}
		fileChanged := a.store.ensureAll()
		a.store.ensureContacts()
		if fileChanged || (len(a.queue) == 0 && time.Since(a.lastScan) > 1500*time.Millisecond) {
			a.scanSessions()
		}
		did := false
		if len(a.queue) > 0 {
			a.processNextChat()
			did = true
		}
		a.startAutoBackfills()
		if a.processMedia(6) {
			did = true
		}
		if did || fileChanged {
			continue
		}
		if time.Since(lastTrayUpd) > 2*time.Second {
			lastTrayUpd = time.Now()
			st, line := a.trayLine()
			setTrayStatus(st, line)
		}
		time.Sleep(45 * time.Millisecond)
	}
}

func (a *Archiver) setChatState(chat string, ts int64) {
	if ts <= a.chatState[chat] && a.chatState[chat] != 0 {
		return
	}
	a.chatState[chat] = ts
	a.db.Exec(`INSERT INTO chat_state(chat_id,last_ts) VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET last_ts=excluded.last_ts`, chat, ts)
}

func safeName(s string) string {
	r := strings.NewReplacer("\\", "_", "/", "_", ":", "_", "*", "_", "?", "_", "\"", "_", "<", "_", ">", "_", "|", "_", "\x00", "_")
	out := strings.TrimSpace(r.Replace(s))
	if out == "" || out == "." || out == ".." {
		return "x"
	}
	if len(out) > 120 {
		out = out[:120]
	}
	return out
}

// buildRow parses one raw WeChat row and prepares the extra metadata map.
func (a *Archiver) buildRow(chat string, m RawMsg, idToUser map[int64]string) (p Parsed, extra map[string]any) {
	isGroup := strings.Contains(chat, "@chatroom")
	p = parseMessage(m, chat, isGroup, idToUser, a.store.DisplayName)
	extra = map[string]any{}
	switch p.Type {
	case "image":
		if p.ImageMD5 != "" {
			extra["image_md5"] = p.ImageMD5
		}
	case "emoji":
		if p.EmojiMD5 != "" {
			extra["emoji_md5"] = p.EmojiMD5
		}
		if p.EmojiURL != "" {
			extra["emoji_url"] = p.EmojiURL
		}
	case "video":
		if p.VideoMD5 != "" {
			extra["video_md5"] = p.VideoMD5
		}
	case "file":
		extra["file_name"] = p.FileName
	case "voice":
		if p.VoiceMs > 0 {
			extra["voice_ms"] = p.VoiceMs
		}
		if m.ServerID.Valid && m.ServerID.Int64 != 0 {
			extra["svr_id"] = strconv.FormatInt(m.ServerID.Int64, 10)
		}
	}
	if p.Type == "merged_forward" && len(p.ForwardItems) > 0 {
		extra["forward"] = map[string]any{"title": p.ForwardTitle, "count": len(p.ForwardItems), "items": p.ForwardItems}
	}
	for k, v := range p.Extra {
		if v != nil {
			extra[k] = v
		}
	}
	if p.Desc != "" {
		extra["desc"] = p.Desc
	}
	if p.URL != "" {
		extra["url"] = p.URL
	}
	return p, extra
}

// insertRows stores rows into archive.db. live=true also consumes recall notices.
func (a *Archiver) insertRows(chat, shard string, rows []RawMsg, idToUser map[int64]string, live bool) (newCount int, lastPreview string, maxTs int64, tasks []mediaTask) {
	isGroup := strings.Contains(chat, "@chatroom")
	isRecall := func(m RawMsg) bool {
		p := parseMessage(m, chat, isGroup, idToUser, a.store.DisplayName)
		return p.Type == "system" && isRecallText(p.Text)
	}
	if live {
		// recall handling issues its own SQL; run it before the batch transaction takes the DB connection
		for _, m := range rows {
			if isRecall(m) {
				a.handleRecall(chat, shard, m.LocalID)
			}
		}
	}
	for _, m := range rows {
		if m.CreateTime > maxTs {
			maxTs = m.CreateTime
		}
	}
	tx, err := a.db.Begin()
	if err != nil {
		return
	}
	stmt, err := tx.Prepare(`INSERT OR IGNORE INTO messages(chat_id,shard,local_id,ts,time,sender,type,text,extra,recalled,first_seen,raw) VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`)
	if err != nil {
		tx.Rollback()
		return
	}
	for _, m := range rows {
		if live && isRecall(m) {
			continue
		}
		p, extra := a.buildRow(chat, m, idToUser)
		ej, _ := json.Marshal(extra)
		now := time.Now().Unix()
		res, err := stmt.Exec(chat, shard, m.LocalID, m.CreateTime, time.Unix(m.CreateTime, 0).Format("2006-01-02 15:04:05"), p.Sender, p.Type, p.Text, string(ej), now, p.Raw)
		if err != nil {
			continue
		}
		if aff, _ := res.RowsAffected(); aff > 0 {
			newCount++
			lastPreview = p.Text
			if saveMediaOn.Load() {
				switch p.Type {
				case "image", "video", "file", "emoji", "voice":
					tasks = append(tasks, mediaTask{typ: p.Type, key: fmt.Sprintf("%s|%s|%d", chat, shard, m.LocalID), chat: chat, shard: shard, id: m.LocalID})
				}
			}
		}
	}
	stmt.Close()
	if err := tx.Commit(); err != nil {
		newCount = 0
		tasks = nil
	}
	return
}

func (a *Archiver) processNextChat() {
	chat := a.queue[0]
	a.queue = a.queue[1:]
	delete(a.queueSet, chat)

	tbl := "Msg_" + md5Hex(chat)
	shards := a.store.ShardsForTable(tbl)
	if len(shards) == 0 {
		return
	}
	since := a.chatState[chat]
	isGroup := strings.Contains(chat, "@chatroom")
	initial := since == 0
	totalNew := 0
	lastPreview := ""
	var previewTs int64
	var maxTs int64
	gotAny := false
	var newTasks []mediaTask
	for _, sh := range shards {
		var rows []RawMsg
		var idToUser map[int64]string
		var err error
		if initial {
			// 首次同步：每个分片先取最新 300 条（DESC），翻成 ASC 再入库
			rows, idToUser, err = a.store.FetchMessagesBefore(sh.Dst, tbl, 0, 0, 300)
			if err != nil {
				log.Printf("fetch %s (%s): %v", chat, sh.Name, err)
				continue
			}
			for i, j := 0, len(rows)-1; i < j; i, j = i+1, j-1 {
				rows[i], rows[j] = rows[j], rows[i]
			}
		} else {
			rows, idToUser, err = a.store.FetchMessages(sh.Dst, tbl, since, 300)
			if err != nil {
				log.Printf("fetch %s (%s): %v", chat, sh.Name, err)
				continue
			}
		}
		if len(rows) == 0 {
			continue
		}
		gotAny = true
		n, lp, mts, tasks := a.insertRows(chat, sh.Name, rows, idToUser, true)
		totalNew += n
		if n > 0 && mts >= previewTs {
			previewTs = mts
			lastPreview = lp
		}
		if mts > maxTs {
			maxTs = mts
		}
		newTasks = append(newTasks, tasks...)
	}
	if !gotAny {
		// 所有分片都是空表（如被清空但表还在）：记一个占位状态，避免每轮扫描重复入队
		if initial && a.chatState[chat] == 0 {
			a.setChatState(chat, 1)
		}
		return
	}
	if maxTs > since {
		a.setChatState(chat, maxTs)
	}
	if totalNew > 0 {
		a.mu.Lock()
		a.msgCount += int64(totalNew)
		a.mu.Unlock()
		name := a.store.DisplayName(chat)
		_, uerr := a.db.Exec(`INSERT INTO chats(chat_id,name,is_group,last_ts,last_text) VALUES(?,?,?,?,?)
			ON CONFLICT(chat_id) DO UPDATE SET name=excluded.name, is_group=excluded.is_group,
			last_ts = CASE WHEN excluded.last_ts >= chats.last_ts THEN excluded.last_ts ELSE chats.last_ts END,
			last_text = CASE WHEN excluded.last_ts >= chats.last_ts THEN excluded.last_text ELSE chats.last_text END`,
			chat, name, boolToInt(isGroup), maxTs, lastPreview)
		if uerr != nil {
			log.Printf("chats upsert %s: %v", chat, uerr)
		}
		a.hub.Notify()
		for _, t := range newTasks {
			a.routeMedia(t)
		}
	}
	if !initial && totalNew > 0 && maxTs > since {
		// 增量追赶：只要还有新行就继续拉下一批（按 create_time >= since 查询，
		// 边界同秒旧行会占掉 300 条名额，不能再用 len(rows) >= 300 判断是否还有后续）
		a.enqueue(chat)
	}
}

// HasOlderInWechat reports whether the WeChat database still has messages older than our archive for this chat.
func (a *Archiver) HasOlderInWechat(chat string) bool {
	tbl := "Msg_" + md5Hex(chat)
	shards := a.store.ShardsForTable(tbl)
	if len(shards) == 0 {
		return false
	}
	var minTs int64
	err := a.db.QueryRow(`SELECT ts FROM messages WHERE chat_id=? ORDER BY ts ASC, local_id ASC LIMIT 1`, chat).Scan(&minTs)
	for _, sh := range shards {
		if err != nil {
			if a.store.HasOlderRaw(sh.Dst, tbl, 0) {
				return true
			}
		} else if a.store.HasOlderRaw(sh.Dst, tbl, minTs) {
			return true
		}
	}
	return false
}

func (a *Archiver) startAutoBackfills() {
	a.autoBFMu.Lock()
	if len(a.autoBF) == 0 {
		a.autoBFMu.Unlock()
		return
	}
	var todo []string
	for c := range a.autoBF {
		if a.chatState[c] != 0 {
			todo = append(todo, c)
			delete(a.autoBF, c)
		}
	}
	a.autoBFMu.Unlock()
	for _, c := range todo {
		if !a.backfillBusy.CompareAndSwap(false, true) {
			a.autoBFMu.Lock()
			a.autoBF[c] = true
			a.autoBFMu.Unlock()
			return
		}
		go func(chat string) {
			defer a.backfillBusy.Store(false)
			res, err := a.backfillLocked(chat)
			if err != nil {
				log.Printf("auto backfill %s: %v", chat, err)
			} else {
				log.Printf("auto backfill %s: added=%v", chat, res["added"])
			}
		}(c)
	}
}

// Backfill pulls this chat's older history from the WeChat database into the archive (never touches other chats).
func (a *Archiver) Backfill(chat string) (map[string]any, error) {
	if !a.backfillBusy.CompareAndSwap(false, true) {
		return nil, fmt.Errorf("正在补回中")
	}
	defer a.backfillBusy.Store(false)
	return a.backfillLocked(chat)
}

// backfillLocked drains older history from EVERY shard holding this chat's Msg_ table.
// Caller must hold backfillBusy.
func (a *Archiver) backfillLocked(chat string) (map[string]any, error) {
	tbl := "Msg_" + md5Hex(chat)
	shards := a.store.ShardsForTable(tbl)
	if len(shards) == 0 {
		return nil, fmt.Errorf("找不到该会话的微信数据")
	}
	added := 0
	for _, sh := range shards {
		var cursorTs, cursorID int64
		err := a.db.QueryRow(`SELECT ts, local_id FROM messages WHERE chat_id=? AND shard=? ORDER BY ts ASC, local_id ASC LIMIT 1`, chat, sh.Name).Scan(&cursorTs, &cursorID)
		if err != nil {
			// 该分片在归档里还没有记录：从最新往更早拉
			cursorTs, cursorID = 0, 0
		}
		for round := 0; round < 500; round++ {
			rows, idToUser, ferr := a.store.FetchMessagesBefore(sh.Dst, tbl, cursorTs, cursorID, 300)
			if ferr != nil {
				return nil, ferr
			}
			if len(rows) == 0 {
				break
			}
			n, _, _, tasks := a.insertRows(chat, sh.Name, rows, idToUser, false)
			added += n
			for _, t := range tasks {
				a.pushPending(t)
			}
			oldest := rows[len(rows)-1]
			if oldest.CreateTime <= 0 {
				break
			}
			if cursorTs > 0 && (oldest.CreateTime > cursorTs || (oldest.CreateTime == cursorTs && oldest.LocalID >= cursorID)) {
				break
			}
			cursorTs, cursorID = oldest.CreateTime, oldest.LocalID
			if len(rows) < 300 {
				break
			}
		}
	}
	if added > 0 {
		a.mu.Lock()
		a.msgCount += int64(added)
		a.mu.Unlock()
		a.hub.Notify()
	}
	return map[string]any{"added": added}, nil
}

func fileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func isRecallText(t string) bool {
	return strings.Contains(t, "撤回了一条消息") || strings.Contains(t, "撤回了一条")
}

// Remember: At the call site for live recall we still need the parsed message for isRecall check, not text.
func (a *Archiver) handleRecall(chat, shard string, sysLocalID int64) {
	// WeChat rewrites the recalled message's own row in place (same local_id / shard), so
	// the system row's local_id IS the recalled message's local_id. Never guess by sender
	// or "latest message": if the original wasn't archived there is nothing safe to mark,
	// and guessing was falsely marking unrelated recent messages as recalled.
	if sysLocalID == 0 {
		return
	}
	res, err := a.db.Exec(`UPDATE messages SET recalled=1 WHERE chat_id=? AND shard=? AND local_id=? AND type!='system' AND recalled=0`, chat, shard, sysLocalID)
	if err == nil {
		if aff, _ := res.RowsAffected(); aff > 0 {
			log.Printf("recall marked chat=%s id=%d", chat, sysLocalID)
			a.hub.Notify()
		}
	}
}

// reconcileRecalls repairs false positive recall flags left by the old heuristic fallback:
// a message is only genuinely recalled when its own row in WeChat's Msg_ table has been
// rewritten to local_type 10000. If the source row still exists with a normal type, clear
// the archived recalled flag. Chats/tables that can't be inspected are left untouched.
func (a *Archiver) reconcileRecalls() {
	defer func() {
		if r := recover(); r != nil {
			log.Printf("reconcile panic: %v\n%s", r, debug.Stack())
		}
	}()
	type rowKey struct {
		chat, shard string
		id          int64
	}
	rows, err := a.db.Query(`SELECT chat_id, shard, local_id FROM messages WHERE recalled=1 AND type!='system'`)
	if err != nil {
		return
	}
	var keys []rowKey
	for rows.Next() {
		var k rowKey
		if rows.Scan(&k.chat, &k.shard, &k.id) == nil {
			keys = append(keys, k)
		}
	}
	rows.Close()
	if len(keys) == 0 {
		return
	}
	shardsCache := map[string]map[string]ShardRef{}
	cleared := 0
	for _, k := range keys {
		tbl := "Msg_" + md5Hex(k.chat)
		byName, ok := shardsCache[k.chat]
		if !ok {
			byName = map[string]ShardRef{}
			for _, sh := range a.store.ShardsForTable(tbl) {
				byName[sh.Name] = sh
			}
			shardsCache[k.chat] = byName
		}
		sh, ok := byName[k.shard]
		if !ok {
			continue
		}
		// Only trust the very same shard the archived row came from: the same Msg_ table
		// can live in multiple shards with overlapping local_id ranges.
		base, found, err := a.store.RowBaseType(sh.Dst, tbl, k.id)
		if err == nil && found && base != 10000 {
			if res, err := a.db.Exec(`UPDATE messages SET recalled=0 WHERE chat_id=? AND shard=? AND local_id=? AND recalled=1`, k.chat, k.shard, k.id); err == nil {
				if aff, _ := res.RowsAffected(); aff > 0 {
					cleared += int(aff)
				}
			}
		}
	}
	if cleared > 0 {
		log.Printf("recall reconcile cleared %d false flags", cleared)
		a.hub.Notify()
	}
}

// ---------------- media saving ----------------

// routeMedia sends fast local-media tasks to the main queue and slow ones (emoji download / voice decode) to the worker.
func (a *Archiver) routeMedia(t mediaTask) {
	if t.typ == "emoji" || t.typ == "voice" {
		a.slowPush(t)
		return
	}
	a.mediaPush(t)
}

// pushPending lets HTTP handlers (backfill) hand media tasks over to the main loop safely.
func (a *Archiver) pushPending(t mediaTask) {
	select {
	case a.pendingCh <- t:
	default:
	}
}

func (a *Archiver) slowPush(t mediaTask) {
	if !saveMediaOn.Load() {
		return
	}
	a.slowMu.Lock()
	if a.slowSet[t.key] {
		a.slowMu.Unlock()
		return
	}
	a.slowSet[t.key] = true
	a.slowMu.Unlock()
	select {
	case a.slowQ <- t:
	default:
		a.slowMu.Lock()
		delete(a.slowSet, t.key)
		a.slowMu.Unlock()
	}
}

func (a *Archiver) slowWorker() {
	for t := range a.slowQ {
		ok := false
		switch t.typ {
		case "emoji":
			ok = a.trySaveEmoji(t.chat, t.shard, t.id)
		case "voice":
			ok = a.trySaveVoice(t.chat, t.shard, t.id)
		}
		a.slowMu.Lock()
		delete(a.slowSet, t.key)
		if ok {
			delete(a.slowTries, t.key)
			a.slowMu.Unlock()
			a.hub.Notify()
			continue
		}
		if t.typ == "voice" {
			// 语音 blob 要等微信自己下载/你在客户端点开后才出现，不能判死刑，保持等待重试
			delete(a.slowTries, t.key)
			a.slowMu.Unlock()
			a.markSkipSoft(t.chat, t.shard, t.id, "voice_waiting")
			continue
		}
		a.slowTries[t.key]++
		terminal := false
		if a.slowTries[t.key] >= 3 {
			delete(a.slowTries, t.key)
			terminal = true
		}
		a.slowMu.Unlock()
		if terminal {
			a.markSkip(t.chat, t.shard, t.id, t.typ)
		}
	}
}

// markSkipSoft records a non-terminal state (e.g. voice_waiting) so the item is retried later.
func (a *Archiver) markSkipSoft(chat, shard string, id int64, val string) {
	var extraStr sql.NullString
	if err := a.db.QueryRow(`SELECT extra FROM messages WHERE chat_id=? AND shard=? AND local_id=?`, chat, shard, id).Scan(&extraStr); err != nil {
		return
	}
	extra := map[string]any{}
	json.Unmarshal([]byte(extraStr.String), &extra)
	if a.hasSavedMarker(extra) {
		return
	}
	if cur, _ := extra["saved_skip"].(string); cur == val {
		return
	}
	extra["saved_skip"] = val
	a.updateExtra(chat, shard, id, extra)
}

func (a *Archiver) markSkip(chat, shard string, id int64, typ string) {
	var extraStr sql.NullString
	if err := a.db.QueryRow(`SELECT extra FROM messages WHERE chat_id=? AND shard=? AND local_id=?`, chat, shard, id).Scan(&extraStr); err != nil {
		return
	}
	extra := map[string]any{}
	json.Unmarshal([]byte(extraStr.String), &extra)
	if a.hasSavedMarker(extra) {
		return
	}
	extra["saved_skip"] = typ + "_failed"
	a.updateExtra(chat, shard, id, extra)
}

func (a *Archiver) mediaPush(t mediaTask) {
	if !saveMediaOn.Load() {
		return
	}
	if a.mediaSet[t.key] {
		return
	}
	a.mediaSet[t.key] = true
	a.mediaQ = append(a.mediaQ, t)
}

func (a *Archiver) hasSavedMarker(extra map[string]any) bool {
	for k, v := range extra {
		if !strings.HasPrefix(k, "saved_") {
			continue
		}
		// saved_raw / 旧版加密 .dat 占位不算已保存，继续重试直到真正解码/下载成功
		if k == "saved_raw" || k == "saved_emoji_thumb" || k == "saved_emoji_raw" {
			continue
		}
		if k == "saved_skip" {
			s, _ := v.(string)
			// 非终态：语音等微信落盘后再补，旧版 no_md5 给一次重试机会
			if s == "voice_waiting" || s == "no_md5" {
				continue
			}
			return true
		}
		if k == "saved_emoji" {
			s, _ := v.(string)
			l := strings.ToLower(s)
			if s == "" || s == "none" || strings.HasSuffix(l, ".dat") {
				continue
			}
		}
		return true
	}
	return false
}

func (a *Archiver) rebuildMediaQueue() {
	a.lastRebuild = time.Now()
	rows, err := a.db.Query(`SELECT chat_id, shard, local_id, type, extra FROM messages WHERE type IN ('image','video','file','emoji','voice') ORDER BY ts DESC LIMIT 30000`)
	if err != nil {
		return
	}
	defer rows.Close()
	type cand struct {
		chat, shard, typ string
		id               int64
		extraStr         string
	}
	var cands []cand
	for rows.Next() {
		var c cand
		if rows.Scan(&c.chat, &c.shard, &c.id, &c.typ, &c.extraStr) != nil {
			continue
		}
		cands = append(cands, c)
	}
	rows.Close()
	for _, c := range cands {
		extra := map[string]any{}
		json.Unmarshal([]byte(c.extraStr), &extra)
		if a.hasSavedMarker(extra) {
			continue
		}
		k := fmt.Sprintf("%s|%s|%d", c.chat, c.shard, c.id)
		t := mediaTask{typ: c.typ, key: k, chat: c.chat, shard: c.shard, id: c.id}
		if c.typ == "emoji" || c.typ == "voice" {
			a.slowPush(t)
		} else {
			if a.mediaSet[k] {
				continue
			}
			a.mediaPush(t)
		}
	}
}

func (a *Archiver) processMedia(limit int) bool {
	if time.Since(a.lastRebuild) > 20*time.Second {
		a.rebuildMediaQueue()
	}
	if len(a.mediaQ) == 0 {
		return false
	}
	now := time.Now()
	didAny := false
	scanned := 0
	maxScan := len(a.mediaQ)
	for len(a.mediaQ) > 0 && scanned < maxScan && scanned < limit*4 {
		t := a.mediaQ[0]
		a.mediaQ = a.mediaQ[1:]
		delete(a.mediaSet, t.key)
		scanned++
		if t.retryAt.After(now) {
			a.mediaPushKeep(t)
			continue
		}
		if a.trySaveMedia(t.chat, t.shard, t.id) {
			didAny = true
			if scanned >= limit {
				break
			}
			continue
		}
		t.tries++
		if t.tries < 5 {
			wait := 45 * time.Second
			if t.tries > 2 {
				wait = 10 * time.Minute
			}
			t.retryAt = now.Add(wait)
			a.mediaPushKeep(t)
		}
	}
	if didAny {
		a.hub.Notify()
	}
	return didAny
}

func (a *Archiver) mediaPushKeep(t mediaTask) {
	// keep in queue without resetting state; bypass dedupe check
	a.mediaSet[t.key] = true
	a.mediaQ = append(a.mediaQ, t)
}

var (
	reHdLen  = regexp.MustCompile(`hdlength="(\d+)"`)
	reImgLen = regexp.MustCompile(`\slength="(\d+)"`)
)

// saveInputTempImage 尝试从微信 temp\InputTemp 里找回"消息行里没有 md5"的图片原图。
// 刚发送/粘贴的图片（尤其发出去后很快被撤回的）消息 XML 的 md5/cdn 字段是空的，
// 但原图会短暂落在 InputTemp 里，文件大小等于 XML 里的 hdlength（或 length）。
func (a *Archiver) saveInputTempImage(chat, shard string, id, ts int64, ym, chatDir string) string {
	var raw []byte
	if err := a.db.QueryRow(`SELECT raw FROM messages WHERE chat_id=? AND shard=? AND local_id=?`, chat, shard, id).Scan(&raw); err != nil || len(raw) == 0 {
		return ""
	}
	s := string(raw)
	var wantSizes []int64
	for _, m := range [][]string{reHdLen.FindStringSubmatch(s), reImgLen.FindStringSubmatch(s)} {
		if len(m) == 2 {
			if n, err := strconv.ParseInt(m[1], 10, 64); err == nil && n > 0 {
				wantSizes = append(wantSizes, n)
			}
		}
	}
	if len(wantSizes) == 0 {
		return ""
	}
	dir := filepath.Join(a.store.accountDir, "temp", "InputTemp")
	ents, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	bestPath := ""
	var bestExt string
	bestDiff := int64(1 << 60)
	for _, e := range ents {
		if e.IsDir() {
			continue
		}
		fi, err := e.Info()
		if err != nil || fi.IsDir() {
			continue
		}
		sz := fi.Size()
		match := false
		for _, w := range wantSizes {
			if sz == w {
				match = true
				break
			}
		}
		if !match {
			continue
		}
		mt := fi.ModTime().Unix()
		if mt < ts-180 || mt > ts+1200 {
			continue
		}
		diff := mt - ts
		if diff < 0 {
			diff = -diff
		}
		if diff >= bestDiff {
			continue
		}
		p := filepath.Join(dir, e.Name())
		ext := sniffImageExt(p)
		if ext == "" {
			continue
		}
		bestPath, bestExt, bestDiff = p, ext, diff
	}
	if bestPath == "" {
		return ""
	}
	rel := filepath.ToSlash(filepath.Join("images", chatDir, ym, fmt.Sprintf("tmp_%d%s", id, bestExt)))
	if err := copyFileAtomic(bestPath, filepath.Join(mediaDir, rel)); err != nil {
		return ""
	}
	log.Printf("image recovered from InputTemp chat=%s id=%d src=%s", chat, id, filepath.Base(bestPath))
	return rel
}

// sniffImageExt 按文件头判断真实图片格式，顺便过滤掉非图片文件。
func sniffImageExt(p string) string {
	f, err := os.Open(p)
	if err != nil {
		return ""
	}
	defer f.Close()
	buf := make([]byte, 16)
	n, _ := io.ReadFull(f, buf)
	if n < 12 {
		return ""
	}
	b := buf[:n]
	switch {
	case n >= 8 && b[0] == 0x89 && b[1] == 'P' && b[2] == 'N' && b[3] == 'G':
		return ".png"
	case n >= 3 && b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF:
		return ".jpg"
	case n >= 6 && string(b[:4]) == "GIF8":
		return ".gif"
	case n >= 12 && string(b[:4]) == "RIFF" && string(b[8:12]) == "WEBP":
		return ".webp"
	case n >= 2 && b[0] == 'B' && b[1] == 'M':
		return ".bmp"
	}
	return ""
}

func writeFileAtomic(dst string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	if fi, err := os.Stat(dst); err == nil && fi.Size() == int64(len(data)) {
		return nil
	}
	tmp := dst + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(dst)
		if err2 := os.Rename(tmp, dst); err2 != nil {
			os.Remove(tmp)
			return err2
		}
	}
	return nil
}

func copyFileAtomic(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if fi, err := os.Stat(dst); err == nil {
		if si, e2 := in.Stat(); e2 == nil && fi.Size() == si.Size() {
			return nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	tmp := dst + ".tmp"
	out, err := os.Create(tmp)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		os.Remove(tmp)
		return err
	}
	out.Close()
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(dst)
		if err2 := os.Rename(tmp, dst); err2 != nil {
			os.Remove(tmp)
			return err2
		}
	}
	return nil
}

func (a *Archiver) updateExtra(chat, shard string, id int64, extra map[string]any) {
	ej, _ := json.Marshal(extra)
	a.db.Exec(`UPDATE messages SET extra=? WHERE chat_id=? AND shard=? AND local_id=?`, string(ej), chat, shard, id)
}

// recoverExtra re-reads the original WeChat row to recover fields (video/emoji md5, file name)
// for messages that were migrated from the older archive without them.
func (a *Archiver) recoverExtra(chat, shard string, id, ts int64, typ string, extra map[string]any) bool {
	srcDst := ""
	a.store.mu.Lock()
	for _, st := range a.store.states {
		if st.dst != "" && filepath.Base(st.dst) == shard {
			srcDst = st.dst
			break
		}
	}
	a.store.mu.Unlock()
	if srcDst == "" {
		return false
	}
	tbl := "Msg_" + md5Hex(chat)
	db, err := openRO(srcDst)
	if err != nil {
		return false
	}
	defer db.Close()
	var content any
	var ct sql.NullInt64
	var lt int64
	var sid sql.NullInt64
	var rsid sql.NullInt64
	if err := db.QueryRow(fmt.Sprintf("SELECT local_type, server_id, real_sender_id, message_content, WCDB_CT_message_content FROM [%s] WHERE local_id=?", tbl), id).Scan(&lt, &sid, &rsid, &content, &ct); err != nil {
		return false
	}
	p := parseMessage(RawMsg{LocalID: id, ServerID: sid, LocalType: lt, CreateTime: ts, RealSenderID: rsid, Content: content, CT: ct},
		chat, strings.Contains(chat, "@chatroom"), map[int64]string{}, a.store.DisplayName)
	switch typ {
	case "video":
		if p.VideoMD5 != "" {
			extra["video_md5"] = p.VideoMD5
		}
		if p.ImageMD5 != "" {
			extra["video_md5"] = p.ImageMD5
		}
	case "emoji":
		if p.EmojiMD5 != "" {
			extra["emoji_md5"] = p.EmojiMD5
		}
		if p.EmojiURL != "" {
			extra["emoji_url"] = p.EmojiURL
		}
	case "file":
		if p.FileName != "" {
			extra["file_name"] = p.FileName
		}
	case "voice":
		if p.VoiceMs > 0 {
			extra["voice_ms"] = p.VoiceMs
		}
		if sid.Valid && sid.Int64 != 0 {
			extra["svr_id"] = strconv.FormatInt(sid.Int64, 10)
		}
	}
	return true
}

// trySaveMedia persists the raw media of one message into E:\微信防撤回\media.
// Returns true if something was done (saved or marked).
func (a *Archiver) trySaveMedia(chat, shard string, id int64) bool {
	var typ string
	var ts int64
	var extraStr sql.NullString
	if err := a.db.QueryRow(`SELECT type, ts, extra FROM messages WHERE chat_id=? AND shard=? AND local_id=?`, chat, shard, id).Scan(&typ, &ts, &extraStr); err != nil {
		return false
	}
	extra := map[string]any{}
	json.Unmarshal([]byte(extraStr.String), &extra)
	if a.hasSavedMarker(extra) {
		return true
	}
	ym := time.Unix(ts, 0).Format("2006-01")
	chatDir := safeName(chat)
	switch typ {
	case "image":
		md5v, _ := extra["image_md5"].(string)
		if md5v == "" {
			// 自发/刚粘贴的图片：微信可能还没把 md5 写进消息行（甚至图片发到一半就被撤回），
			// 原图只短暂留在微信 temp\InputTemp 里，按 XML 的 hdlength/length 精确匹配大小捞回来
			if rel := a.saveInputTempImage(chat, shard, id, ts, ym, chatDir); rel != "" {
				extra["saved_image"] = rel
				extra["saved_from"] = "inputtemp"
				delete(extra, "saved_skip")
				a.updateExtra(chat, shard, id, extra)
				return true
			}
			extra["saved_skip"] = "no_md5"
			a.updateExtra(chat, shard, id, extra)
			return true
		}
		dat := a.store.LookupHardlink(md5v)
		if dat == "" {
			return false
		}
		img, ext, err := a.store.DecodeDatImage(dat)
		if err != nil {
			log.Printf("img decode fail chat=%s id=%d md5=%s err=%v v2key=%q ffmpeg=%v", chat, id, md5v, err, string(a.store.v2Key), fileExists(ffmpegPath))
			if strings.Contains(err.Error(), "ffmpeg") {
				// decoder not available yet: retry later without marking done
				return false
			}
			// undecodable format: keep the raw dat so nothing is lost
			rawRel := filepath.ToSlash(filepath.Join("images", chatDir, ym, md5v+".dat"))
			if e := copyFileAtomic(dat, filepath.Join(mediaDir, rawRel)); e == nil {
				extra["saved_raw"] = rawRel
				extra["media_dat_path"] = dat
				a.updateExtra(chat, shard, id, extra)
			}
			return true
		}
		rel := filepath.ToSlash(filepath.Join("images", chatDir, ym, md5v+ext))
		if err := writeFileAtomic(filepath.Join(mediaDir, rel), img); err != nil {
			return false
		}
		extra["saved_image"] = rel
		extra["media_dat_path"] = dat
		a.updateExtra(chat, shard, id, extra)
		return true
	case "video":
		md5v, _ := extra["video_md5"].(string)
		if md5v == "" {
			a.recoverExtra(chat, shard, id, ts, "video", extra)
			md5v, _ = extra["video_md5"].(string)
		}
		if md5v == "" {
			extra["saved_skip"] = "video_no_md5"
			a.updateExtra(chat, shard, id, extra)
			return true
		}
		mp4, thumb := a.store.FindVideo(md5v)
		if mp4 == "" {
			return false
		}
		rel := filepath.ToSlash(filepath.Join("videos", md5v+".mp4"))
		if err := copyFileAtomic(mp4, filepath.Join(mediaDir, rel)); err != nil {
			return false
		}
		extra["saved_video"] = rel
		if thumb != "" {
			ext := strings.ToLower(filepath.Ext(thumb))
			trel := filepath.ToSlash(filepath.Join("videos", md5v+ext))
			if copyFileAtomic(thumb, filepath.Join(mediaDir, trel)) == nil {
				extra["thumb"] = trel
			}
		}
		a.updateExtra(chat, shard, id, extra)
		return true
	case "file":
		name, _ := extra["file_name"].(string)
		if name == "" {
			a.recoverExtra(chat, shard, id, ts, "file", extra)
			name, _ = extra["file_name"].(string)
		}
		if name == "" {
			extra["saved_skip"] = "no_name"
			a.updateExtra(chat, shard, id, extra)
			return true
		}
		src := a.store.FindFile(name, ts)
		if src == "" {
			return false
		}
		rel := filepath.ToSlash(filepath.Join("files", ym, safeName(name)))
		if err := copyFileAtomic(src, filepath.Join(mediaDir, rel)); err != nil {
			return false
		}
		extra["saved_file"] = rel
		extra["file_name"] = name
		a.updateExtra(chat, shard, id, extra)
		return true
	case "emoji":
		md5v, _ := extra["emoji_md5"].(string)
		if md5v == "" {
			a.recoverExtra(chat, shard, id, ts, "emoji", extra)
			md5v, _ = extra["emoji_md5"].(string)
		}
		if md5v == "" {
			extra["saved_emoji"] = "none"
			a.updateExtra(chat, shard, id, extra)
			return true
		}
		full, thumb := a.store.FindEmojiExact(md5v)
		if full == "" {
			extra["saved_emoji"] = "none"
			a.updateExtra(chat, shard, id, extra)
			return true
		}
		rel := filepath.ToSlash(filepath.Join("emoji", md5v+".dat"))
		if err := copyFileAtomic(full, filepath.Join(mediaDir, rel)); err != nil {
			return false
		}
		extra["saved_emoji"] = rel
		if thumb != "" {
			trel := filepath.ToSlash(filepath.Join("emoji", md5v+".thumb"))
			if copyFileAtomic(thumb, filepath.Join(mediaDir, trel)) == nil {
				extra["saved_emoji_thumb"] = trel
			}
		}
		a.updateExtra(chat, shard, id, extra)
		return true
	}
	return false
}