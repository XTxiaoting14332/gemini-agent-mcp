//go:build windows

package security

import (
	"path/filepath"
	"strings"
	"syscall"
)

const (
	ioReparseTagMountPoint = 0xA0000003
	ioReparseTagSymlink    = 0xA000000C
)

// IsLinkOrJunction reports whether path is a Windows symbolic link or NTFS
// directory junction / mount point, while returning false for non-redirecting
// reparse points such as OneDrive Cloud Files placeholders (IO_REPARSE_TAG_CLOUD_*).
func IsLinkOrJunction(p string) (bool, error) {
	cleaned := filepath.Clean(p)
	// Strip trailing backslash except for volume roots like "C:\"
	if len(cleaned) > 3 {
		cleaned = strings.TrimRight(cleaned, `\/`)
	}
	ptr, err := syscall.UTF16PtrFromString(cleaned)
	if err != nil {
		return false, err
	}
	var data syscall.Win32finddata
	handle, err := syscall.FindFirstFile(ptr, &data)
	if err != nil {
		return false, err
	}
	_ = syscall.FindClose(handle)

	if data.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT == 0 {
		return false, nil
	}
	return data.Reserved0 == ioReparseTagSymlink || data.Reserved0 == ioReparseTagMountPoint, nil
}
