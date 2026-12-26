/**
 * A call is foreground state. Hold only its receiver, never a backlog to play
 * to a future caller. The app thread id is local to the hosting T3 server.
 */
const receivers = new Map<string, { receive: (text: string) => void }>();

export function subscribeVoiceNotices(
  threadId: string,
  receive: (text: string) => void,
): () => void {
  const subscription = { receive };
  receivers.set(threadId, subscription);
  return () => {
    // A late finalizer from a replaced call cannot disconnect the new one.
    if (receivers.get(threadId) === subscription) receivers.delete(threadId);
  };
}

export function publishVoiceNotice(threadId: string, text: string): void {
  const receiver = receivers.get(threadId);
  if (!receiver) return;
  const spoken = text.trim();
  if (spoken.length === 0 || spoken.length > 500) return;
  receiver.receive(spoken);
}
