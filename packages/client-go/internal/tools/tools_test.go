package tools

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestExecShellCommandTimeoutKillsProcessTreeAndPreservesOutput(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX process-group test runs on Unix")
	}

	tmpDir := t.TempDir()
	pidFile := filepath.Join(tmpDir, "child.pid")
	cmd := fmt.Sprintf("echo before_timeout && sleep 30 & echo $! > %q && wait", pidFile)

	code, stdout, stderr, durationMs := execShellCommand(cmd, tmpDir, 600)

	if code != 124 {
		t.Fatalf("expected exit code 124 on timeout, got %d (stdout=%q stderr=%q)", code, stdout, stderr)
	}
	if !strings.Contains(stdout, "before_timeout") {
		t.Fatalf("expected stdout to preserve 'before_timeout', got %q", stdout)
	}
	if !strings.Contains(stderr, "[Timed out]") {
		t.Fatalf("expected stderr to include '[Timed out]', got %q", stderr)
	}
	if durationMs > 5000 {
		t.Fatalf("expected timeout to return promptly (<5000ms), took %dms", durationMs)
	}

	rawPid, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("expected child pid file to exist: %v", err)
	}
	childPid, err := strconv.Atoi(strings.TrimSpace(string(rawPid)))
	if err != nil || childPid <= 0 {
		t.Fatalf("invalid child pid %q: %v", string(rawPid), err)
	}

	// Give OS brief moment to reap killed descendant if needed
	time.Sleep(100 * time.Millisecond)
	if err := syscall.Kill(childPid, 0); err == nil {
		_ = syscall.Kill(childPid, syscall.SIGKILL)
		t.Fatalf("expected descendant process %d to be terminated on timeout, but it is still alive", childPid)
	}
}
