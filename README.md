# Stop completely for DeepSeek Harness

**Version:** 1.0.1 · **Tested against:** DSH `0.4.0-rc.2` (logic tests) · **Repository:** [sam-dev1729/dsh-stop-completely](https://github.com/sam-dev1729/dsh-stop-completely)

A host-only plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) that makes the conversation's **Stop** action stop the whole local work tree.

## What it changes

DSH's built-in Stop aborts only the selected agent's active turn and keeps its queued messages. Subagent activations and background jobs have separate owners, so they can keep working after Stop; their later completion notices can wake the conversation for the old task again.

With this plugin, pressing Stop (or the equivalent two-Escape shortcut) in a live conversation:

- clears that conversation's pending queue;
- cancels known descendants and releases their managed activations;
- kills background jobs owned by the stopped conversation or its descendants;
- rejects background wakes and ignores messages from those old descendant sessions, so they cannot restart work or wake the conversation for the previous task;
- allows your next direct human message through normally. A new goal round or new delegation from that message is not suppressed;
- keeps managed delegation admission open for the stopped parent, so new work can delegate again.

DSH's own goal logic pauses or disarms an active goal on a user-cancelled turn. The plugin does not delete the main conversation's scheduled automation tasks and does not change the chat UI.

## Installation

Requires DSH with Plugin Manager. The plugin declares `engines.dsh` as `^0.4.0-rc.2`.

### From GitHub

1. Open **Settings → Plugins**.
2. Choose **Add plugin** and enter the repository URL:

   ```text
   https://github.com/sam-dev1729/dsh-stop-completely
   ```

3. Install and enable **Stop completely** if it is not enabled automatically.

### From a local directory

Clone the repository, then enter the local checkout directory in **Settings → Plugins → Add plugin**. The package root contains `package.json`, `cordis.patch.yml`, and `index.js`.

## Scope and limitations

- Only cancellations with the **user** cause activate the complete-stop cleanup. Parent-driven cancellation, agent disposal, and archive shutdown keep their existing behavior.
- Archiving and deleting sessions are unchanged. Deleting scheduled automation tasks is owned by DSH's archive/deletion flow, not by this plugin.
- The plugin observes user-cancelled turns in every live DSH conversation. It is host-only and uses no client code, DOM changes, network requests, or telemetry.
- It relies on the public host events and services `session/event`, `subagent/start`, `agent/pre-step`, `agent/disposed`, `subagents.listDescendants`, `jobs`, and `workspace/session-stop` as shipped in DSH `0.4.0-rc.2`. A future DSH release can change these contracts; the `engines.dsh` range keeps the plugin on compatible 0.4.x releases only.
- It is designed to release managed local and external descendant activations through DSH's stop seam. An external provider that ignores its own cancellation contract is outside the plugin's control.

## Verification

The repository includes a small Node.js logic test suite (no dependencies):

```powershell
node tests/test-stop.mjs
```

It covers root and child stops, queue clearing, descendant cancellation, owned-job kills, blocking old settlement notices, allowing new human messages, pending-child starts during a stop, the rapid Stop-then-send race, ignored non-user cancels, and unload cleanup.

The test uses a fake host context. Live end-to-end verification with the actual Stop button still depends on the user or an integration host exercising a real subagent turn.

## Changelog

### 1.0.1

- Fixed a race in 1.0.0 where cleanup after Stop could cancel the agent a second time, discarding a fresh human message queued immediately after Stop. Regression coverage was added for a stopped session with no descendants.

### 1.0.0

- Initial complete-Stop plugin.

## License

MIT
