// Command antares is the Antares backend: API, static bundle and SQLite.
package main

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/raufimusaddiq/antares/internal/auth"
	"github.com/raufimusaddiq/antares/internal/blog"
	"github.com/raufimusaddiq/antares/internal/chat"
	"github.com/raufimusaddiq/antares/internal/config"
	"github.com/raufimusaddiq/antares/internal/kenari"
	"github.com/raufimusaddiq/antares/internal/literouter"
	"github.com/raufimusaddiq/antares/internal/modelpolicy"
	"github.com/raufimusaddiq/antares/internal/nouride"
	"github.com/raufimusaddiq/antares/internal/push"
	"github.com/raufimusaddiq/antares/internal/redact"
	"github.com/raufimusaddiq/antares/internal/secrets"
	"github.com/raufimusaddiq/antares/internal/server"
	"github.com/raufimusaddiq/antares/internal/store"
	"github.com/raufimusaddiq/antares/internal/tenant"
	"github.com/raufimusaddiq/antares/internal/writing"
)

func main() {
	if len(os.Args) == 2 && os.Args[1] == "healthcheck" {
		addr := os.Getenv("ANTARES_ADDR")
		if addr == "" {
			addr = ":8080"
		}
		if err := healthcheck(context.Background(), addr); err != nil {
			log.Fatal(err)
		}
		return
	}
	if isAdminCmd(os.Args) {
		if err := runAdminCmd(context.Background(), os.Args, os.Getenv, os.Stdout, redact.Writer(os.Stderr)); err != nil { // stdout: `backup -` streams the database there, raw
			log.Fatal(err)
		}
		return
	}
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	// Every log line leaves through the redactor (#114): a session cookie, bearer token, JWT or provider key that ends
	// up in a message is replaced before it is written.
	log.SetOutput(redact.Writer(os.Stderr))
	cfg, err := config.Load(os.Getenv)
	if err != nil {
		return err
	}
	// Prove the master key is usable now, not at the first credential write.
	// A bad key refuses startup: running without it would only defer the failure.
	box, err := secrets.New(cfg.SecretKey)
	if err != nil {
		return err
	}
	db, err := store.Open(cfg.DBPath)
	if err != nil {
		return err
	}
	defer db.Close()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	applied, err := store.Migrate(ctx, db, store.Migrations())
	if err != nil {
		return err
	}
	log.Printf("migrations applied: %v", applied)

	if cfg.BootstrapAdmin() {
		created, err := store.BootstrapAdmin(ctx, db, cfg.AdminIssuer, cfg.AdminSub, cfg.AdminEmail, time.Now())
		if err != nil {
			return err
		}
		log.Printf("admin bootstrap: created=%v", created)
	}

	set, err := store.LoadMigrations(store.Migrations())
	if err != nil {
		return err
	}
	// Log readiness transitions, not every probe: a proxy health check would
	// otherwise write a line every few seconds for as long as the DB is down.
	var wasReady atomic.Bool
	wasReady.Store(true)
	ready := func(ctx context.Context) error {
		err := store.SchemaCurrent(ctx, db, set)
		if ok := err == nil; wasReady.Swap(ok) != ok {
			if ok {
				log.Printf("readyz: recovered")
			} else {
				log.Printf("readyz: not ready: %v", err)
			}
		}
		return err
	}
	helper, err := nouride.NewHelper(cfg.ProvisionerURL, string(cfg.ProvisionerToken), nil)
	if err != nil {
		return err
	}
	verifier, err := nouride.NewVerifier(cfg.NourideContainerPrefix, cfg.TenantToolsets, nil)
	if err != nil {
		return err
	}
	tenants, err := tenant.New(tenant.Options{DB: db, Box: box, Helper: helper, Verifier: verifier,
		ToolPolicy:  func(ctx context.Context) ([]string, string, error) { return store.TenantToolPolicy(ctx, db) },
		MediaModels: func(ctx context.Context) (string, string, error) { return store.TenantMediaModels(ctx, db) }})
	if err != nil {
		return err
	}
	// Deferred after db.Close above, so it runs first: in-flight provisioning
	// is cancelled and drained before the database closes.
	defer tenants.Close()
	go tenants.Run(ctx)

	// A run that was in flight when the last process stopped has no worker now.
	// Record that before serving: RUNNING becomes DISCONNECTED (resumable),
	// PENDING becomes FAILED (never replayed).
	if d, f, err := store.RecoverRuns(ctx, db, time.Now()); err != nil {
		return err
	} else if d+f > 0 {
		log.Printf("runs recovered: disconnected=%d failed=%d", d, f)
	}
	nourideClient := nouride.NewClient(nouride.ClientOptions{ContainerPrefix: cfg.NourideContainerPrefix})
	var mediaSource chat.MediaSource
	var mediaSync auth.MediaModelsSync
	if cfg.MediaMCPConfigured() {
		mc, err := nouride.NewMediaClient(cfg.MediaMCPURL, string(cfg.MediaMCPInternalToken), nil)
		if err != nil {
			return err
		}
		mediaSource = mc
		mediaSync = mc
		if img, vid, err := store.TenantMediaModels(ctx, db); err == nil && (img != "" || vid != "") {
			sctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			if _, err := mc.SetModels(sctx, img, vid); err != nil {
				log.Printf("media-mcp: initial model sync deferred: %v", err)
			}
			cancel()
		}
	}
	var vapid *push.VAPID
	if cfg.PushConfigured() {
		if vapid, err = push.NewVAPID(cfg.VAPIDPrivateKey, cfg.VAPIDSubject); err != nil {
			return err
		}
	}
	pusher, err := push.New(push.Options{DB: db, Box: box, VAPID: vapid})
	if err != nil {
		return err
	}
	defer pusher.Close()           // after chats.Close below has stopped the workers that call it
	var titler chat.Titler         // without a key, a chat's title is its first words
	var summarizer chat.Summarizer // and a shared picture is the whole answer
	chatCat := kenari.NewWithAuth(cfg.ModelsURL, string(cfg.ModelsAPIKey), nil)
	var usageGateway *literouter.Client
	if cfg.ModelsURL != kenari.DefaultURL {
		base := strings.TrimSuffix(strings.TrimRight(cfg.ModelsURL, "/"), "/models")
		usageGateway = literouter.New(base, cfg.ModelsAPIKey, nil)
	}
	var mediaCat auth.ModelCatalogue
	if cfg.ModelsURL != kenari.DefaultURL {
		mediaCat = kenari.New(kenari.DefaultURL, nil)
	}
	if len(cfg.TitleAPIKey) > 0 {
		m := &chat.TitleModel{URL: cfg.TitleBaseURL, Key: string(cfg.TitleAPIKey), Model: cfg.TitleModel,
			// The administrator's default for summaries and titles, when usable; a switched-off model makes no call.
			Pick: func(ctx context.Context, configured string) (string, bool) {
				return modelpolicy.Pick(ctx, db, chatCat, "summary", configured, time.Now())
			},
			// The same writing rules chat runs carry, for summaries only; off when the administrator switched them off.
			Rules: func(ctx context.Context) string {
				if on, _ := store.WritingRulesEnabled(ctx, db); !on {
					return ""
				}
				return writing.Text()
			}}
		titler, summarizer = m, m
	}
	chats, err := chat.New(chat.Options{DB: db, Box: box, Nouride: nourideClient, Kenari: chatCat, Gateway: usageGateway, IDRPerUSD: cfg.IDRPerUSD, Notifier: pusher,
		Jobs: os.Getenv("ANTARES_JOBS") == "on", Media: mediaSource, Titler: titler, Summarizer: summarizer})
	if err != nil {
		return err
	}
	defer chats.Close() // after the server drains (serve returns first), before db.Close

	blogs, err := blog.New(blog.Options{DB: db, Nouride: nourideClient, Box: box, Spend: chats, Catalogue: chatCat, CheckMode: os.Getenv("ANTARES_BLOG_CHECK")}) // the AI check is on by default; off or smoke narrow it (docs/runbooks/blog-check.md)
	if err != nil {
		return err
	}
	defer blogs.Close() // stops the running checks; their rows are recovered on the next start
	// No WriteTimeout: SSE run streams outlive any fixed write deadline.
	identity, err := auth.New(auth.Options{
		DB:           db,
		Endpoints:    auth.GoogleEndpoints(),
		ClientID:     cfg.GoogleClientID,
		ClientSecret: string(cfg.GoogleClientSecret),
		PublicOrigin: cfg.PublicOrigin,
		Tenants:      tenants,
		Chat:         chats,
		Push:         pusher,
		Blog:         blogs,
		KenariUsage:  kenari.NewAccount(kenari.DefaultAccountBase, cfg.KenariAPIKey, nil),
		Limits:       &cfg.Limits,
		// Admin → Assistant tools shows this while no policy is saved.
		DefaultToolsets: cfg.TenantToolsets,
		Catalogue:       chatCat,
		MediaCatalogue:  mediaCat,
		MediaModelsSync: mediaSync,
		NourideUpdater:  helper,
	})
	if err != nil {
		return err
	}
	srv := &http.Server{
		Addr: cfg.Addr,
		Handler: newServer(ready, cfg.StaticDir).WithAuth(identity).WithBlog(func(ctx context.Context, slug string) (server.PageMeta, error) {
			p, err := blogs.Meta(ctx, slug)
			if errors.Is(err, blog.ErrNotFound) {
				err = server.ErrNoPage
			}
			return server.PageMeta{Title: p.Title, Description: p.Description, Image: p.Image, Lang: p.Lang, PublishedAt: p.PublishedAt, Author: p.Author}, err
		}, identity.BlogReadLimit()).Routes(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    1 << 16,
	}
	// Open SSE streams never end by themselves: on shutdown, stop the run workers
	// so the streams close and the drain below can finish. Unfinished runs are
	// DISCONNECTED on the next start, never reported as completed.
	srv.RegisterOnShutdown(chats.Close)
	ln, err := net.Listen("tcp", cfg.Addr)
	if err != nil {
		return err
	}
	log.Printf("antares listening on %s", cfg.Addr)
	return serve(ctx, srv, ln, 10*time.Second)
}
