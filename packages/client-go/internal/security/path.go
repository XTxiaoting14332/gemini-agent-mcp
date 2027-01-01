package security

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/gemini-mcp/client-go/internal/protocol"
)

const maxSymlinkResolveDepth = 40

type ResolvedPath struct {
	ResolvedPath  string
	WorkspaceRoot string
	Workspace     protocol.Workspace
	RelativePath  string
}

// ResolveRealPathSafe resolves symlinks on the nearest existing ancestor
// and re-attaches non-existent trailing path segments.
// Fails closed if a symlink or Windows junction/reparse point cannot be resolved.
func ResolveRealPathSafe(targetPath string) (string, error) {
	return resolveRealPathSafe(targetPath, 0)
}

func normalizeWindowsLinkTarget(linkTarget string) string {
	t := strings.TrimPrefix(linkTarget, `\??\`)
	if len(t) >= 6 && strings.HasPrefix(t, `\\?\`) && t[5] == ':' {
		t = t[4:]
	}
	return t
}

func resolveRealPathSafe(targetPath string, depth int) (string, error) {
	if depth > maxSymlinkResolveDepth {
		return "", fmt.Errorf("too many levels of symbolic links while resolving '%s'", targetPath)
	}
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

	// On Windows (Go 1.23+), NTFS junctions / mount points have ModeIrregular and are NOT
	// expanded by filepath.EvalSymlinks. Walk every existing component from root to cursor
	// and explicitly follow symlinks/junctions via os.Readlink.
	if runtime.GOOS == "windows" {
		if redirected, ok, err := expandFirstReparsePoint(cursor, missing); err != nil {
			return "", err
		} else if ok {
			return resolveRealPathSafe(redirected, depth+1)
		}
	}

	realBase := cursor
	if _, err := os.Lstat(cursor); err == nil {
		resolved, evalErr := filepath.EvalSymlinks(cursor)
		if evalErr == nil {
			realBase = resolved
		} else if isLink, _ := IsLinkOrJunction(cursor); isLink {
			// Dangling symlink or Windows junction/reparse point whose target does not exist
			// or is inaccessible. Never fall back to the raw link path inside the workspace.
			linkTarget, readErr := os.Readlink(cursor)
			if readErr != nil {
				return "", fmt.Errorf("failed to resolve symlink '%s': %w", cursor, evalErr)
			}
			if runtime.GOOS == "windows" {
				linkTarget = normalizeWindowsLinkTarget(linkTarget)
			}
			if !filepath.IsAbs(linkTarget) {
				linkTarget = filepath.Join(filepath.Dir(cursor), linkTarget)
			}
			parts := append([]string{linkTarget}, missing...)
			return resolveRealPathSafe(filepath.Join(parts...), depth+1)
		} else {
			return "", fmt.Errorf("failed to canonicalize path '%s': %w", cursor, evalErr)
		}
	}

	parts := append([]string{realBase}, missing...)
	return filepath.Join(parts...), nil
}

func expandFirstReparsePoint(existingPath string, trailing []string) (string, bool, error) {
	vol := filepath.VolumeName(existingPath)
	rest := strings.TrimPrefix(existingPath, vol)
	rest = strings.TrimLeft(rest, `\/`)
	if rest == "" {
		return "", false, nil
	}
	segs := strings.FieldsFunc(rest, func(r rune) bool { return r == '\\' || r == '/' })
	cur := vol + `\`
	for i, seg := range segs {
		cur = filepath.Join(cur, seg)
		info, err := os.Lstat(cur)
		if err != nil {
			return "", false, nil
		}
		if info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			isLink, tagErr := IsLinkOrJunction(cur)
			if tagErr != nil {
				return "", false, fmt.Errorf("failed to inspect reparse point '%s': %w", cur, tagErr)
			}
			if !isLink {
				// Non-redirecting reparse point (e.g. OneDrive Cloud Files placeholder).
				continue
			}
			linkTarget, readErr := os.Readlink(cur)
			if readErr != nil {
				return "", false, fmt.Errorf("failed to resolve reparse point '%s': %w", cur, readErr)
			}
			linkTarget = normalizeWindowsLinkTarget(linkTarget)
			if !filepath.IsAbs(linkTarget) {
				linkTarget = filepath.Join(filepath.Dir(cur), linkTarget)
			}
			parts := []string{linkTarget}
			if i+1 < len(segs) {
				parts = append(parts, segs[i+1:]...)
			}
			parts = append(parts, trailing...)
			return filepath.Join(parts...), true, nil
		}
	}
	return "", false, nil
}

func samePath(a, b string) bool {
	ca := filepath.Clean(a)
	cb := filepath.Clean(b)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

func relInsideRoot(root, candidate string) (string, bool) {
	rootClean := filepath.Clean(root)
	candClean := filepath.Clean(candidate)

	if runtime.GOOS == "windows" {
		relLower, err := filepath.Rel(strings.ToLower(rootClean), strings.ToLower(candClean))
		if err != nil {
			return "", false
		}
		if relLower == "." || relLower == "" {
			return ".", true
		}
		if !filepath.IsLocal(relLower) {
			return "", false
		}
		if relOrig, err := filepath.Rel(rootClean, candClean); err == nil && (relOrig == "." || filepath.IsLocal(relOrig)) {
			return relOrig, true
		}
		rootTrim := strings.TrimRight(rootClean, `\/`)
		if len(candClean) > len(rootTrim) && (candClean[len(rootTrim)] == '\\' || candClean[len(rootTrim)] == '/') {
			suffix := strings.TrimLeft(candClean[len(rootTrim)+1:], `\/`)
			if suffix == "" {
				return ".", true
			}
			if filepath.IsLocal(suffix) {
				return suffix, true
			}
		}
		return relLower, true
	}

	rel, err := filepath.Rel(rootClean, candClean)
	if err != nil {
		return "", false
	}
	if rel == "." || rel == "" {
		return ".", true
	}
	if !filepath.IsLocal(rel) {
		return "", false
	}
	return rel, true
}

func IsInsideRoot(candidate, root string) bool {
	_, ok := relInsideRoot(root, candidate)
	return ok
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
			if ws.ID == needle || ws.Name == needle || samePath(ws.Path, needle) {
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
		return &ResolvedPath{
			ResolvedPath:  realRoot,
			WorkspaceRoot: realRoot,
			Workspace:     *base,
			RelativePath:  ".",
		}, nil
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
		if rel, ok := relInsideRoot(realRoot, realCandidate); ok {
			return &ResolvedPath{
				ResolvedPath:  realCandidate,
				WorkspaceRoot: realRoot,
				Workspace:     ws,
				RelativePath:  filepath.ToSlash(rel),
			}, nil
		}
	}

	return nil, fmt.Errorf("Access denied: '%s' resolves outside enabled workspace boundaries. Enabled workspaces: %s", rawPath, wsHint)
}
