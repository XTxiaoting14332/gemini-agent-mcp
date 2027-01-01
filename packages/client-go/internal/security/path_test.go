package security

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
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
		if err == nil {
			t.Fatal("expected error for /etc/passwd")
		}
	})

	t.Run("legitimate double-dot prefix filenames allowed", func(t *testing.T) {
		res, err := ResolveSafePath("..config", "alpha", []protocol.Workspace{wsA})
		if err != nil {
			t.Fatalf("expected ..config to be allowed, got: %v", err)
		}
		if res.RelativePath != "..config" {
			t.Fatalf("unexpected relative path: %s", res.RelativePath)
		}

		res, err = ResolveSafePath("...notes.txt", "alpha", []protocol.Workspace{wsA})
		if err != nil {
			t.Fatalf("expected ...notes.txt to be allowed, got: %v", err)
		}
		if res.RelativePath != "...notes.txt" {
			t.Fatalf("unexpected relative path: %s", res.RelativePath)
		}
	})

	t.Run("dangling symlink pointing outside workspace denied", func(t *testing.T) {
		outsideTarget := filepath.Join(tmp, "outside-dangling.txt")
		linkPath := filepath.Join(wsADir, "dangling-link.txt")
		if err := os.Symlink(outsideTarget, linkPath); err != nil {
			t.Skipf("symlink creation unavailable in this environment: %v", err)
		}
		_, err := ResolveSafePath("dangling-link.txt", "alpha", []protocol.Workspace{wsA})
		if err == nil {
			t.Fatal("expected dangling symlink pointing outside workspace to be denied")
		}
	})

	t.Run("windows junction and dangling junction pointing outside denied", func(t *testing.T) {
		if runtime.GOOS != "windows" {
			t.Skip("NTFS junction test runs on Windows")
		}
		outsideDir := filepath.Join(tmp, "outside-junction-target")
		if err := os.MkdirAll(outsideDir, 0o755); err != nil {
			t.Fatal(err)
		}
		junctionPath := filepath.Join(wsADir, "junc-escape")
		cmd := exec.Command("cmd", "/C", "mklink", "/J", junctionPath, outsideDir)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("failed to create NTFS junction: %v (%s)", err, string(out))
		}
		defer os.Remove(junctionPath)

		// Live junction pointing outside workspace must be denied.
		if _, err := ResolveSafePath("junc-escape\\secret.txt", "alpha", []protocol.Workspace{wsA}); err == nil {
			t.Fatal("expected live NTFS junction pointing outside workspace to be denied")
		}

		// Remove target so junction becomes dangling; must still be denied.
		if err := os.Remove(outsideDir); err != nil {
			t.Fatal(err)
		}
		if _, err := ResolveSafePath("junc-escape\\newfile.txt", "alpha", []protocol.Workspace{wsA}); err == nil {
			t.Fatal("expected dangling NTFS junction pointing outside workspace to be denied")
		}
	})

	t.Run("windows case-insensitive path matching and special paths", func(t *testing.T) {
		if runtime.GOOS != "windows" {
			t.Skip("Windows path semantics test runs on Windows")
		}
		upperWsPath := strings.ToUpper(wsADir)
		res, err := ResolveSafePath("only-a.txt", upperWsPath, []protocol.Workspace{wsA})
		if err != nil {
			t.Fatalf("expected case-insensitive workspace path match, got: %v", err)
		}
		if res.Workspace.ID != "id-a" {
			t.Fatalf("unexpected workspace: %+v", res.Workspace)
		}

		if !IsInsideRoot(`D:\Work\Repo\Sub\File.txt`, `d:\work\repo`) {
			t.Fatal("expected IsInsideRoot to be case-insensitive on Windows")
		}
		if IsInsideRoot(`D:\Work\Repo2\File.txt`, `D:\Work\Repo`) {
			t.Fatal("expected sibling prefix directory to be outside root")
		}

		// UNC, extended-length device paths, and Windows reserved device names must be denied.
		for _, bad := range []string{
			`\\server\share\file.txt`,
			`\\?\C:\Windows\win.ini`,
			`\\.\C:\Windows\win.ini`,
			`CON`,
			`NUL`,
		} {
			if _, err := ResolveSafePath(bad, "alpha", []protocol.Workspace{wsA}); err == nil {
				t.Fatalf("expected %q to be denied on Windows", bad)
			}
		}

		// Current working directory (which may sit under OneDrive cloud reparse points) must resolve cleanly.
		if cwd, err := os.Getwd(); err == nil {
			cwdWs := protocol.Workspace{ID: "id-cwd", Name: "cwd", Path: cwd, Enabled: true}
			if _, err := ResolveSafePath("path.go", "cwd", []protocol.Workspace{cwdWs}); err != nil {
				t.Fatalf("expected cwd workspace under potential cloud reparse points to resolve cleanly, got: %v", err)
			}
		}
	})
}
