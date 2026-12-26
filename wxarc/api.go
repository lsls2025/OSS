package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func writeJSON(w http.ResponseWriter, code int, v any) {
	b, _ := json.Marshal(v)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	w.Write(b)
}

func mimeByExt(p string) string {
	switch strings.ToLower(filepath.Ext(p)) {
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".png":
		return "image/png"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".mp4", ".m4v":
		return "video/mp4"
	case ".mov":
		return "video/quicktime"
	case ".mp3":
		return "audio/mpeg"
	case ".wav":
		return "audio/wav"
	case ".dat":
		return "application/octet-stream"
	}
	return "application/octet-stream"
}

func serveLocalFile(w http.ResponseWriter, r *http.Request, path, downloadName string) {
	f, err := os.Open(path)
	if err != nil {
		writeJSON(w, 404, map[string]string{"error": "本地没有原文件"})
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || fi.IsDir() {
		writeJSON(w, 404, map[string]string{"error": "本地没有原文件"})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if downloadName != "" {
		w.Header().Set("Content-Disposition", "attachment; filename*=UTF-8''"+url.PathEscape(downloadName))
	}
	if ct := mimeByExt(path); ct != "application/octet-stream" {
		w.Header().Set("Content-Type", ct)
	}
	http.ServeContent(w, r, filepath.Base(path), fi.ModTime(), f)
}

func safeJoin(root, rel string) (string, bool) {
	rel = strings.ReplaceAll(rel, "\\", "/")
	rel = strings.TrimPrefix(rel, "/")
	clean := filepath.Clean(filepath.Join(root, filepath.FromSlash(rel)))
	if !strings.HasPrefix(strings.ToLower(clean), strings.ToLower(filepath.Clean(root))+string(filepath.Separator)) {
		return "", false
	}
	return clean, true
}

func (a *Archiver) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Write([]byte(pageHTML))
	})
	mux.HandleFunc("/api/status", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, a.Status())
	})
	mux.HandleFunc("/api/show", func(w http.ResponseWriter, r *http.Request) {
		go shellShow()
		writeJSON(w, 200, map[string]bool{"ok": true})
	})
	mux.HandleFunc("/api/win", func(w http.ResponseWriter, r *http.Request) {
		shellWin(r.URL.Query().Get("act"))
		writeJSON(w, 200, map[string]any{"ok": true, "zoomed": shellZoomed(), "full": shellIsFull()})
	})
	mux.HandleFunc("/api/events", a.apiEvents)
	mux.HandleFunc("/api/chats", a.apiChats)
	mux.HandleFunc("/api/pin", a.apiPin)
	mux.HandleFunc("/api/settings", a.apiSettings)
	mux.HandleFunc("/api/openfolder", a.apiOpenFolder)
	mux.HandleFunc("/api/quit", a.apiQuit)
	mux.HandleFunc("/api/messages", a.apiMessages)
	mux.HandleFunc("/api/search", a.apiSearch)
	mux.HandleFunc("/api/backfill", a.apiBackfill)
	mux.HandleFunc("/api/media", a.apiMedia)
	mux.HandleFunc("/api/fwdimg", a.apiFwdImg)
	mux.HandleFunc("/api/finderimg", a.apiFinderImg)
	mux.HandleFunc("/api/ui_ready", func(w http.ResponseWriter, r *http.Request) {
		select {
		case uiReadyCh <- struct{}{}:
			log.Printf("ui ready signal received")
		default:
		}
		w.WriteHeader(204)
	})
	mux.HandleFunc("/api/videos", a.apiVideos)
	mux.HandleFunc("/api/video", a.apiVideoFile)
	mux.HandleFunc("/api/vthumb", a.apiVideoFile)
	mux.HandleFunc("/api/export", a.apiExport)
	return mux
}

func (a *Archiver) apiEvents(w http.ResponseWriter, r *http.Request) {
	fl, ok := w.(http.Flusher)
	if !ok {
		writeJSON(w, 500, map[string]string{"error": "no flusher"})
		return
	}
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Connection", "close")
	w.WriteHeader(200)
	fmt.Fprint(w, ": ok\n\n")
	fl.Flush()
	ch := a.hub.Subscribe()
	defer a.hub.Unsubscribe(ch)
	ping := time.NewTicker(15 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-ch:
			fmt.Fprint(w, "data: new\n\n")
			fl.Flush()
		case <-ping.C:
			fmt.Fprint(w, ": ping\n\n")
			fl.Flush()
		}
	}
}

func (a *Archiver) apiChats(w http.ResponseWriter, r *http.Request) {
	rows, err := a.db.Query(`SELECT ch.chat_id, ch.name, ch.is_group, ch.last_ts, ch.last_text,
		(SELECT COUNT(*) FROM messages m WHERE m.chat_id=ch.chat_id) AS n,
		(SELECT COUNT(*) FROM messages m WHERE m.chat_id=ch.chat_id AND m.recalled=1) AS r,
		CASE WHEN p.chat_id IS NOT NULL THEN 1 ELSE 0 END AS pinned
		FROM chats ch LEFT JOIN pinned p ON p.chat_id=ch.chat_id
		WHERE n > 0 OR ch.last_ts > 0 ORDER BY pinned DESC, ch.last_ts DESC LIMIT 500`)
	if err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var cid string
		var name, ltext sql.NullString
		var isGroup sql.NullInt64
		var lastTs, n, rec, pinned sql.NullInt64
		if rows.Scan(&cid, &name, &isGroup, &lastTs, &ltext, &n, &rec, &pinned) != nil {
			continue
		}
		out = append(out, map[string]any{
			"chat_id": cid, "name": name.String, "is_group": isGroup.Int64 != 0,
			"last_ts": lastTs.Int64, "last_text": ltext.String, "total": n.Int64, "recalled": rec.Int64,
			"pinned": pinned.Int64 != 0,
		})
	}
	writeJSON(w, 200, map[string]any{"chats": out})
}

func (a *Archiver) apiPin(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	chat := q.Get("chat")
	on := q.Get("on")
	if chat == "" {
		writeJSON(w, 400, map[string]string{"error": "missing chat"})
		return
	}
	var currently int
	_ = a.db.QueryRow(`SELECT COUNT(*) FROM pinned WHERE chat_id=?`, chat).Scan(&currently)
	var want int
	switch on {
	case "1":
		want = 1
	case "0":
		want = 0
	default:
		want = 1 - currently
	}
	if want == 1 {
		_, _ = a.db.Exec(`INSERT OR IGNORE INTO pinned(chat_id, added_ts) VALUES(?,?)`, chat, time.Now().Unix())
	} else {
		_, _ = a.db.Exec(`DELETE FROM pinned WHERE chat_id=?`, chat)
	}
	writeJSON(w, 200, map[string]any{"ok": true, "pinned": want == 1})
}

func (a *Archiver) scanMessageRows(rows *sql.Rows, cid string, limit int) ([]map[string]any, bool) {
	msgs := []map[string]any{}
	hasMore := false
	for rows.Next() {
		if len(msgs) >= limit {
			hasMore = true
			break
		}
		var shard, sender, typ, text string
		var lid, ts int64
		var tm, extraStr sql.NullString
		var recalled sql.NullInt64
		var raw []byte
		if rows.Scan(&shard, &lid, &ts, &tm, &sender, &typ, &text, &extraStr, &recalled, &raw) != nil {
			continue
		}
		extra := map[string]any{}
		json.Unmarshal([]byte(extraStr.String), &extra)
		se, _ := extra["saved_emoji"].(string)
		if strings.HasSuffix(strings.ToLower(se), ".dat") || se == "none" {
			se = ""
		}
		msg := map[string]any{
			"chat_id": cid, "shard": shard, "id": lid, "ts": ts, "time": tm.String,
			"sender": sender, "type": typ, "text": text, "recalled": recalled.Int64 != 0,
			"image_md5": extra["image_md5"], "saved_image": extra["saved_image"],
			"saved_video": extra["saved_video"], "saved_file": extra["saved_file"],
			"saved_emoji": se, "file_name": extra["file_name"],
			"desc": extra["desc"], "url": extra["url"],
			"saved_voice": extra["saved_voice"], "voice_ms": extra["voice_ms"],
		}
		if typ == "merged_forward" {
			if fwd := a.forwardPayload(extra, raw); fwd != nil {
				msg["forward"] = fwd
			}
		}
		if typ == "appmsg_51" || typ == "appmsg_2000" || typ == "appmsg_2001" {
			if v, ok := extra["finder"]; ok {
				msg["finder"] = v
			}
			if v, ok := extra["pay"]; ok {
				msg["pay"] = v
			}
			if msg["finder"] == nil && msg["pay"] == nil && len(raw) > 0 {
				for k, v := range ParseRichAppXML(string(raw)) {
					msg[k] = v
				}
			}
		}
		msgs = append(msgs, msg)
	}
	return msgs, hasMore
}

func (a *Archiver) apiSearch(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	cid := q.Get("chat")
	kw := strings.TrimSpace(q.Get("q"))
	if cid == "" {
		writeJSON(w, 400, map[string]string{"error": "missing chat"})
		return
	}
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 || limit > 300 {
		limit = 100
	}
	matches := []map[string]any{}
	hasMore := false
	if kw != "" {
		rows, err := a.db.Query(`SELECT shard, local_id, ts, time, sender, type, text, recalled FROM messages WHERE chat_id=? AND text LIKE ? ORDER BY ts DESC, local_id DESC LIMIT ?`, cid, "%"+kw+"%", limit+1)
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		defer rows.Close()
		for rows.Next() {
			if len(matches) >= limit {
				hasMore = true
				break
			}
			var shard, sender, typ, text string
			var lid, ts int64
			var tm sql.NullString
			var recalled sql.NullInt64
			if rows.Scan(&shard, &lid, &ts, &tm, &sender, &typ, &text, &recalled) != nil {
				continue
			}
			matches = append(matches, map[string]any{
				"shard": shard, "id": lid, "ts": ts, "time": tm.String,
				"sender": sender, "type": typ, "text": text, "recalled": recalled.Int64 != 0,
			})
		}
	}
	writeJSON(w, 200, map[string]any{"matches": matches, "count": len(matches), "has_more": hasMore})
}

func (a *Archiver) apiMessages(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	cid := q.Get("chat")
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 || limit > 300 {
		limit = 150
	}
	kw := strings.TrimSpace(q.Get("q"))
	recalledOnly := q.Get("recalled") == "1"
	beforeTs, _ := strconv.ParseInt(q.Get("before_ts"), 10, 64)
	beforeID, _ := strconv.ParseInt(q.Get("before_id"), 10, 64)
	atTs, _ := strconv.ParseInt(q.Get("at_ts"), 10, 64)
	atID, _ := strconv.ParseInt(q.Get("at_id"), 10, 64)

	baseWhere := "chat_id=?"
	baseArgs := []any{cid}
	if kw != "" {
		baseWhere += " AND text LIKE ?"
		baseArgs = append(baseArgs, "%"+kw+"%")
	}
	if recalledOnly {
		baseWhere += " AND recalled=1"
	}
	const cols = "SELECT shard, local_id, ts, time, sender, type, text, extra, recalled, CASE WHEN type IN ('merged_forward','appmsg_51','appmsg_2000','appmsg_2001') THEN raw ELSE NULL END FROM messages WHERE "

	fetch := func(order string, lim int, cond string, condArgs ...any) ([]map[string]any, bool) {
		where := baseWhere
		args := append([]any{}, baseArgs...)
		if cond != "" {
			where += " AND " + cond
			args = append(args, condArgs...)
		}
		rows, err := a.db.Query(cols+where+" ORDER BY "+order+" LIMIT ?", append(args, lim+1)...)
		if err != nil {
			return nil, false
		}
		defer rows.Close()
		return a.scanMessageRows(rows, cid, lim)
	}

	var msgs []map[string]any
	hasMore := false
	if atTs > 0 {
		// Fetch a window around the located message: half before/at the anchor, half after.
		olderLim := limit/2 + 1
		newerLim := limit - olderLim
		if newerLim < 0 {
			newerLim = 0
		}
		older, moreOlder := fetch("ts DESC, local_id DESC", olderLim, "(ts < ? OR (ts = ? AND local_id <= ?))", atTs, atTs, atID)
		for i, j := 0, len(older)-1; i < j; i, j = i+1, j-1 {
			older[i], older[j] = older[j], older[i]
		}
		newer, _ := fetch("ts ASC, local_id ASC", newerLim, "(ts > ? OR (ts = ? AND local_id > ?))", atTs, atTs, atID)
		msgs = append(append([]map[string]any{}, older...), newer...)
		hasMore = moreOlder
	} else {
		cond := ""
		var condArgs []any
		if beforeTs > 0 {
			cond = "(ts < ? OR (ts = ? AND local_id < ?))"
			condArgs = []any{beforeTs, beforeTs, beforeID}
		}
		msgs, hasMore = fetch("ts DESC, local_id DESC", limit, cond, condArgs...)
		for i, j := 0, len(msgs)-1; i < j; i, j = i+1, j-1 {
			msgs[i], msgs[j] = msgs[j], msgs[i]
		}
	}
	resp := map[string]any{"messages": msgs, "has_more": hasMore}
	if beforeTs == 0 && atTs == 0 && kw == "" && !recalledOnly {
		resp["older_in_wechat"] = a.HasOlderInWechat(cid)
	}
	writeJSON(w, 200, resp)
}

// forwardPayload returns the parsed merged-forward record for a message:
// newly archived rows already carry extra["forward"]; older rows are parsed lazily from raw XML,
// with a final fallback to the legacy extra["forwarded_messages"] list.
func (a *Archiver) forwardPayload(extra map[string]any, raw []byte) map[string]any {
	if len(raw) > 0 {
		if title, items := ParseForwardFromRaw(string(raw)); len(items) > 0 {
			return map[string]any{"title": title, "count": len(items), "items": items}
		}
	}
	if f, ok := extra["forward"].(map[string]any); ok {
		if items, _ := f["items"].([]any); len(items) > 0 {
			return f
		}
	}
	if fm, ok := extra["forwarded_messages"].([]any); ok && len(fm) > 0 {
		items := make([]ForwardItem, 0, len(fm))
		for _, e := range fm {
			em, ok := e.(map[string]any)
			if !ok {
				continue
			}
			gs := func(k string) string { v, _ := em[k].(string); return v }
			txt := gs("text")
			if txt == "" {
				txt = gs("desc")
			}
			if txt == "" {
				txt = "[消息]"
			}
			tp := "text"
			switch gs("type") {
			case "2":
				tp = "image"
			case "3":
				tp = "voice"
			case "4":
				tp = "video"
			case "17":
				tp = "merged_forward"
			case "37":
				tp = "emoji"
			}
			items = append(items, ForwardItem{Type: tp, Sender: gs("sender"), Time: gs("time"), Text: txt})
		}
		if len(items) > 0 {
			return map[string]any{"title": "", "count": len(items), "items": items}
		}
	}
	return nil
}

func (a *Archiver) apiBackfill(w http.ResponseWriter, r *http.Request) {
	chat := r.URL.Query().Get("chat")
	if chat == "" {
		writeJSON(w, 400, map[string]string{"error": "missing chat"})
		return
	}
	res, err := a.Backfill(chat)
	if err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	res["ok"] = true
	res["older_in_wechat"] = a.HasOlderInWechat(chat)
	writeJSON(w, 200, res)
}

func (a *Archiver) apiMedia(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	cid := q.Get("chat")
	shard := q.Get("shard")
	lid, _ := strconv.ParseInt(q.Get("id"), 10, 64)
	var typ string
	var extraStr sql.NullString
	if err := a.db.QueryRow(`SELECT type, extra FROM messages WHERE chat_id=? AND shard=? AND local_id=?`, cid, shard, lid).Scan(&typ, &extraStr); err != nil {
		writeJSON(w, 404, map[string]string{"error": "消息不存在"})
		return
	}
	extra := map[string]any{}
	json.Unmarshal([]byte(extraStr.String), &extra)
	str := func(k string) string { v, _ := extra[k].(string); return v }
	tryServe := func(rel, download string) bool {
		if rel == "" {
			return false
		}
		p, ok := safeJoin(mediaDir, rel)
		if !ok {
			return false
		}
		if _, err := os.Stat(p); err != nil {
			return false
		}
		serveLocalFile(w, r, p, download)
		return true
	}
	switch typ {
	case "image":
		if tryServe(str("saved_image"), "") {
			return
		}
		if a.trySaveMedia(cid, shard, lid) {
			if a.db.QueryRow(`SELECT extra FROM messages WHERE chat_id=? AND shard=? AND local_id=?`, cid, shard, lid).Scan(&extraStr) == nil {
				extra = map[string]any{}
				json.Unmarshal([]byte(extraStr.String), &extra)
				if tryServe(str("saved_image"), "") {
					return
				}
			}
		}
		writeJSON(w, 404, map[string]string{"error": "图片没有本地原图"})
	case "file":
		name := str("file_name")
		if tryServe(str("saved_file"), name) {
			return
		}
		if a.trySaveMedia(cid, shard, lid) {
			if a.db.QueryRow(`SELECT extra FROM messages WHERE chat_id=? AND shard=? AND local_id=?`, cid, shard, lid).Scan(&extraStr) == nil {
				extra = map[string]any{}
				json.Unmarshal([]byte(extraStr.String), &extra)
				if tryServe(str("saved_file"), name) {
					return
				}
			}
		}
		writeJSON(w, 404, map[string]string{"error": "本地没有原文件"})
	case "video":
		if tryServe(str("saved_video"), "") {
			return
		}
		if a.trySaveMedia(cid, shard, lid) {
			if a.db.QueryRow(`SELECT extra FROM messages WHERE chat_id=? AND shard=? AND local_id=?`, cid, shard, lid).Scan(&extraStr) == nil {
				extra = map[string]any{}
				json.Unmarshal([]byte(extraStr.String), &extra)
				if tryServe(str("saved_video"), "") {
					return
				}
			}
		}
		writeJSON(w, 404, map[string]string{"error": "视频没有本地原文件"})
	case "emoji":
		se := str("saved_emoji")
		if strings.HasSuffix(strings.ToLower(se), ".dat") || se == "none" {
			se = ""
		}
		if tryServe(se, "") {
			return
		}
		if a.trySaveEmoji(cid, shard, lid) {
			if a.db.QueryRow(`SELECT extra FROM messages WHERE chat_id=? AND shard=? AND local_id=?`, cid, shard, lid).Scan(&extraStr) == nil {
				extra = map[string]any{}
				json.Unmarshal([]byte(extraStr.String), &extra)
				se2 := str("saved_emoji")
				if !strings.HasSuffix(strings.ToLower(se2), ".dat") && se2 != "none" && tryServe(se2, "") {
					return
				}
			}
		}
		writeJSON(w, 404, map[string]string{"error": "表情没有本地原图"})
	case "voice":
		if tryServe(str("saved_voice"), "") {
			return
		}
		if a.trySaveVoice(cid, shard, lid) {
			if a.db.QueryRow(`SELECT extra FROM messages WHERE chat_id=? AND shard=? AND local_id=?`, cid, shard, lid).Scan(&extraStr) == nil {
				extra = map[string]any{}
				json.Unmarshal([]byte(extraStr.String), &extra)
				if tryServe(str("saved_voice"), "") {
					return
				}
			}
		}
		writeJSON(w, 404, map[string]string{"error": "语音没有本地数据"})
	default:
		if tryServe(str("saved_image"), "") || tryServe(str("saved_file"), "") || tryServe(str("saved_video"), "") {
			return
		}
		writeJSON(w, 404, map[string]string{"error": "没有可显示的文件"})
	}
}

// apiFwdImg serves an image embedded inside a merged-forward record by its full/thumbnail md5.
// WeChat stores those under msg/attach/.../Rec/<dir>/Img/<name>; we decode the .dat on demand
// and keep a decoded copy under media/forward so the popup stays fast on later opens.
func (a *Archiver) apiFwdImg(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	cacheDir := filepath.Join(mediaDir, "forward")
	for _, m := range []string{q.Get("full"), q.Get("thumb")} {
		m = strings.ToLower(strings.TrimSpace(m))
		if len(m) != 32 {
			continue
		}
		for _, ext := range []string{".jpg", ".png", ".gif", ".webp"} {
			p := filepath.Join(cacheDir, m+ext)
			if fi, err := os.Stat(p); err == nil && fi.Size() > 0 {
				serveLocalFile(w, r, p, "")
				return
			}
		}
		dat := a.store.LookupRecImage(m)
		if dat == "" {
			continue
		}
		img, ext, err := a.store.DecodeDatImage(dat)
		if err != nil || len(img) == 0 || ext == "" {
			log.Printf("fwdimg decode fail md5=%s err=%v", m, err)
			continue
		}
		if os.MkdirAll(cacheDir, 0o755) != nil {
			continue
		}
		p := filepath.Join(cacheDir, m+ext)
		if writeFileAtomic(p, img) == nil {
			serveLocalFile(w, r, p, "")
			return
		}
	}
	writeJSON(w, 404, map[string]string{"error": "图片没有本地缓存"})
}

func allowedFinderHost(host string) bool {
	host = strings.ToLower(host)
	return strings.HasSuffix(host, ".qq.com") || strings.HasSuffix(host, ".qpic.cn") || strings.HasSuffix(host, ".qq.com.cn") || strings.HasSuffix(host, ".gtimg.com") || strings.HasSuffix(host, ".qlogo.cn")
}

func (a *Archiver) apiFinderVid(w http.ResponseWriter, r *http.Request) {
	u := strings.TrimSpace(r.URL.Query().Get("u"))
	if u == "" {
		http.Error(w, "missing url", 400)
		return
	}
	pu, err := url.Parse(u)
	if err != nil || (pu.Scheme != "http" && pu.Scheme != "https") || !allowedFinderHost(pu.Hostname()) {
		http.Error(w, "bad url", 400)
		return
	}
	dir := filepath.Join(mediaDir, "finder")
	p := filepath.Join(dir, "vid_"+md5Hex(u)+".mp4")
	if fi, err := os.Stat(p); err != nil || fi.Size() == 0 {
		if os.MkdirAll(dir, 0o755) != nil {
			writeJSON(w, 500, map[string]string{"error": "cache dir"})
			return
		}
		tmp := p + ".part"
		client := &http.Client{Timeout: 180 * time.Second}
		req, err := http.NewRequest("GET", u, nil)
		if err != nil {
			http.Error(w, "bad request", 400)
			return
		}
		req.Header.Set("User-Agent", "Mozilla/5.0")
		resp, err := client.Do(req)
		if err != nil {
			http.Error(w, "fetch failed", 502)
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 && resp.StatusCode != 206 {
			http.Error(w, "fetch status", 502)
			return
		}
		out, err := os.Create(tmp)
		if err != nil {
			http.Error(w, "cache write", 500)
			return
		}
		n, cpErr := io.Copy(out, io.LimitReader(resp.Body, 400<<20))
		cerr := out.Close()
		if cpErr != nil || cerr != nil || n == 0 {
			os.Remove(tmp)
			http.Error(w, "download failed", 502)
			return
		}
		if os.Rename(tmp, p) != nil {
			os.Remove(tmp)
			http.Error(w, "cache write", 500)
			return
		}
	}
	serveLocalFile(w, r, p, "")
}

// apiFinderImg proxies & caches remote WeChat Channels cover/avatar images so the archive
// keeps showing them even if hotlinking is blocked later.
func (a *Archiver) apiFinderImg(w http.ResponseWriter, r *http.Request) {
	u := strings.TrimSpace(r.URL.Query().Get("u"))
	if u == "" {
		http.Error(w, "missing url", 400)
		return
	}
	pu, err := url.Parse(u)
	if err != nil || (pu.Scheme != "http" && pu.Scheme != "https") {
		http.Error(w, "bad url", 400)
		return
	}
	if !allowedFinderHost(pu.Hostname()) {
		http.Error(w, "host not allowed", 403)
		return
	}
	dir := filepath.Join(mediaDir, "finder")
	sum := md5Hex(u)
	for _, ext := range []string{".jpg", ".png", ".webp", ".gif"} {
		p := filepath.Join(dir, sum+ext)
		if fi, err := os.Stat(p); err == nil && fi.Size() > 0 {
			serveLocalFile(w, r, p, "")
			return
		}
	}
	client := &http.Client{Timeout: 15 * time.Second}
	req, err := http.NewRequest("GET", u, nil)
	if err != nil {
		http.Error(w, "bad request", 400)
		return
	}
	req.Header.Set("User-Agent", "Mozilla/5.0")
	resp, err := client.Do(req)
	if err != nil {
		http.Error(w, "fetch failed", 502)
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		http.Error(w, "fetch status", 502)
		return
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 20<<20))
	if err != nil || len(b) == 0 {
		http.Error(w, "read failed", 502)
		return
	}
	ext := ""
	if e := detectImageExt(b); e != "" && e != ".wxgf" && e != ".bmp" {
		ext = e
	} else {
		ct := strings.ToLower(resp.Header.Get("Content-Type"))
		switch {
		case strings.Contains(ct, "png"):
			ext = ".png"
		case strings.Contains(ct, "webp"):
			ext = ".webp"
		case strings.Contains(ct, "gif"):
			ext = ".gif"
		default:
			ext = ".jpg"
		}
	}
	if os.MkdirAll(dir, 0o755) != nil {
		writeJSON(w, 500, map[string]string{"error": "cache dir"})
		return
	}
	p := filepath.Join(dir, sum+ext)
	if os.WriteFile(p, b, 0o644) != nil {
		writeJSON(w, 500, map[string]string{"error": "cache write"})
		return
	}
	serveLocalFile(w, r, p, "")
}

func (a *Archiver) apiVideos(w http.ResponseWriter, r *http.Request) {
	vdir := filepath.Join(mediaDir, "videos")
	out := []map[string]any{}
	filepath.WalkDir(vdir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		ext := strings.ToLower(filepath.Ext(p))
		if ext != ".mp4" && ext != ".mov" {
			return nil
		}
		fi, e := d.Info()
		if e != nil {
			return nil
		}
		rel, _ := filepath.Rel(mediaDir, p)
		rel = filepath.ToSlash(rel)
		thumb := ""
		for _, te := range []string{".jpg", ".jpeg", ".png", ".webp"} {
			tp := strings.TrimSuffix(p, filepath.Ext(p)) + te
			if _, e := os.Stat(tp); e == nil {
				tr, _ := filepath.Rel(mediaDir, tp)
				thumb = filepath.ToSlash(tr)
				break
			}
		}
		out = append(out, map[string]any{"path": rel, "name": d.Name(), "size": fi.Size(), "mtime": fi.ModTime().Unix(), "thumb": thumb})
		return nil
	})
	writeJSON(w, 200, map[string]any{"videos": out})
}

func (a *Archiver) apiVideoFile(w http.ResponseWriter, r *http.Request) {
	rel := r.URL.Query().Get("path")
	if rel == "" {
		writeJSON(w, 404, map[string]string{"error": "缺少路径"})
		return
	}
	p, ok := safeJoin(mediaDir, rel)
	if !ok {
		writeJSON(w, 403, map[string]string{"error": "非法路径"})
		return
	}
	serveLocalFile(w, r, p, "")
}

func (a *Archiver) apiExport(w http.ResponseWriter, r *http.Request) {
	cid := r.URL.Query().Get("chat")
	rows, err := a.db.Query(`SELECT time, sender, text, recalled FROM messages WHERE chat_id=? ORDER BY ts ASC, local_id ASC`, cid)
	if err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	defer rows.Close()
	var sb strings.Builder
	for rows.Next() {
		var tm, sender, text sql.NullString
		var recalled sql.NullInt64
		if rows.Scan(&tm, &sender, &text, &recalled) != nil {
			continue
		}
		sb.WriteString(tm.String)
		sb.WriteString(" ")
		if sender.String != "" {
			sb.WriteString(sender.String)
			sb.WriteString(": ")
		}
		sb.WriteString(text.String)
		if recalled.Int64 != 0 {
			sb.WriteString("  [已撤回]")
		}
		sb.WriteString("\r\n")
	}
	fname := safeName(cid) + ".txt"
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Content-Disposition", "attachment; filename*=UTF-8''"+url.PathEscape(fname))
	w.Header().Set("Cache-Control", "no-store")
	w.Write([]byte(sb.String()))
}