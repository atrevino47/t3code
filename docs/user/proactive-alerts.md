# Proactive alerts

During a [voice conversation](./providers-codex.md#voice-conversations), you can keep talking while work runs. If something needs attention, you may hear a short update in that thread’s call.

- **Builds** — If a build fails, open the [activity log](./activity-log.md) for the command and its output. T3 waits until the turn ends to give the agent a chance to retry. A successful retry keeps the call quiet. T3 recognizes common build commands, but it can miss builds inside scripts. A failed background build or watched pull request can also trigger an update.
- **Delegated work** — A [subagent](./subagents.md) can report a failure or ask a question in the parent thread. If it needs your approval, open the subagent to review the request. The alert itself never grants permission.
- **Scheduled tasks** — You may hear when a run fails or gets stuck in the queue. Check **Settings → Scheduled tasks** for the last result. If an earlier occurrence is on hold, resume or remove it in the destination thread. An ordinary skipped check stays quiet. A task that fails before it has a destination thread appears in Settings only.

Alerts use short, fixed phrases. They leave command output, task details and questions in the thread. You won’t hear updates from unrelated threads, a replay of old alerts when you start a call, or an extra announcement for every successful turn.

## Choose how to hear about work

On web and desktop, open **Settings → General → Notifications** to choose system alerts and sounds. **Only when a thread needs you** keeps ordinary completions quiet. On your phone, see [Mobile notifications](./mobile-notifications.md).

Spoken alerts are part of the live call. **Mute** pauses your microphone. **Stop** ends the call and its spoken alerts while work continues. With no call open, you can still check the thread or the [scheduled task](./project-settings.md#scheduled-tasks-and-webhooks).
