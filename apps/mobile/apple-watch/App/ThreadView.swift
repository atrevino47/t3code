import SwiftUI

private enum Review: Identifiable {
  case approval(ThreadSnapshot)
  case interrupt(ThreadSnapshot)

  var id: String {
    switch self {
    case .approval(let thread): return "approval-" + (thread.approval?.id ?? "")
    case .interrupt(let thread): return "interrupt-" + (thread.runId ?? "")
    }
  }
}

struct ThreadView: View {
  let link: PhoneLink
  let thread: ThreadSnapshot
  @State private var draft = ""
  @State private var review: Review?

  private var status: (label: LocalizedStringKey, color: Color) {
    guard thread.isOnline else { return ("Offline", .orange) }
    if thread.approval != nil { return ("Needs review", .orange) }
    switch thread.status {
    case "waiting": return ("Waiting", .orange)
    case "working": return ("Working", .cyan)
    default: return ("Ready", .mint)
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 5) {
          if link.busy {
            ProgressView().controlSize(.mini)
          } else {
            Circle().fill(status.color).frame(width: 7, height: 7)
          }
          Text(status.label).foregroundStyle(status.color)
          Spacer(minLength: 0)
          if let machine = thread.machine {
            Text(verbatim: machine).lineLimit(1).foregroundStyle(.secondary)
          }
        }
        .font(.caption2.weight(.semibold))
        Text(verbatim: thread.title ?? "T3 thread")
          .font(.headline)
          .fixedSize(horizontal: false, vertical: true)
      }

      if thread.approval != nil {
        Button {
          link.stopSpeaking()
          review = .approval(thread)
        } label: {
          Label("Review request", systemImage: "shield.lefthalf.filled")
        }
        .tint(.orange)
        .disabled(!thread.isOnline || link.busy)
      }

      if thread.onCall && thread.isOnline {
        callControls
      } else if thread.isOnline && thread.status != "waiting" {
        composer
      } else if thread.status == "waiting" && thread.approval == nil {
        Text("Open the pending request on your iPhone.")
          .font(.footnote)
          .foregroundStyle(.secondary)
      } else if !thread.isOnline {
        Text("Reconnect T3 on your iPhone.")
          .font(.footnote)
          .foregroundStyle(.secondary)
      }

      if let answer = thread.answer, !answer.isEmpty {
        VStack(alignment: .leading, spacing: 7) {
          if !thread.onCall {
            Button {
              link.toggleSpeech(for: thread)
            } label: {
              Label(link.speaking ? "Stop reading" : "Read aloud",
                    systemImage: link.speaking ? "stop.fill" : "speaker.wave.2.fill")
            }
            .controlSize(.small)
            .disabled(link.busy && !link.speaking)
          }
          Text(verbatim: answer)
            .font(.footnote)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 14))
      }

      if thread.isOnline && !thread.onCall {
        Toggle("Speak updates", isOn: Binding(
          get: { link.speakReplies },
          set: { link.setSpeakReplies($0, for: thread) }
        ))
        .font(.footnote)
        .accessibilityHint("While this thread is open, the watch reads new replies and announces when work needs attention.")
      }

      if thread.isOnline && !thread.onCall && thread.canCall == true {
        Button {
          link.perform(.call, shown: thread)
        } label: {
          Label("iPhone voice", systemImage: "waveform")
        }
        .tint(.cyan)
        .disabled(link.busy)
        Text("Confirm on iPhone. Calls use iPhone audio.")
          .font(.caption2)
          .foregroundStyle(.secondary)
      }

      if thread.runId != nil && thread.isOnline {
        Button(role: .destructive) {
          link.stopSpeaking()
          review = .interrupt(thread)
        } label: {
          Label("Interrupt", systemImage: "stop.circle")
        }
        .disabled(link.busy)
      }
    }
    .onChange(of: link.sentMessageID) { _, _ in draft = "" }
    .sheet(item: $review) { item in
      ReviewSheet(link: link, item: item)
    }
  }

  private var composer: some View {
    VStack(alignment: .leading, spacing: 6) {
      // watchOS offers system dictation, keyboard and Scribble. Accepting text only edits the draft.
      TextField("Dictate or type", text: $draft)
        .accessibilityHint("Review the message before sending it.")
        .simultaneousGesture(TapGesture().onEnded { link.stopSpeaking() })
      if !draft.isEmpty {
        Text(verbatim: draft)
          .font(.footnote)
          .fixedSize(horizontal: false, vertical: true)
        if draft.utf16.count > 2_000 {
          Text("Shorten your message to 2,000 characters.").font(.caption2).foregroundStyle(.orange)
        }
        HStack {
          Button { draft = "" } label: {
            Image(systemName: "xmark").accessibilityLabel("Clear draft")
          }
          .buttonBorderShape(.circle)
          Button {
            link.perform(.send, shown: thread, text: draft)
          } label: {
            Label("Send", systemImage: "arrow.up")
          }
          .buttonStyle(.borderedProminent)
          .tint(.cyan)
          .disabled(WatchCommand.cleanDraft(draft) == nil)
        }
      }
    }
    .disabled(link.busy)
  }

  private var callControls: some View {
    VStack(alignment: .leading, spacing: 5) {
      Label("iPhone audio", systemImage: "waveform").font(.footnote.weight(.semibold))
      if thread.call == "reconnecting" {
        Text("Reconnecting…").font(.caption)
      } else if thread.call == "connecting" {
        Text("Connecting…").font(.caption)
      }
      HStack {
        Button {
          link.perform(thread.muted == true ? .unmute : .mute, shown: thread)
        } label: {
          Image(systemName: thread.muted == true ? "mic.slash.fill" : "mic.fill")
            .accessibilityLabel(thread.muted == true ? "Unmute iPhone" : "Mute iPhone")
        }
        .tint(thread.muted == true ? .orange : .cyan)
        Button(role: .destructive) {
          link.perform(.hangup, shown: thread)
        } label: {
          Image(systemName: "phone.down.fill").accessibilityLabel("End voice call")
        }
      }
      .disabled(link.busy)
    }
  }
}

private struct ReviewSheet: View {
  @Environment(\.dismiss) private var dismiss
  let link: PhoneLink
  let item: Review

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 10) {
        switch item {
        case .approval(let thread):
          if let request = thread.approval, link.snapshot?.accepts(.approve, shown: thread) == true {
            destination(thread)
            Text(verbatim: request.title).font(.headline)
            Text(verbatim: request.detail)
              .font(.system(.footnote, design: .monospaced))
              .fixedSize(horizontal: false, vertical: true)
              .lineLimit(nil)
            Button("Allow once") { decide(.approve, thread) }.tint(.mint)
            Button("Deny", role: .destructive) { decide(.deny, thread) }
          } else {
            Text("This request changed. Review it again.")
          }
        case .interrupt(let thread):
          if link.snapshot?.accepts(.interrupt, shown: thread) == true {
            destination(thread)
            Text("Interrupt the current task?").font(.headline)
            Text("This may also stop work delegated by this task.").font(.footnote)
            Button("Interrupt", role: .destructive) { decide(.interrupt, thread) }
          } else {
            Text("This task is no longer active.")
          }
        }
        Button("Cancel", role: .cancel) { dismiss() }
      }
      .disabled(link.busy)
      .privacySensitive()
    }
  }

  private func destination(_ thread: ThreadSnapshot) -> some View {
    Text(verbatim: [thread.title, thread.machine].compactMap { $0 }.joined(separator: " · "))
      .font(.caption)
      .foregroundStyle(.secondary)
  }

  private func decide(_ action: WatchCommand.Action, _ thread: ThreadSnapshot) {
    link.perform(action, shown: thread)
    dismiss()
  }
}
