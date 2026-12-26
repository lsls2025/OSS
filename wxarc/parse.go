package main

import (
	"encoding/xml"
	"fmt"
	"regexp"
	"strings"

	"github.com/klauspost/compress/zstd"
)

var (
	zstdDec  = func() *zstd.Decoder { d, _ := zstd.NewReader(nil); return d }()
	reMd5    = regexp.MustCompile(`(?i)md5="([0-9a-f]{32})"`)
	reTag    = regexp.MustCompile(`<[^>]+>`)
	reSpace  = regexp.MustCompile(`\s+`)
	rePoi    = regexp.MustCompile(`poiname="([^"]*)"`)
	reLabel  = regexp.MustCompile(`label="([^"]*)"`)
	reRefer  = regexp.MustCompile(`(?s)<refermsg>(.*?)</refermsg>`)
	reRefNam = regexp.MustCompile(`(?s)<displayname>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?</displayname>`)
	reRefTxt = regexp.MustCompile(`(?s)<content>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?</content>`)
	reCDNURL = regexp.MustCompile(`cdnurl\s*=\s*"([^"]+)"`)
	reVoiceL = regexp.MustCompile(`voicelength\s*=\s*"(\d+)"`)
)

type Parsed struct {
	Type         string
	Text         string
	Sender       string
	ImageMD5     string
	EmojiMD5     string
	EmojiURL     string
	VideoMD5     string
	FileName     string
	Desc         string
	URL          string
	VoiceMs      int
	Raw          []byte
	ForwardTitle string
	ForwardItems []ForwardItem
	Extra        map[string]any
}

// ForwardItem is one entry inside a merged-forward ("合并转发的聊天记录") payload.
type ForwardItem struct {
	Type     string `json:"type"`
	Sender   string `json:"sender,omitempty"`
	Time     string `json:"time,omitempty"`
	Text     string `json:"text,omitempty"`
	FullMD5  string `json:"full_md5,omitempty"`
	ThumbMD5 string `json:"thumb_md5,omitempty"`
}

func collapse(s string) string {
	return strings.TrimSpace(reSpace.ReplaceAllString(s, " "))
}

func contentToString(content any, ct int64) (string, []byte) {
	if content == nil {
		return "", nil
	}
	switch v := content.(type) {
	case []byte:
		if ct == 4 {
			if out, err := zstdDec.DecodeAll(v, nil); err == nil {
				return string(out), out
			}
			return "(zstd_decompress_failed)", v
		}
		return string(v), v
	case string:
		return v, []byte(v)
	default:
		s := fmt.Sprint(v)
		return s, []byte(s)
	}
}

type appMsgXML struct {
	Title      string          `xml:"appmsg>title"`
	Des        string          `xml:"appmsg>des"`
	URL        string          `xml:"appmsg>url"`
	Type       string          `xml:"appmsg>type"`
	RecordItem string          `xml:"appmsg>recorditem"`
	FinderFeed *finderFeedXML  `xml:"appmsg>finderFeed"`
	WcPayInfo  *wcPayInfoXML   `xml:"appmsg>wcpayinfo"`
}

type finderFeedXML struct {
	ObjectID   string `xml:"objectId"`
	FeedType   string `xml:"feedType"`
	Nickname   string `xml:"nickname"`
	Username   string `xml:"username"`
	Avatar     string `xml:"avatar"`
	Desc       string `xml:"desc"`
	MediaCount int    `xml:"mediaCount"`
	MediaList  []struct {
		Title             string  `xml:"title"`
		URL               string  `xml:"url"`
		MediaType         int     `xml:"mediaType"`
		ThumbURL          string  `xml:"thumbUrl"`
		CoverURL          string  `xml:"coverUrl"`
		Width             string  `xml:"width"`
		Height            string  `xml:"height"`
		VideoPlayDuration float64 `xml:"videoPlayDuration"`
	} `xml:"mediaList>media"`
}

type wcPayInfoXML struct {
	PaySubType        string `xml:"paysubtype"`
	FeeDesc           string `xml:"feedesc"`
	SenderTitle       string `xml:"sendertitle"`
	ReceiverTitle     string `xml:"receivertitle"`
	SenderDes         string `xml:"senderdes"`
	ReceiverDes       string `xml:"receiverdes"`
	SceneText         string `xml:"scenetext"`
	PayMemo           string `xml:"pay_memo"`
	IconURL           string `xml:"iconurl"`
	InvalidTime       string `xml:"invalidtime"`
	BeginTransferTime string `xml:"begintransfertime"`
	PayMsgID          string `xml:"paymsgid"`
}

// buildFinderInfo turns a finderFeed (WeChat Channels share) into the compact JSON payload
// stored in extra["finder"] / returned by /api/messages.
func buildFinderInfo(f *finderFeedXML) map[string]any {
	if f == nil {
		return nil
	}
	out := map[string]any{}
	put := func(k, v string) {
		if v = strings.TrimSpace(v); v != "" {
			out[k] = v
		}
	}
	put("nick", f.Nickname)
	put("avatar", f.Avatar)
	put("desc", f.Desc)
	put("object_id", f.ObjectID)
	put("feed_type", f.FeedType)
	put("username", f.Username)
	if f.MediaCount > 1 {
		out["media_count"] = f.MediaCount
	}
	if len(f.MediaList) > 0 {
		m := f.MediaList[0]
		thumb := strings.TrimSpace(m.ThumbURL)
		if thumb == "" {
			thumb = strings.TrimSpace(m.CoverURL)
		}
		put("thumb", thumb)
		put("video", m.URL)
		put("width", m.Width)
		put("height", m.Height)
		if m.MediaType > 0 {
			out["media_type"] = m.MediaType
		}
		if m.VideoPlayDuration > 0 {
			out["duration"] = int(m.VideoPlayDuration + 0.5)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// buildPayInfo turns a wcpayinfo (WeChat transfer / red packet) into extra["pay"].
func buildPayInfo(w *wcPayInfoXML, appType int, title, des string) map[string]any {
	if w == nil {
		return nil
	}
	kind := "transfer"
	if appType == 2001 {
		kind = "redpacket"
	}
	out := map[string]any{"kind": kind}
	put := func(k, v string) {
		if v = strings.TrimSpace(v); v != "" {
			out[k] = v
		}
	}
	put("amount", w.FeeDesc)
	put("memo", w.PayMemo)
	put("sub_type", w.PaySubType)
	if kind == "redpacket" {
		wish := strings.TrimSpace(w.SenderTitle)
		if wish == "" {
			wish = strings.TrimSpace(w.ReceiverTitle)
		}
		put("title", wish)
		put("icon", w.IconURL)
		if t, err := parseInt(strings.TrimSpace(w.InvalidTime)); err == nil && t > 0 {
			out["invalid_time"] = t
		}
	} else {
		if _, ok := out["amount"]; !ok {
			// fallback: "收到转账0.85元..."
			if i := strings.Index(des, "转账"); i >= 0 {
				rest := des[i+len("转账"):]
				if j := strings.IndexAny(rest, "元。，, "); j > 0 {
					put("amount", "￥"+strings.TrimSpace(rest[:j]))
				}
			}
		}
		if _, ok := out["title"]; !ok {
			put("title", title)
		}
	}
	if len(out) <= 1 {
		// 没有金额/标题等有效信息时仍返回 kind，让界面至少能画成对应卡片
		return out
	}
	return out
}

func richAppExtra(am *appMsgXML, appType int) map[string]any {
	if am == nil {
		return nil
	}
	switch appType {
	case 51:
		if f := buildFinderInfo(am.FinderFeed); f != nil {
			return map[string]any{"finder": f}
		}
	case 2000, 2001:
		if p := buildPayInfo(am.WcPayInfo, appType, am.Title, am.Des); p != nil {
			return map[string]any{"pay": p}
		}
	}
	return nil
}

// ParseRichAppXML parses finderFeed / wcpayinfo from a raw appmsg XML body; used to
// enrich older archived rows that predate extra["finder"] / extra["pay"].
func ParseRichAppXML(body string) map[string]any {
	var am appMsgXML
	if xml.Unmarshal([]byte(body), &am) != nil {
		return nil
	}
	appType := 0
	if t := strings.TrimSpace(am.Type); t != "" {
		if n, err := parseInt(t); err == nil {
			appType = n
		}
	}
	return richAppExtra(&am, appType)
}

type recordInfoXML struct {
	Title string `xml:"title"`
	Desc  string `xml:"desc"`
	Items []struct {
		SourceName string `xml:"sourcename"`
		SourceTime string `xml:"sourcetime"`
		DataType   string `xml:"datatype,attr"`
		DataDesc   string `xml:"datadesc"`
		DataTitle  string `xml:"datatitle"`
		FullMD5    string `xml:"fullmd5"`
		ThumbMD5   string `xml:"thumbfullmd5"`
	} `xml:"datalist>dataitem"`
}

// ParseForwardRecord parses the <recorditem> payload of appmsg type 19 into per-item entries.
func ParseForwardRecord(rec string) (string, []ForwardItem) {
	rec = strings.TrimSpace(rec)
	if rec == "" {
		return "", nil
	}
	if !strings.HasPrefix(rec, "<") {
		rec = xmlUnescape(rec)
	}
	var ri recordInfoXML
	if err := xml.Unmarshal([]byte(rec), &ri); err != nil {
		return "", nil
	}
	typeName := func(dt string) string {
		switch dt {
		case "1":
			return "text"
		case "2":
			return "image"
		case "3":
			return "voice"
		case "4":
			return "video"
		case "5":
			return "link"
		case "17":
			return "merged_forward"
		case "22":
			return "appmsg"
		case "37":
			return "emoji"
		default:
			return "other"
		}
	}
	items := make([]ForwardItem, 0, len(ri.Items))
	for _, it := range ri.Items {
		txt := strings.TrimSpace(it.DataDesc)
		title := strings.TrimSpace(it.DataTitle)
		if txt == "" {
			txt = title
		}
		if txt == "" {
			txt = "[消息]"
		}
		items = append(items, ForwardItem{
			Type:     typeName(strings.TrimSpace(it.DataType)),
			Sender:   strings.TrimSpace(it.SourceName),
			Time:     strings.TrimSpace(it.SourceTime),
			Text:     txt,
			FullMD5:  strings.ToLower(strings.TrimSpace(it.FullMD5)),
			ThumbMD5: strings.ToLower(strings.TrimSpace(it.ThumbMD5)),
		})
	}
	return strings.TrimSpace(ri.Title), items
}

// ParseForwardFromRaw extracts <recorditem> from a full appmsg XML body and parses it.
func ParseForwardFromRaw(body string) (string, []ForwardItem) {
	i := strings.Index(body, "<recorditem>")
	if i < 0 {
		return "", nil
	}
	rest := body[i+len("<recorditem>"):]
	j := strings.Index(rest, "</recorditem>")
	if j < 0 {
		return "", nil
	}
	rec := rest[:j]
	rec = strings.TrimSpace(rec)
	rec = strings.TrimPrefix(rec, "<![CDATA[")
	rec = strings.TrimSuffix(rec, "]]>")
	return ParseForwardRecord(rec)
}

func parseMessage(m RawMsg, chatID string, isGroup bool, idToUser map[int64]string, disp func(string) string) Parsed {
	ct := int64(0)
	if m.CT.Valid {
		ct = m.CT.Int64
	}
	content, rawBytes := contentToString(m.Content, ct)
	senderFromBody := ""
	body := content
	if isGroup {
		if i := strings.Index(content, ":\n"); i >= 0 {
			senderFromBody = content[:i]
			body = content[i+2:]
		}
	}
	senderUID := ""
	if m.RealSenderID.Valid {
		senderUID = idToUser[m.RealSenderID.Int64]
	}
	senderName := ""
	if isGroup {
		if senderUID != "" && senderUID != chatID {
			senderName = disp(senderUID)
		} else if senderFromBody != "" {
			senderName = disp(senderFromBody)
		}
	} else if senderUID != "" {
		senderName = disp(senderUID)
	}

	lt := uint64(m.LocalType)
	base := uint32(lt & 0xFFFFFFFF)
	sub := uint32(0)
	if lt > 0xFFFFFFFF {
		sub = uint32(lt >> 32)
	}
	_ = sub

	p := Parsed{Sender: senderName, Raw: rawBytes}
	switch base {
	case 1:
		p.Type = "text"
		p.Text = body
	case 3:
		p.Type = "image"
		p.Text = "[图片]"
		if mm := reMd5.FindStringSubmatch(body); mm != nil {
			p.ImageMD5 = strings.ToLower(mm[1])
		}
	case 49:
		var am appMsgXML
		parsed := false
		if err := xml.Unmarshal([]byte(body), &am); err == nil && (am.Title != "" || am.Des != "" || am.URL != "" || am.Type != "") {
			parsed = true
		}
		if !parsed {
			p.Type = "appmsg"
			p.Text = body
			if len(p.Text) > 500 {
				p.Text = p.Text[:500]
			}
			break
		}
		title := collapse(am.Title)
		des := collapse(am.Des)
		url := strings.TrimSpace(am.URL)
		appType := int(sub)
		if t := strings.TrimSpace(am.Type); t != "" {
			if n, err := parseInt(t); err == nil {
				appType = n
			}
		}
		switch appType {
		case 57:
			p.Type = "quote"
			p.Text = title
			if rm := reRefer.FindStringSubmatch(body); rm != nil {
				inner := rm[1]
				rn, rt := "", ""
				if a := reRefNam.FindStringSubmatch(inner); a != nil {
					rn = collapse(xmlUnescape(a[1]))
				}
				if a := reRefTxt.FindStringSubmatch(inner); a != nil {
					rt = collapse(xmlUnescape(a[1]))
				}
				if len(rt) > 300 {
					rt = rt[:300] + "..."
				}
				if rt != "" {
					p.Desc = rn + ": " + rt
				}
			}
		case 6:
			p.Type = "file"
			p.Text = "[文件] " + title
			p.FileName = title
		case 19:
			p.Type = "merged_forward"
			p.Text = "[合并转发] " + title
			p.Desc = des
			if ft, items := ParseForwardRecord(am.RecordItem); len(items) > 0 {
				if ft != "" {
					p.ForwardTitle = ft
				} else {
					p.ForwardTitle = title
				}
				p.ForwardItems = items
			}
		case 5:
			p.Type = "link"
			p.Text = "[链接] " + title
			p.Desc = des
			p.URL = url
		case 33, 36, 44:
			p.Type = "miniprogram"
			p.Text = "[小程序] " + title
			p.Desc = des
		case 51:
			p.Type = "appmsg_51"
			p.Text = "[视频号]"
			p.Extra = richAppExtra(&am, 51)
			if f, ok := p.Extra["finder"].(map[string]any); ok {
				desc, _ := f["desc"].(string)
				nick, _ := f["nick"].(string)
				if desc != "" {
					p.Text = "[视频号] " + desc
				} else if nick != "" {
					p.Text = "[视频号] " + nick
				}
			}
			p.URL = url
		case 2000, 2001:
			p.Type = fmt.Sprintf("appmsg_%d", appType)
			if appType == 2000 {
				p.Text = "微信转账"
			} else {
				p.Text = "微信红包"
			}
			p.Extra = richAppExtra(&am, appType)
			p.URL = url
		default:
			p.Type = fmt.Sprintf("appmsg_%d", appType)
			if title != "" {
				p.Text = title
			} else if des != "" {
				p.Text = des
			} else {
				p.Text = fmt.Sprintf("[应用消息 type=%d]", appType)
			}
			p.URL = url
		}
	case 34:
		p.Type = "voice"
		p.Text = "[语音]"
		if a := reVoiceL.FindStringSubmatch(body); a != nil {
			if ms, err := parseInt(a[1]); err == nil && ms > 0 {
				p.VoiceMs = ms
				p.Text = fmt.Sprintf("[语音] %.1f″", float64(ms)/1000)
			}
		}
	case 43:
		p.Type = "video"
		p.Text = "[视频消息]"
		if mm := reMd5.FindStringSubmatch(body); mm != nil {
			p.VideoMD5 = strings.ToLower(mm[1])
		}
	case 47:
		p.Type = "emoji"
		p.Text = "[表情]"
		if mm := reMd5.FindStringSubmatch(body); mm != nil {
			p.EmojiMD5 = strings.ToLower(mm[1])
		}
		if a := reCDNURL.FindStringSubmatch(body); a != nil {
			p.EmojiURL = strings.TrimSpace(xmlUnescape(a[1]))
		}
	case 48:
		p.Type = "location"
		poi := ""
		if a := rePoi.FindStringSubmatch(body); a != nil {
			poi = a[1]
		}
		label := ""
		if a := reLabel.FindStringSubmatch(body); a != nil {
			label = a[1]
		}
		p.Text = strings.TrimSpace("[位置] " + poi + " " + label)
	case 50:
		p.Type = "call"
		p.Text = "[通话]"
	case 10000:
		p.Type = "system"
		clean := strings.TrimSpace(reTag.ReplaceAllString(body, ""))
		if clean != "" {
			p.Text = "[系统] " + clean
		} else {
			p.Text = "[系统消息]"
		}
	case 10002:
		p.Type = "system"
		clean := strings.TrimSpace(reTag.ReplaceAllString(body, ""))
		if len(clean) > 200 {
			clean = clean[:200]
		}
		p.Text = "[撤回/系统] " + clean
	default:
		p.Type = fmt.Sprintf("type_%d", base)
		if body != "" {
			t := body
			if len(t) > 500 {
				t = t[:500]
			}
			p.Text = t
		} else {
			p.Text = fmt.Sprintf("[%d]", base)
		}
	}
	return p
}

func parseInt(s string) (int, error) {
	n := 0
	neg := false
	for i, c := range s {
		if i == 0 && c == '-' {
			neg = true
			continue
		}
		if c < '0' || c > '9' {
			return 0, fmt.Errorf("bad int")
		}
		n = n*10 + int(c-'0')
	}
	if neg {
		n = -n
	}
	return n, nil
}

func xmlUnescape(s string) string {
	var v struct {
		S string `xml:",chardata"`
	}
	r := strings.NewReplacer("&amp;", "&", "&lt;", "<", "&gt;", ">", "&quot;", `"`, "&apos;", "'")
	_ = v
	return r.Replace(s)
}