# Share a project brief across threads

A project brief gives agents working on the same T3 Code project a short, shared record of decisions and work in progress. It stays with that project on its environment, including across worktrees and server restarts. Another project or a copy of the repository on another machine has its own brief.

In a project thread with **Full access** and Plan mode off, try asking the agent to save a handoff.

> Update the project brief. We chose SQLite so the app can start offline. Lee owns the migration, which is blocked on the sample data. The next step is to check the schema in `src/schema.ts`. Keep the other decisions and tasks.

In another thread in the project, ask “Read the project brief. What's blocking the migration?” You can also ask the agent to mark a task done, correct a decision, remove old notes or clear the whole brief.

## What gets shared

The brief stores the architecture summary, decisions, tasks with owners and status, blockers, next steps, file references and recent changes an agent explicitly saves. T3 Code doesn't copy conversations, voice transcripts or file contents into it. File references are project-relative paths.

Keep private material, credentials and chat history out of the brief. An agent in another eligible thread, including one using a different provider, can see what you save. Clearing the brief removes it from future reads. It can't remove text already delivered to a conversation.

The brief is unavailable in **No project**, threads shared with guests, and work started through a linked environment. Outside MCP clients cannot access it directly. Agents need an active T3 Code thread with the appropriate tool access.

## How updates work

The agent calls `t3_project_brief_read` to get the current revision, then passes that revision as `expectedRevision` to `t3_project_brief_update`. A new brief starts at revision zero. Each update replaces only the sections supplied. An empty list clears a list, and an empty string clears the architecture summary.

The brief fits in 4 KiB. If an update is too large, ask the agent to condense older decisions and completed work. If two agents edit at once, the second agent must read the latest revision and merge its changes. The brief is a handoff, so verify it against current project files before acting.
