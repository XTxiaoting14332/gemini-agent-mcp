package security

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/gemini-mcp/client-go/internal/protocol"
)

type ResolvedPath struct {
	ResolvedPath string
	Workspace    protocol.Workspace
	RelativePath string
}

// ResolveRealPathSafe resolves symlinks on the nearest existing ancestor
// and re-attaches non-existent trailing path segments.
func ResolveRealPathSafe(targetPath string) (string, error) {
	abs, err := filepath.Abs(targetPath)
	if err != nil {
		return "", err
	}
	var missing []string
	cursor := abs

	for {
		if _, err := os.Lstat(cursor); err == nil {
			break
		}
		parent := filepath.Dir(cursor)
		if parent == cursor {
			break
		}
		missing = append([]string{filepath.Base(cursor)}, missing...)
		cursor = parent
	}

	realBase := cursor
	if _, err := os.Lstat(cursor); err == nil {
		if resolved, err := filepath.EvalSymlinks(cursor); err == nil {
			realBase = resolved
		}
	}

	parts := append([]string{realBase}, missing...)
	return filepath.Join(parts...), nil
}

func IsInsideRoot(candidate, root string) bool {
	rel, err := filepath.Rel(root, candidate)
	if err != nil {
		return false
	}
	if rel == "." || rel == "" {
		return true
	}
	return !strings.HasPrefix(rel, "..") && !filepath.IsAbs(rel)
}

func formatEnabledWorkspaces(enabled []protocol.Workspace) string {
	if len(enabled) == 0 {
		return "None"
	}
	const maxEntries = 12
	var parts []string
	limit := len(enabled)
	if limit > maxEntries {
		limit = maxEntries
	}
	for i := 0; i < limit; i++ {
		ws := enabled[i]
		parts = append(parts, fmt.Sprintf("%s (%s)", ws.Name, ws.Path))
	}
	res := strings.Join(parts, "; ")
	if len(enabled) > limit {
		res += fmt.Sprintf(" (+%d more)", len(enabled)-limit)
	}
	return res
}

func splitFirstSegment(p string) (string, string) {
	cleaned := strings.TrimPrefix(p, "./")
	cleaned = strings.TrimPrefix(cleaned, ".\\")
	for i := 0; i < len(cleaned); i++ {
		if cleaned[i] == '/' || cleaned[i] == '\\' {
			return cleaned[:i], cleaned[i+1:]
		}
	}
	return cleaned, ""
}

func ResolveSafePath(inputPath, workspaceArg string, workspaces []protocol.Workspace) (*ResolvedPath, error) {
	var enabled []protocol.Workspace
	for _, ws := range workspaces {
		if ws.Enabled {
			enabled = append(enabled, ws)
		}
	}
	if len(enabled) == 0 {
		return nil, errors.New("No enabled workspaces are registered. Add and enable a workspace in the WebUI.")
	}
	wsHint := formatEnabledWorkspaces(enabled)

	var matchedWs *protocol.Workspace
	if needle := strings.TrimSpace(workspaceArg); needle != "" {
		for i := range enabled {
			ws := &enabled[i]
			if ws.ID == needle || ws.Name == needle || ws.Path == needle {
				matchedWs = ws
				break
			}
		}
		if matchedWs == nil {
			return nil, fmt.Errorf("Enabled workspace '%s' not found. Enabled workspaces: %s", needle, wsHint)
		}
	}

	rawPath := strings.TrimSpace(inputPath)
	if rawPath == "" {
		var base *protocol.Workspace
		if matchedWs != nil {
			base = matchedWs
		} else if len(enabled) == 1 {
			base = &enabled[0]
		} else {
			return nil, fmt.Errorf("Missing 'path' argument. Enabled workspaces: %s", wsHint)
		}
		realRoot, err := ResolveRealPathSafe(base.Path)
		if err != nil {
			return nil, err
		}
		return &ResolvedPath{ResolvedPath: realRoot, Workspace: *base, RelativePath: "."}, nil
	}

	var candidateAbs string
	if filepath.IsAbs(rawPath) {
		candidateAbs = rawPath
	} else {
		var base *protocol.Workspace
		if matchedWs != nil {
			base = matchedWs
		} else if len(enabled) == 1 {
			base = &enabled[0]
		} else {
			// 1. Unique workspace-name / id / basename prefix match
			firstSeg, rest := splitFirstSegment(rawPath)
			var prefixMatches []int
			for i, ws := range enabled {
				if ws.Name == firstSeg || ws.ID == firstSeg || filepath.Base(ws.Path) == firstSeg {
					prefixMatches = append(prefixMatches, i)
				}
			}
			if len(prefixMatches) == 1 {
				matchedWs = &enabled[prefixMatches[0]]
				if rest == "" {
					candidateAbs = matchedWs.Path
				} else {
					candidateAbs = filepath.Join(matchedWs.Path, rest)
				}
			}

			// 2. Unique existing-path fallback across enabled workspaces
			if candidateAbs == "" {
				type candMatch struct {
					idx  int
					path string
				}
				var existingMatches []candMatch
				for i, ws := range enabled {
					cand := filepath.Join(ws.Path, rawPath)
					realCand, err := ResolveRealPathSafe(cand)
					if err != nil {
						continue
					}
					realRoot, err := ResolveRealPathSafe(ws.Path)
					if err != nil {
						continue
					}
					if !IsInsideRoot(realCand, realRoot) {
						continue
					}
					if _, statErr := os.Lstat(realCand); statErr == nil {
						existingMatches = append(existingMatches, candMatch{idx: i, path: cand})
					}
				}
				if len(existingMatches) == 1 {
					matchedWs = &enabled[existingMatches[0].idx]
					candidateAbs = existingMatches[0].path
				}
			}

			if candidateAbs == "" {
				return nil, fmt.Errorf("Relative path requires 'workspace' argument when multiple workspaces are enabled. Enabled workspaces: %s", wsHint)
			}
		}
		if candidateAbs == "" {
			candidateAbs = filepath.Join(base.Path, rawPath)
		}
	}

	realCandidate, err := ResolveRealPathSafe(candidateAbs)
	if err != nil {
		return nil, err
	}

	candidates := enabled
	if matchedWs != nil {
		candidates = []protocol.Workspace{*matchedWs}
	}

	for _, ws := range candidates {
		realRoot, err := ResolveRealPathSafe(ws.Path)
		if err != nil {
			continue
		}
		if IsInsideRoot(realCandidate, realRoot) {
			rel, err := filepath.Rel(realRoot, realCandidate)
			if err != nil || rel == "" {
				rel = "."
			}
			return &ResolvedPath{
				ResolvedPath: realCandidate,
				Workspace:    ws,
				RelativePath: filepath.ToSlash(rel),
			}, nil
		}
	}

	return nil, fmt.Errorf("Access denied: '%s' resolves outside enabled workspace boundaries. Enabled workspaces: %s", rawPath, wsHint)
}
