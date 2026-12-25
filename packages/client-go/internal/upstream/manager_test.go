package upstream

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gemini-mcp/client-go/internal/config"
	"github.com/gemini-mcp/client-go/internal/protocol"
)

func TestHelperStdioMCP(t *testing.T) {
	if os.Getenv("GO_WANT_HELPER_STDIO_MCP") != "1" {
		return
	}
	var listCount atomic.Int32
	writeLine := func(v any) {
		b, _ := json.Marshal(v)
		fmt.Println(string(b))
	}

	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		var req map[string]any
		if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
			continue
		}
		method, _ := req["method"].(string)
		id := req["id"]
		switch method {
		case "initialize":
			writeLine(map[string]any{
				"jsonrpc": "2.0",
				"id":      id,
				"result": map[string]any{
					"protocolVersion": "2025-11-25",
					"capabilities":    map[string]any{"tools": map[string]any{"listChanged": true}},
					"serverInfo":      map[string]any{"name": "helper-stdio", "version": "1.0.0"},
				},
			})
		case "tools/list":
			n := listCount.Add(1)
			tools := []map[string]any{
				{
					"name":        "echo",
					"description": "Echo input",
					"inputSchema": map[string]any{"type": "object", "properties": map[string]any{"text": map[string]any{"type": "string"}}},
				},
			}
			if n >= 2 {
				tools = append(tools, map[string]any{
					"name":        "added_later",
					"description": "Dynamically added tool",
					"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
				})
			}
			writeLine(map[string]any{
				"jsonrpc": "2.0",
				"id":      id,
				"result":  map[string]any{"tools": tools},
			})
		case "tools/call":
			params, _ := req["params"].(map[string]any)
			args, _ := params["arguments"].(map[string]any)
			text, _ := args["text"].(string)
			writeLine(map[string]any{
				"jsonrpc": "2.0",
				"id":      id,
				"result": map[string]any{
					"content": []map[string]any{{"type": "text", "text": "stdio:" + text}},
				},
			})
			if text == "trigger_refresh" {
				writeLine(map[string]any{
					"jsonrpc": "2.0",
					"method":  "notifications/tools/list_changed",
				})
			}
		}
	}
	os.Exit(0)
}

func TestStdioUpstreamManagerAndListChanged(t *testing.T) {
	mgr := NewManager(map[string]config.UpstreamServerConfig{
		"local.db": {
			Transport: "stdio",
			Command:   os.Args[0],
			Args:      []string{"-test.run=TestHelperStdioMCP"},
			Env:       map[string]string{"GO_WANT_HELPER_STDIO_MCP": "1"},
		},
	})
	defer mgr.Close()

	updatedCh := make(chan []protocol.UpstreamServerSnapshot, 4)
	mgr.SetOnToolsChanged(func(snaps []protocol.UpstreamServerSnapshot) {
		updatedCh <- snaps
	})

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	snaps := mgr.RefreshAll(ctx)
	if len(snaps) != 1 || snaps[0].Status != "connected" {
		t.Fatalf("expected connected snapshot, got %+v", snaps)
	}
	if len(snaps[0].Tools) != 1 || snaps[0].Tools[0].Name != "local_db__echo" {
		t.Fatalf("unexpected tools: %+v", snaps[0].Tools)
	}

	res, err := mgr.CallTool(ctx, "local.db", "echo", map[string]any{"text": "trigger_refresh"})
	if err != nil {
		t.Fatalf("CallTool failed: %v", err)
	}
	raw, _ := json.Marshal(res)
	if !strings.Contains(string(raw), "stdio:trigger_refresh") {
		t.Fatalf("unexpected CallTool result: %s", string(raw))
	}

	select {
	case updated := <-updatedCh:
		if len(updated[0].Tools) != 2 {
			t.Fatalf("expected 2 tools after list_changed, got %+v", updated[0].Tools)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for notifications/tools/list_changed refresh")
	}
}

func TestHTTPUpstreamJSONAndSSE(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		method, _ := req["method"].(string)
		id := req["id"]
		w.Header().Set("Mcp-Session-Id", "sess-123")
		if id == nil {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		switch method {
		case "initialize":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      id,
				"result":  map[string]any{"protocolVersion": "2025-11-25"},
			})
		case "tools/list":
			w.Header().Set("Content-Type", "text/event-stream")
			payload, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      id,
				"result": map[string]any{
					"tools": []map[string]any{
						{
							"name":        "greet",
							"description": "Greet via HTTP SSE",
							"inputSchema": map[string]any{"type": "object", "properties": map[string]any{"name": map[string]any{"type": "string"}}},
						},
					},
				},
			})
			_, _ = fmt.Fprintf(w, "event: message\ndata: %s\n\n", string(payload))
		case "tools/call":
			if r.Header.Get("Mcp-Session-Id") != "sess-123" {
				http.Error(w, "missing session id", 400)
				return
			}
			params, _ := req["params"].(map[string]any)
			args, _ := params["arguments"].(map[string]any)
			name, _ := args["name"].(string)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      id,
				"result": map[string]any{
					"content": []map[string]any{{"type": "text", "text": "hello " + name}},
				},
			})
		}
	}))
	defer srv.Close()

	mgr := NewManager(map[string]config.UpstreamServerConfig{
		"mock": {
			Transport: "http",
			URL:       srv.URL,
		},
	})
	defer mgr.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	snaps := mgr.RefreshAll(ctx)
	if len(snaps) != 1 || snaps[0].Status != "connected" || snaps[0].Tools[0].Name != "mock__greet" {
		t.Fatalf("unexpected HTTP snapshots: %+v", snaps)
	}
	res, err := mgr.CallTool(ctx, "mock", "greet", map[string]any{"name": "gemini"})
	if err != nil {
		t.Fatalf("HTTP CallTool failed: %v", err)
	}
	raw, _ := json.Marshal(res)
	if !strings.Contains(string(raw), "hello gemini") {
		t.Fatalf("unexpected HTTP CallTool result: %s", string(raw))
	}
}
