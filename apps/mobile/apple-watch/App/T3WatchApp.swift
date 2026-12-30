import SwiftUI

@main
@MainActor
struct T3WatchApp: App {
  @Environment(\.scenePhase) private var scenePhase
  @State private var link = PhoneLink()

  var body: some Scene {
    WindowGroup {
      WatchHome(link: link)
        .onChange(of: scenePhase, initial: true) { _, phase in
          switch phase {
          case .active: link.activate()
          case .background: link.leave()
          default: link.resignActive()
          }
        }
        .onOpenURL { url in
          // A complication may request a fresh view. URLs never issue thread commands.
          guard url.scheme == "t3watch", url.host == "thread" else { return }
          link.refresh()
        }
    }
  }
}

struct WatchHome: View {
  let link: PhoneLink

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 10) {
          if let notice = link.notice {
            Text(verbatim: notice)
              .font(.footnote)
              .foregroundStyle(.orange)
          }

          if let snapshot = link.snapshot, snapshot.isLinked {
            ThreadView(link: link, thread: snapshot)
              // Discard drafts, focus and approval sheets on a change of ownership.
              .id(snapshot.binding)
          } else if link.busy {
            ProgressView("Checking iPhone")
              .frame(maxWidth: .infinity)
          } else {
            Label(link.snapshot == nil ? "Connect iPhone" : "Link a thread",
                  systemImage: "iphone.and.arrow.forward")
              .font(.headline)
              .foregroundStyle(.cyan)
            Text("Open a thread in T3 on your iPhone. Tap the ellipsis, then Apple Watch.")
              .font(.footnote)
              .foregroundStyle(.secondary)
          }

          Button {
            link.refresh()
          } label: {
            Label("Refresh", systemImage: "arrow.clockwise")
          }
          .disabled(link.busy)
        }
        .padding(.horizontal, 4)
        .privacySensitive()
      }
      .navigationTitle("T3 Code")
    }
  }
}
