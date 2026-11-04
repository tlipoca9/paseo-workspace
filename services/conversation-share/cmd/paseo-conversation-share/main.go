package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"paseo-conversation-share/internal/share"
)

var version = "dev"

func main() {
	if err := run(os.Args[1:]); err != nil {
		slog.Error("paseo-conversation-share", "error", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 0 || args[0] == "help" || args[0] == "--help" {
		fmt.Println("Usage: paseo-conversation-share <serve|token|version> [options]\nRun serve --help for server options; token --data-dir ./data prints the management token.")
		return nil
	}
	if args[0] == "version" {
		fmt.Println(version)
		return nil
	}
	if args[0] != "serve" && args[0] != "token" {
		return fmt.Errorf("unknown command %q", args[0])
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	dataDir := flags.String("data-dir", "./data", "persistent database and token directory")
	var listen, publicURL *string
	var retention *time.Duration
	if args[0] == "serve" {
		listen = flags.String("listen", ":8080", "HTTP listen address")
		publicURL = flags.String("public-url", "http://localhost:8080", "external HTTP(S) origin used in share links")
		retention = flags.Duration("idle-retention", 7*24*time.Hour, "remove shares after this duration without a page visit")
	}
	if err := flags.Parse(args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if flags.NArg() > 0 {
		return fmt.Errorf("unexpected argument: %s", flags.Arg(0))
	}
	if args[0] == "token" {
		token, err := loadToken(*dataDir, false)
		if err == nil {
			fmt.Println(token)
		}
		return err
	}
	if *retention < time.Second {
		return errors.New("idle-retention must be at least 1s")
	}
	if err := os.MkdirAll(*dataDir, 0o700); err != nil {
		return err
	}
	token, err := loadToken(*dataDir, true)
	if err != nil {
		return err
	}
	store, err := share.OpenStore(filepath.Join(*dataDir, "shares.db"), *retention)
	if err != nil {
		return err
	}
	defer store.Close()
	app, err := share.NewServer(store, *publicURL, token, version)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if _, err := store.Purge(ctx); err != nil {
		return fmt.Errorf("purge inactive shares: %w", err)
	}
	listener, err := net.Listen("tcp", *listen)
	if err != nil {
		return err
	}
	server := &http.Server{Handler: app.Handler(), ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout: 5 * time.Minute, WriteTimeout: 6 * time.Minute,
		IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10}
	serveErr := make(chan error, 1)
	go func() { serveErr <- server.Serve(listener) }()
	slog.Info("share server ready", "listen", listener.Addr(), "publicURL", *publicURL, "idleRetention", *retention)
	if os.Getenv("PASEO_CONVERSATION_SHARE_TOKEN") == "" {
		slog.Info("management token is stored locally; use the token command to display it", "file", filepath.Join(*dataDir, "token"))
	}
	ticker := time.NewTicker(min(time.Minute, *retention))
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			err := server.Shutdown(shutdown)
			cancel()
			if err != nil {
				_ = server.Close()
			}
			return err
		case err := <-serveErr:
			if errors.Is(err, http.ErrServerClosed) {
				return nil
			}
			return err
		case <-ticker.C:
			if count, err := store.Purge(ctx); err != nil {
				slog.Error("inactive share cleanup failed", "error", err)
			} else if count > 0 {
				slog.Info("removed inactive shares", "count", count)
			}
		}
	}
}

func loadToken(dataDir string, create bool) (string, error) {
	if value := os.Getenv("PASEO_CONVERSATION_SHARE_TOKEN"); value != "" {
		return value, nil
	}
	path := filepath.Join(dataDir, "token")
	if data, err := os.ReadFile(path); err == nil {
		return strings.TrimSpace(string(data)), nil
	} else if !errors.Is(err, os.ErrNotExist) || !create {
		return "", err
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", err
	}
	token := share.RandomToken()
	_, writeErr := fmt.Fprintln(file, token)
	closeErr := file.Close()
	return token, errors.Join(writeErr, closeErr)
}
