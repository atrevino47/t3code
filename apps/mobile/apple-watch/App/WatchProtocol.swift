import Foundation

struct ThreadSnapshot: Decodable, Equatable {
  struct Approval: Decodable, Equatable {
    let id: String
    let title: String
    let detail: String
  }

  let version: Int
  let revision: Int64
  let binding: String?
  let title: String?
  let machine: String?
  let status: String?
  let answer: String?
  let answerId: String?
  let canCall: Bool?
  let runId: String?
  let approval: Approval?
  let call: String?
  let callId: String?
  let muted: Bool?

  var isLinked: Bool { binding?.isEmpty == false }
  var isOnline: Bool { isLinked && ["idle", "working", "waiting"].contains(status ?? "") }
  var onCall: Bool { ["active", "connecting", "reconnecting"].contains(call ?? "") }

  /// Never retarget a gesture that started in a different thread or approval sheet.
  func accepts(_ action: WatchCommand.Action, shown: ThreadSnapshot) -> Bool {
    guard isLinked, binding == shown.binding else { return false }
    switch action {
    case .refresh: return true
    case .send: return isOnline && status != "waiting"
    case .approve, .deny:
      return isOnline && approval?.id.isEmpty == false && approval == shown.approval
    case .interrupt:
      return isOnline && runId?.isEmpty == false && runId == shown.runId
    case .call:
      return isOnline && canCall == true && (call == nil || call == "idle")
    case .mute, .unmute:
      return isOnline && onCall && callId?.isEmpty == false && callId == shown.callId && shown.onCall && muted == shown.muted
    case .hangup:
      return isOnline && onCall && callId?.isEmpty == false && callId == shown.callId && shown.onCall
    }
  }
}

struct WatchCommand: Encodable {
  enum Action: String, Encodable {
    case refresh, send, interrupt, approve, deny, call, mute, unmute, hangup
  }

  let version = 1
  let id = UUID().uuidString
  let action: Action
  let binding: String?
  let text: String?
  let runId: String?
  let approvalId: String?
  let callId: String?

  init(_ action: Action, shown: ThreadSnapshot? = nil, text: String? = nil) {
    self.action = action
    binding = shown?.binding
    self.text = action == .send ? text : nil
    runId = action == .interrupt ? shown?.runId : nil
    callId = [.mute, .unmute, .hangup].contains(action) ? shown?.callId : nil
    approvalId = action == .approve || action == .deny ? shown?.approval?.id : nil
  }

  static func cleanDraft(_ draft: String) -> String? {
    let message = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    return (1...2_000).contains(message.utf16.count) ? message : nil
  }
}

struct PhoneReply: Decodable {
  let ok: Bool
  let message: String?
  let snapshot: ThreadSnapshot?
}
