//go:build !windows

package security

import "os"

// IsLinkOrJunction reports whether path is a symbolic link.
func IsLinkOrJunction(p string) (bool, error) {
	info, err := os.Lstat(p)
	if err != nil {
		return false, err
	}
	return info.Mode()&os.ModeSymlink != 0, nil
}
