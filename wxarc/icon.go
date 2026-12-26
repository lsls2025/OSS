package main

import (
	_ "embed"
	"math"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

//go:embed app.ico
var appIconBytes []byte

var (
	procLoadImage       = user32.NewProc("LoadImageW")
	procSendMessage     = user32.NewProc("SendMessageW")
	procSetClassLongPtr = user32.NewProc("SetClassLongPtrW")
	procGetIconInfo     = user32.NewProc("GetIconInfo")
	procGetObjectW      = gdi32.NewProc("GetObjectW")
	procGetDIBits       = gdi32.NewProc("GetDIBits")
	procDeleteObject    = gdi32.NewProc("DeleteObject")

	appIconPath string
)

type gdiBitmap struct {
	BmType       int32
	BmWidth      int32
	BmHeight     int32
	BmWidthBytes int32
	BmPlanes     uint16
	BmBitsPixel  uint16
	BmBits       uintptr
}

// initAppIcon materialises the embedded .ico next to the data dir so GDI can load it.
func initAppIcon() {
	p := filepath.Join(dataDir, "app.ico")
	if err := os.WriteFile(p, appIconBytes, 0o644); err != nil {
		return
	}
	appIconPath = p
}

// loadAppIcon loads one frame of the embedded application icon at the given size.
func loadAppIcon(cx, cy int) uintptr {
	if appIconPath == "" {
		return 0
	}
	p, err := syscall.UTF16PtrFromString(appIconPath)
	if err != nil {
		return 0
	}
	// LR_LOADFROMFILE = 0x10, IMAGE_ICON = 1
	h, _, _ := procLoadImage.Call(0, uintptr(unsafe.Pointer(p)), 1, uintptr(cx), uintptr(cy), 0x10)
	return h
}

// applyWindowIcon sets the big/small icons on the frameless WebView2 window so the
// taskbar, Alt-Tab and window switcher show the app icon instead of the default one.
func applyWindowIcon(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	big := loadAppIcon(64, 64)
	if big != 0 {
		procSendMessage.Call(hwnd, 0x0080, 1, big) // WM_SETICON / ICON_BIG
		procSetClassLongPtr.Call(hwnd, ^uintptr(13), big) // GCLP_HICON (-14)
	}
	small := loadAppIcon(16, 16)
	if small != 0 {
		procSendMessage.Call(hwnd, 0x0080, 0, small) // ICON_SMALL
		procSetClassLongPtr.Call(hwnd, ^uintptr(33), small) // GCLP_HICONSM (-34)
	}
}

// makeTrayLogoIcon draws the app icon with a small status dot (green/amber/red)
// overlaid on its bottom-right corner for the notification area.
func makeTrayLogoIcon(base uintptr, r, g, b byte) uintptr {
	if base == 0 {
		return 0
	}
	var ii iconInfo
	ok, _, _ := procGetIconInfo.Call(base, uintptr(unsafe.Pointer(&ii)))
	if ok == 0 || ii.HbmColor == 0 {
		return 0
	}
	defer procDeleteObject.Call(ii.HbmMask)
	defer procDeleteObject.Call(ii.HbmColor)

	var bm gdiBitmap
	n, _, _ := procGetObjectW.Call(ii.HbmColor, unsafe.Sizeof(bm), uintptr(unsafe.Pointer(&bm)))
	if n == 0 {
		return 0
	}
	w, h := int(bm.BmWidth), int(bm.BmHeight)
	if w <= 0 || h <= 0 || w > 128 || h > 128 {
		return 0
	}

	bi := bitmapInfo{}
	bi.Header.Size = uint32(unsafe.Sizeof(dibHeader{}))
	bi.Header.Width = int32(w)
	bi.Header.Height = int32(-h) // top-down
	bi.Header.Planes = 1
	bi.Header.BitCount = 32
	hdc, _, _ := procGetDC.Call(0)
	buf := make([]byte, w*h*4)
	scan, _, _ := procGetDIBits.Call(hdc, ii.HbmColor, 0, uintptr(h),
		uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&bi)), 0)
	procReleaseDC.Call(0, hdc)
	if scan == 0 {
		return 0
	}

	// overlay status dot (premultiplied BGRA compositing)
	cx, cy := float64(w)-7.5, float64(h)-7.5
	const rRing, rDot = 7.2, 5.2
	clamp := func(v float64) float64 {
		if v < 0 {
			return 0
		}
		if v > 1 {
			return 1
		}
		return v
	}
	over := func(dstB, dstG, dstR, dstA byte, sr, sg, sb, sa float64) (byte, byte, byte, byte) {
		inv := 1 - sa
		a := sa + float64(dstA)/255*inv
		bb := sb*sa + float64(dstB)/255*inv
		gg := sg*sa + float64(dstG)/255*inv
		rr := sr*sa + float64(dstR)/255*inv
		return byte(clamp(bb) * 255), byte(clamp(gg) * 255), byte(clamp(rr) * 255), byte(clamp(a) * 255)
	}
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			dx, dy := float64(x)+0.5-cx, float64(y)+0.5-cy
			d := math.Sqrt(dx*dx + dy*dy)
			aRing := clamp(rRing + 0.6 - d)
			aDot := clamp(rDot + 0.6 - d)
			if aRing <= 0 {
				continue
			}
			i := (y*w + x) * 4
			db, dg, dr, da := buf[i], buf[i+1], buf[i+2], buf[i+3]
			// dark outline ring
			db, dg, dr, da = over(db, dg, dr, da, 0, 0, 0, aRing)
			// colored core
			db, dg, dr, da = over(db, dg, dr, da,
				float64(b)/255*aDot, float64(g)/255*aDot, float64(r)/255*aDot, aDot)
			buf[i], buf[i+1], buf[i+2], buf[i+3] = db, dg, dr, da
		}
	}

	bi2 := bitmapInfo{}
	bi2.Header.Size = uint32(unsafe.Sizeof(dibHeader{}))
	bi2.Header.Width = int32(w)
	bi2.Header.Height = int32(-h)
	bi2.Header.Planes = 1
	bi2.Header.BitCount = 32
	hdc2, _, _ := procGetDC.Call(0)
	var bits unsafe.Pointer
	hbm, _, _ := procCreateDIBSection.Call(hdc2, uintptr(unsafe.Pointer(&bi2)), 0, uintptr(unsafe.Pointer(&bits)), 0, 0)
	procReleaseDC.Call(0, hdc2)
	if hbm == 0 || bits == nil {
		return 0
	}
	copy(unsafe.Slice((*byte)(bits), len(buf)), buf)
	mask, _, _ := procCreateBitmap.Call(uintptr(w), uintptr(h), 1, 1, 0)
	icon := iconInfo{FIcon: 1, HbmMask: mask, HbmColor: hbm}
	hicon, _, _ := procCreateIconIndirect.Call(uintptr(unsafe.Pointer(&icon)))
	procDeleteObject.Call(hbm)
	procDeleteObject.Call(mask)
	return hicon
}