//go:build windows
// +build windows

package edge

import (
	"bytes"
	"sync/atomic"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Minimal ICoreWebView2EnvironmentOptions implementation so the host app can pass
// AdditionalBrowserArguments programmatically (elevated hosts ignore the env var).

type iCoreWebView2EnvironmentOptionsVtbl struct {
	QueryInterface                 ComProc
	AddRef                         ComProc
	Release                        ComProc
	GetAdditionalBrowserArguments  ComProc
	PutAdditionalBrowserArguments  ComProc
	GetLanguage                    ComProc
	PutLanguage                    ComProc
	GetTargetCompatibleBrowserVer  ComProc
	PutTargetCompatibleBrowserVer  ComProc
	GetAllowSingleSignOn           ComProc
	PutAllowSingleSignOn           ComProc
}

type iCoreWebView2EnvironmentOptions struct {
	vtbl *iCoreWebView2EnvironmentOptionsVtbl
	refs int32
	args string
	lang string
	ver  string
	sso  int32
}

var (
	iidIUnknownOptions = []byte{0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46}
	// 2fde08a8-1e9a-4766-8c05-95a9ceb9d1c5
	iidEnvironmentOptions = []byte{0xa8, 0x08, 0xde, 0x2f, 0x9a, 0x1e, 0x66, 0x47, 0x8c, 0x05, 0x95, 0xa9, 0xce, 0xb9, 0xd1, 0xc5}
	procCoTaskMemAlloc    = windows.NewLazySystemDLL("ole32.dll").NewProc("CoTaskMemAlloc")
)

func allocUTF16(s string) uintptr {
	u, _ := windows.UTF16FromString(s)
	p, _, _ := procCoTaskMemAlloc.Call(uintptr(len(u) * 2))
	if p != 0 {
		dst := unsafe.Slice((*uint16)(unsafe.Pointer(p)), len(u))
		copy(dst, u)
	}
	return p
}

func (o *iCoreWebView2EnvironmentOptions) addRef() uintptr {
	return uintptr(atomic.AddInt32(&o.refs, 1))
}

func (o *iCoreWebView2EnvironmentOptions) release() uintptr {
	n := atomic.AddInt32(&o.refs, -1)
	if n < 0 {
		return 0
	}
	return uintptr(n)
}

func (o *iCoreWebView2EnvironmentOptions) queryInterface(refiid, object uintptr) uintptr {
	if object == 0 {
		return 0x80004003 // E_POINTER
	}
	if refiid != 0 {
		b := unsafe.Slice((*byte)(unsafe.Pointer(refiid)), 16)
		if !bytes.Equal(b, iidIUnknownOptions) && !bytes.Equal(b, iidEnvironmentOptions) {
			return 0x80004002 // E_NOINTERFACE
		}
	}
	*(*uintptr)(unsafe.Pointer(object)) = uintptr(unsafe.Pointer(o))
	o.addRef()
	return 0
}

func _OptsQueryInterface(this *iCoreWebView2EnvironmentOptions, refiid, object uintptr) uintptr {
	return this.queryInterface(refiid, object)
}
func _OptsAddRef(this *iCoreWebView2EnvironmentOptions) uintptr   { return this.addRef() }
func _OptsRelease(this *iCoreWebView2EnvironmentOptions) uintptr { return this.release() }

func _OptsGetArgs(this *iCoreWebView2EnvironmentOptions, out uintptr) uintptr {
	if out == 0 {
		return 0x80004003
	}
	p := allocUTF16(this.args)
	*(*uintptr)(unsafe.Pointer(out)) = p
	return 0
}
func _OptsPutArgs(this *iCoreWebView2EnvironmentOptions, val uintptr) uintptr {
	if val == 0 {
		this.args = ""
	} else {
		this.args = windows.UTF16PtrToString((*uint16)(unsafe.Pointer(val)))
	}
	return 0
}
func _OptsGetLang(this *iCoreWebView2EnvironmentOptions, out uintptr) uintptr {
	if out == 0 {
		return 0x80004003
	}
	*(*uintptr)(unsafe.Pointer(out)) = allocUTF16(this.lang)
	return 0
}
func _OptsPutLang(this *iCoreWebView2EnvironmentOptions, val uintptr) uintptr {
	if val == 0 {
		this.lang = ""
	} else {
		this.lang = windows.UTF16PtrToString((*uint16)(unsafe.Pointer(val)))
	}
	return 0
}
func _OptsGetVer(this *iCoreWebView2EnvironmentOptions, out uintptr) uintptr {
	if out == 0 {
		return 0x80004003
	}
	ver := this.ver
	if ver == "" {
		ver = "120.0.0.0"
	}
	*(*uintptr)(unsafe.Pointer(out)) = allocUTF16(ver)
	return 0
}
func _OptsPutVer(this *iCoreWebView2EnvironmentOptions, val uintptr) uintptr {
	if val == 0 {
		this.ver = ""
	} else {
		this.ver = windows.UTF16PtrToString((*uint16)(unsafe.Pointer(val)))
	}
	return 0
}
func _OptsGetSSO(this *iCoreWebView2EnvironmentOptions, out uintptr) uintptr {
	if out == 0 {
		return 0x80004003
	}
	p, _, _ := procCoTaskMemAlloc.Call(4)
	if p == 0 {
		return 0x8007000E
	}
	*(*int32)(unsafe.Pointer(p)) = this.sso
	*(*uintptr)(unsafe.Pointer(out)) = p
	return 0
}
func _OptsPutSSO(this *iCoreWebView2EnvironmentOptions, val uintptr) uintptr {
	if val != 0 {
		this.sso = 1
	} else {
		this.sso = 0
	}
	return 0
}

var iCoreWebView2EnvironmentOptionsFn = iCoreWebView2EnvironmentOptionsVtbl{
	QueryInterface:                NewComProc(_OptsQueryInterface),
	AddRef:                        NewComProc(_OptsAddRef),
	Release:                       NewComProc(_OptsRelease),
	GetAdditionalBrowserArguments: NewComProc(_OptsGetArgs),
	PutAdditionalBrowserArguments: NewComProc(_OptsPutArgs),
	GetLanguage:                   NewComProc(_OptsGetLang),
	PutLanguage:                   NewComProc(_OptsPutLang),
	GetTargetCompatibleBrowserVer: NewComProc(_OptsGetVer),
	PutTargetCompatibleBrowserVer: NewComProc(_OptsPutVer),
	GetAllowSingleSignOn:          NewComProc(_OptsGetSSO),
	PutAllowSingleSignOn:          NewComProc(_OptsPutSSO),
}

func newICoreWebView2EnvironmentOptions(args string) *iCoreWebView2EnvironmentOptions {
	return &iCoreWebView2EnvironmentOptions{vtbl: &iCoreWebView2EnvironmentOptionsFn, refs: 1, args: args}
}