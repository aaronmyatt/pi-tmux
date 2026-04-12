/**
 * Tests for tmux-utils session-name resolution.
 *
 * Covers the three-tier naming strategy introduced in the
 * "friendly session names" feature:
 *   1. `PI_TMUX_SESSION_NAME` env override
 *   2. `<gitRoot>/.pi/tmux.json` project config
 *   3. Deterministic `<slug>-<hash>` default
 *
 * Run with:
 *   npx tsx --test tmux-utils.test.ts
 *
 * Ref: https://nodejs.org/api/test.html
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

// ── Helpers ────────────────────────────────────────────────────────────

/**
 * Create a unique temporary directory that acts as a fake git root.
 * Returns the absolute path.  Caller is responsible for cleanup.
 */
function makeTempGitRoot(suffix = ""): string {
  const dir = join(
    tmpdir(),
    `pi-tmux-test-${Date.now()}-${Math.random().toString(36).slice(2)}${suffix}`
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Write a `.pi/tmux.json` config file inside the given directory.
 *
 * @param gitRoot - Directory to write into (acts as the git root)
 * @param content - Raw string to write as the JSON file body
 */
function writeConfig(gitRoot: string, content: string): void {
  const piDir = join(gitRoot, ".pi");
  mkdirSync(piDir, { recursive: true });
  writeFileSync(join(piDir, "tmux.json"), content, "utf-8");
}

/**
 * Compute the expected default session name for a given path.
 * Mirrors the `defaultSessionName` logic in tmux-utils.ts so tests
 * can assert without hard-coding hashes.
 */
function expectedDefault(gitRoot: string): string {
  const slug = gitRoot.split("/").pop()!.slice(0, 16).toLowerCase();
  const hash = createHash("md5").update(gitRoot).digest("hex").slice(0, 8);
  return `${slug}-${hash}`;
}

// ── Import under test ──────────────────────────────────────────────────
// We import after helpers so TypeScript sees them first.
// `sanitizeSessionName` was exported to allow direct unit testing.
import { sanitizeSessionName, sessionName } from "./tmux-utils.js";

// ── sanitizeSessionName ────────────────────────────────────────────────

describe("sanitizeSessionName", () => {
  it("lowercases and preserves simple names", () => {
    // A basic alphanumeric name should pass through lowercased.
    assert.equal(sanitizeSessionName("MyProject"), "myproject");
  });

  it("replaces spaces with dashes", () => {
    // Spaces are common in human-typed names; they become a single dash.
    assert.equal(sanitizeSessionName("Pipe Down Core"), "pipe-down-core");
  });

  it("collapses consecutive dashes", () => {
    // Multiple consecutive non-alnum chars should become one dash.
    assert.equal(sanitizeSessionName("a---b"), "a-b");
  });

  it("strips leading and trailing dashes / dots", () => {
    // Leading/trailing punctuation is trimmed to avoid tmux target confusion.
    assert.equal(sanitizeSessionName("--hello--"), "hello");
    assert.equal(sanitizeSessionName("..hello.."), "hello");
    assert.equal(sanitizeSessionName("-.hello.-"), "hello");
  });

  it("preserves dots and underscores mid-string", () => {
    // Dots and underscores are valid tmux-safe characters.
    assert.equal(sanitizeSessionName("my.project_v2"), "my.project_v2");
  });

  it("returns undefined for empty / whitespace-only input", () => {
    // Empty or whitespace-only strings should not produce a session name.
    assert.equal(sanitizeSessionName(""), undefined);
    assert.equal(sanitizeSessionName("   "), undefined);
  });

  it("returns undefined for purely-special-character input", () => {
    // Names like "!!!" collapse to an empty string after sanitization.
    assert.equal(sanitizeSessionName("!!!"), undefined);
    assert.equal(sanitizeSessionName("---"), undefined);
  });

  it("truncates to 48 characters", () => {
    // Long names are capped to prevent unwieldy tmux target strings.
    const long = "a".repeat(100);
    const result = sanitizeSessionName(long);
    assert.ok(result);
    assert.equal(result.length, 48);
  });

  it("handles unicode by replacing non-ascii", () => {
    // Non-ASCII characters are replaced with dashes, keeping the name safe.
    assert.equal(sanitizeSessionName("café-über"), "caf-ber");
  });

  it("handles mixed separators", () => {
    // Various separator characters collapse into single dashes.
    assert.equal(sanitizeSessionName("a  / b & c"), "a-b-c");
  });
});

// ── sessionName (integration-level) ────────────────────────────────────

describe("sessionName", () => {
  /** Saved env value so we can restore it after each test. */
  let savedEnv: string | undefined;

  /** Temp directories created during a test; cleaned up in afterEach. */
  let tempDirs: string[];

  beforeEach(() => {
    savedEnv = process.env.PI_TMUX_SESSION_NAME;
    // Ensure env is clean before each test to avoid cross-contamination.
    delete process.env.PI_TMUX_SESSION_NAME;
    tempDirs = [];
  });

  afterEach(() => {
    // Restore the original env value (or remove if it was undefined).
    if (savedEnv === undefined) {
      delete process.env.PI_TMUX_SESSION_NAME;
    } else {
      process.env.PI_TMUX_SESSION_NAME = savedEnv;
    }
    // Clean up temp directories created during the test.
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * Helper: create a temp dir and register it for cleanup.
   */
  function tmpDir(suffix = ""): string {
    const d = makeTempGitRoot(suffix);
    tempDirs.push(d);
    return d;
  }

  // ── Default (tier 3) ──────────────────────────────────────────────

  it("returns deterministic slug-hash for a bare directory", () => {
    // With no env and no config, the default naming strategy applies.
    const root = tmpDir("-bare");
    const result = sessionName(root);
    assert.equal(result, expectedDefault(root));
  });

  it("produces the same result for the same path (deterministic)", () => {
    // Calling sessionName twice with identical paths must return the same string.
    const root = tmpDir("-deterministic");
    assert.equal(sessionName(root), sessionName(root));
  });

  it("produces different names for different paths", () => {
    // Two distinct git roots should almost certainly hash differently.
    const a = tmpDir("-aaa");
    const b = tmpDir("-bbb");
    assert.notEqual(sessionName(a), sessionName(b));
  });

  // ── Config file override (tier 2) ─────────────────────────────────

  it("uses .pi/tmux.json sessionName when present", () => {
    const root = tmpDir("-config");
    writeConfig(root, JSON.stringify({ sessionName: "my-custom-name" }));
    assert.equal(sessionName(root), "my-custom-name");
  });

  it("sanitizes the config sessionName", () => {
    // User-supplied names are run through sanitizeSessionName.
    const root = tmpDir("-config-sanitize");
    writeConfig(root, JSON.stringify({ sessionName: "  My Cool Project  " }));
    assert.equal(sessionName(root), "my-cool-project");
  });

  it("falls back to default when config sessionName is empty", () => {
    // An empty sessionName should not be used; fall through to the default.
    const root = tmpDir("-config-empty");
    writeConfig(root, JSON.stringify({ sessionName: "" }));
    assert.equal(sessionName(root), expectedDefault(root));
  });

  it("falls back to default when config sessionName is non-string", () => {
    // A numeric or null sessionName should be ignored.
    const root = tmpDir("-config-number");
    writeConfig(root, JSON.stringify({ sessionName: 42 }));
    assert.equal(sessionName(root), expectedDefault(root));
  });

  it("falls back to default when config is malformed JSON", () => {
    // Broken JSON must not crash; the code should silently fall back.
    const root = tmpDir("-config-bad");
    writeConfig(root, "{ not valid json }}");
    assert.equal(sessionName(root), expectedDefault(root));
  });

  it("falls back to default when .pi/tmux.json does not exist", () => {
    // Missing config file is the normal zero-config case.
    const root = tmpDir("-no-config");
    assert.equal(sessionName(root), expectedDefault(root));
  });

  // ── Env override (tier 1) ─────────────────────────────────────────

  it("uses PI_TMUX_SESSION_NAME env when set", () => {
    process.env.PI_TMUX_SESSION_NAME = "env-override";
    const root = tmpDir("-env");
    assert.equal(sessionName(root), "env-override");
  });

  it("sanitizes the env override value", () => {
    // The env value goes through the same sanitization pipeline.
    process.env.PI_TMUX_SESSION_NAME = "  Env  Override!!!  ";
    const root = tmpDir("-env-sanitize");
    assert.equal(sessionName(root), "env-override");
  });

  it("falls through when env is empty", () => {
    // An empty env var should not be treated as an override.
    process.env.PI_TMUX_SESSION_NAME = "";
    const root = tmpDir("-env-empty");
    assert.equal(sessionName(root), expectedDefault(root));
  });

  // ── Priority order ────────────────────────────────────────────────

  it("env override takes priority over config file", () => {
    // When both env and config are set, env wins (tier 1 > tier 2).
    process.env.PI_TMUX_SESSION_NAME = "from-env";
    const root = tmpDir("-priority");
    writeConfig(root, JSON.stringify({ sessionName: "from-config" }));
    assert.equal(sessionName(root), "from-env");
  });

  it("config file takes priority over default", () => {
    // When config is set but env is not, config wins (tier 2 > tier 3).
    const root = tmpDir("-priority-config");
    writeConfig(root, JSON.stringify({ sessionName: "from-config" }));
    const result = sessionName(root);
    assert.equal(result, "from-config");
    assert.notEqual(result, expectedDefault(root));
  });
});
