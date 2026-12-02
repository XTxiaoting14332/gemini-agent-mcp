package main

import (
	"bufio"
	"context"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/gemini-mcp/client-go/internal/config"
	"github.com/gemini-mcp/client-go/internal/ws"
)

func parseArgs(argv []string) (string, map[string]string, map[string]bool) {
	command := ""
	values := make(map[string]string)
	bools := make(map[string]bool)

	for i := 0; i < len(argv); i++ {
		arg := argv[i]
		if arg == "--help" || arg == "-h" {
			bools["help"] = true
		} else if strings.HasPrefix(arg, "--") {
			key := strings.TrimPrefix(arg, "--")
			if strings.Contains(key, "=") {
				parts := strings.SplitN(key, "=", 2)
				values[parts[0]] = parts[1]
			} else if i+1 < len(argv) && !strings.HasPrefix(argv[i+1], "--") {
				values[key] = argv[i+1]
				i++
			} else {
				bools[key] = true
			}
		} else if command == "" {
			command = arg
		}
	}
	return command, values, bools
}

func printHelp() {
	fmt.Print(`gemini-mcp - Lightweight Go relay agent for Gemini Remote MCP

Usage:
  gemini-mcp [init] [options]

Commands:
  (default)   Connect to the Gateway server (prompts interactively on first run if unconfigured)
  init        Write/update the local config file and exit without connecting

Options:
  --config <path>     Path to config JSON (default: ~/.gemini-mcp/config.json)
  --url <url>         Server URL (or env GEMINI_MCP_URL)
  --token <token>     Client registration token (or env GEMINI_MCP_CLIENT_TOKEN)
  --device-id <id>    Explicit unique device ID (auto-generated & saved if omitted)
  --name <label>      Display name for this device (defaults to hostname)
  --save              Persist CLI --url / --token / --name overrides into config file
  --help              Show this help message
`)
}

func isInteractiveTTY() bool {
	inInfo, err1 := os.Stdin.Stat()
	outInfo, err2 := os.Stdout.Stat()
	if err1 != nil || err2 != nil {
		return false
	}
	return (inInfo.Mode()&os.ModeCharDevice) != 0 && (outInfo.Mode()&os.ModeCharDevice) != 0
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func main() {
	command, values, bools := parseArgs(os.Args[1:])
	if bools["help"] {
		printHelp()
		return
	}

	defaultCfg, err := config.DefaultConfigPath()
	if err != nil {
		fmt.Fprintf(os.Stderr, "[gemini-mcp] Failed to resolve home dir: %v\n", err)
		os.Exit(1)
	}

	configPath, err := filepath.Abs(firstNonEmpty(values["config"], os.Getenv("GEMINI_MCP_CONFIG"), defaultCfg))
	if err != nil {
		fmt.Fprintf(os.Stderr, "[gemini-mcp] Invalid config path: %v\n", err)
		os.Exit(1)
	}

	fileConfig, fileExists := config.LoadConfig(configPath)
	hostname, _ := os.Hostname()
	if hostname == "" {
		hostname = "workstation"
	}

	serverURL := firstNonEmpty(values["url"], os.Getenv("GEMINI_MCP_URL"), fileConfig.ServerURL)
	clientToken := firstNonEmpty(values["token"], os.Getenv("GEMINI_MCP_CLIENT_TOKEN"), fileConfig.ClientToken)
	deviceID := firstNonEmpty(values["device-id"], os.Getenv("GEMINI_MCP_DEVICE_ID"), fileConfig.DeviceID)
	if deviceID == "" {
		deviceID = config.GenerateDeviceID()
	}
	deviceName := firstNonEmpty(values["name"], os.Getenv("GEMINI_MCP_CLIENT_NAME"), fileConfig.DeviceName, hostname)

	prompted := false
	if (serverURL == "" || clientToken == "") && isInteractiveTTY() {
		reader := bufio.NewReader(os.Stdin)
		fmt.Println("\nFirst-time setup for Gemini MCP Client:")
		if serverURL == "" {
			fmt.Print("Server URL (e.g. https://your-gateway.example.com): ")
			line, _ := reader.ReadString('\n')
			serverURL = strings.TrimSpace(line)
		}
		if clientToken == "" {
			fmt.Print("Client Token (from WebUI Settings): ")
			line, _ := reader.ReadString('\n')
			clientToken = strings.TrimSpace(line)
		}
		fmt.Printf("Device Name [%s]: ", deviceName)
		line, _ := reader.ReadString('\n')
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			deviceName = trimmed
		}
		prompted = true
	}

	shouldSave := command == "init" || bools["save"] || !fileExists || prompted

	if serverURL == "" || clientToken == "" {
		fmt.Fprintf(os.Stderr, "Error: Missing serverUrl or clientToken.\nPass --url and --token, or configure them in %s.\n\n", configPath)
		printHelp()
		os.Exit(1)
	}

	if shouldSave {
		nextCfg := fileConfig
		nextCfg.ServerURL = serverURL
		nextCfg.ClientToken = clientToken
		nextCfg.DeviceID = deviceID
		nextCfg.DeviceName = deviceName
		nextCfg.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
		if err := config.SaveConfig(configPath, nextCfg); err != nil {
			fmt.Fprintf(os.Stderr, "[gemini-mcp] Failed to save config: %v\n", err)
			os.Exit(1)
		}
		fmt.Printf("[gemini-mcp] Saved configuration to %s\n", configPath)
	}

	if command == "init" {
		fmt.Printf("[gemini-mcp] Initialized deviceId=%s. Run without 'init' to connect.\n", deviceID)
		return
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	client := ws.NewClient(ws.Options{
		URL:                  serverURL,
		Token:                clientToken,
		DeviceID:             deviceID,
		Name:                 deviceName,
		ConfigPath:           configPath,
		SaveConnectionFields: shouldSave,
	})
	client.Run(ctx)
	fmt.Println("\n[gemini-mcp] Shutdown complete.")
}
