// Package archlint enforces architectural, security, and hygiene invariants
// mechanically in CI so they do not depend on prose rules.
package archlint

import (
	"bytes"
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/raufimusaddiq/antares/internal/auth"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	dir := wd
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("could not locate repo root from %s", wd)
		}
		dir = parent
	}
}

func walkFiles(t *testing.T, root string, fn func(rel string, d fs.DirEntry) error) {
	t.Helper()
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if d.IsDir() {
			base := d.Name()
			if base == ".git" || base == "node_modules" || base == "dist" {
				return filepath.SkipDir
			}
			return nil
		}
		return fn(rel, d)
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestSmallFootprintNoForbiddenDeps(t *testing.T) {
	root := repoRoot(t)
	forbidden := []string{
		"redis", "kafka", "sarama", "franz-go", "postgres", "pgx", "lib/pq",
		"mongodb", "go-openai", "anthropic", "google.golang.org/genai",
		"generative-ai", "langchain", "llamaindex", "@anthropic-ai", "@google/genai",
		"\"openai\"", "ai-sdk",
	}
	manifests := []string{
		"go.mod",
		"tools/media-mcp/go.mod",
		"tools/nouride-provisioner/go.mod",
		"web/package.json",
		"deploy/compose.yml",
	}
	for _, m := range manifests {
		b, err := os.ReadFile(filepath.Join(root, m))
		if err != nil {
			t.Fatalf("read %s: %v", m, err)
		}
		low := strings.ToLower(string(b))
		for _, tok := range forbidden {
			if strings.Contains(low, tok) {
				t.Errorf("%s contains forbidden dependency/service token %q", m, tok)
			}
		}
		if m != "tools/nouride-provisioner/go.mod" && strings.Contains(low, "github.com/docker/docker") {
			t.Errorf("%s references github.com/docker/docker (only tools/nouride-provisioner may talk to Docker)", m)
		}
	}
}

func TestNoAgentCloneOrDirectLLMProviderCalls(t *testing.T) {
	root := repoRoot(t)
	badHosts := []string{
		"api.openai.com",
		"api.anthropic.com",
		"generativelanguage.googleapis.com",
	}
	walkFiles(t, root, func(rel string, _ fs.DirEntry) error {
		if strings.HasPrefix(rel, "internal/archlint/") {
			return nil
		}
		isProdGo := strings.HasSuffix(rel, ".go") && !strings.HasSuffix(rel, "_test.go")
		isProdTS := (strings.HasSuffix(rel, ".ts") || strings.HasSuffix(rel, ".tsx")) &&
			!strings.Contains(rel, ".test.")
		if !isProdGo && !isProdTS {
			return nil
		}
		b, err := os.ReadFile(filepath.Join(root, rel))
		if err != nil {
			return err
		}
		low := strings.ToLower(string(b))
		for _, h := range badHosts {
			if strings.Contains(low, h) {
				t.Errorf("%s directly references LLM provider host %q", rel, h)
			}
		}
		return nil
	})
}

func TestNoDockerSocketOrTenantDataDirAccess(t *testing.T) {
	root := repoRoot(t)
	walkFiles(t, root, func(rel string, _ fs.DirEntry) error {
		if strings.HasPrefix(rel, "internal/archlint/") ||
			strings.HasPrefix(rel, "tools/nouride-provisioner/") ||
			rel == "deploy/nouride-provisioner.service" ||
			strings.HasSuffix(rel, ".md") ||
			strings.HasPrefix(rel, "docs/") ||
			strings.HasPrefix(rel, "specs/") {
			return nil
		}
		ext := filepath.Ext(rel)
		switch ext {
		case ".go", ".ts", ".tsx", ".js", ".mjs", ".yml", ".yaml", "":
			if ext == "" && rel != "Dockerfile" {
				return nil
			}
		default:
			return nil
		}
		b, err := os.ReadFile(filepath.Join(root, rel))
		if err != nil {
			return err
		}
		for i, line := range strings.Split(string(b), "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "//") || strings.HasPrefix(trimmed, "#") {
				continue
			}
			if strings.Contains(trimmed, "docker.sock") {
				t.Errorf("%s:%d references docker.sock outside tools/nouride-provisioner", rel, i+1)
			}
			if strings.Contains(trimmed, "/app/.nouride") && !strings.HasSuffix(rel, "_test.go") {
				t.Errorf("%s:%d references tenant container path /app/.nouride outside provisioner", rel, i+1)
			}
		}
		return nil
	})
}

func TestNoSkippedOrDisabledTests(t *testing.T) {
	root := repoRoot(t)
	// Explicit allowlist of OS-environment capability guards in backup_test.go only.
	allowedGoSkips := map[string]int{
		"internal/store/backup_test.go":              3,
		"internal/nouride/contract_live_test.go":     1,
		"tools/nouride-provisioner/contract_test.go": 1,
	}
	seenGoSkips := map[string]int{}
	fset := token.NewFileSet()

	tsSkipRE := regexp.MustCompile(`\b(it|test|describe)\.(skip|only)\(|\b(xit|xdescribe|xtest)\(`)

	walkFiles(t, root, func(rel string, _ fs.DirEntry) error {
		if strings.HasPrefix(rel, "internal/archlint/") {
			return nil
		}
		if strings.HasSuffix(rel, "_test.go") {
			f, err := parser.ParseFile(fset, filepath.Join(root, rel), nil, 0)
			if err != nil {
				return err
			}
			ast.Inspect(f, func(n ast.Node) bool {
				ce, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				sel, ok := ce.Fun.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				if sel.Sel.Name == "Skip" || sel.Sel.Name == "Skipf" || sel.Sel.Name == "SkipNow" {
					seenGoSkips[rel]++
					pos := fset.Position(ce.Pos())
					if allowedGoSkips[rel] == 0 {
						t.Errorf("%s:%d calls %s (skipping tests is forbidden)", rel, pos.Line, sel.Sel.Name)
					}
				}
				return true
			})
		} else if strings.HasPrefix(rel, "web/src/") && (strings.HasSuffix(rel, ".test.ts") || strings.HasSuffix(rel, ".test.tsx")) {
			b, err := os.ReadFile(filepath.Join(root, rel))
			if err != nil {
				return err
			}
			for i, line := range strings.Split(string(b), "\n") {
				if tsSkipRE.MatchString(line) {
					t.Errorf("%s:%d contains skipped/focused test: %s", rel, i+1, strings.TrimSpace(line))
				}
			}
		}
		return nil
	})

	for rel, maxAllowed := range allowedGoSkips {
		if seenGoSkips[rel] > maxAllowed {
			t.Errorf("%s has %d skips, max allowed OS-env guards is %d", rel, seenGoSkips[rel], maxAllowed)
		}
	}
}

func TestMigrationsAreForwardOnlyAndNumbered(t *testing.T) {
	root := repoRoot(t)
	migDir := filepath.Join(root, "internal/store/migrations")
	entries, err := os.ReadDir(migDir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	if len(names) == 0 {
		t.Fatal("no migrations found")
	}
	dropRE := regexp.MustCompile(`(?i)\bDROP\s+TABLE\b`)
	for i, name := range names {
		wantPrefix := strconv.Itoa(i + 1)
		for len(wantPrefix) < 4 {
			wantPrefix = "0" + wantPrefix
		}
		if !strings.HasPrefix(name, wantPrefix+"_") {
			t.Errorf("migration %q does not have expected contiguous prefix %s_", name, wantPrefix)
		}
		b, err := os.ReadFile(filepath.Join(migDir, name))
		if err != nil {
			t.Fatal(err)
		}
		if dropRE.Match(b) {
			t.Errorf("migration %s contains DROP TABLE (migrations must be forward-only)", name)
		}
	}
}

func TestRouteRegistrationCompleteAndGuarded(t *testing.T) {
	root := repoRoot(t)
	allowedMuxFiles := map[string]bool{
		"internal/server/server.go": true,
		"internal/auth/routes.go":   true,
		"internal/auth/admin.go":    true,
	}
	fset := token.NewFileSet()
	walkFiles(t, root, func(rel string, _ fs.DirEntry) error {
		if (!strings.HasPrefix(rel, "internal/") && !strings.HasPrefix(rel, "cmd/")) ||
			!strings.HasSuffix(rel, ".go") || strings.HasSuffix(rel, "_test.go") ||
			strings.HasPrefix(rel, "internal/archlint/") {
			return nil
		}
		f, err := parser.ParseFile(fset, filepath.Join(root, rel), nil, 0)
		if err != nil {
			return err
		}
		ast.Inspect(f, func(n ast.Node) bool {
			ce, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := ce.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			if (sel.Sel.Name == "Handle" || sel.Sel.Name == "HandleFunc") && !allowedMuxFiles[rel] {
				if id, ok := sel.X.(*ast.Ident); ok && id.Name == "mux" {
					pos := fset.Position(ce.Pos())
					t.Errorf("%s:%d registers a route on mux directly; all routes must go through internal/auth or internal/server", rel, pos.Line)
				}
			}
			return true
		})
		return nil
	})

	// PublicRoutes and PublicBlogRoutes are closed, audited sets.
	wantPublic := map[string]bool{"GET /api/shared/{token}": true}
	for _, rt := range auth.PublicRoutes {
		k := rt.Method + " " + rt.Path
		if !wantPublic[k] {
			t.Errorf("unexpected route in auth.PublicRoutes: %s", k)
		}
		delete(wantPublic, k)
	}
	for k := range wantPublic {
		t.Errorf("missing expected route in auth.PublicRoutes: %s", k)
	}

	wantPublicBlog := map[string]bool{
		"GET /api/public/blog/posts":                          true,
		"GET /api/public/blog/posts/{slug}":                   true,
		"GET /api/public/blog/posts/{slug}/assets/{assetId}":  true,
	}
	for _, rt := range auth.PublicBlogRoutes {
		k := rt.Method + " " + rt.Path
		if !wantPublicBlog[k] {
			t.Errorf("unexpected route in auth.PublicBlogRoutes: %s", k)
		}
		delete(wantPublicBlog, k)
	}
	for k := range wantPublicBlog {
		t.Errorf("missing expected route in auth.PublicBlogRoutes: %s", k)
	}

	// Verify admin.go wraps every registered handler in a.adminRoute(...).
	adminPath := filepath.Join(root, "internal/auth/admin.go")
	af, err := parser.ParseFile(fset, adminPath, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	ast.Inspect(af, func(n ast.Node) bool {
		ce, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := ce.Fun.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != "Handle" || len(ce.Args) != 2 {
			return true
		}
		argCall, ok := ce.Args[1].(*ast.CallExpr)
		if !ok {
			t.Errorf("internal/auth/admin.go:%d mux.Handle second arg is not a.adminRoute(...)", fset.Position(ce.Pos()).Line)
			return true
		}
		argSel, ok := argCall.Fun.(*ast.SelectorExpr)
		if !ok || argSel.Sel.Name != "adminRoute" {
			t.Errorf("internal/auth/admin.go:%d admin route not wrapped in a.adminRoute(...)", fset.Position(ce.Pos()).Line)
		}
		return true
	})

	// Check no duplicates or overlaps across guarded route tables.
	seen := map[string]string{}
	add := func(table string, rts []auth.Route) {
		for _, rt := range rts {
			k := rt.Method + " " + rt.Path
			if prev, dup := seen[k]; dup {
				t.Errorf("route %s appears in both %s and %s", k, prev, table)
			}
			seen[k] = table
		}
	}
	add("ChatRoutes", auth.ChatRoutes)
	add("BlogRoutes", auth.BlogRoutes)
	add("PushRoutes", auth.PushRoutes)
	add("PublicRoutes", auth.PublicRoutes)
	add("PublicBlogRoutes", auth.PublicBlogRoutes)
}

func TestStoreQueriesEnforceOwnership(t *testing.T) {
	root := repoRoot(t)
	userTables := []string{
		"chats", "runs", "chat_queue", "drafts", "prompt_templates",
		"push_subscriptions", "posts", "post_versions", "post_assets",
		"post_checks", "post_edits", "assets", "jobs",
		"user_model_visibility", "spending_limits", "token_budgets", "user_personality",
	}
	tableRE := regexp.MustCompile(`(?i)\b(FROM|JOIN|UPDATE|DELETE\s+FROM)\s+(` + strings.Join(userTables, "|") + `)\b`)
	sqlVerbRE := regexp.MustCompile(`(?i)\b(SELECT|UPDATE|DELETE)\b`)
	ownerColRE := regexp.MustCompile(`(?i)\b(user_id|author_id|owner_id)\b`)

	// Audited functions that intentionally query user-owned tables without a caller user_id filter
	// (e.g. public share token lookup, published blog reads, admin published-only reads/takedowns,
	// or startup/background recovery across all rows).
	ownershipExemptFuncs := map[string]string{
		// internal/store
		"internal/store/chats.go:RecoverRuns":             "startup recovery marks all in-flight runs DISCONNECTED on boot",
		"internal/store/metrics.go:ReadMetrics":           "admin aggregate counts (no user content)",
		"internal/store/modeldefaults.go:ModelUsageTotals": "admin aggregate usage per model (no user column)",
		"internal/store/writingrules.go:WritingRulesCounts": "admin aggregate writing-rules counts (no user column)",
		"internal/store/shares.go:LookupShare":            "public /api/shared/{token} lookup by hashed share token",
		"internal/store/store.go:pruneExpired":            "periodic cleanup of expired sessions/assets",
		// internal/blog
		"internal/blog/public.go:ListPublic":     "public /api/public/blog/posts index (publishedWhere)",
		"internal/blog/public.go:GetPublic":      "public /api/public/blog/posts/{slug} (publishedWhere)",
		"internal/blog/public.go:GetPublicAsset": "public /api/public/blog/posts/{slug}/assets/{assetId}",
		"internal/blog/public.go:PublicMeta":     "public /b/{slug} OG meta lookup",
		"internal/blog/public.go:publicBlocks":   "published blocks of a post (published_version)",
		"internal/blog/takedown.go:AdminGet":     "admin published-only post view (adminSelect)",
		"internal/blog/takedown.go:TakeDown":     "admin takedown on published post",
		"internal/blog/takedown.go:Restore":      "admin restore on taken-down post",
		"internal/blog/takedown.go:loadTakedown": "helper called after post ownership already verified",
		"internal/blog/check.go:initChecks":      "startup recovery for interrupted blog checks",
		"internal/blog/check.go:stopStale":       "cancels out-of-date background check workers by post id",
		"internal/blog/check.go:readCheck":       "helper called with owner-scoped query from latestCheck/GetCheck",
		"internal/blog/check.go:unpinUnused":     "post-check asset cleanup helper by check/post id",
		"internal/blog/edits.go:readEdits":       "helper called after post/check ownership already verified",
	}

	fset := token.NewFileSet()
	for _, pkgDir := range []string{"internal/store", "internal/blog"} {
		dirPath := filepath.Join(root, pkgDir)
		entries, err := os.ReadDir(dirPath)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
				continue
			}
			rel := pkgDir + "/" + e.Name()
			f, err := parser.ParseFile(fset, filepath.Join(root, rel), nil, 0)
			if err != nil {
				t.Fatal(err)
			}
			for _, decl := range f.Decls {
				fn, ok := decl.(*ast.FuncDecl)
				if !ok || fn.Body == nil {
					continue
				}
				key := rel + ":" + fn.Name.Name
				if _, exempt := ownershipExemptFuncs[key]; exempt {
					continue
				}
				var literals []string
				ast.Inspect(fn.Body, func(n ast.Node) bool {
					if bl, ok := n.(*ast.BasicLit); ok && bl.Kind == token.STRING {
						if s, err := strconv.Unquote(bl.Value); err == nil {
							literals = append(literals, s)
						}
					}
					return true
				})
				joined := strings.Join(literals, " ")
				if sqlVerbRE.MatchString(joined) && tableRE.MatchString(joined) && !ownerColRE.MatchString(joined) {
					t.Errorf("%s (%s:%d) queries a user-owned table without referencing user_id/author_id/owner_id",
						key, rel, fset.Position(fn.Pos()).Line)
				}
			}
		}
	}
}

func TestAdminTypesCarryNoPrivateContentFields(t *testing.T) {
	root := repoRoot(t)
	forbiddenSubstrs := []string{
		"ciphertext", "controltoken", "apikey", "draftdoc", "messages",
		"transcript", "memory", "secret", "password", "cookie", "sessiontoken",
	}
	fset := token.NewFileSet()
	walkFiles(t, root, func(rel string, _ fs.DirEntry) error {
		if !strings.HasSuffix(rel, ".go") || strings.HasSuffix(rel, "_test.go") {
			return nil
		}
		if !strings.Contains(rel, "admin") && !strings.HasSuffix(rel, "takedown.go") {
			return nil
		}
		f, err := parser.ParseFile(fset, filepath.Join(root, rel), nil, 0)
		if err != nil {
			return err
		}
		ast.Inspect(f, func(n ast.Node) bool {
			ts, ok := n.(*ast.TypeSpec)
			if !ok || !strings.Contains(strings.ToLower(ts.Name.Name), "admin") {
				return true
			}
			st, ok := ts.Type.(*ast.StructType)
			if !ok {
				return true
			}
			for _, field := range st.Fields.List {
				var names []string
				for _, id := range field.Names {
					names = append(names, id.Name)
				}
				if field.Tag != nil {
					names = append(names, field.Tag.Value)
				}
				combined := strings.ToLower(strings.Join(names, " "))
				for _, bad := range forbiddenSubstrs {
					if strings.Contains(combined, bad) {
						t.Errorf("%s:%d admin type %s has forbidden field/tag substring %q",
							rel, fset.Position(field.Pos()).Line, ts.Name.Name, bad)
					}
				}
			}
			return true
		})
		return nil
	})
}

func TestNoCredentialsInTrackedFilesOrEnvExample(t *testing.T) {
	root := repoRoot(t)
	if _, err := os.Stat(filepath.Join(root, ".git")); err == nil {
		cmd := exec.Command("git", "ls-files")
		cmd.Dir = root
		out, err := cmd.Output()
		if err != nil {
			t.Fatalf("git ls-files: %v", err)
		}
		credRE := regexp.MustCompile(`(^|/)(\.env|\.env\.[^.e][^/]*|[^/]*\.pem|[^/]*\.key|[^/]*\.p12)$`)
		for _, line := range strings.Split(string(bytes.TrimSpace(out)), "\n") {
			if credRE.MatchString(line) {
				t.Errorf("credential-shaped file is tracked in git: %s", line)
			}
		}
	}

	envPath := filepath.Join(root, ".env.example")
	b, err := os.ReadFile(envPath)
	if err != nil {
		t.Fatalf("read .env.example: %v", err)
	}
	kvRE := regexp.MustCompile(`^[A-Z0-9_]+=(.*)$`)
	allowedValRE := regexp.MustCompile(`^($|<|changeme|your-|xxx|placeholder|true$|false$|[0-9]+$)`)
	for i, line := range strings.Split(string(b), "\n") {
		m := kvRE.FindStringSubmatch(strings.TrimSpace(line))
		if m == nil {
			continue
		}
		val := m[1]
		if !allowedValRE.MatchString(val) {
			t.Errorf(".env.example:%d appears to carry a real value for %s", i+1, line)
		}
	}

	// Also ensure go.mod / package.json JSON parses cleanly.
	var pkg map[string]any
	pkgBytes, err := os.ReadFile(filepath.Join(root, "web/package.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(pkgBytes, &pkg); err != nil {
		t.Fatalf("web/package.json invalid JSON: %v", err)
	}
}

// TestClosedErrorCodePatternInAPI enforces the recurring failure mode surfaced in ablation:
// API error codes and Nouride error constants must belong to the closed uppercase code vocabulary
// (never raw upstream error text or interpolated secrets).
func TestClosedErrorCodePatternInAPI(t *testing.T) {
	root := repoRoot(t)
	codeRE := regexp.MustCompile(`^[A-Z][A-Z0-9_]{1,40}$`)
	fset := token.NewFileSet()

	walkFiles(t, root, func(rel string, _ fs.DirEntry) error {
		if (!strings.HasPrefix(rel, "internal/auth/") &&
			!strings.HasPrefix(rel, "internal/chat/") &&
			!strings.HasPrefix(rel, "internal/blog/") &&
			!strings.HasPrefix(rel, "internal/nouride/")) ||
			!strings.HasSuffix(rel, ".go") || strings.HasSuffix(rel, "_test.go") {
			return nil
		}
		f, err := parser.ParseFile(fset, filepath.Join(root, rel), nil, 0)
		if err != nil {
			return err
		}
		ast.Inspect(f, func(n ast.Node) bool {
			// Check apiError(w, ..., status, "CODE", msg) string literal codes
			if ce, ok := n.(*ast.CallExpr); ok {
				name := ""
				switch fn := ce.Fun.(type) {
				case *ast.Ident:
					name = fn.Name
				case *ast.SelectorExpr:
					name = fn.Sel.Name
				}
				if name == "apiError" && len(ce.Args) >= 4 {
					// auth.apiError(w, r, status, code, msg) -> code at index 3;
					// chat/blog apiError(w, status, code, msg, ...) -> code at index 2.
					codeIdx := 2
					if strings.HasPrefix(rel, "internal/auth/") {
						codeIdx = 3
					}
					if codeIdx < len(ce.Args) {
						if bl, ok := ce.Args[codeIdx].(*ast.BasicLit); ok && bl.Kind == token.STRING {
							if s, err := strconv.Unquote(bl.Value); err == nil && !codeRE.MatchString(s) {
								t.Errorf("%s:%d apiError code %q violates closed uppercase code pattern", rel, fset.Position(bl.Pos()).Line, s)
							}
						}
					}
				}
			}
			// Check internal/nouride Code* constants
			if strings.HasPrefix(rel, "internal/nouride/") {
				if vs, ok := n.(*ast.ValueSpec); ok {
					for i, id := range vs.Names {
						if strings.HasPrefix(id.Name, "Code") && i < len(vs.Values) {
							if bl, ok := vs.Values[i].(*ast.BasicLit); ok && bl.Kind == token.STRING {
								if s, err := strconv.Unquote(bl.Value); err == nil && !codeRE.MatchString(s) {
									t.Errorf("%s:%d constant %s = %q violates closed uppercase code pattern", rel, fset.Position(bl.Pos()).Line, id.Name, s)
								}
							}
						}
					}
				}
			}
			return true
		})
		return nil
	})
}
