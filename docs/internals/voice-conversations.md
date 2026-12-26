# Voice conversations

An existing Codex thread with a running provider session can host a GPT-Live
conversation. Clients need permission to operate the thread. The
[shared controller](../../packages/client-runtime/src/voice-mode/controller.ts)
owns the microphone, playback and WebRTC peer. It creates the ordered
`oai-events` channel before the offer. Audio flows between the client and
OpenAI. The T3 `provider.voice.session` stream carries signaling, temporary
captions and lifecycle events.

The [subscription policy](../../apps/server/src/provider/codexVoicePolicy.ts)
controls provider discovery. Before forwarding an offer, the
[Codex voice module](../../apps/server/src/provider/CodexVoice.ts) checks the
bound thread's provider, project configuration, ChatGPT login and included
usage. It requires a positive `ordinaryUsageAllowed` response. A credit balance
cannot substitute for that response. Usage updates and sign-out events can end
the call. OpenAI controls charging between notifications. The V3 WebRTC call
uses `gpt-live-1.1-codex` and the account's voice settings.

Disconnecting or unsubscribing requests realtime stop. A stop response only
acknowledges that request. The adapter waits for `thread/realtime/closed`
before replacing the call because close notifications lack a session ID.

## Delegating coding work

Codex can start or steer a native turn with a user message wrapped in
`<realtime_delegation>`. The
[Codex adapter](../../apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts)
records a steer on the active run. For an idle thread it interrupts the
native turn and submits the request through the orchestrator as a voice
continuation. If Codex finished before the interrupt, the adapter adopts the
completed turn and replays its events once. Unavailable history after a
reconnect produces an error to avoid repeating work.

The host builds startup items from the bound thread's recent visible messages
and [project context](../../apps/server/src/orchestration-v2/ProjectContext.ts).
It does not enable the native startup scan of other sessions and workspace files.
Shared project notes and optional private continuity are historical evidence.
The live model receives no new permissions.

The adapter serializes spoken results, delayed status changes and short notices
from the current app thread. Replacing the call releases its receiver. A spoken
cancellation requires two distinct final user transcripts within 20 seconds,
with an acknowledged prompt between them and the same native turn still active.

For a successful handoff, `thread/realtime/appendSpeech` sends a short final
answer or an excerpt back to the call. Commentary, partial answers and the
full text of long replies stay on screen. Live captions are transient. [Voice input](../user/voice-input.md) remains
available for dictating a draft.
