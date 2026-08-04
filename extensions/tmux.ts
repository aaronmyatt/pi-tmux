/**
 * tmux extension — launches a tmux workspace for a project, starts Pi with a
 * task (fire-and-forget), and opens the session in a new Ghostty window.
 *
 * This is a delegation tool: it sets up the workspace and hands control to the
 * human. No monitoring, no completion tracking, no reporting back.
 *
 * Tool:
 *   tmux  — create a workspace, start Pi on a task, open Ghostty
 *
 * Commands:
 *   /tmux       — open a terminal attached to this project's tmux session
 *   /tmux:cat   — capture tmux window output into the conversation
 *   /tmux:clear — kill idle (finished) tmux windows
 *
 * Ref: https://github.com/indigoviolet/pi-tmux
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Text } from "@mariozechner/pi-tui";
import { Type, type Static } from "@sinclair/typebox";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { execSync } from "node:child_process";

import {
  exec,
  execSafe,
  escapeForTmux,
  getGitRoot,
  sessionName,
  sanitizeSessionName,
  sessionExists,
  ensureSession,
  getWindows,
  capturePanes,
  attachToSession,
} from "../tmux-utils.js";

// ── Tool parameters ─────────────────────────────────────────────────────

/**
 * The tool accepts a task string, an optional working directory, and an
 * optional session-name override.  Everything else is derived automatically
 * (git root, session naming, window layout).
 *
 * Ref (TypeBox schema builder): https://github.com/sinclairzx81/typebox
 */
const TmuxParams = Type.Object({
  task: Type.String({
    description: "The task or request to hand off to the new Pi session.",
  }),
  cwd: Type.Optional(
    Type.String({
      description:
        "Project directory. Defaults to the current working directory. " +
        "For git projects the git root is resolved automatically.",
    })
  ),
  name: Type.Optional(
    Type.String({
      description:
        "Override the tmux session name. Defaults to a name derived from " +
        "the git root, or a random name for ad-hoc (non-git) projects.",
    })
  ),
});

type TmuxInput = Static<typeof TmuxParams>;

// ── Extension entry point ───────────────────────────────────────────────

export default function (pi: ExtensionAPI) {

  // ── Slash commands ──────────────────────────────────────────────────

  /**
   * /tmux — open a new terminal tab/window attached to the project's tmux
   * session.  Delegates to `attachToSession` in tmux-utils which detects
   * the running terminal emulator (Ghostty, iTerm2, kitty, etc.).
   *
   * Ref: https://man.openbsd.org/tmux#attach-session
   */
  pi.registerCommand("tmux", {
    description: "Open a terminal tab attached to this project's tmux session",
    handler: async (_args, ctx) => {
      const msg = attachToSession(ctx.cwd);
      const isError =
        msg.startsWith("Failed") ||
        msg.startsWith("No") ||
        msg.startsWith("Not");
      ctx.ui.notify(msg, isError ? "error" : "info");
    },
  });

  /**
   * /tmux:cat — let the user pick a tmux window (or all windows) and inject
   * the captured pane output into the conversation.  Useful for pulling
   * terminal output into context without copy-pasting.
   *
   * Ref: https://man.openbsd.org/tmux#capture-pane
   */
  pi.registerCommand("tmux:cat", {
    description: "Capture tmux window output and bring it into the conversation",
    handler: async (_args, ctx) => {
      const gitRoot = getGitRoot(ctx.cwd);
      if (!gitRoot) {
        ctx.ui.notify("Not in a git repository.", "error");
        return;
      }

      const session = sessionName(gitRoot);
      if (!sessionExists(session)) {
        ctx.ui.notify("No tmux session for this project.", "error");
        return;
      }

      const windows = getWindows(session);
      if (windows.length === 0) {
        ctx.ui.notify("No windows in session.", "error");
        return;
      }

      // Build a selection list: "all windows" first, then each individual window.
      const options = [
        "all windows",
        ...windows.map(
          (w) => `:${w.index}  ${w.title}${w.active ? "  (active)" : ""}`
        ),
      ];

      const choice = await ctx.ui.select("Capture output from:", options);
      if (choice === undefined || choice === null) return;

      let target: number | "all";
      if (choice === 0 || choice === "all windows") {
        target = "all";
      } else {
        // Map the selection back to a window index.
        const idx =
          typeof choice === "number"
            ? choice - 1
            : options.indexOf(String(choice)) - 1;
        const win = windows[idx];
        if (!win) {
          ctx.ui.notify("Invalid window selection.", "error");
          return;
        }
        target = win.index;
      }

      const output = capturePanes(session, target);

      // Inject the captured output as a follow-up user message so the model
      // can reason about it on the next turn.
      pi.sendUserMessage(
        `Here is the tmux output:\n\n\`\`\`\n${output}\n\`\`\``,
        { deliverAs: "followUp" }
      );
    },
  });

  /**
   * /tmux:clear — find tmux windows where the foreground process is a bare
   * shell with no children (i.e. the original command finished) and kill them.
   * Keeps the session tidy without destroying windows that are still working.
   *
   * Ref: https://man.openbsd.org/tmux#kill-window
   */
  pi.registerCommand("tmux:clear", {
    description: "Kill tmux windows where the command has finished (idle shells)",
    handler: async (_args, ctx) => {
      const gitRoot = getGitRoot(ctx.cwd);
      if (!gitRoot) {
        ctx.ui.notify("Not in a git repository.", "error");
        return;
      }

      const session = sessionName(gitRoot);
      if (!sessionExists(session)) {
        ctx.ui.notify("No tmux session for this project.", "error");
        return;
      }

      // Query every window's foreground process and its PID.
      const shells = new Set(["bash", "zsh", "sh", "fish", "dash"]);
      const raw = execSafe(
        `tmux list-windows -t ${session} -F "#{window_index}|||#{window_name}|||#{pane_current_command}|||#{pane_pid}"`
      );
      if (!raw) {
        ctx.ui.notify("No windows in session.", "error");
        return;
      }

      // A window is "idle" when its foreground process is a shell AND that
      // shell has no child processes (nothing running inside it).
      const idle = raw
        .split("\n")
        .map((line) => {
          const [idx, name, cmd, pid] = line.split("|||");
          return { index: parseInt(idx), name, cmd, pid };
        })
        .filter((w) => {
          if (!shells.has(w.cmd)) return false;
          // pgrep -P checks for child processes of the shell's PID.
          // Ref: https://man.openbsd.org/pgrep
          const children = execSafe(`pgrep -P ${w.pid}`);
          return !children;
        });

      if (idle.length === 0) {
        ctx.ui.notify("No idle windows to clear.", "info");
        return;
      }

      for (const w of idle) {
        execSafe(`tmux kill-window -t ${session}:${w.index}`);
      }

      // If we killed every window the session itself is gone.
      if (!sessionExists(session)) {
        ctx.ui.notify(
          `Cleared ${idle.length} idle window(s) — session closed.`,
          "info"
        );
      } else {
        ctx.ui.notify(`Cleared ${idle.length} idle window(s).`, "info");
      }
    },
  });

  // ── Tool: launch workspace ──────────────────────────────────────────

  pi.registerTool({
    name: "tmux",
    label: "tmux",
    description: `Launch a tmux workspace and start Pi on a task (fire-and-forget).

Creates a tmux session for the project with two windows:
  :0  shell — general-purpose terminal at the project root
  :1  pi    — Pi coding agent, pre-loaded with the task

Opens a new Ghostty window attached to the Pi window so the user can
watch progress and interact directly. No completion tracking — the user
takes it from here.

Use this for both git-tracked projects (session named after the repo) and
ad-hoc work (random session name).`,

    promptSnippet:
      "Launch a tmux workspace with Pi working on a task, fire-and-forget.",

    promptGuidelines: [
      "Use this tool to delegate work to a separate Pi instance. It creates " +
        "a tmux session, starts Pi with the task, and opens a Ghostty window " +
        "for the user.",
      "After launching, the user takes over. Do not monitor, wait, or check " +
        "on the delegated work.",
      "For git projects the session is named after the repo. For ad-hoc work " +
        "a random session name is used. The user can override with 'name'.",
    ],

    parameters: TmuxParams,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      // ── Resolve project directory ────────────────────────────────────
      const cwd = params.cwd ?? ctx.cwd;
      const gitRoot = getGitRoot(cwd);

      // For git projects we anchor everything at the repo root so all
      // windows share the same starting directory.  For ad-hoc work we
      // just use the provided (or current) working directory.
      const workDir = gitRoot ?? cwd;

      // ── Determine session name ───────────────────────────────────────
      // Priority: explicit name > git-derived > random ad-hoc name.
      // sanitizeSessionName returns undefined for empty/invalid input,
      // so we fall through gracefully.
      const session = params.name
        ? sanitizeSessionName(params.name) ??
          `adhoc-${randomBytes(4).toString("hex")}`
        : gitRoot
          ? sessionName(gitRoot)
          : `adhoc-${randomBytes(4).toString("hex")}`;

      // ── 1) Create session with sensible windows ──────────────────────
      // ensureSession creates a detached session if one doesn't exist.
      // Window 0 is created automatically — we rename it to "shell".
      // Ref: https://man.openbsd.org/tmux#new-session
      const created = ensureSession(session, workDir);
      if (created) {
        execSafe(`tmux rename-window -t ${session}:0 shell`);
      }

      // Add a dedicated window for Pi.
      // -P -F "#{window_index}" makes tmux print the new window's index.
      // Ref: https://man.openbsd.org/tmux#new-window
      const piWinRaw = exec(
        `tmux new-window -t ${session} -n pi -c "${escapeForTmux(workDir)}" -P -F "#{window_index}"`
      );
      const piIdx = parseInt(piWinRaw);

      // ── 2) Start Pi with the user's task (fire-and-forget) ───────────
      // First, launch the `pi` binary inside the new window.
      // Ref: https://man.openbsd.org/tmux#send-keys
      exec(`tmux send-keys -t ${session}:${piIdx} pi Enter`);

      // Write the task to a temp file so we don't have to worry about
      // shell escaping for complex multi-line task descriptions.
      const taskId = randomBytes(4).toString("hex");
      const taskFile = join("/tmp", `pi-task-${taskId}.txt`);
      writeFileSync(taskFile, params.task);

      // A background shell job waits for Pi to initialise (3s), then
      // pastes the task text via tmux's buffer mechanism (handles
      // multi-line content safely) and submits it with Enter.
      //
      // tmux load-buffer reads a file into a paste buffer.
      // tmux paste-buffer -d pastes it into the target pane and deletes
      // the buffer afterward.
      // Ref: https://man.openbsd.org/tmux#load-buffer
      // Ref: https://man.openbsd.org/tmux#paste-buffer
      const sendScript = [
        `sleep 3`,
        `tmux load-buffer "${taskFile}"`,
        `tmux paste-buffer -t ${session}:${piIdx} -d`,
        `sleep 0.5`,
        `tmux send-keys -t ${session}:${piIdx} Enter`,
        `rm -f "${taskFile}"`,
      ].join(" && ");

      // Fire the background job — we don't wait for it to finish.
      // The 5s timeout on execSync is just a safety net for the fork
      // itself; the backgrounded subshell runs independently.
      execSync(`(${sendScript}) &`, { shell: "/bin/bash", timeout: 5000 });

      // ── 3) Open Ghostty with the Pi window visible ───────────────────
      // Launch a new Ghostty window attached to the Pi window in the
      // session.  The `&` backgrounds the process so we don't block.
      // Ref: https://ghostty.org/docs/help/cli
      const attachCmd = `tmux attach -t ${session}:${piIdx}`;
      execSync(`ghostty -e ${attachCmd} &`, {
        shell: "/bin/bash",
        timeout: 5000,
      });

      return {
        content: [
          {
            type: "text",
            text: [
              `Launched workspace "${session}" in Ghostty.`,
              `  :0  shell`,
              `  :${piIdx}  pi — task handed off`,
            ].join("\n"),
          },
        ],
        details: { session, piWindow: piIdx, workDir },
      };
    },

    // ── Render helpers ────────────────────────────────────────────────
    // These control how the tool call and its result appear in Pi's TUI.
    // Ref: https://github.com/badlogic/pi (TUI rendering docs)

    renderCall(args, theme) {
      let text = theme.fg("toolTitle", theme.bold("tmux "));
      text += theme.fg("accent", "launch");

      if (args.task) {
        const t = String(args.task);
        // Truncate long tasks to keep the TUI compact.
        const truncated = t.length > 80 ? t.slice(0, 80) + "…" : t;
        text += "\n  " + theme.fg("muted", truncated);
      }

      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded }, theme) {
      const content = result.content?.[0];
      const raw = content?.type === "text" ? content.text : "";

      if (result.isError) {
        return new Text(theme.fg("error", raw), 0, 0);
      }

      const lines = raw.split("\n");
      const summary = lines[0] ?? "";
      const detail = lines.slice(1).join("\n");

      let text = theme.fg("success", "✓ ") + summary;
      if (expanded && detail) {
        text += "\n" + theme.fg("dim", detail);
      }

      return new Text(text, 0, 0);
    },
  });
}
