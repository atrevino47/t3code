import SwiftUI
import WidgetKit

private struct LauncherEntry: TimelineEntry {
  let date = Date()
}

private struct LauncherProvider: TimelineProvider {
  func placeholder(in context: Context) -> LauncherEntry { LauncherEntry() }

  func getSnapshot(in context: Context, completion: @escaping (LauncherEntry) -> Void) {
    completion(LauncherEntry())
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<LauncherEntry>) -> Void) {
    completion(Timeline(entries: [LauncherEntry()], policy: .never))
  }
}

/// No thread metadata, credentials, or conversation text ever reaches the watch face.
private struct LauncherFace: View {
  @Environment(\.widgetFamily) private var family

  var body: some View {
    Group {
      switch family {
      case .accessoryInline:
        Label("T3 Code", systemImage: "waveform")
      case .accessoryRectangular:
        HStack {
          Image(systemName: "waveform.circle.fill")
            .font(.title)
            .widgetAccentable()
          VStack(alignment: .leading) {
            Text("T3 Code").font(.headline)
            Text("Open thread").font(.caption)
          }
        }
      default:
        Text("T3")
          .font(.system(.title3, design: .rounded, weight: .black))
          .widgetAccentable()
      }
    }
    .accessibilityLabel("Open T3 Code")
    .containerBackground(for: .widget) { Color.clear }
    .widgetURL(URL(string: "t3watch://thread"))
  }
}

@main
struct T3Complication: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "T3ThreadLauncher", provider: LauncherProvider()) { _ in
      LauncherFace()
    }
    .configurationDisplayName("T3 Code")
    .description("Open the thread linked from your iPhone.")
    .supportedFamilies([.accessoryCircular, .accessoryRectangular, .accessoryInline])
  }
}
