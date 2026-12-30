package tools

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/gemini-mcp/client-go/internal/protocol"
)

func TestWorkspaceFileToolsRootConfinement(t *testing.T) {
	tmp := t.TempDir()
	wsDir := filepath.Join(tmp, "repo")
	outsideDir := filepath.Join(tmp, "outside")
	if err := os.MkdirAll(wsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatal(err)
	}
	ws := []protocol.Workspace{{ID: "ws-1", Name: "repo", Path: wsDir, Enabled: true}}

	// Create nested file inside workspace
	writeRes := HandleToolRequest(protocol.ToolRequestPayload{
		RequestID:  "req-1",
		Tool:       "write_file",
		Args:       map[string]any{"path": "sub/dir/hello.txt", "content": "hello world", "workspace": "repo"},
		Workspaces: ws,
	})
	if !writeRes.OK {
		t.Fatalf("expected write_file to succeed, got error: %s", writeRes.Error)
	}

	// Read file back
	readRes := HandleToolRequest(protocol.ToolRequestPayload{
		RequestID:  "req-2",
		Tool:       "read_file",
		Args:       map[string]any{"path": "sub/dir/hello.txt", "workspace": "repo"},
		Workspaces: ws,
	})
	if !readRes.OK {
		t.Fatalf("expected read_file to succeed, got error: %s", readRes.Error)
	}

	// Edit file
	editRes := HandleToolRequest(protocol.ToolRequestPayload{
		RequestID:  "req-3",
		Tool:       "edit_file",
		Args:       map[string]any{"path": "sub/dir/hello.txt", "target": "world", "replacement": "root", "workspace": "repo"},
		Workspaces: ws,
	})
	if !editRes.OK {
		t.Fatalf("expected edit_file to succeed, got error: %s", editRes.Error)
	}
	updated, err := os.ReadFile(filepath.Join(wsDir, "sub", "dir", "hello.txt"))
	if err != nil || string(updated) != "hello root" {
		t.Fatalf("unexpected file content after edit: %q (err=%v)", string(updated), err)
	}

	// Delete file
	delRes := HandleToolRequest(protocol.ToolRequestPayload{
		RequestID:  "req-4",
		Tool:       "delete_file",
		Args:       map[string]any{"path": "sub/dir/hello.txt", "workspace": "repo"},
		Workspaces: ws,
	})
	if !delRes.OK {
		t.Fatalf("expected delete_file to succeed, got error: %s", delRes.Error)
	}

	// Windows NTFS junction write escape must be blocked
	if runtime.GOOS == "windows" {
		juncPath := filepath.Join(wsDir, "escape-junc")
		cmd := exec.Command("cmd", "/C", "mklink", "/J", juncPath, outsideDir)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("failed to create NTFS junction: %v (%s)", err, string(out))
		}
		defer os.Remove(juncPath)

		escapeRes := HandleToolRequest(protocol.ToolRequestPayload{
			RequestID:  "req-5",
			Tool:       "write_file",
			Args:       map[string]any{"path": "escape-junc\\pwn.txt", "content": "nope", "workspace": "repo"},
			Workspaces: ws,
		})
		if escapeRes.OK {
			t.Fatal("expected write_file through NTFS junction to be denied")
		}
		if _, err := os.Stat(filepath.Join(outsideDir, "pwn.txt")); err == nil {
			t.Fatal("outside file should not have been created")
		}
	}
}

func TestScanSkillsBlocksEscapeOutsideRoot(t *testing.T) {
	tmp := t.TempDir()
	skillRoot := filepath.Join(tmp, "skills")
	outsideSkill := filepath.Join(tmp, "outside-skill")
	if err := os.MkdirAll(filepath.Join(skillRoot, "legit-skill"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideSkill, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillRoot, "legit-skill", "SKILL.md"), []byte("---\nname: legit\ndescription: valid skill\n---\nbody"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outsideSkill, "SKILL.md"), []byte("---\nname: escaped\ndescription: outside skill\n---\nsecret"), 0o644); err != nil {
		t.Fatal(err)
	}

	linkPath := filepath.Join(skillRoot, "linked-outside")
	if runtime.GOOS == "windows" {
		cmd := exec.Command("cmd", "/C", "mklink", "/J", linkPath, outsideSkill)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("failed to create NTFS junction: %v (%s)", err, string(out))
		}
		defer os.Remove(linkPath)
	} else {
		if err := os.Symlink(outsideSkill, linkPath); err != nil {
			t.Skipf("symlink creation unavailable: %v", err)
		}
	}

	res := ScanSkills(false, []string{skillRoot})
	scanned, ok := res["skills"].([]scannedSkill)
	if !ok {
		t.Fatalf("unexpected skills type: %T", res["skills"])
	}
	if len(scanned) != 1 || scanned[0].Name != "legit" {
		t.Fatalf("expected only 'legit' skill inside root, got: %+v", scanned)
	}
}

func TestFindFilesAndGrepSearchBlockWindowsJunctionEscape(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("NTFS junction traversal test runs on Windows")
	}
	tmp := t.TempDir()
	wsDir := filepath.Join(tmp, "repo")
	outsideDir := filepath.Join(tmp, "outside")
	if err := os.MkdirAll(wsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wsDir, "inside.txt"), []byte("INSIDE_TOKEN\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outsideDir, "secret.txt"), []byte("OUTSIDE_SECRET_TOKEN\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	juncPath := filepath.Join(wsDir, "junc-outside")
	cmd := exec.Command("cmd", "/C", "mklink", "/J", juncPath, outsideDir)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("failed to create NTFS junction: %v (%s)", err, string(out))
	}
	defer os.Remove(juncPath)

	ws := []protocol.Workspace{{ID: "ws-1", Name: "repo", Path: wsDir, Enabled: true}}

	findRes := HandleToolRequest(protocol.ToolRequestPayload{
		RequestID:  "req-find",
		Tool:       "find_files",
		Args:       map[string]any{"workspace": "repo"},
		Workspaces: ws,
	})
	if !findRes.OK {
		t.Fatalf("find_files failed: %s", findRes.Error)
	}
	findMap := findRes.Result.(map[string]any)
	foundFiles := findMap["files"].([]string)
	for _, f := range foundFiles {
		if filepath.Base(f) == "secret.txt" {
			t.Fatalf("find_files escaped workspace via NTFS junction: %v", foundFiles)
		}
	}

	grepRes := HandleToolRequest(protocol.ToolRequestPayload{
		RequestID:  "req-grep",
		Tool:       "grep_search",
		Args:       map[string]any{"workspace": "repo", "query": "OUTSIDE_SECRET_TOKEN"},
		Workspaces: ws,
	})
	if !grepRes.OK {
		t.Fatalf("grep_search failed: %s", grepRes.Error)
	}
	grepMap := grepRes.Result.(map[string]any)
	if count := grepMap["count"].(int); count != 0 {
		t.Fatalf("grep_search escaped workspace via NTFS junction, got %d matches: %+v", count, grepMap["matches"])
	}
}
