package main

import (
	"fmt"
	"log"
	"math"
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"

	webview2 "github.com/jchv/go-webview2"
)

var (
	uiURL    string
	wvMu     sync.Mutex
	wvHwnd   uintptr
	wvOpenCh = make(chan struct{}, 1)
	uiReadyCh = make(chan struct{}, 1)
	wvFailed bool
	wvReady  bool

	procShowWindow       = user32.NewProc("ShowWindow")
	procIsIconic         = user32.NewProc("IsIconic")
	procIsZoomed         = user32.NewProc("IsZoomed")
	procGetWindowLongPtr = user32.NewProc("GetWindowLongPtrW")
	procSetWindowLongPtr = user32.NewProc("SetWindowLongPtrW")
	procSetWindowPos     = user32.NewProc("SetWindowPos")
	procSetWindowText    = user32.NewProc("SetWindowTextW")
	procPostMessage      = user32.NewProc("PostMessageW")
	procGetWindowRect    = user32.NewProc("GetWindowRect")
	procGetAsyncKey      = user32.NewProc("GetAsyncKeyState")
	procInvalidateRect   = user32.NewProc("InvalidateRect")
	procCallWindowProc   = user32.NewProc("CallWindowProcW")
	procGetClassLongPtr  = user32.NewProc("GetClassLongPtrW")
	procDwmSetAttr       = syscall.NewLazyDLL("dwmapi.dll").NewProc("DwmSetWindowAttribute")
	procMonitorFromWin   = user32.NewProc("MonitorFromWindow")
	procGetMonitorInfoW  = user32.NewProc("GetMonitorInfoW")
	procGetWindowPlace   = user32.NewProc("GetWindowPlacement")
	procSetWindowPlace   = user32.NewProc("SetWindowPlacement")
	procGetDpiForWindow  = user32.NewProc("GetDpiForWindow")
	procReleaseCapture   = user32.NewProc("ReleaseCapture")

	shellOrigProc uintptr
	shellWndCb    uintptr
)

type winRect struct{ Left, Top, Right, Bottom int32 }

type minMaxInfo struct {
	PtReserved     point
	PtMaxSize      point
	PtMaxPosition  point
	PtMinTrackSize point
	PtMaxTrackSize point
}

type monitorInfo struct {
	CbSize    uint32
	RcMonitor winRect
	RcWork    winRect
	DwFlags   uint32
}

type windowPlacement struct {
	Length           uint32
	Flags            uint32
	ShowCmd          uint32
	PtMinPosition    point
	PtMaxPosition    point
	RcNormalPosition winRect
}

var (
	gwlStyleIdx   = -16
	gwlExStyleIdx = -20
	gwlWndProcIdx = -4
	gclWndProcIdx = -24
)

const (
	wsCaption    = 0x00C00000
	wsPopup      = 0x80000000
	wsThickFrame = 0x00040000
	wsMinBox     = 0x00020000
	wsMaxBox     = 0x00010000
	wsSysMenu    = 0x00080000
	wsExAppWin   = 0x00040000
)

// startShell owns a dedicated OS thread that hosts the native WebView2 window.
// Closing the window only destroys it; the process (HTTP server + archiver + tray)
// keeps running and a tray click recreates/restores the window.
func startShell(url string) {
	uiURL = url
	go func() {
		runtime.LockOSThread()
		for range wvOpenCh {
			if wvFailed {
				openWindow(uiURL)
				continue
			}
			w := webview2.NewWithOptions(webview2.WebViewOptions{
				Debug:                      false,
				AutoFocus:                  true,
				DataPath:                   filepath.Join(dataDir, "webview2"),
				AdditionalBrowserArguments: gpuBrowserArgs(),
				WindowOptions: webview2.WindowOptions{
					Title:  " ",
					Width:  1240,
					Height: 820,
					Left:   -4000,
					Top:    -4000,
				},
			})
			if w == nil {
				wvFailed = true
				log.Printf("webview2 init failed, fallback to Edge app window")
				openWindow(uiURL)
				continue
			}
			hwnd := uintptr(w.Window())
			styleFrameless(hwnd)
			applyWindowIcon(hwnd)
			setLastNormal(getWinRect(hwnd))
			wvMu.Lock()
			wvHwnd = hwnd
			wvReady = false
			wvMu.Unlock()
			// drop any stale ready signal from a previously closed window
			for {
				select {
				case <-uiReadyCh:
					continue
				default:
				}
				break
			}
			// tell the page the OS display scale so it can compensate any zoom factor
			// persisted by an older WebView2 profile and show an accurate 100% baseline.
			scale := 1.0
			if dpi, _, _ := procGetDpiForWindow.Call(hwnd); dpi != 0 {
				scale = float64(dpi) / 96.0
			}
			w.Init(fmt.Sprintf("window.__sysScale=%g;", scale))
			w.Navigate(uiURL)
			// The window is created off-screen so Chromium starts up and renders the
			// first frame without the user seeing an empty WebView2 frame; move it to
			// the center of the work area once the page reports it has loaded.
			go func(h uintptr) {
				select {
				case <-uiReadyCh:
					log.Printf("showing window after ui ready")
				case <-time.After(4000 * time.Millisecond):
					log.Printf("ui ready timeout, showing window anyway")
				}
				wvMu.Lock()
				still := wvHwnd == h
				if still {
					wvReady = true
				}
				wvMu.Unlock()
				if !still {
					return
				}
				rc := getWinRect(h)
				w := rc.Right - rc.Left
				hh := rc.Bottom - rc.Top
				work := monitorRect(h, true)
				if w > 0 && hh > 0 && validRect(work) {
					left := work.Left + (work.Right-work.Left-w)/2
					top := work.Top + (work.Bottom-work.Top-hh)/2
					procSetWindowPos.Call(h, 0, uintptr(left), uintptr(top), 0, 0,
						0x0001|0x0004|0x0010) // NOSIZE|NOZORDER|NOACTIVATE
				}
				procShowWindow.Call(h, 5) // SW_SHOW
				procSetForeground.Call(h)
				procPostMessage.Call(h, 0x0005, 0, 0) // WM_SIZE -> browser.Resize()
				procInvalidateRect.Call(h, 0, 1)
			}(hwnd)

			w.Run()
			w.Destroy()
			wvMu.Lock()
			wvHwnd = 0
			wvReady = false
			wvMu.Unlock()
		}
	}()
}

// styleFrameless strips the OS title bar and turns the window into a resizable
// borderless popup with rounded corners (Win11) and taskbar presence.
func styleFrameless(hwnd uintptr) {
	style, _, _ := procGetWindowLongPtr.Call(hwnd, uintptr(gwlStyleIdx))
	style &^= uintptr(wsCaption)
	style |= uintptr(wsPopup | wsThickFrame | wsMinBox | wsMaxBox | wsSysMenu)
	procSetWindowLongPtr.Call(hwnd, uintptr(gwlStyleIdx), style)
	ex, _, _ := procGetWindowLongPtr.Call(hwnd, uintptr(gwlExStyleIdx))
	ex |= uintptr(wsExAppWin)
	procSetWindowLongPtr.Call(hwnd, uintptr(gwlExStyleIdx), ex)
	procSetWindowPos.Call(hwnd, 0, 0, 0, 0, 0,
		0x0001|0x0002|0x0004|0x0020) // NOSIZE|NOMOVE|NOZORDER|FRAMECHANGED
	// clear caption text
	empty, _ := syscall.UTF16PtrFromString("")
	procSetWindowText.Call(hwnd, uintptr(unsafe.Pointer(empty)))
	// Win11 rounded corners (DWMWA_WINDOW_CORNER_PREFERENCE=33, DWMWCP_ROUND=2)
	var pref int32 = 2
	procDwmSetAttr.Call(hwnd, 33, uintptr(unsafe.Pointer(&pref)), 4)
	// subclass: remove the system frame completely (kills the white edge) and
	// implement resize hit-testing ourselves.
	if shellWndCb == 0 {
		shellWndCb = syscall.NewCallback(shellWndProc)
	}
	orig, _, _ := procGetWindowLongPtr.Call(hwnd, uintptr(gwlWndProcIdx))
	if orig == 0 {
		// window currently uses the class wndproc -> fetch it so we can chain to it
		orig, _, _ = procGetClassLongPtr.Call(hwnd, uintptr(gclWndProcIdx))
	}
	if orig != 0 && orig != shellWndCb {
		shellOrigProc = orig
		procSetWindowLongPtr.Call(hwnd, uintptr(gwlWndProcIdx), shellWndCb)
		// re-run WM_NCCALCSIZE through our handler so the client area fills the window
		procSetWindowPos.Call(hwnd, 0, 0, 0, 0, 0, 0x0001|0x0002|0x0004|0x0020)
	}
}

func shellWndProc(hwnd, msg, wp, lp uintptr) uintptr {
	switch msg {
	case 0x8001: // WM_APP+1: begin the system move loop so Windows Snap (top/left/right) works
		procReleaseCapture.Call()
		var pt point
		procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
		dragLp := (uintptr(uint16(pt.Y)) << 16) | uintptr(uint16(pt.X))
		procSendMessage.Call(hwnd, 0x00A1, 2, dragLp) // WM_NCLBUTTONDOWN, HTCAPTION
		return 0
	case 0x0083: // WM_NCCALCSIZE: no non-client frame at all (normal AND maximized)
		if wp != 0 {
			return 0
		}
	case 0x0024: // WM_GETMINMAXINFO: maximize to the monitor work area (don't cover taskbar / overflow screen)
		if lp != 0 {
			mmi := (*minMaxInfo)(unsafe.Pointer(lp))
			mon, _, _ := procMonitorFromWin.Call(hwnd, 2) // MONITOR_DEFAULTTONEAREST
			if mon != 0 {
				var mi monitorInfo
				mi.CbSize = uint32(unsafe.Sizeof(mi))
				if ok, _, _ := procGetMonitorInfoW.Call(mon, uintptr(unsafe.Pointer(&mi))); ok != 0 {
					w := mi.RcWork.Right - mi.RcWork.Left
					h := mi.RcWork.Bottom - mi.RcWork.Top
					if w > 0 && h > 0 {
						mmi.PtMaxPosition.X = mi.RcWork.Left - mi.RcMonitor.Left
						mmi.PtMaxPosition.Y = mi.RcWork.Top - mi.RcMonitor.Top
						mmi.PtMaxSize.X = w
						mmi.PtMaxSize.Y = h
						mmi.PtMaxTrackSize.X = w
						mmi.PtMaxTrackSize.Y = h
					}
				}
			}
			mmi.PtMinTrackSize.X = 820
			mmi.PtMinTrackSize.Y = 560
			return 0
		}
	case 0x0232: // WM_EXITSIZEMOVE: remember where the user left the normal window
		if z, _, _ := procIsZoomed.Call(hwnd); z == 0 {
			setLastNormal(getWinRect(hwnd))
		}
	case 0x0084: // WM_NCHITTEST: 7px invisible resize border
		if z, _, _ := procIsZoomed.Call(hwnd); z == 0 {
			var rc winRect
			procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rc)))
			x := int32(lp & 0xFFFF)
			if x >= 0x8000 {
				x -= 0x10000
			}
			y := int32((lp >> 16) & 0xFFFF)
			if y >= 0x8000 {
				y -= 0x10000
			}
			const b = 7
			l := x < rc.Left+b
			r := x >= rc.Right-b
			t := y < rc.Top+b
			bt := y >= rc.Bottom-b
			switch {
			case t && l:
				return 13 // HTTOPLEFT
			case t && r:
				return 14 // HTTOPRIGHT
			case bt && l:
				return 16 // HTBOTTOMLEFT
			case bt && r:
				return 17 // HTBOTTOMRIGHT
			case l:
				return 10 // HTLEFT
			case r:
				return 11 // HTRIGHT
			case t:
				return 12 // HTTOP
			case bt:
				return 15 // HTBOTTOM
			}
		}
	}
	if shellOrigProc != 0 {
		r, _, _ := procCallWindowProc.Call(shellOrigProc, hwnd, msg, wp, lp)
		return r
	}
	return 0
}

func curShellHwnd() uintptr {
	wvMu.Lock()
	h := wvHwnd
	wvMu.Unlock()
	return h
}

// shellZoomed reports whether the frameless window is currently maximized.
func shellZoomed() bool {
	h := curShellHwnd()
	if h == 0 {
		return false
	}
	z, _, _ := procIsZoomed.Call(h)
	return z != 0
}

var (
	fullMu     sync.Mutex
	fullOn     bool
	fullSaved  winRect
	fullZoomed bool
	animMu     sync.Mutex
	winOpMu    sync.Mutex
	normMu     sync.Mutex
	lastNormal winRect
)

func setLastNormal(r winRect) {
	if r.Right <= r.Left || r.Bottom <= r.Top {
		return
	}
	normMu.Lock()
	lastNormal = r
	normMu.Unlock()
}

func getLastNormal() winRect {
	normMu.Lock()
	defer normMu.Unlock()
	return lastNormal
}

func validRect(r winRect) bool { return r.Right > r.Left && r.Bottom > r.Top }

// setNormalPlacement stores the rect the window should return to when un-maximized.
// The system normally remembers it, but our own resize animation would otherwise
// overwrite that slot with the intermediate (maximized) rect.
func setNormalPlacement(h uintptr, r winRect) {
	if !validRect(r) {
		return
	}
	var wp windowPlacement
	wp.Length = uint32(unsafe.Sizeof(wp))
	ok, _, _ := procGetWindowPlace.Call(h, uintptr(unsafe.Pointer(&wp)))
	if ok == 0 {
		return
	}
	wp.RcNormalPosition = r
	if z, _, _ := procIsZoomed.Call(h); z != 0 {
		wp.ShowCmd = 3 // SW_SHOWMAXIMIZED
	} else {
		wp.ShowCmd = 1 // SW_SHOWNORMAL
	}
	procSetWindowPlace.Call(h, uintptr(unsafe.Pointer(&wp)))
}

func shellIsFull() bool {
	fullMu.Lock()
	defer fullMu.Unlock()
	return fullOn
}

func monitorRect(h uintptr, work bool) winRect {
	mon, _, _ := procMonitorFromWin.Call(h, 2) // MONITOR_DEFAULTTONEAREST
	if mon == 0 {
		return winRect{}
	}
	var mi monitorInfo
	mi.CbSize = uint32(unsafe.Sizeof(mi))
	if ok, _, _ := procGetMonitorInfoW.Call(mon, uintptr(unsafe.Pointer(&mi))); ok == 0 {
		return winRect{}
	}
	if work {
		return mi.RcWork
	}
	return mi.RcMonitor
}

func getWinRect(h uintptr) winRect {
	var rc winRect
	procGetWindowRect.Call(h, uintptr(unsafe.Pointer(&rc)))
	return rc
}

func setWinRect(h uintptr, r winRect, flags uintptr) {
	procSetWindowPos.Call(h, 0, uintptr(r.Left), uintptr(r.Top),
		uintptr(r.Right-r.Left), uintptr(r.Bottom-r.Top), flags)
}

// animateWinRect eases the window frame from one rect to another (~180ms, ease-out cubic)
// so maximize / restore / fullscreen switches feel smooth instead of snapping instantly.
// Returns false if the window got minimized mid-way (caller should skip the final state change).
func animateWinRect(h uintptr, from, to winRect, dur time.Duration, flags uintptr) bool {
	animMu.Lock()
	defer animMu.Unlock()
	const steps = 16
	for i := 1; i <= steps; i++ {
		if ic, _, _ := procIsIconic.Call(h); ic != 0 {
			return false
		}
		t := float64(i) / float64(steps)
		e := 1 - math.Pow(1-t, 3)
		cur := winRect{
			Left:   from.Left + int32(float64(to.Left-from.Left)*e),
			Top:    from.Top + int32(float64(to.Top-from.Top)*e),
			Right:  from.Right + int32(float64(to.Right-from.Right)*e),
			Bottom: from.Bottom + int32(float64(to.Bottom-from.Bottom)*e),
		}
		setWinRect(h, cur, flags)
		time.Sleep(dur / steps)
	}
	ic, _, _ := procIsIconic.Call(h)
	return ic == 0
}

// toggleMaximize animates between the normal rect and the monitor work area.
func toggleMaximize(h uintptr) {
	cur := getWinRect(h)
	z, _, _ := procIsZoomed.Call(h)
	if z != 0 {
		target := getLastNormal()
		if !validRect(target) {
			var wp windowPlacement
			wp.Length = uint32(unsafe.Sizeof(wp))
			if ok, _, _ := procGetWindowPlace.Call(h, uintptr(unsafe.Pointer(&wp))); ok != 0 {
				target = wp.RcNormalPosition
			}
		}
		if !validRect(target) {
			procShowWindow.Call(h, 9)
			return
		}
		// make the system restore target our remembered normal rect, drop the zoomed flag
		// (the window snaps to the normal rect; the animation below hides that snap)
		setNormalPlacement(h, target)
		procShowWindow.Call(h, 9) // SW_RESTORE
		if !animateWinRect(h, cur, target, 170*time.Millisecond, 0x0004|0x0010) { // NOZORDER|NOACTIVATE
			return
		}
		setWinRect(h, target, 0x0004|0x0010)
		procPostMessage.Call(h, 0x0005, 0, 0)
		return
	}
	target := monitorRect(h, true)
	if !validRect(target) {
		procShowWindow.Call(h, 3)
		return
	}
	setLastNormal(cur)
	if !animateWinRect(h, cur, target, 180*time.Millisecond, 0x0004|0x0010) {
		return
	}
	procShowWindow.Call(h, 3) // SW_MAXIMIZE -> zoomed=true, WM_GETMINMAXINFO keeps it in work area
	setNormalPlacement(h, cur) // keep the old normal rect as the restore target
	procPostMessage.Call(h, 0x0005, 0, 0)
}

// shellSetFull toggles true fullscreen (F11): the window covers the whole monitor
// including the taskbar area, unlike maximize which stays inside the work area.
// Caller must hold winOpMu.
func shellSetFull(on bool) bool {
	h := curShellHwnd()
	if h == 0 {
		return false
	}
	fullMu.Lock()
	defer fullMu.Unlock()
	if on == fullOn {
		return fullOn
	}
	if on {
		cur := getWinRect(h)
		z, _, _ := procIsZoomed.Call(h)
		fullZoomed = z != 0
		if fullZoomed {
			var wp windowPlacement
			wp.Length = uint32(unsafe.Sizeof(wp))
			if ok, _, _ := procGetWindowPlace.Call(h, uintptr(unsafe.Pointer(&wp))); ok != 0 && validRect(wp.RcNormalPosition) {
				fullSaved = wp.RcNormalPosition
			} else {
				fullSaved = getLastNormal()
			}
			// drop the zoomed flag but keep the window visually where it was
			procShowWindow.Call(h, 9)
			setWinRect(h, cur, 0x0004|0x0010)
		} else {
			fullSaved = cur
		}
		if !validRect(fullSaved) {
			fullSaved = cur
		}
		st, _, _ := procGetWindowLongPtr.Call(h, uintptr(gwlStyleIdx))
		st &^= uintptr(wsThickFrame | wsMinBox | wsMaxBox | wsSysMenu | wsCaption)
		procSetWindowLongPtr.Call(h, uintptr(gwlStyleIdx), st)
		target := monitorRect(h, false)
		if validRect(target) {
			setWinRect(h, cur, 0x0020|0x0010) // apply new frame style without moving yet
			animateWinRect(h, cur, target, 200*time.Millisecond, 0x0010) // NOACTIVATE
			procSetForeground.Call(h)
		}
		fullOn = true
		procPostMessage.Call(h, 0x0005, 0, 0) // WM_SIZE -> webview resize
		return true
	}
	cur := getWinRect(h)
	st, _, _ := procGetWindowLongPtr.Call(h, uintptr(gwlStyleIdx))
	st = (st &^ uintptr(wsCaption)) | uintptr(wsThickFrame|wsMinBox|wsMaxBox|wsSysMenu)
	procSetWindowLongPtr.Call(h, uintptr(gwlStyleIdx), st)
	if fullZoomed {
		target := monitorRect(h, true)
		setWinRect(h, cur, 0x0020|0x0010)
		if validRect(target) {
			animateWinRect(h, cur, target, 200*time.Millisecond, 0x0010)
		}
		procShowWindow.Call(h, 3) // SW_MAXIMIZE
		setNormalPlacement(h, fullSaved)
		setLastNormal(fullSaved)
	} else {
		setWinRect(h, cur, 0x0020|0x0010)
		if validRect(fullSaved) {
			animateWinRect(h, cur, fullSaved, 200*time.Millisecond, 0x0040|0x0010) // SHOWWINDOW|NOACTIVATE
		}
		setLastNormal(fullSaved)
	}
	fullOn = false
	procPostMessage.Call(h, 0x0005, 0, 0)
	return false
}

// shellWin implements frameless window actions triggered from the page.
func shellWin(act string) {
	h := curShellHwnd()
	if h == 0 {
		return
	}
	if act == "drag" {
		winDrag(h)
		return
	}
	winOpMu.Lock()
	defer winOpMu.Unlock()
	switch act {
	case "min":
		if shellIsFull() {
			shellSetFull(false)
		}
		procShowWindow.Call(h, 6) // SW_MINIMIZE
	case "max":
		if shellIsFull() {
			shellSetFull(false)
			return
		}
		toggleMaximize(h)
	case "full":
		shellSetFull(!shellIsFull())
	case "close":
		if shellIsFull() {
			shellSetFull(false)
		}
		procPostMessage.Call(h, 0x0010, 0, 0) // WM_CLOSE -> hide to tray
	}
}

// winDrag starts the native Win32 move loop on the window thread. Manual SetWindowPos
// dragging bypasses Aero Snap; the system move loop gives top/left/right snap and
// snap layouts for free.
func winDrag(h uintptr) {
	if shellIsFull() {
		return
	}
	if z, _, _ := procIsZoomed.Call(h); z != 0 {
		return
	}
	procPostMessage.Call(h, 0x8001, 0, 0)
}

// shellShow opens the native window if none exists, or brings the existing one to front.
func shellShow() {
	if uiURL == "" {
		return
	}
	h := curShellHwnd()
	if h != 0 {
		wvMu.Lock()
		ready := wvReady
		wvMu.Unlock()
		if !ready {
			return // still loading, the startup waiter will show it as soon as UI is painted
		}
		if ic, _, _ := procIsIconic.Call(h); ic != 0 {
			procShowWindow.Call(h, 9) // SW_RESTORE
		} else {
			procShowWindow.Call(h, 5) // SW_SHOW
		}
		procSetForeground.Call(h)
		return
	}
	select {
	case wvOpenCh <- struct{}{}:
	default:
	}
}