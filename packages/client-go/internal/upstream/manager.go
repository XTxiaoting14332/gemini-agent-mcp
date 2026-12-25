package upstream

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gemini-mcp/client-go/internal/config"
	"github.com/gemini-mcp/client-go/internal/protocol"
)

const (
	upstreamProtocolVersion = "2025-11-25"
	maxListPages            = 10
)

var nonNameCharsRe = regexp.MustCompile(`[^a-zA-Z0-9_-]+`)

func sanitizePrefix(name string) string {
	s := nonNameCharsRe.ReplaceAllString(strings.TrimSpace(name), "_")
	s = strings.Trim(s, "_")
	if s == "" {
		return "mcp"
	}
	return s
}

type rpcRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      int64  `json:"id,omitempty"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error,omitempty"`
}

type rawToolListResult struct {
	Tools []struct {
		Name        string         `json:"name"`
		Description string         `json:"description"`
		InputSchema map[string]any `json:"inputSchema"`
	} `json:"tools"`
	NextCursor string `json:"nextCursor"`
}

type upstreamClient interface {
	Initialize(ctx context.Context) error
	ListTools(ctx context.Context) ([]rawToolDef, error)
	CallTool(ctx context.Context, name string, args map[string]any) (any, error)
	Close() error
}

type rawToolDef struct {
	Name        string
	Description string
	InputSchema map[string]any
}

type serverEntry struct {
	name            string
	prefix          string
	transport       string
	cfg             config.UpstreamServerConfig
	enabled         bool
	requireApproval bool

	mu     sync.Mutex
	client upstreamClient
	status string
	errMsg string
	tools  []protocol.UpstreamToolSummary
}

func (e *serverEntry) snapshot() protocol.UpstreamServerSnapshot {
	e.mu.Lock()
	defer e.mu.Unlock()
	toolsCopy := make([]protocol.UpstreamToolSummary, len(e.tools))
	copy(toolsCopy, e.tools)
	return protocol.UpstreamServerSnapshot{
		Name:            e.name,
		Transport:       e.transport,
		Enabled:         e.enabled,
		RequireApproval: e.requireApproval,
		Status:          e.status,
		Error:           e.errMsg,
		Tools:           toolsCopy,
	}
}

type Manager struct {
	mu             sync.RWMutex
	entries        map[string]*serverEntry
	order          []string
	onToolsChanged func([]protocol.UpstreamServerSnapshot)
}

func NewManager(servers map[string]config.UpstreamServerConfig) *Manager {
	m := &Manager{
		entries: make(map[string]*serverEntry, len(servers)),
	}
	names := make([]string, 0, len(servers))
	for name := range servers {
		if strings.TrimSpace(name) != "" {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	for _, name := range names {
		cfg := servers[name]
		transport := strings.ToLower(strings.TrimSpace(cfg.Transport))
		if transport == "" {
			if strings.TrimSpace(cfg.URL) != "" {
				transport = "http"
			} else {
				transport = "stdio"
			}
		}
		if transport != "http" {
			transport = "stdio"
		}
		enabled := true
		if cfg.Enabled != nil {
			enabled = *cfg.Enabled
		}
		requireApproval := false
		if cfg.RequireApproval != nil {
			requireApproval = *cfg.RequireApproval
		}
		status := "connecting"
		if !enabled {
			status = "disabled"
		}
		m.entries[name] = &serverEntry{
			name:            name,
			prefix:          sanitizePrefix(name),
			transport:       transport,
			cfg:             cfg,
			enabled:         enabled,
			requireApproval: requireApproval,
			status:          status,
			tools:           []protocol.UpstreamToolSummary{},
		}
		m.order = append(m.order, name)
	}
	return m
}

func (m *Manager) HasServers() bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return len(m.order) > 0
}

func (m *Manager) SetOnToolsChanged(fn func([]protocol.UpstreamServerSnapshot)) {
	m.mu.Lock()
	m.onToolsChanged = fn
	m.mu.Unlock()
}

func (m *Manager) emitToolsChanged() {
	m.mu.RLock()
	fn := m.onToolsChanged
	m.mu.RUnlock()
	if fn != nil {
		fn(m.Snapshots())
	}
}

func (m *Manager) Snapshots() []protocol.UpstreamServerSnapshot {
	m.mu.RLock()
	order := append([]string(nil), m.order...)
	entries := make([]*serverEntry, 0, len(order))
	for _, name := range order {
		if e := m.entries[name]; e != nil {
			entries = append(entries, e)
		}
	}
	m.mu.RUnlock()

	out := make([]protocol.UpstreamServerSnapshot, 0, len(entries))
	for _, e := range entries {
		out = append(out, e.snapshot())
	}
	return out
}

func (m *Manager) connectAndList(ctx context.Context, e *serverEntry) error {
	if !e.enabled {
		e.mu.Lock()
		e.status = "disabled"
		e.errMsg = ""
		e.tools = []protocol.UpstreamToolSummary{}
		e.mu.Unlock()
		return nil
	}

	e.mu.Lock()
	client := e.client
	e.mu.Unlock()

	if client == nil {
		var err error
		if e.transport == "http" {
			client, err = newHTTPClient(e.cfg)
		} else {
			client, err = newStdioClient(e.cfg, func() {
				go func() {
					refreshCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
					defer cancel()
					_ = m.refreshEntryTools(refreshCtx, e)
					m.emitToolsChanged()
				}()
			})
		}
		if err != nil {
			e.mu.Lock()
			e.status = "error"
			e.errMsg = err.Error()
			e.mu.Unlock()
			return err
		}

		initCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		err = client.Initialize(initCtx)
		cancel()
		if err != nil {
			_ = client.Close()
			e.mu.Lock()
			e.status = "error"
			e.errMsg = err.Error()
			e.mu.Unlock()
			return err
		}

		e.mu.Lock()
		e.client = client
		e.mu.Unlock()
	}

	return m.refreshEntryTools(ctx, e)
}

func (m *Manager) refreshEntryTools(ctx context.Context, e *serverEntry) error {
	e.mu.Lock()
	client := e.client
	e.mu.Unlock()
	if client == nil {
		return fmt.Errorf("upstream server %q is not connected", e.name)
	}

	listCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	rawTools, err := client.ListTools(listCtx)
	cancel()
	if err != nil {
		e.mu.Lock()
		e.status = "error"
		e.errMsg = err.Error()
		e.mu.Unlock()
		return err
	}

	summaries := make([]protocol.UpstreamToolSummary, 0, len(rawTools))
	for _, t := range rawTools {
		schema := t.InputSchema
		if schema == nil {
			schema = map[string]any{"type": "object", "properties": map[string]any{}}
		}
		desc := strings.TrimSpace(t.Description)
		if desc == "" {
			desc = fmt.Sprintf("[MCP: %s] %s", e.name, t.Name)
		} else {
			desc = fmt.Sprintf("[MCP: %s] %s", e.name, desc)
		}
		summaries = append(summaries, protocol.UpstreamToolSummary{
			Name:         fmt.Sprintf("%s__%s", e.prefix, t.Name),
			OriginalName: t.Name,
			Description:  desc,
			InputSchema:  schema,
		})
	}

	e.mu.Lock()
	e.status = "connected"
	e.errMsg = ""
	e.tools = summaries
	e.mu.Unlock()
	return nil
}

func (m *Manager) RefreshAll(ctx context.Context) []protocol.UpstreamServerSnapshot {
	m.mu.RLock()
	order := append([]string(nil), m.order...)
	entries := make([]*serverEntry, 0, len(order))
	for _, name := range order {
		if e := m.entries[name]; e != nil {
			entries = append(entries, e)
		}
	}
	m.mu.RUnlock()

	var wg sync.WaitGroup
	for _, e := range entries {
		wg.Add(1)
		go func(entry *serverEntry) {
			defer wg.Done()
			_ = m.connectAndList(ctx, entry)
		}(e)
	}
	wg.Wait()
	return m.Snapshots()
}

func (m *Manager) CallTool(ctx context.Context, serverName, originalToolName string, args map[string]any) (any, error) {
	m.mu.RLock()
	e := m.entries[serverName]
	m.mu.RUnlock()
	if e == nil {
		return nil, fmt.Errorf("upstream MCP server %q not found", serverName)
	}
	if !e.enabled {
		return nil, fmt.Errorf("upstream MCP server %q is disabled", serverName)
	}

	e.mu.Lock()
	client := e.client
	e.mu.Unlock()
	if client == nil {
		if err := m.connectAndList(ctx, e); err != nil {
			return nil, err
		}
		e.mu.Lock()
		client = e.client
		e.mu.Unlock()
	}

	res, err := client.CallTool(ctx, originalToolName, args)
	if err != nil {
		// For stdio crashes, try one lazy reconnect + retry
		if e.transport == "stdio" && strings.Contains(err.Error(), "closed") {
			e.mu.Lock()
			if e.client == client {
				_ = e.client.Close()
				e.client = nil
			}
			e.mu.Unlock()
			if reconnErr := m.connectAndList(ctx, e); reconnErr == nil {
				e.mu.Lock()
				nextClient := e.client
				e.mu.Unlock()
				if nextClient != nil {
					return nextClient.CallTool(ctx, originalToolName, args)
				}
			}
		}
		return nil, err
	}
	return res, nil
}

func (m *Manager) Close() {
	m.mu.RLock()
	entries := make([]*serverEntry, 0, len(m.entries))
	for _, e := range m.entries {
		entries = append(entries, e)
	}
	m.mu.RUnlock()

	for _, e := range entries {
		e.mu.Lock()
		c := e.client
		e.client = nil
		e.mu.Unlock()
		if c != nil {
			_ = c.Close()
		}
	}
}
