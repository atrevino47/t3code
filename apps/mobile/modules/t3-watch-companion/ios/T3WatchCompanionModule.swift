import ExpoModulesCore
import Foundation
import WatchConnectivity

public final class T3WatchCompanionModule: Module {
  private let relay = WatchRelay()

  public func definition() -> ModuleDefinition {
    Name("T3WatchCompanion")
    Events("onWatchRequest", "onWatchInvalidated")

    Function("isSupported") { WatchRelay.supported }
    Function("status") { self.relay.status() }

    OnStartObserving {
      self.relay.observe({ [weak self] id, request in
        self?.sendEvent("onWatchRequest", [
          "id": id, "request": request,
          "expiresAt": Int64(Date().timeIntervalSince1970 * 1000) + 10_000
        ])
      }, invalidated: { [weak self] in
        self?.sendEvent("onWatchInvalidated", [:])
      })
    }
    OnStopObserving { self.relay.observe(nil) }

    AsyncFunction("activate") {
      self.relay.activate()
    }.runOnQueue(relay.queue)

    AsyncFunction("publish") { (snapshot: String) in
      try self.relay.publish(snapshot)
    }.runOnQueue(relay.queue)

    AsyncFunction("respond") { (id: String, reply: String) in
      self.relay.respond(id: id, reply: reply)
    }.runOnQueue(relay.queue)

    OnDestroy { self.relay.shutdown() }
  }
}

private struct RequestHeader: Decodable {
  let version: Int
  let id: UUID
  let action: String
}

private struct SnapshotHeader: Decodable {
  let version: Int
  let revision: Int64
  let binding: String?
}

private struct ReplyHeader: Decodable {
  let ok: Bool
}

private enum WatchRelayError: Error {
  case invalidSnapshot
  case transferFailed
}

// All mutations run on the same queue, including Expo calls, delegate events and deadlines.
// The iPhone app owns authorization. Only status uses the store-and-forward channel.
private final class WatchRelay: NSObject, WCSessionDelegate {
  typealias Reply = ([String: Any]) -> Void
  typealias RequestReceiver = (String, String) -> Void

  static var supported: Bool {
    Bundle.main.object(forInfoDictionaryKey: "T3AppleWatchEnabled") as? Bool == true
      && WCSession.isSupported()
  }

  let queue = DispatchQueue(label: "com.t3tools.watch.relay")
  private var session: WCSession?
  private var receiver: RequestReceiver?
  private var invalidated: (() -> Void)?
  private var waitingForClear = false
  private var unsent: String?
  private var lastRevision: Int64 = 0
  private var pending: [String: (reply: Reply, timeout: DispatchWorkItem)] = [:]

  // Expo reads this synchronously on the JS thread. Use only WCSession's own state.
  func status() -> String {
    guard Self.supported else { return "disabled" }
    let current = WCSession.default
    guard current.delegate === self else { return "disabled" }
    guard current.activationState == .activated else { return "activating" }
    guard current.isPaired else { return "unpaired" }
    guard current.isWatchAppInstalled else { return "missing" }
    return current.isReachable ? "ready" : "unreachable"
  }

  func observe(_ receiver: RequestReceiver?, invalidated: (() -> Void)? = nil) {
    queue.async {
      self.receiver = receiver
      self.invalidated = invalidated
      if receiver == nil { self.failPending() }
    }
  }

  func activate() {
    guard Self.supported else { return }
    let current = WCSession.default
    session = current
    current.delegate = self
    current.activate()
  }

  func publish(_ snapshot: String) throws {
    guard let session, session.delegate === self else { return }
    guard snapshot.utf8.count <= 48 * 1024,
          let header = try? JSONDecoder().decode(SnapshotHeader.self, from: Data(snapshot.utf8)),
          header.version == 1, header.revision > 0 else {
      throw WatchRelayError.invalidSnapshot
    }
    // Don't let an older publish supersede a newer one, especially after unlink.
    guard header.revision >= lastRevision else { return }
    if waitingForClear && header.binding != nil { return }
    waitingForClear = false
    lastRevision = header.revision
    unsent = snapshot
    try flush(session)
  }

  // Application context replaces older updates and works even when the watch is asleep.
  private func flush(_ session: WCSession) throws {
    guard session.delegate === self, session.activationState == .activated,
          session.isPaired, session.isWatchAppInstalled, let unsent else { return }
    do {
      try session.updateApplicationContext(["snapshot": unsent])
      self.unsent = nil
    } catch {
      throw WatchRelayError.transferFailed
    }
  }

  func respond(id: String, reply: String) {
    guard let delivery = pending.removeValue(forKey: id) else { return }
    delivery.timeout.cancel()
    guard reply.utf8.count <= 48 * 1024,
          (try? JSONDecoder().decode(ReplyHeader.self, from: Data(reply.utf8))) != nil else {
      delivery.reply(Self.unavailable)
      return
    }
    delivery.reply(["reply": reply])
  }

  private static let unavailable = ["reply": #"{"ok":false,"message":"Open T3 Code on your iPhone and refresh."}"#]
  private static let invalid = ["reply": #"{"ok":false,"message":"The watch request is invalid."}"#]
  private static let timedOut = ["reply": #"{"ok":false,"message":"No confirmation. Refresh before trying again."}"#]

  private func failPending() {
    let requests = pending.values
    pending.removeAll()
    for delivery in requests {
      delivery.timeout.cancel()
      delivery.reply(Self.unavailable)
    }
  }

  func shutdown() {
    queue.async {
      self.receiver = nil
      self.invalidated = nil
      self.unsent = nil
      self.failPending()
      if self.session?.delegate === self { self.session?.delegate = nil }
      self.session = nil
    }
  }

  func session(
    _ session: WCSession,
    activationDidCompleteWith activationState: WCSessionActivationState,
    error: Error?
  ) {
    queue.async {
      guard session.delegate === self else { return }
      if activationState == .activated {
        try? self.flush(session)
      } else {
        self.failPending()
      }
    }
  }

  // A newly paired watch must receive an explicit grant on the iPhone.
  private func revoke() {
    unsent = nil
    waitingForClear = true
    failPending()
    invalidated?()
  }

  func sessionWatchStateDidChange(_ session: WCSession) {
    queue.async {
      guard session.delegate === self else { return }
      if session.activationState == .activated && session.isPaired && session.isWatchAppInstalled {
        try? self.flush(session)
      } else {
        self.revoke()
      }
    }
  }

  func sessionReachabilityDidChange(_ session: WCSession) {
    queue.async {
      if session.isReachable { try? self.flush(session) }
    }
  }

  func sessionDidBecomeInactive(_ session: WCSession) {
    queue.async { self.revoke() }
  }

  func sessionDidDeactivate(_ session: WCSession) {
    queue.async {
      self.revoke()
      if session.delegate === self { session.activate() }
    }
  }

  func session(
    _ session: WCSession,
    didReceiveMessage message: [String: Any],
    replyHandler: @escaping Reply
  ) {
    guard message.count == 1, let request = message["request"] as? String,
          request.utf8.count <= 16 * 1024,
          let header = try? JSONDecoder().decode(RequestHeader.self, from: Data(request.utf8)),
          header.version == 1, !header.action.isEmpty else {
      replyHandler(Self.invalid)
      return
    }
    queue.async {
      guard session.delegate === self, session.activationState == .activated,
            session.isPaired, session.isWatchAppInstalled, !self.waitingForClear, let receive = self.receiver,
            self.pending.count < 8 else {
        replyHandler(Self.unavailable)
        return
      }
      // A watch request ID identifies a user action, not a callback. Repeated IDs
      // still need independent replies, even if the app deduplicates the action.
      let id = UUID().uuidString
      let timeout = DispatchWorkItem { [weak self] in
        self?.pending.removeValue(forKey: id)?.reply(Self.timedOut)
      }
      self.pending[id] = (replyHandler, timeout)
      self.queue.asyncAfter(deadline: .now() + 12, execute: timeout)
      receive(id, request)
    }
  }
}
