import AVFAudio
import Foundation
import Observation
import WatchConnectivity

/// The phone owns access and execution. This process keeps a single verified snapshot in memory.
@MainActor @Observable
final class PhoneLink: NSObject, WCSessionDelegate, AVSpeechSynthesizerDelegate {
  private(set) var snapshot: ThreadSnapshot?
  private(set) var busy = false
  private(set) var speaking = false
  private(set) var speakReplies = false
  private(set) var notice: String?
  private(set) var sentMessageID: String?

  @ObservationIgnored private var active = false
  @ObservationIgnored private var foreground = false
  @ObservationIgnored private var seenAnswers = Set<String>()
  @ObservationIgnored private var refreshRequired = false
  @ObservationIgnored private var pending: WatchCommand?
  @ObservationIgnored private var deadline: Task<Void, Never>?
  @ObservationIgnored private var pendingContext: ThreadSnapshot?
  @ObservationIgnored private var utteranceID: ObjectIdentifier?
  @ObservationIgnored private let speech = AVSpeechSynthesizer()

  override init() {
    super.init()
    speech.delegate = self
    // Ask watchOS to manage short, user-initiated speech and audio interruptions.
    speech.usesApplicationAudioSession = false
  }

  func activate() {
    active = true
    foreground = true
    guard WCSession.isSupported() else {
      disconnect("Watch pairing is unavailable.")
      return
    }
    let session = WCSession.default
    session.delegate = self
    if session.activationState != .activated {
      session.activate()
    } else if !busy && !refreshRequired {
      refresh()
    }
  }

  func resignActive() {
    foreground = false
    stopSpeaking()
  }

  func leave() {
    active = false
    resignActive()
    speakReplies = false
    seenAnswers.removeAll()
    snapshot = nil
    pendingContext = nil
    if busy {
      disconnect(failureMessage)
    } else if !refreshRequired {
      notice = nil
    }
  }

  private var failureMessage: String {
    if let pending, pending.action != .refresh {
      return "No confirmation. Check T3 on your iPhone before trying again."
    }
    return "Open T3 on your iPhone, then refresh."
  }

  private func disconnect(_ message: String) {
    stopSpeaking()
    speakReplies = false
    seenAnswers.removeAll()
    finish()
    snapshot = nil
    pendingContext = nil
    refreshRequired = true
    notice = message
  }

  private func finish() {
    deadline?.cancel()
    deadline = nil
    busy = false
    pending = nil
  }

  func refresh() {
    guard active, !busy, WCSession.isSupported() else { return }
    refreshRequired = false
    let session = WCSession.default
    guard session.activationState == .activated else {
      session.activate()
      return
    }
    send(WatchCommand(.refresh))
  }

  func perform(_ action: WatchCommand.Action, shown: ThreadSnapshot, text: String? = nil) {
    guard foreground, !busy else { return }
    guard let snapshot, snapshot.accepts(action, shown: shown) else {
      notice = "The thread changed. Review it again."
      return
    }
    let draft = WatchCommand.cleanDraft(text ?? "")
    if action == .send && draft == nil { return }
    stopSpeaking()
    send(WatchCommand(action, shown: shown, text: draft))
  }

  private func send(_ request: WatchCommand) {
    let session = WCSession.default
    guard session.activationState == .activated, session.isReachable else {
      disconnect("Open T3 on your iPhone, then refresh.")
      return
    }
    guard let data = try? JSONEncoder().encode(request), data.count <= 16 * 1024 else {
      notice = "Shorten the message and try again."
      return
    }
    let id = request.id
    pending = request
    busy = true
    notice = nil
    // Never queue writes for a later connection. A late receipt must not unlock a newer action.
    deadline = Task { [weak self] in
      try? await Task.sleep(for: .seconds(15))
      guard !Task.isCancelled, let self, self.pending?.id == id else { return }
      self.disconnect(self.failureMessage)
    }
    session.sendMessage(["request": String(decoding: data, as: UTF8.self)], replyHandler: { [weak self] result in
      let reply = result["reply"] as? String
      Task { @MainActor in self?.receive(reply, id: id) }
    }, errorHandler: { [weak self] _ in
      Task { @MainActor in self?.receive(nil, id: id) }
    })
  }

  private func receive(_ json: String?, id: String) {
    guard let command = pending, command.id == id else { return }
    guard let json, json.utf8.count <= 48 * 1024,
          let reply = try? JSONDecoder().decode(PhoneReply.self, from: Data(json.utf8))
    else {
      disconnect(failureMessage)
      return
    }
    finish()
    if let latest = reply.snapshot {
      accept(latest)
      if let pendingContext, pendingContext.revision > latest.revision {
        guard !pendingContext.isLinked || pendingContext.binding == latest.binding else {
          disconnect("The linked thread changed. Refresh to reconnect.")
          return
        }
        accept(pendingContext)
      }
      pendingContext = nil
    } else if !reply.ok || command.action == .refresh {
      disconnect(reply.message ?? "Refresh in T3 on your iPhone.")
      return
    }
    guard !refreshRequired else { return }
    if !reply.ok {
      notice = reply.message ?? "Request declined. Check your iPhone."
      return
    }
    if command.action == .send && command.binding == snapshot?.binding {
      sentMessageID = command.id
    }
    if reply.snapshot == nil {
      refresh()
    } else if command.binding == nil || command.binding == snapshot?.binding {
      notice = reply.message
      if notice == nil {
        if command.action == .send { notice = "Message sent." }
        if command.action == .call { notice = "Confirm voice on your iPhone." }
      }
    }
  }

  private func accept(_ update: ThreadSnapshot) {
    guard update.version == 1, update.revision > 0 else {
      disconnect("Update T3 on your iPhone and watch.")
      return
    }
    if let snapshot, snapshot.revision >= update.revision { return }
    let wasWaiting = snapshot?.status == "waiting"
    let relinked = snapshot?.binding != update.binding
    if relinked || !update.isOnline || update.onCall {
      speakReplies = false
      if relinked { seenAnswers.removeAll() }
    }
    if relinked || !update.isOnline || snapshot?.answer != update.answer ||
       update.onCall || update.approval != nil {
      stopSpeaking()
    }
    snapshot = update
    notice = nil
    // Mark even silent arrivals as seen. A later refresh, relink or opt-in must never read old text.
    let isNew = update.answerId.map { !$0.isEmpty && seenAnswers.insert($0).inserted } ?? false
    guard speakReplies, foreground else { return }
    if update.status == "waiting" {
      if !wasWaiting { read("T3 needs your attention.") }
      return
    }
    if isNew, let text = update.answer, !text.isEmpty { read(text) }
  }

  private func receiveContext(_ json: String?) {
    guard active, !refreshRequired else { return }
    guard let json, json.utf8.count <= 48 * 1024,
          let update = try? JSONDecoder().decode(ThreadSnapshot.self, from: Data(json.utf8))
    else {
      disconnect("Refresh to reconnect to T3.")
      return
    }
    // Application context survives a restart. Wait for a fresh reply before showing any of it.
    if snapshot == nil {
      if pending?.action == .refresh && update.revision > (pendingContext?.revision ?? 0) {
        pendingContext = update
      }
      return
    }
    accept(update)
  }

  private func reachabilityChanged() {
    guard active else { return }
    if !WCSession.default.isReachable {
      disconnect(failureMessage)
    } else if !busy && !refreshRequired {
      refresh()
    }
  }

  nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState,
                           error: Error?) {
    Task { @MainActor [weak self] in self?.reachabilityChanged() }
  }

  nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
    Task { @MainActor [weak self] in self?.reachabilityChanged() }
  }

  nonisolated func session(_ session: WCSession, didReceiveApplicationContext context: [String: Any]) {
    let json = context["snapshot"] as? String
    Task { @MainActor [weak self] in self?.receiveContext(json) }
  }

  func setSpeakReplies(_ enabled: Bool, for shown: ThreadSnapshot) {
    guard foreground, shown.binding == snapshot?.binding, shown.isOnline, !shown.onCall else { return }
    speakReplies = enabled
    if !enabled { stopSpeaking() }
  }

  func toggleSpeech(for shown: ThreadSnapshot) {
    if speaking {
      stopSpeaking()
      return
    }
    guard foreground, !busy, let snapshot, snapshot.binding == shown.binding, !snapshot.onCall,
          snapshot.answer == shown.answer, let text = shown.answer, !text.isEmpty else { return }
    read(text)
  }

  private func read(_ text: String) {
    stopSpeaking()
    let utterance = AVSpeechUtterance(string: text)
    utteranceID = ObjectIdentifier(utterance)
    speaking = true
    speech.speak(utterance)
  }

  func stopSpeaking() {
    utteranceID = nil
    speaking = false
    speech.stopSpeaking(at: .immediate)
  }

  private nonisolated func speechEnded(_ utterance: AVSpeechUtterance) {
    let id = ObjectIdentifier(utterance)
    Task { @MainActor [weak self] in
      guard let self, self.utteranceID == id else { return }
      self.utteranceID = nil
      self.speaking = false
    }
  }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    speechEnded(utterance)
  }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    speechEnded(utterance)
  }
}
