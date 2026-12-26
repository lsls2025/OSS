package main

import (
	"encoding/json"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"

	"golang.org/x/sys/windows/registry"
)

var (
	settingsMu sync.Mutex
	settingsV  = map[string]string{
		"theme":         "system",
		"autostart":     "0",
		"open_on_start": "1",
		"show_reddot":   "1",
		"save_media":    "1",
		"gpu_accel":     "1",
	}
	saveMediaOn atomic.Bool
	listenPort  = 8765
	runKeyName  = "WeChatMsgArchiver"
)

func setting(key string) string {
	settingsMu.Lock()
	defer settingsMu.Unlock()
	return settingsV[key]
}

func initSettings(a *Archiver) {
	a.db.Exec(`CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT)`)
	if rows, err := a.db.Query(`SELECT key, value FROM settings`); err == nil {
		settingsMu.Lock()
		for rows.Next() {
			var k, v string
			if rows.Scan(&k, &v) == nil {
				if _, ok := settingsV[k]; ok {
					settingsV[k] = v
				}
			}
		}
		rows.Close()
		settingsMu.Unlock()
	}
	saveMediaOn.Store(setting("save_media") != "0")
	// reflect real registry state for autostart
	if _, err := registry.OpenKey(registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Run`, registry.QUERY_VALUE); err == nil {
		k, err := registry.OpenKey(registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Run`, registry.QUERY_VALUE)
		if err == nil {
			v, _, e := k.GetStringValue(runKeyName)
			k.Close()
			if e == nil && v != "" {
				settingsMu.Lock()
				settingsV["autostart"] = "1"
				settingsMu.Unlock()
			}
		}
	}
}

func setSetting(a *Archiver, key, val string) error {
	settingsMu.Lock()
	_, ok := settingsV[key]
	if ok {
		settingsV[key] = val
	}
	settingsMu.Unlock()
	if !ok {
		return nil
	}
	if key == "save_media" {
		saveMediaOn.Store(val != "0")
	}
	if key == "autostart" {
		if err := applyAutostart(val == "1"); err != nil {
			return err
		}
	}
	_, err := a.db.Exec(`INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, key, val)
	return err
}

// gpuBrowserArgs returns extra WebView2 browser arguments for the current GPU setting.
// Turning GPU off forces Chromium/WebView2 onto software (CPU) rendering; on leaves defaults.
func gpuBrowserArgs() string {
	if setting("gpu_accel") == "0" {
		return "--disable-gpu --disable-gpu-compositing --disable-gpu-rasterization --disable-accelerated-2d-canvas"
	}
	return ""
}

func applyAutostart(on bool) error {
	k, _, err := registry.CreateKey(registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Run`, registry.SET_VALUE|registry.QUERY_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	if !on {
		_ = k.DeleteValue(runKeyName)
		return nil
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	return k.SetStringValue(runKeyName, `"`+exe+`" -noopen`)
}

func settingsSnapshot() map[string]string {
	settingsMu.Lock()
	defer settingsMu.Unlock()
	out := map[string]string{}
	for k, v := range settingsV {
		out[k] = v
	}
	return out
}

func dirSize(dir string) (int64, int) {
	var size int64
	var n int
	filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if info, e := d.Info(); e == nil {
			size += info.Size()
			n++
		}
		return nil
	})
	return size, n
}

func (a *Archiver) apiSettings(w http.ResponseWriter, r *http.Request) {
	if r.Method == "POST" {
		var body struct {
			Key   string `json:"key"`
			Value string `json:"value"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, 400, map[string]string{"error": err.Error()})
			return
		}
		if err := setSetting(a, body.Key, body.Value); err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "settings": settingsSnapshot()})
		return
	}
	info := map[string]any{
		"port":   listenPort,
		"wxid":   a.store.wxid,
		"msgs":   a.msgCount,
		"data":   dataDir,
	}
	if st, err := os.Stat(archiveDBPath); err == nil {
		info["db_mb"] = float64(st.Size()) / 1048576
	}
	var totalSize int64
	var totalFiles int
	counts := map[string]int{}
	for _, k := range []string{"images", "videos", "files", "emoji", "voice"} {
		sz, n := dirSize(filepath.Join(mediaDir, k))
		totalSize += sz
		totalFiles += n
		counts[k] = n
	}
	info["media_mb"] = float64(totalSize) / 1048576
	info["media_files"] = totalFiles
	info["media_counts"] = counts
	writeJSON(w, 200, map[string]any{"settings": settingsSnapshot(), "info": info})
}

func (a *Archiver) apiOpenFolder(w http.ResponseWriter, r *http.Request) {
	dir := r.URL.Query().Get("dir")
	if dir == "" {
		dir = dataDir
	}
	if dir != dataDir && dir != mediaDir && dir != rootDir {
		writeJSON(w, 400, map[string]string{"error": "bad dir"})
		return
	}
	cmd := exec.Command("explorer.exe", dir)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
	_ = cmd.Start()
	log.Printf("open folder %s", dir)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *Archiver) apiQuit(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]bool{"ok": true})
	go func() {
		os.Exit(0)
	}()
}

var _ = strconv.Itoa