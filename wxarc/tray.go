package main

import (
	"math"
	"runtime"
	"syscall"
	"time"
	"unsafe"
)

var (
	user32              = syscall.NewLazyDLL("user32.dll")
	gdi32               = syscall.NewLazyDLL("gdi32.dll")
	shell32             = syscall.NewLazyDLL("shell32.dll")
	procRegisterClassEx = user32.NewProc("RegisterClassExW")
	procCreateWindowEx  = user32.NewProc("CreateWindowExW")
	procDefWindowProc   = user32.NewProc("DefWindowProcW")
	procGetMessage      = user32.NewProc("GetMessageW")
	procTranslateMsg    = user32.NewProc("TranslateMessage")
	procDispatchMsg     = user32.NewProc("DispatchMessageW")
	procLoadIcon        = user32.NewProc("LoadIconW")
	procCreatePopupMenu = user32.NewProc("CreatePopupMenu")
	procAppendMenu      = user32.NewProc("AppendMenuW")
	procTrackPopupMenu  = user32.NewProc("TrackPopupMenu")
	procGetCursorPos    = user32.NewProc("GetCursorPos")
	procSetForeground   = user32.NewProc("SetForegroundWindow")
	procDestroyMenu     = user32.NewProc("DestroyMenu")
	procShellNotify     = shell32.NewProc("Shell_NotifyIconW")
	procGetModuleHandle = k32.NewProc("GetModuleHandleW")
	procGetDC           = user32.NewProc("GetDC")
	procReleaseDC       = user32.NewProc("ReleaseDC")
	procCreateDIBSection = gdi32.NewProc("CreateDIBSection")
	procCreateBitmap    = gdi32.NewProc("CreateBitmap")
	procCreateIconIndirect = user32.NewProc("CreateIconIndirect")
)

type point struct{ X, Y int32 }

type msgStruct struct {
	Hwnd     uintptr
	Message  uint32
	WParam   uintptr
	LParam   uintptr
	Time     uint32
	Pt       point
	LPrivate uint32
}

type wndClassEx struct {
	CbSize        uint32
	Style         uint32
	LpfnWndProc   uintptr
	CbClsExtra    int32
	CbWndExtra    int32
	HInstance     uintptr
	HIcon         uintptr
	HCursor       uintptr
	HbrBackground uintptr
	LpszMenuName  *uint16
	LpszClassName *uint16
	HIconSm       uintptr
}

type notifyIconData struct {
	CbSize           uint32
	Hwnd             uintptr
	UID              uint32
	UFlags           uint32
	UCallbackMessage uint32
	HIcon            uintptr
	SzTip            [128]uint16
	DwState          uint32
	DwStateMask      uint32
	SzInfo           [256]uint16
	UVersion         uint32
	SzInfoTitle      [64]uint16
	DwInfoFlags      uint32
	GuidItem         [16]byte
	HBalloonIcon     uintptr
}

const (
	wmTray          = 0x8001
	wmCommand       = 0x0111
	wmRButtonUp     = 0x0205
	wmLButtonUp     = 0x0202
	wmLButtonDblClk = 0x0203
	niFMessage      = 0x1
	niFIcon         = 0x2
	niFTip          = 0x4
	idOpen          = 1
	idExit          = 2
)

var (
	trayOnOpen func()
	trayOnExit func()

	trayHwnd       uintptr
	trayIcons      = map[string]uintptr{}
	trayDefault    uintptr
	lastTrayUpd    time.Time
	trayStatusKey  string
	trayStatusLine string
)

type dibHeader struct {
	Size          uint32
	Width         int32
	Height        int32
	Planes        uint16
	BitCount      uint16
	Compression   uint32
	SizeImage     uint32
	XPelsPerMeter int32
	YPelsPerMeter int32
	ClrUsed       uint32
	ClrImportant  uint32
}
type rgbQuad struct{ Blue, Green, Red, Reserved byte }
type bitmapInfo struct {
	Header dibHeader
	Colors [1]rgbQuad
}
type iconInfo struct {
	FIcon    int32
	XHotspot uint32
	YHotspot uint32
	HbmMask  uintptr
	HbmColor uintptr
}

// makeDotIcon draws a small anti-aliased colored status dot as a tray icon.
func makeDotIcon(r, g, b byte) uintptr {
	const sz = 32
	bi := bitmapInfo{}
	bi.Header.Size = uint32(unsafe.Sizeof(dibHeader{}))
	bi.Header.Width = sz
	bi.Header.Height = -sz
	bi.Header.Planes = 1
	bi.Header.BitCount = 32
	hdc, _, _ := procGetDC.Call(0)
	var bits unsafe.Pointer
	hbm, _, _ := procCreateDIBSection.Call(hdc, uintptr(unsafe.Pointer(&bi)), 0, uintptr(unsafe.Pointer(&bits)), 0, 0)
	procReleaseDC.Call(0, hdc)
	if hbm == 0 || bits == nil {
		return 0
	}
	px := unsafe.Slice((*byte)(bits), sz*sz*4)
	const cx, cy = 15.5, 15.5
	const rad, ring = 14.0, 11.2
	for y := 0; y < sz; y++ {
		for x := 0; x < sz; x++ {
			dx, dy := float64(x)-cx, float64(y)-cy
			d := math.Sqrt(dx*dx + dy*dy)
			if d > rad+0.8 {
				continue
			}
			rr, gg, bb := float64(r), float64(g), float64(b)
			if d > ring {
				rr, gg, bb = rr*0.35, gg*0.35, bb*0.35
			}
			a := 1.0
			if d > rad-0.8 {
				a = (rad + 0.8 - d) / 1.6
			}
			if a < 0 {
				a = 0
			}
			if a > 1 {
				a = 1
			}
			i := (y*sz + x) * 4
			px[i+0] = byte(bb * a)
			px[i+1] = byte(gg * a)
			px[i+2] = byte(rr * a)
			px[i+3] = byte(255 * a)
		}
	}
	hbmMask, _, _ := procCreateBitmap.Call(sz, sz, 1, 1, 0)
	ii := iconInfo{FIcon: 1, HbmMask: hbmMask, HbmColor: hbm}
	h, _, _ := procCreateIconIndirect.Call(uintptr(unsafe.Pointer(&ii)))
	return h
}

func truncRunes(s string, n int) string {
	rs := []rune(s)
	if len(rs) <= n {
		return s
	}
	return string(rs[:n])
}

// setTrayStatus updates the tray icon color + tooltip: ok=green, waiting=amber, error=red.
func setTrayStatus(state, line string) {
	key := state + "|" + line
	if key == trayStatusKey {
		return
	}
	trayStatusKey = key
	trayStatusLine = line
	if trayHwnd == 0 {
		return
	}
	var nid notifyIconData
	nid.CbSize = uint32(unsafe.Sizeof(nid))
	nid.Hwnd = trayHwnd
	nid.UID = 1
	nid.UFlags = niFTip | niFIcon
	nid.HIcon = trayIcons[state]
	if nid.HIcon == 0 {
		nid.HIcon = trayDefault
	}
	tip, _ := syscall.UTF16FromString(truncRunes("消息 "+line, 120))
	copy(nid.SzTip[:], tip)
	procShellNotify.Call(1, uintptr(unsafe.Pointer(&nid))) // NIM_MODIFY
}

func wndProc(hwnd, msg, wparam, lparam uintptr) uintptr {
	switch uint32(msg) {
	case wmTray:
		ev := uint32(lparam) & 0xFFFF
		switch ev {
		case wmLButtonUp, wmLButtonDblClk:
			if trayOnOpen != nil {
				go trayOnOpen()
			}
		case wmRButtonUp:
			showTrayMenu(hwnd)
		}
		return 0
	case wmCommand:
		id := uint32(wparam) & 0xFFFF
		if id == idOpen && trayOnOpen != nil {
			go trayOnOpen()
		} else if id == idExit && trayOnExit != nil {
			trayOnExit()
		}
		return 0
	}
	r, _, _ := procDefWindowProc.Call(hwnd, msg, wparam, lparam)
	return r
}

func showTrayMenu(hwnd uintptr) {
	hm, _, _ := procCreatePopupMenu.Call()
	if hm == 0 {
		return
	}
	defer procDestroyMenu.Call(hm)
	if trayStatusLine != "" {
		sSt, _ := syscall.UTF16PtrFromString(truncRunes(trayStatusLine, 60))
		procAppendMenu.Call(hm, 0x0|0x1|0x2, 0, uintptr(unsafe.Pointer(sSt))) // grayed status line
		procAppendMenu.Call(hm, 0x800, 0, 0)                                   // separator
	}
	sOpen, _ := syscall.UTF16PtrFromString("打开窗口")
	sExit, _ := syscall.UTF16PtrFromString("退出")
	procAppendMenu.Call(hm, 0, idOpen, uintptr(unsafe.Pointer(sOpen)))
	procAppendMenu.Call(hm, 0, idExit, uintptr(unsafe.Pointer(sExit)))
	var pt point
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	procSetForeground.Call(hwnd)
	cmd, _, _ := procTrackPopupMenu.Call(hm, 0x0100|0x0002, uintptr(pt.X), uintptr(pt.Y), 0, hwnd, 0)
	switch cmd {
	case idOpen:
		if trayOnOpen != nil {
			go trayOnOpen()
		}
	case idExit:
		if trayOnExit != nil {
			trayOnExit()
		}
	}
}

func startTray(onOpen, onExit func()) {
	trayOnOpen, trayOnExit = onOpen, onExit
	go func() {
		runtime.LockOSThread()
		inst, _, _ := procGetModuleHandle.Call(0)
		cls, _ := syscall.UTF16PtrFromString("wxarcTrayClass")
		cb := syscall.NewCallback(wndProc)
		wc := wndClassEx{
			CbSize:        uint32(unsafe.Sizeof(wndClassEx{})),
			LpfnWndProc:   cb,
			HInstance:     inst,
			LpszClassName: cls,
		}
		procRegisterClassEx.Call(uintptr(unsafe.Pointer(&wc)))
		hwnd, _, _ := procCreateWindowEx.Call(0, uintptr(unsafe.Pointer(cls)), 0, 0, 0, 0, 0, 0, ^uintptr(2), 0, inst, 0)
		if hwnd == 0 {
			return
		}
		base := loadAppIcon(32, 32)
		trayDefault = base
		if base == 0 {
			hicon, _, _ := procLoadIcon.Call(0, 32512)
			trayDefault = hicon
		}
		mk := func(r, g, b byte) uintptr {
			if base != 0 {
				if ic := makeTrayLogoIcon(base, r, g, b); ic != 0 {
					return ic
				}
			}
			return makeDotIcon(r, g, b)
		}
		if ic := mk(46, 196, 110); ic != 0 {
			trayIcons["ok"] = ic
		}
		if ic := mk(240, 175, 50); ic != 0 {
			trayIcons["waiting"] = ic
		}
		if ic := mk(235, 75, 75); ic != 0 {
			trayIcons["error"] = ic
		}
		hicon := trayDefault
		if ic := trayIcons["waiting"]; ic != 0 {
			hicon = ic
		}
		trayHwnd = hwnd
		trayStatusKey = ""
		trayStatusLine = "启动中"
		var nid notifyIconData
		nid.CbSize = uint32(unsafe.Sizeof(nid))
		nid.Hwnd = hwnd
		nid.UID = 1
		nid.UFlags = niFMessage | niFIcon | niFTip
		nid.UCallbackMessage = wmTray
		nid.HIcon = hicon
		tip, _ := syscall.UTF16FromString("消息 启动中")
		copy(nid.SzTip[:], tip)
		procShellNotify.Call(0, uintptr(unsafe.Pointer(&nid)))
		var m msgStruct
		for {
			r, _, _ := procGetMessage.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
			if int32(r) <= 0 {
				break
			}
			procTranslateMsg.Call(uintptr(unsafe.Pointer(&m)))
			procDispatchMsg.Call(uintptr(unsafe.Pointer(&m)))
		}
	}()
}