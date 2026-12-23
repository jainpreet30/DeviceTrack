// Lock Screen / Home Screen widget: shows who has this iPhone. Tapping it opens check-in.
import WidgetKit
import SwiftUI

struct DTEntry: TimelineEntry {
    let date: Date
    let state: DTState?
    let enrolled: Bool
}

struct DTProvider: TimelineProvider {
    func placeholder(in context: Context) -> DTEntry {
        DTEntry(date: .now, state: nil, enrolled: true)
    }

    func getSnapshot(in context: Context, completion: @escaping (DTEntry) -> Void) {
        completion(DTEntry(date: .now, state: DTStore.shared.state, enrolled: DTStore.shared.enrolled))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<DTEntry>) -> Void) {
        Task {
            let enrolled = DTStore.shared.enrolled
            var state = DTStore.shared.state
            // While something is waiting to be sent, the phone knows better than the server. The app sends it.
            if enrolled, DTStore.shared.queue.isEmpty, let fresh = try? await Api.state() { state = fresh }
            let entry = DTEntry(date: .now, state: state, enrolled: enrolled)
            completion(Timeline(entries: [entry], policy: .after(Date().addingTimeInterval(15 * 60))))
        }
    }
}

struct DTWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: DTEntry

    private var held: Bool { entry.state?.holder != nil }
    private var title: String {
        guard entry.enrolled else { return "Not set up" }
        return entry.state?.holder?.name ?? "Free – tap to check in"
    }
    private var subtitle: String {
        guard entry.enrolled else { return "Open DeviceTrack" }
        return [entry.state?.device.name, entry.state?.place].compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
        content
            .widgetURL(URL(string: "devicetrack://checkin"))
            .containerBackground(for: .widget) { Color.clear }
    }

    @ViewBuilder private var content: some View {
        switch family {
        case .accessoryInline:
            Text(held ? "📱 \(title)" : "📱 Free – tap to check in")
        case .accessoryCircular:
            ZStack {
                AccessoryWidgetBackground()
                Image(systemName: held ? "person.fill.checkmark" : "person.fill.questionmark")
                    .font(.title2)
            }
        case .accessoryRectangular:
            VStack(alignment: .leading, spacing: 2) {
                Text(held ? "Checked out" : "DeviceTrack").font(.caption2).foregroundStyle(.secondary)
                Text(title).font(.headline).widgetAccentable().lineLimit(1)
                Text(subtitle).font(.caption).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        default:
            VStack(alignment: .leading, spacing: 6) {
                Image(systemName: DT.kind == "iPad" ? "ipad" : "iphone").font(.title2).foregroundStyle(held ? .red : .green)
                Text(held ? "Checked out" : "Free").font(.caption).foregroundStyle(.secondary)
                Text(title).font(.headline).lineLimit(2)
                Spacer(minLength: 0)
                Text(subtitle).font(.caption2).foregroundStyle(.secondary).lineLimit(2)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        }
    }
}

@main
struct DeviceTrackWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "DeviceTrackWidget", provider: DTProvider()) { entry in
            DTWidgetView(entry: entry)
        }
        .configurationDisplayName("Who has this device")
        .description("Shows who has this test device. Tap to check in.")
        .supportedFamilies([.accessoryRectangular, .accessoryInline, .accessoryCircular, .systemSmall])
    }
}
