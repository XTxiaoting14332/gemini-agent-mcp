//go:build !windows

package upstream

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

func configureStdioProc(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.WaitDelay = 3 * time.Second
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		pgid := cmd.Process.Pid
		if pgid <= 0 {
			return nil
		}
		err := syscall.Kill(-pgid, syscall.SIGTERM)
		if errors.Is(err, syscall.ESRCH) {
			return os.ErrProcessDone
		}
		deadline := time.Now().Add(400 * time.Millisecond)
		for time.Now().Before(deadline) {
			if probeErr := syscall.Kill(-pgid, 0); errors.Is(probeErr, syscall.ESRCH) {
				return nil
			}
			time.Sleep(40 * time.Millisecond)
		}
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
		_ = syscall.Kill(pgid, syscall.SIGKILL)
		return nil
	}
}
