package main

import (
	"embed"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

//go:embed ui.html
var uiFS embed.FS

var pageHTML string

const rootDir = `E:\微信防撤回`

var (
	dataDir        = filepath.Join(rootDir, "data")
	cacheDir       = filepath.Join(rootDir, "data", "cache")
	archiveDBPath  = filepath.Join(rootDir, "data", "archive.db")
	mediaDir       = filepath.Join(rootDir, "media")
	keysPath       = filepath.Join(rootDir, "data", "keys.json")
	ffmpegPath     = filepath.Join(rootDir, "ffmpeg.exe")
	mediaKeysPath  = filepath.Join(rootDir, "data", "media_keys.json")
	edgeProfileDir = filepath.Join(rootDir, "data", "edge_profile")
	logPath        = filepath.Join(rootDir, "data", "wxarc.log")
	portPath       = filepath.Join(rootDir, "data", "worker.port")
)

func hasArg(arg string) bool {
	for _, a := range os.Args[1:] {
		if a == arg {
			return true
		}
	}
	return false
}

func findEdge() string {
	cands := []string{
		`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
		`C:\Program Files\Microsoft\Edge\Application\msedge.exe`,
	}
	if la := os.Getenv("LOCALAPPDATA"); la != "" {
		cands = append(cands, filepath.Join(la, "Microsoft", "Edge", "Application", "msedge.exe"))
	}
	for _, c := range cands {
		if _, err := os.Stat(c); err == nil {
			return c
		}
	}
	return ""
}

func openWindow(url string) {
	edge := findEdge()
	if edge != "" {
		cmd := exec.Command(edge,
			"--app="+url,
			"--user-data-dir="+edgeProfileDir,
			"--window-size=1240,820",
			"--no-first-run",
			"--disable-extensions",
			"--disable-features=msEdgeSidebarV2,msEdgeSplitScreen",
		)
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		if err := cmd.Start(); err == nil {
			go cmd.Wait()
			return
		}
	}
	// fallback: default browser
	p, _ := syscall.UTF16PtrFromString(url)
	shell32.NewProc("ShellExecuteW").Call(0, 0, uintptr(unsafe.Pointer(p)), 0, 0, 1)
}

// initLog rotates the log file once it grows over 5MB (keeps one old file) and attaches logging.
func initLog() {
	if fi, err := os.Stat(logPath); err == nil && fi.Size() > 5<<20 {
		_ = os.Remove(logPath + ".1")
		_ = os.Rename(logPath, logPath+".1")
	}
	if lf, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
		log.SetOutput(lf)
	}
}

func main() {
	os.MkdirAll(dataDir, 0o755)
	os.MkdirAll(cacheDir, 0o755)
	os.MkdirAll(filepath.Join(mediaDir, "images"), 0o755)
	os.MkdirAll(filepath.Join(mediaDir, "videos"), 0o755)
	os.MkdirAll(filepath.Join(mediaDir, "files"), 0o755)
	os.MkdirAll(filepath.Join(mediaDir, "emoji"), 0o755)
	os.MkdirAll(filepath.Join(mediaDir, "voice"), 0o755)
	initLog()
	b, _ := uiFS.ReadFile("ui.html")
	pageHTML = string(b)

	if hasArg("-worker") {
		runWorker()
		return
	}

	// supervisor: single instance via named mutex
	procCreateMutex := k32.NewProc("CreateMutexW")
	mname, _ := syscall.UTF16PtrFromString("Local\\wxarc_singleton_v1")
	mh, _, me := procCreateMutex.Call(0, 0, uintptr(unsafe.Pointer(mname)))
	if mh != 0 && me == syscall.ERROR_ALREADY_EXISTS {
		// ask the already-running instance to bring up its native window
		if resp, err := http.Get("http://127.0.0.1:8765/api/show"); err == nil {
			resp.Body.Close()
			return
		}
		openWindow("http://127.0.0.1:8765/")
		time.Sleep(600 * time.Millisecond)
		return
	}
	superviseLoop()
}

func runWorker() {
	acct := findAccountDir()
	store := NewStore(acct)
	arch, err := NewArchiver(store)
	if err != nil {
		log.Printf("init archiver: %v", err)
		os.Exit(3)
	}
	go arch.Run()
	initSettings(arch)
	initAppIcon()

	port := 0
	var ln net.Listener
	for p := 8765; p < 8785; p++ {
		l, e := net.Listen("tcp", "127.0.0.1:"+itoa(p))
		if e == nil {
			ln = l
			port = p
			break
		}
	}
	if ln == nil {
		log.Printf("no free port")
		os.Exit(4)
	}
	srv := &http.Server{Handler: arch.Routes()}
	go srv.Serve(ln)
	listenPort = port
	_ = os.WriteFile(portPath, []byte(itoa(port)), 0o644)
	url := "http://127.0.0.1:" + itoa(port) + "/"
	log.Printf("wxarc started, account=%s port=%d", acct, port)
	startShell(url)
	startTray(func() { shellShow() }, func() {
		log.Printf("exit by tray")
		os.Exit(0)
	})
	if hasArg("-noopen") || setting("open_on_start") == "0" {
		log.Printf("started with no window")
	} else {
		shellShow()
	}
	select {}
}

// ---------------- supervisor (watchdog) ----------------

type jobBasicLimit struct {
	PerProcessUserTimeLimit int64
	PerJobUserTimeLimit     int64
	LimitFlags              uint32
	_                       uint32
	MinimumWorkingSetSize   uintptr
	MaximumWorkingSetSize   uintptr
	ActiveProcessLimit      uint32
	_                       uint32
	Affinity                uintptr
	PriorityClass           uint32
	SchedulingClass         uint32
}

type ioCounters struct {
	ReadOperationCount, WriteOperationCount, OtherOperationCount uint64
	ReadTransferCount, WriteTransferCount, OtherTransferCount   uint64
}

type jobExtendedLimit struct {
	Basic                 jobBasicLimit
	Io                    ioCounters
	ProcessMemoryLimit    uintptr
	JobMemoryLimit        uintptr
	PeakProcessMemoryUsed uintptr
	PeakJobMemoryUsed     uintptr
}

// attachKillJob puts the worker in a job with KILL_ON_JOB_CLOSE so it cannot outlive the supervisor.
func attachKillJob(pid int) uintptr {
	procOpenProcess := k32.NewProc("OpenProcess")
	procCreateJobObjectW := k32.NewProc("CreateJobObjectW")
	procSetInfo := k32.NewProc("SetInformationJobObject")
	procAssign := k32.NewProc("AssignProcessToJobObject")
	procCloseHandle := k32.NewProc("CloseHandle")
	hp, _, _ := procOpenProcess.Call(0x0100|0x0001|0x0400, 0, uintptr(pid)) // SET_QUOTA|TERMINATE|QUERY_LIMITED
	if hp == 0 {
		return 0
	}
	defer procCloseHandle.Call(hp)
	job, _, _ := procCreateJobObjectW.Call(0, 0)
	if job == 0 {
		return 0
	}
	var info jobExtendedLimit
	info.Basic.LimitFlags = 0x2000 // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	r1, _, _ := procSetInfo.Call(job, 9, uintptr(unsafe.Pointer(&info)), unsafe.Sizeof(info)) // JobObjectExtendedLimitInformation
	r2, _, _ := procAssign.Call(job, hp)
	if r1 == 0 || r2 == 0 {
		procCloseHandle.Call(job)
		return 0
	}
	return job
}

func healthOK() bool {
	b, err := os.ReadFile(portPath)
	if err != nil {
		return false
	}
	port := strings.TrimSpace(string(b))
	if port == "" {
		return false
	}
	c := &http.Client{Timeout: 4 * time.Second}
	resp, err := c.Get("http://127.0.0.1:" + port + "/api/status")
	if err != nil {
		return false
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	return resp.StatusCode == 200
}

func superviseLoop() {
	exe, err := os.Executable()
	if err != nil {
		log.Printf("supervisor: executable path: %v", err)
		return
	}
	procCloseHandle := k32.NewProc("CloseHandle")
	restarts := 0
	for {
		_ = os.Remove(portPath)
		args := []string{"-worker"}
		if hasArg("-noopen") {
			args = append(args, "-noopen")
		}
		cmd := exec.Command(exe, args...)
		cmd.Dir = rootDir
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
		if err := cmd.Start(); err != nil {
			log.Printf("supervisor: start worker: %v", err)
			time.Sleep(3 * time.Second)
			continue
		}
		job := attachKillJob(cmd.Process.Pid)
		started := time.Now()
		log.Printf("supervisor: worker started pid=%d", cmd.Process.Pid)
		done := make(chan error, 1)
		go func() { done <- cmd.Wait() }()
		tick := time.NewTicker(15 * time.Second)
		unhealthy := 0
		var exitErr error
		running := true
		for running {
			select {
			case exitErr = <-done:
				running = false
			case <-tick.C:
				if time.Since(started) < 25*time.Second {
					continue // still starting up / decrypting dbs
				}
				if healthOK() {
					unhealthy = 0
				} else {
					unhealthy++
					log.Printf("supervisor: health check failed %d/3", unhealthy)
					if unhealthy >= 3 {
						log.Printf("supervisor: worker unresponsive, killing pid=%d", cmd.Process.Pid)
						_ = cmd.Process.Kill()
						exitErr = <-done
						running = false
					}
				}
			}
		}
		tick.Stop()
		if job != 0 {
			procCloseHandle.Call(job)
		}
		code := 0
		if exitErr != nil {
			if ee, ok := exitErr.(*exec.ExitError); ok {
				code = ee.ExitCode()
			} else {
				code = -1
			}
		}
		if code == 0 {
			log.Printf("supervisor: worker exited cleanly, exiting")
			return
		}
		if time.Since(started) > 60*time.Second {
			restarts = 0
		}
		restarts++
		wait := time.Duration(restarts) * 2 * time.Second
		if wait > 15*time.Second {
			wait = 15 * time.Second
		}
		log.Printf("supervisor: worker exited code=%d, restarting in %v", code, wait)
		time.Sleep(wait)
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		b[i] = '-'
	}
	return string(b[i:])
}