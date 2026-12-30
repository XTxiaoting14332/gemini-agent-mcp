package tools

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/gemini-mcp/client-go/internal/security"
)

func openWorkspaceRoot(target *security.ResolvedPath) (*os.Root, string, error) {
	wsRoot := target.WorkspaceRoot
	if wsRoot == "" {
		var err error
		wsRoot, err = security.ResolveRealPathSafe(target.Workspace.Path)
		if err != nil {
			return nil, "", err
		}
	}
	root, err := os.OpenRoot(wsRoot)
	if err != nil {
		return nil, "", err
	}
	rel := filepath.FromSlash(target.RelativePath)
	if rel == "" {
		rel = "."
	}
	return root, rel, nil
}

func rootReadFile(root *os.Root, rel string) ([]byte, error) {
	f, err := root.Open(rel)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(f)
}

func rootMkdirAll(root *os.Root, relDir string, perm os.FileMode) error {
	cleaned := filepath.ToSlash(filepath.Clean(relDir))
	if cleaned == "" || cleaned == "." {
		return nil
	}
	parts := strings.Split(cleaned, "/")
	cur := ""
	for _, part := range parts {
		if part == "" || part == "." {
			continue
		}
		if cur == "" {
			cur = part
		} else {
			cur = cur + "/" + part
		}
		relPath := filepath.FromSlash(cur)
		info, err := root.Stat(relPath)
		if err == nil {
			if !info.IsDir() {
				return fmt.Errorf("'%s' exists and is not a directory", relPath)
			}
			continue
		}
		if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if err := root.Mkdir(relPath, perm); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
	}
	return nil
}

func rootWriteFile(root *os.Root, rel string, data []byte, perm os.FileMode) error {
	f, err := root.OpenFile(rel, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, perm)
	if err != nil {
		return err
	}
	_, writeErr := f.Write(data)
	closeErr := f.Close()
	if writeErr != nil {
		return writeErr
	}
	return closeErr
}
