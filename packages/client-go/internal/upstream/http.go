package upstream

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gemini-mcp/client-go/internal/config"
)

type httpClient struct {
	endpoint  string
	headers   map[string]string
	client    *http.Client
	sessionMu sync.Mutex
	sessionID string
	nextID    atomic.Int64
}

func newHTTPClient(cfg config.UpstreamServerConfig) (*httpClient, error) {
	rawURL := strings.TrimSpace(cfg.URL)
	if rawURL == "" {
		return nil, errors.New("http MCP server requires 'url'")
	}
	if _, err := url.ParseRequestURI(rawURL); err != nil {
		return nil, fmt.Errorf("invalid HTTP MCP url %q: %w", rawURL, err)
	}

	transport := &http.Transport{
		Proxy: func(req *http.Request) (*url.URL, error) {
			host := req.URL.Hostname()
			if strings.EqualFold(host, "localhost") {
				return nil, nil
			}
			if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
				return nil, nil
			}
			return http.ProxyFromEnvironment(req)
		},
		DialContext: (&net.Dialer{
			Timeout:   10 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		MaxIdleConns: 10,
	}

	return &httpClient{
		endpoint: rawURL,
		headers:  cfg.Headers,
		client:   &http.Client{Transport: transport},
	}, nil
}

func parseSSEJSONRPC(body io.Reader, expectedID int64) (*rpcResponse, error) {
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)

	var dataLines []string
	var lastResp *rpcResponse

	flushEvent := func() {
		if len(dataLines) == 0 {
			return
		}
		payload := strings.Join(dataLines, "\n")
		dataLines = nil
		var msg rpcResponse
		if err := json.Unmarshal([]byte(payload), &msg); err != nil {
			return
		}
		if len(msg.Result) > 0 || msg.Error != nil {
			if idVal, err := parseJSONRPCID(msg.ID); err == nil && idVal == expectedID {
				copyMsg := msg
				lastResp = &copyMsg
			} else if lastResp == nil {
				copyMsg := msg
				lastResp = &copyMsg
			}
		}
	}

	for scanner.Scan() {
		line := scanner.Text()
		if line == "" {
			flushEvent()
			continue
		}
		if strings.HasPrefix(line, "data:") {
			dataLines = append(dataLines, strings.TrimSpace(strings.TrimPrefix(line, "data:")))
		}
	}
	flushEvent()

	if lastResp == nil {
		return nil, errors.New("no JSON-RPC response found in SSE stream")
	}
	return lastResp, nil
}

func (c *httpClient) postRPC(ctx context.Context, payload any, expectResponse bool, expectedID int64) (json.RawMessage, error) {
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	for k, v := range c.headers {
		req.Header.Set(k, v)
	}
	c.sessionMu.Lock()
	sid := c.sessionID
	c.sessionMu.Unlock()
	if sid != "" {
		req.Header.Set("Mcp-Session-Id", sid)
	}

	resp, err := c.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if newSid := strings.TrimSpace(resp.Header.Get("Mcp-Session-Id")); newSid != "" {
		c.sessionMu.Lock()
		c.sessionID = newSid
		c.sessionMu.Unlock()
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("HTTP MCP %d: %s", resp.StatusCode, strings.TrimSpace(string(errBody)))
	}
	if !expectResponse || resp.StatusCode == http.StatusAccepted || resp.StatusCode == http.StatusNoContent {
		return nil, nil
	}

	contentType := strings.ToLower(resp.Header.Get("Content-Type"))
	var rpcResp *rpcResponse
	if strings.Contains(contentType, "text/event-stream") {
		rpcResp, err = parseSSEJSONRPC(resp.Body, expectedID)
		if err != nil {
			return nil, err
		}
	} else {
		rawBody, err := io.ReadAll(io.LimitReader(resp.Body, 16*1024*1024))
		if err != nil {
			return nil, err
		}
		var parsed rpcResponse
		if err := json.Unmarshal(rawBody, &parsed); err != nil {
			return nil, fmt.Errorf("invalid JSON response from HTTP MCP: %w", err)
		}
		rpcResp = &parsed
	}

	if rpcResp.Error != nil {
		return nil, fmt.Errorf("MCP error %d: %s", rpcResp.Error.Code, rpcResp.Error.Message)
	}
	return rpcResp.Result, nil
}

func (c *httpClient) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	id := c.nextID.Add(1)
	return c.postRPC(ctx, rpcRequest{
		JSONRPC: "2.0",
		ID:      id,
		Method:  method,
		Params:  params,
	}, true, id)
}

func (c *httpClient) Initialize(ctx context.Context) error {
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
	_, _ = c.postRPC(ctx, map[string]any{
		"jsonrpc": "2.0",
		"method":  "notifications/initialized",
	}, false, 0)
	return nil
}

func (c *httpClient) ListTools(ctx context.Context) ([]rawToolDef, error) {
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

func (c *httpClient) CallTool(ctx context.Context, name string, args map[string]any) (any, error) {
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

func (c *httpClient) Close() error {
	c.client.CloseIdleConnections()
	return nil
}
