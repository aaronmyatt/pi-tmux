# pi-tmux

A [pi](https://github.com/badlogic/pi) coding agent extension that launches tmux workspaces and delegates tasks to separate Pi instances — fire-and-forget.

## Install

```bash
pi install npm:@romansix/pi-tmux
```

Or try without installing:

```bash
pi -e npm:@romansix/pi-tmux
```

## How it works

When the agent uses the `tmux` tool, it:

1. **Creates a tmux session** for the project with two windows:
   - `:0 shell` — general-purpose terminal at the project root
   - `:1 pi` — Pi coding agent, pre-loaded with the task
2. **Starts Pi** in the `pi` window and sends the task text (fire-and-forget)
3. **Opens a Ghostty window** attached to the `pi` window so you can watch and interact

From there, you're in control. The delegating agent doesn't monitor, wait, or report back.

## `tmux` tool

The agent has a single `tmux` tool with these parameters:

| Parameter | Required | Description |
|---|---|---|
| `task` | Yes | The task or request to hand off to the new Pi session |
| `cwd` | No | Project directory (defaults to current cwd; git root is resolved automatically) |
| `name` | No | Override the tmux session name |

For **git projects**, the session is named after the repository (deterministic, collision-resistant). For **ad-hoc work** outside a git repo, a random session name is generated.

## Commands

- `/tmux` — Open a terminal tab attached to this project's tmux session
- `/tmux:cat` — Select a tmux window and bring its output into the conversation
- `/tmux:clear` — Kill tmux windows where the command has finished (idle shells)

## Human-friendly session names

By default, `pi-tmux` uses a deterministic session name derived from the git root:

- `<repo-basename>-<short-hash>`

You can override this in two ways.

**Project-local override** — add `<gitRoot>/.pi/tmux.json`:

```json
{
  "sessionName": "pipe-down-core"
}
```

**Temporary shell override** — set an environment variable before launching Pi:

```bash
export PI_TMUX_SESSION_NAME=pipe-down-core
```

The override is sanitized to a tmux-friendly target (spaces become `-`, lowercased, etc.).

## Library usage

The package exports reusable tmux utility functions from `tmux-utils` that other extensions can import:

```typescript
import {
  getGitRoot,
  sessionName,
  ensureSession,
  runInWindow,
  openTerminalTab,
} from "@romansix/pi-tmux/tmux-utils";

// Ensure the project tmux session exists
const gitRoot = getGitRoot(cwd);
const session = sessionName(gitRoot);
ensureSession(session, gitRoot);

// Run a command in a new window and attach
const winIdx = runInWindow(session, gitRoot, "vim foo.ts", "editor");
openTerminalTab(session, winIdx);
```

Available exports: `exec`, `execSafe`, `escapeForTmux`, `getGitRoot`, `sanitizeSessionName`, `sessionName`, `sessionExists`, `ensureSession`, `getWindows`, `formatWindowLines`, `capturePanes`, `runInWindow`, `openTerminalTab`, `attachToSession`.

## Credits

Inspired by [normful/picadillo's run-in-tmux skill](https://github.com/normful/picadillo/blob/main/skills/run-in-tmux/SKILL.md).

## License

Apache 2.0
