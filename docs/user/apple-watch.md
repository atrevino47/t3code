# Apple Watch companion

Use T3 Code on your paired Apple Watch to dictate a message, listen to the latest reply, review a short approval or interrupt work. A complication opens the linked thread without showing its contents on the watch face.

This requires an iPhone build with [the companion enabled](../../apps/mobile/README.md#apple-watch-companion), iOS 18 or later, and watchOS 10 or later. The watch needs a reachable iPhone with a working T3 connection.

## Link one conversation

1. On iPhone, check that T3 Code is installed on the paired watch in Apple's Watch app.
2. Open a private, connected thread in T3 Code. You need permission to operate it.
3. Open the thread's actions menu, select **Apple Watch**, then **Link this thread**. Check the thread title and computer on the watch.
4. On the watch, tap **Dictate or type**, use system dictation or the keyboard, review the draft and tap **Send**. If a task is running, the message queues behind it.

Changing screens on the phone leaves the link in place. Linking a different thread replaces it. To disconnect, open **Apple Watch** in the linked thread's menu and select **Disconnect watch**. Restarting the phone app or changing the paired watch requires a fresh link. If the watch cannot confirm an action, check the thread on your phone before sending a second time.

## Talk and listen

- **Read aloud** plays the latest answer excerpt on your wrist. **Speak updates** reads new answers and announces when work needs attention while this conversation is open and active. Use the phone to see long answers in full.
- **iPhone voice** requests a [live voice call](./providers-codex.md#voice-conversations) on an eligible Codex thread. Open T3 on your iPhone to confirm. The iPhone or its connected headset handles the call audio. The watch can mute, unmute or hang up. Wrist dictation sends text and uses the thread's selected provider.
- **Review request** lets you allow once or deny a simple request. Complex prompts, warnings, secrets and permission changes stay on iPhone. **Interrupt** asks you to confirm the current run. Ending a call leaves coding work running.

If **iPhone voice** is missing, try a call in the same Codex thread on iPhone first. On the host, check `codex --version` and `command -v codex`. If several copies are installed, set **Settings → Providers → Codex → Command** to the absolute path of the current CLI signed in with ChatGPT. The host must be able to verify included usage before opening a call.

The watch receives a small status update, a reply excerpt and eligible approval details. Treat the paired watch as a device with access to that thread. It receives no T3 sign-in credentials or provider keys. **Refresh** requests the current state if updates were delayed while iOS suspended the app.

## Where T3 Connect fits

The watch follows the iPhone's existing T3 connection, including a [remote environment](./remote-access.md). It needs no extra MCP server. An [outside agent](./outside-agents.md) such as Hermes can use T3 Connect's OAuth MCP endpoint separately to work with threads you authorize. Linking a watch does not grant an outside agent access.
