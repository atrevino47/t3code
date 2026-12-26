# Project continuity with GBrain

A private Codex thread can pick up the latest handoff for a project after context compaction, a restart, or a move to a new thread. The server checks GBrain again when preparing the next eligible turn. Your agent gets a short historical note with the observer, time, outcome and any usable open question or lesson. It still needs to verify current state and permissions.

Continuity is **off by default**. Enable it only on a trusted host where everyone who can start an eligible thread for this project and provider may see the handoff. The setting follows the server across devices. It applies to interactive, user-started root threads on the selected Codex instance. Guest shares, linked or delegated threads, side chats, workflows and subagents are excluded.

## Enable recall on the host

1. Choose an authorized GBrain **stdio MCP adapter** for one profile and notebook. It must support MCP `2025-11-25` and expose `identity` and `resume`, plus `checkpoint` for saving. The `gbrain.` prefix is also accepted. Use a trusted executable outside the workspace. T3 Code launches it directly in its executable directory with an empty environment. If it needs a credential store or profile path, configure that in the adapter.
2. Run `t3 thread list --json` from the project on the host. Find a private Codex thread and copy its `projectId` and `providerInstanceId`. Use the absolute server state directory for `stateDir`, normally `<t3-home>/userdata`.
3. Use the adapter's verified T3 identity to get its exact `role` and `release`. Use the notebook's source ID and a stable lowercase project slug. The slug `atlas` selects only `notebook/continuity/atlas`. Choose a distinct slug for each project that should keep separate history.
4. Set `T3CODE_PROJECT_CONTINUITY` in the environment of the process running the T3 Code server and restart that server. Replace the example values below. Keep passwords, tokens and keys out of this variable and the optional `args` array.

```sh
export T3CODE_PROJECT_CONTINUITY='[
  {
    "stateDir": "/home/alex/.t3/userdata",
    "projectId": "project:123",
    "providerInstanceId": "work-codex",
    "project": "atlas",
    "profileId": "work",
    "sourceId": "work-notebook",
    "identityRelease": "work-r1",
    "mode": "recall",
    "command": "/opt/atlas/bin/gbrain-mcp"
  }
]'
```

Use one entry per state directory, project ID and provider instance combination. The server skips ambiguous matches. It checks the role and release before asking for the project, then verifies the notebook source, slug, T3 platform and release on the reply. A missing or incompatible adapter, a changed identity, an empty notebook or a timeout leaves the turn without a handoff. Chat still works.

## Save automatic checkpoints

Change `mode` to `"checkpoint"` and restart the server to enable both recall and writes. Each eligible turn with a known native session can update the project's latest entry. The checkpoint includes the end time, provider turn outcome, T3 thread and run IDs, and native session ID. Set `"includeBrief": true` in the entry to also include the turn number, failure category and whether delegated work was still running. A completed turn does not establish that the task succeeded.

T3 Code carries forward a short, safe open question when available. It leaves prompts, replies, voice transcripts, commands, tool output and workspace files out of the automatic checkpoint. A run update can become the latest entry ahead of a manually written handoff. Use recall mode if you want to curate that entry yourself.

To check a save, finish a private turn and inspect the project's latest handoff with the authorized adapter's `resume` tool. Look for `T3 Code` as observer and the matching run in the evidence. T3 Code uses the revision returned by GBrain and reads back a recorded write. It skips stale or duplicate outcomes and does not retry a rejected or uncertain write. Concurrent updates can leave a turn unrecorded.

## Disable continuity

Switch back to `"recall"` to stop writes. Remove the entry or unset `T3CODE_PROJECT_CONTINUITY` to stop reads too, then restart the host server. Existing records stay in GBrain and previously delivered notes can remain in provider context.
