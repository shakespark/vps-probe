// Package web embeds the single-page UI. Files are loaded and gzipped once
// at startup and served from memory.
package web

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"fmt"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"regexp"
	"strings"
)

//go:embed static
var files embed.FS

type asset struct {
	body, gz  []byte
	ctype     string
	etag      string
	immutable bool // versioned vendor files never change under the same name
}

// Handler serves / (index.html) and /static/*. It is meant to be mounted
// on "GET /{$}" and "GET /static/"; anything else is not found.
//
// The page loads its own files from /static/v-<hash>/, where the hash covers
// all of them: after an upgrade a new page can't run old scripts. Asking for
// revalidation is not enough, because a CDN in front may replace that header
// (Cloudflare's "Browser Cache TTL" keeps scripts for hours by default). The
// scripts import each other by relative path, so they stay under the prefix.
type Handler struct {
	assets  map[string]*asset // URL path -> asset
	version string            // "v-<hash>"
}

func New() (*Handler, error) {
	h := &Handler{assets: map[string]*asset{}}
	all := sha256.New()
	err := fs.WalkDir(files, "static", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || strings.HasPrefix(p, "static/vendor/") {
			return err
		}
		body, err := files.ReadFile(p)
		fmt.Fprintf(all, "%s %d\n", p, len(body))
		all.Write(body)
		return err
	})
	if err != nil {
		return nil, err
	}
	h.version = "v-" + hex.EncodeToString(all.Sum(nil)[:8])
	err = fs.WalkDir(files, "static", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		body, err := files.ReadFile(p)
		if err != nil {
			return err
		}
		if p == "static/index.html" {
			body = ownFiles.ReplaceAll(body, []byte(`"/static/`+h.version+`/$1"`))
		}
		sum := sha256.Sum256(body)
		a := &asset{
			body:      body,
			ctype:     mime.TypeByExtension(path.Ext(p)),
			etag:      `"` + hex.EncodeToString(sum[:8]) + `"`,
			immutable: strings.HasPrefix(p, "static/vendor/"),
		}
		if a.ctype == "" {
			a.ctype = "application/octet-stream"
		}
		if len(body) > 1024 {
			var buf bytes.Buffer
			zw, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
			zw.Write(body)
			zw.Close()
			a.gz = buf.Bytes()
		}
		url := "/" + p
		if p == "static/index.html" {
			url = "/"
		}
		h.assets[url] = a
		return nil
	})
	return h, err
}

// ownFiles matches index.html's links to files whose name has no version;
// those in vendor/ carry one.
var ownFiles = regexp.MustCompile(`"/static/([^"/]+)"`)

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path, versioned, stale := r.URL.Path, false, false
	if rest, ok := strings.CutPrefix(path, "/static/v-"); ok {
		hash, file, _ := strings.Cut(rest, "/")
		path, versioned, stale = "/static/"+file, true, "v-"+hash != h.version
	}
	a, ok := h.assets[path]
	if !ok || path == "/static/index.html" {
		http.NotFound(w, r)
		return
	}
	hd := w.Header()
	hd.Set("Content-Type", a.ctype)
	hd.Set("ETag", a.etag)
	hd.Add("Vary", "Accept-Encoding")
	switch {
	case stale:
		// A page fetched just before an upgrade asks for its scripts just
		// after it. It gets the new ones, but they must not be kept under the
		// old version's address.
		hd.Set("Cache-Control", "no-store")
	case a.immutable || versioned:
		hd.Set("Cache-Control", "public, max-age=31536000, immutable")
	default:
		hd.Set("Cache-Control", "no-cache") // revalidate; unchanged files get 304
	}
	if match := r.Header.Get("If-None-Match"); match != "" && strings.Contains(match, a.etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	body := a.body
	if a.gz != nil && strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
		hd.Set("Content-Encoding", "gzip")
		body = a.gz
	}
	if r.Method == http.MethodHead {
		return
	}
	w.Write(body)
}
