package security

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gemini-mcp/client-go/internal/protocol"
)

func TestResolveSafePath(t *testing.T) {
	tmp := t.TempDir()
	wsADir := filepath.Join(tmp, "alpha")
	wsBDir := filepath.Join(tmp, "beta")
	if err := os.MkdirAll(filepath.Join(wsADir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(wsBDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wsADir, "only-a.txt"), []byte("a"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wsADir, "sub", "nested.txt"), []byte("n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wsADir, "shared.txt"), []byte("a"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wsBDir, "shared.txt"), []byte("b"), 0o644); err != nil {
		t.Fatal(err)
	}

	wsA := protocol.Workspace{ID: "id-a", Name: "alpha", Path: wsADir, Enabled: true}
	wsB := protocol.Workspace{ID: "id-b", Name: "beta", Path: wsBDir, Enabled: true}

	t.Run("single workspace empty and relative path", func(t *testing.T) {
		res, err := ResolveSafePath("", "", []protocol.Workspace{wsA})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.RelativePath != "." || res.Workspace.ID != "id-a" {
			t.Fatalf("unexpected result: %+v", res)
		}

		res, err = ResolveSafePath("only-a.txt", "", []protocol.Workspace{wsA})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.RelativePath != "only-a.txt" {
			t.Fatalf("unexpected rel: %s", res.RelativePath)
		}
	})

	t.Run("multi-workspace name prefix", func(t *testing.T) {
		res, err := ResolveSafePath("alpha", "", []protocol.Workspace{wsA, wsB})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Workspace.ID != "id-a" || res.RelativePath != "." {
			t.Fatalf("unexpected result: %+v", res)
		}

		res, err = ResolveSafePath("alpha/sub/nested.txt", "", []protocol.Workspace{wsA, wsB})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Workspace.ID != "id-a" || res.RelativePath != "sub/nested.txt" {
			t.Fatalf("unexpected result: %+v", res)
		}
	})

	t.Run("multi-workspace unique existing relative path", func(t *testing.T) {
		res, err := ResolveSafePath("only-a.txt", "", []protocol.Workspace{wsA, wsB})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Workspace.ID != "id-a" || res.RelativePath != "only-a.txt" {
			t.Fatalf("unexpected result: %+v", res)
		}
	})

	t.Run("multi-workspace ambiguous relative path returns hint", func(t *testing.T) {
		_, err := ResolveSafePath("shared.txt", "", []protocol.Workspace{wsA, wsB})
		if err == nil {
			t.Fatal("expected error for ambiguous relative path")
		}
		msg := err.Error()
		if !strings.Contains(msg, "Relative path requires 'workspace'") {
			t.Fatalf("missing prefix in error: %s", msg)
		}
		if !strings.Contains(msg, wsADir) || !strings.Contains(msg, wsBDir) {
			t.Fatalf("expected enabled workspace paths in error: %s", msg)
		}
	})

	t.Run("security traversal and absolute outside workspace denied", func(t *testing.T) {
		_, err := ResolveSafePath("alpha/../outside.txt", "", []protocol.Workspace{wsA, wsB})
		if err == nil || !strings.Contains(err.Error(), "Access denied") {
			t.Fatalf("expected Access denied for traversal, got: %v", err)
		}

		_, err = ResolveSafePath("/etc/passwd", "", []protocol.Workspace{wsA, wsB})
		if err == nil || !strings.Contains(err.Error(), "Access denied") {
			t.Fatalf("expected Access denied for /etc/passwd, got: %v", err)
		}
	})
}
