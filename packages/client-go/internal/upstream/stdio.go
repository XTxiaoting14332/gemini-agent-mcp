package upstream

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/gemini-mcp/client-go/internal/config"
)

type stdioClient struct {
	cmd            *exec.Cmd
	cancelProc     context.CancelFunc
	stdin          io.WriteCloser
	writeMu        sync.Mutex
	pendingMu      sync.Mutex
	pending        map[int64]chan rpcResponse
	nextID         atomic.Int64
	closed         atomic.Bool
	onToolsChanged func()
}

func newStdioClient(cfg config.UpstreamServerConfig, onToolsChanged func()) (*stdioClient, error) {
	if strings.TrimSpace(cfg.Command) == "" {
		return nil, errors.New("stdio MCP server requires 'command'")
	}
	procCtx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(procCtx, cfg.Command, cfg.Args...)
	configureStdioProc(cmd)
	if strings.TrimSpace(cfg.Cwd) != "" {
		cmd.Dir = cfg.Cwd
	}
	if len(cfg.Env) > 0 {
		env := os.Environ()
		for k, v := range cfg.Env {
			env = append(env, k+"="+v)
		}
		cmd.Env = env
	}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		return nil, err
	}
	cmd.Stderr = io.Discard

	if err := cmd.Start(); err != nil {
		cancel()
		return nil, fmt.Errorf("failed to start stdio MCP %q: %w", cfg.Command, err)
	}

	c := &stdioClient{
		cmd:            cmd,
		cancelProc:     cancel,
		stdin:          stdin,
		pending:        make(map[int64]chan rpcResponse),
		onToolsChanged: onToolsChanged,
	}

	go c.readLoop(stdout)
	go func() {
		_ = cmd.Wait()
		c.failAllPending("stdio MCP process closed")
	}()
	return c, nil
}

func (c *stdioClient) failAllPending(msg string) {
	c.closed.Store(true)
	c.pendingMu.Lock()
	defer c.pendingMu.Unlock()
	for id, ch := range c.pending {
		ch <- rpcResponse{
			Error: &struct {
				Code    int    `json:"code"`
				Message string `json:"message"`
			}{Code: -32000, Message: msg},
		}
		close(ch)
		delete(c.pending, id)
	}
}

func (c *stdioClient) readLoop(stdout io.Reader) {
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var msg rpcResponse
		if err := json.Unmarshal([]byte(line), &msg); err != nil {
			continue
		}
		if len(msg.ID) == 0 || string(msg.ID) == "null" {
			if msg.Method == "notifications/tools/list_changed" && c.onToolsChanged != nil {
				c.onToolsChanged()
			}
			continue
		}
		idVal, err := parseJSONRPCID(msg.ID)
		if err != nil {
			continue
		}
		c.pendingMu.Lock()
		ch := c.pending[idVal]
		if ch != nil {
			delete(c.pending, idVal)
		}
		c.pendingMu.Unlock()
		if ch != nil {
			ch <- msg
			close(ch)
		}
	}
	c.failAllPending("stdio MCP stream closed")
}

func parseJSONRPCID(raw json.RawMessage) (int64, error) {
	var n int64
	if err := json.Unmarshal(raw, &n); err == nil {
		return n, nil
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return strconv.ParseInt(s, 10, 64)
	}
	return 0, errors.New("unsupported JSON-RPC id")
}

func (c *stdioClient) writeMsg(msg any) error {
	data, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed.Load() {
		return errors.New("stdio MCP process closed")
	}
	_, err = c.stdin.Write(data)
	return err
}

func (c *stdioClient) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	id := c.nextID.Add(1)
	ch := make(chan rpcResponse, 1)
	c.pendingMu.Lock()
	c.pending[id] = ch
	c.pendingMu.Unlock()

	if err := c.writeMsg(rpcRequest{JSONRPC: "2.0", ID: id, Method: method, Params: params}); err != nil {
		c.pendingMu.Lock()
		delete(c.pending, id)
		c.pendingMu.Unlock()
		return nil, err
	}

	select {
	case <-ctx.Done():
		c.pendingMu.Lock()
		delete(c.pending, id)
		c.pendingMu.Unlock()
		return nil, ctx.Err()
	case resp := <-ch:
		if resp.Error != nil {
			return nil, fmt.Errorf("MCP error %d: %s", resp.Error.Code, resp.Error.Message)
		}
		return resp.Result, nil
	}
}

func (c *stdioClient) Initialize(ctx context.Context) error {
	_, err := c.call(ctx, "initialize", map[string]any{
		"protocolVersion": upstreamProtocolVersion,
		"capabilities":    map[string]any{},
		"clientInfo": map[string]any{
			"name":    "gemini-mcp-client-go",
			"version": "1.0.0",
		},
	})
	if err != nil {
		return err
	}
	_ = c.writeMsg(map[string]any{
		"jsonrpc": "2.0",
		"method":  "notifications/initialized",
	})
	return nil
}

func (c *stdioClient) ListTools(ctx context.Context) ([]rawToolDef, error) {
	var all []rawToolDef
	cursor := ""
	for page := 0; page < maxListPages; page++ {
		params := map[string]any{}
		if cursor != "" {
			params["cursor"] = cursor
		}
		raw, err := c.call(ctx, "tools/list", params)
		if err != nil {
			return nil, err
		}
		var parsed rawToolListResult
		if err := json.Unmarshal(raw, &parsed); err != nil {
			return nil, err
		}
		for _, t := range parsed.Tools {
			if strings.TrimSpace(t.Name) != "" {
				all = append(all, rawToolDef{
					Name:        t.Name,
					Description: t.Description,
					InputSchema: t.InputSchema,
				})
			}
		}
		if parsed.NextCursor == "" {
			break
		}
		cursor = parsed.NextCursor
	}
	return all, nil
}

func (c *stdioClient) CallTool(ctx context.Context, name string, args map[string]any) (any, error) {
	if args == nil {
		args = map[string]any{}
	}
	raw, err := c.call(ctx, "tools/call", map[string]any{
		"name":      name,
		"arguments": args,
	})
	if err != nil {
		return nil, err
	}
	var out any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (c *stdioClient) Close() error {
	c.closed.Store(true)
	_ = c.stdin.Close()
	c.cancelProc()
	return nil
}
