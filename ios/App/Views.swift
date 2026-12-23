import SwiftUI

struct ContentView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        NavigationStack {
            if model.enrolled { StatusView() } else { EnrollView() }
        }
        .fullScreenCover(isPresented: $model.showCheckIn) {
            CheckInView().environmentObject(model)
        }
    }
}

// MARK: - First-run enrollment

struct EnrollView: View {
    @EnvironmentObject var model: AppModel
    @State private var server = DTStore.shared.serverURL
    @State private var key = ""
    @State private var name = ""

    var body: some View {
        Form {
            Section {
                Text("Enter the DeviceTrack server and enrollment key (ask whoever runs DeviceTrack).")
                    .font(.callout).foregroundStyle(.secondary)
                TextField("https://devicetrack.example.com", text: $server)
                    .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                SecureField("Enrollment key", text: $key)
                TextField("Device name, e.g. iPhone 13 (QA)", text: $name)
            }
            if let error = model.error {
                Section { Text(error).foregroundStyle(.red) }
            }
            Section {
                Button(model.busy ? "Enrolling…" : "Enroll this iPhone") {
                    let url = server.hasPrefix("http") ? server : "https://\(server)"
                    Task { await model.enroll(server: url, key: key, name: name) }
                }
                .disabled(model.busy || server.isEmpty || key.isEmpty || name.isEmpty)
            }
        }
        .navigationTitle("Set up this iPhone")
    }
}

// MARK: - Shared look (same colours as the Android app)

private enum Look {
    static let accent = Color(red: 0.23, green: 0.51, blue: 0.96)
    static let page = Color(red: 0.09, green: 0.11, blue: 0.14)
    static let field = Color(red: 0.13, green: 0.16, blue: 0.21)
    static let muted = Color(red: 0.58, green: 0.63, blue: 0.69)
    static let radius: CGFloat = 12
}

private struct FilledButton: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.headline)
            .foregroundStyle(.white)
            .padding(.horizontal, 16)
            .frame(minHeight: 50)
            .background(Look.accent, in: RoundedRectangle(cornerRadius: Look.radius))
            .opacity(isEnabled ? (configuration.isPressed ? 0.8 : 1) : 0.4)
    }
}

// MARK: - Status

struct StatusView: View {
    @EnvironmentObject var model: AppModel
    @State private var confirmUnenroll = false
    @State private var pickOffice = false

    private var held: Bool { model.state?.holder != nil }
    private var offices: [DTOffice] { model.state?.offices ?? [] }

    var body: some View {
        List {
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    Text(held ? "IN USE" : "AVAILABLE")
                        .font(.caption2.bold())
                        .foregroundStyle(held ? Color.orange : Color.green)
                        .padding(.horizontal, 10).padding(.vertical, 4)
                        .background((held ? Color.orange : Color.green).opacity(0.14), in: Capsule())
                    Text(model.state?.holder.map { "With \($0.name)" } ?? "Nobody has it").font(.title2.bold())
                    Text(model.state?.place ?? "Office unknown").font(.subheadline).foregroundStyle(.secondary)
                    if model.waitingToSend {
                        Text("Offline · saved, will send when back online")
                            .font(.footnote).foregroundStyle(.orange)
                    }
                    HStack(spacing: 10) {
                        Button { model.askWho() } label: {
                            Text(held ? "Switch user" : "Check out").frame(maxWidth: .infinity)
                        }
                        .buttonStyle(FilledButton())
                        if held {
                            Button { startReturn() } label: {
                                Text("Return").font(.headline).foregroundStyle(Color.primary)
                                    .frame(maxWidth: .infinity, minHeight: 50)
                                    .overlay(RoundedRectangle(cornerRadius: Look.radius).stroke(Color(.separator)))
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .confirmationDialog("Where are you leaving it?", isPresented: $pickOffice, titleVisibility: .visible) {
                                ForEach(offices) { office in
                                    Button(office.name) { Task { await model.giveBack(office: office) } }
                                }
                            }
                        }
                    }
                    .disabled(model.busy)
                    .padding(.top, 8)
                }
                .padding(.vertical, 6)
            }
            if let error = model.error {
                Section { Text(error).foregroundStyle(.red) }
            }

            Section {
                DisclosureGroup("Set up on this iPhone (once)") {
                    SetupStep(n: 1, title: "Lock Screen widget",
                              detail: "Long-press the Lock Screen → Customize → Lock Screen → tap the widget area → add “DeviceTrack”. Everyone sees who has the phone before unlocking it, and tapping it opens check-in.")
                    SetupStep(n: 2, title: "Office Wi-Fi automation",
                              detail: "Shortcuts → Automation → + → Wi-Fi → choose each office's network → Run Immediately → action “Update DeviceTrack location”. The server then knows the phone is in use, and sends a check-in reminder if nobody is checked in.")
                    SetupStep(n: 3, title: "Check in when testing starts",
                              detail: "Shortcuts → Automation → + → App → choose the apps you test (or Settings) → Is Opened → Run Immediately → New Blank Automation. Add “Does this iPhone need check-in?”, then “If” (result is true), and put “Check in to DeviceTrack” inside the If. It only asks when nobody has the phone.")
                    SetupStep(n: 4, title: "Notifications",
                              detail: "Allow notifications for DeviceTrack so “Who's using this iPhone?” reminders arrive.")
                }
            }

            Section {
                HStack {
                    Text(DTStore.shared.serverURL).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                    Spacer()
                    Button("Unenroll", role: .destructive) { confirmUnenroll = true }
                        .buttonStyle(.borderless)
                }
                .font(.footnote)
            }
        }
        .navigationTitle(model.state?.device.name ?? "DeviceTrack")
        .refreshable { await model.refresh() }
        .confirmationDialog("Remove this iPhone's DeviceTrack setup?", isPresented: $confirmUnenroll, titleVisibility: .visible) {
            Button("Unenroll", role: .destructive) { model.unenroll() }
        }
    }

    /// Ask which office it's being left in; with no offices set up on the server, just return it.
    private func startReturn() {
        if offices.isEmpty { Task { await model.giveBack() } } else { pickOffice = true }
    }
}

private struct SetupStep: View {
    let n: Int
    let title: String
    let detail: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("\(n). \(title)").font(.subheadline.bold())
            Text(detail).font(.footnote).foregroundStyle(.secondary)
        }
        .padding(.vertical, 2)
    }
}

// MARK: - Check-in screen

/// Full screen: pick your name from a searchable dropdown, or, if it isn't there, create it. Then
/// pick the office: the one from your last check-in is already selected. The field sits near the top, so the keyboard never covers it.
struct CheckInView: View {
    @EnvironmentObject var model: AppModel
    @State private var selectedId: String?
    /// A name that isn't on the server yet; added when they check out.
    @State private var newName: String?
    @State private var office: String?
    @State private var open = false
    @State private var search = ""
    @FocusState private var typing: Bool

    private let rowHeight: CGFloat = 48

    /// Whoever already has the phone isn't offered again.
    private var users: [DTUser] { model.state?.otherUsers ?? [] }
    private var selected: DTUser? { users.first { $0.id == selectedId } }
    private var offices: [DTOffice] { model.state?.offices ?? [] }
    private var officePicked: Bool { offices.isEmpty || offices.contains { $0.id == office } }
    private var nameChosen: Bool { selected != nil || newName != nil }
    private var holderName: String? { model.state?.holder?.name }
    private var query: String {
        String(search.split(whereSeparator: \.isWhitespace).joined(separator: " ").prefix(60))
    }
    private var matches: [DTUser] {
        query.isEmpty ? users : users.filter { $0.name.localizedCaseInsensitiveContains(query) }
    }
    private var canCreate: Bool {
        query.count >= 2
            && !users.contains { same($0.name, query) }
            && !same(holderName ?? "", query)
    }
    /// Shown under the names when there's nothing to tap there.
    private var note: String? {
        if canCreate { return nil }
        if let holderName, same(holderName, query) { return "\(holderName) already has this iPhone" }
        if !matches.isEmpty { return nil }
        return query.isEmpty ? "Type your name to add it" : "Keep typing your full name"
    }
    private var subtitle: String {
        [holderName.map { "Now with \($0)" }, model.state?.device.name, model.state?.office?.name]
            .compactMap { $0 }.joined(separator: "  ·  ")
    }

    private func same(_ a: String, _ b: String) -> Bool { a.caseInsensitiveCompare(b) == .orderedSame }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("Who's using\nthis iPhone?").font(.largeTitle.bold()).foregroundStyle(.white)
            Text(subtitle).font(.subheadline).foregroundStyle(Look.muted).padding(.top, 8)

            Text("YOUR NAME")
                .font(.caption.bold()).foregroundStyle(Look.muted)
                .padding(.top, 28).padding(.bottom, 8)
            nameField
            if open { dropdown.padding(.top, 8) }
            if !open && !offices.isEmpty { officeButtons }

            if !open, let error = model.error {
                Text(error).font(.subheadline).foregroundStyle(.red).padding(.top, 12)
            } else if !open && nameChosen && !officePicked {
                Text("Now pick your office.").font(.subheadline).foregroundStyle(Look.muted).padding(.top, 12)
            } else if !open && !nameChosen && users.isEmpty {
                Text("Couldn't load names. Check Wi-Fi, or open the list and type your name.")
                    .font(.subheadline).foregroundStyle(Look.muted).padding(.top, 12)
            }

            Spacer(minLength: 12)

            if !typing { bottomBar } // leaves the room to the list while the keyboard is up
        }
        .padding(.horizontal, 24)
        .padding(.top, 24)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Look.page.ignoresSafeArea())
        .preferredColorScheme(.dark)
    }

    private var nameField: some View {
        Button { setOpen(!open) } label: {
            HStack {
                Text(selected?.name ?? newName.map { "\($0)  (new)" } ?? "Select your name")
                    .foregroundStyle(nameChosen ? Color.white : Look.muted)
                    .lineLimit(1)
                Spacer()
                Image(systemName: open ? "chevron.up" : "chevron.down").font(.footnote.bold()).foregroundStyle(Look.muted)
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 54)
            .background(Look.field, in: RoundedRectangle(cornerRadius: Look.radius))
            .overlay(RoundedRectangle(cornerRadius: Look.radius).stroke(open ? Look.accent : Color.clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(model.busy)
    }

    /// One button per office, side by side; the chosen one is filled in.
    private var officeButtons: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("OFFICE").font(.caption.bold()).foregroundStyle(Look.muted)
            HStack(spacing: 10) {
                ForEach(offices) { o in
                    Button { office = o.id } label: {
                        Text(o.name).font(.body.bold()).foregroundStyle(.white).lineLimit(1)
                            .frame(maxWidth: .infinity, minHeight: 52)
                            .background(office == o.id ? Look.accent : Look.field,
                                        in: RoundedRectangle(cornerRadius: Look.radius))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(office == o.id ? .isSelected : [])
                }
            }
        }
        .padding(.top, 20)
        .disabled(model.busy)
    }

    private var dropdown: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass").foregroundStyle(Look.muted)
                TextField("Search or type a new name", text: $search)
                    .textInputAutocapitalization(.words)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
                    .focused($typing)
                    .onSubmit { submitSearch() }
                    .foregroundStyle(.white)
            }
            .padding(.horizontal, 16)
            .frame(height: 52)
            Divider()
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(matches) { user in
                        row(user.id == selectedId ? "✓  \(user.name)" : user.name,
                            color: user.id == selectedId ? Look.accent : Color.white) { select(user) }
                    }
                    if canCreate {
                        row(offices.isEmpty ? "+  Create “\(query)” and check out" : "+  Create “\(query)”", color: Look.accent) { create() }
                    } else if let note {
                        Text(note).foregroundStyle(Look.muted)
                            .padding(.horizontal, 16)
                            .frame(maxWidth: .infinity, minHeight: rowHeight, alignment: .leading)
                    }
                }
            }
            .frame(maxHeight: CGFloat(matches.count + (canCreate || note != nil ? 1 : 0)) * rowHeight)
        }
        .background(Look.field, in: RoundedRectangle(cornerRadius: Look.radius))
        .clipShape(RoundedRectangle(cornerRadius: Look.radius))
    }

    private func row(_ title: String, color: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title).foregroundStyle(color).lineLimit(1).truncationMode(.middle)
                .padding(.horizontal, 16)
                .frame(maxWidth: .infinity, minHeight: rowHeight, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var bottomBar: some View {
        VStack(spacing: 0) {
            Button {
                let picked = office
                if let user = selected {
                    setOpen(false)
                    Task { await model.checkout(user, office: picked) }
                } else if let name = newName {
                    setOpen(false)
                    Task { await model.addAndCheckout(name: name, office: picked) }
                }
            } label: {
                Text(model.busy && !open ? "Please wait…" : "Check in").frame(maxWidth: .infinity)
            }
            .buttonStyle(FilledButton())
            .disabled(model.busy || !nameChosen || !officePicked)
            Button("Just looking · 5 min") { model.snooze() }
                .foregroundStyle(Look.muted)
                .font(.subheadline.bold())
                .padding(.vertical, 14)
                .disabled(model.busy)
        }
    }

    private func setOpen(_ on: Bool) {
        if on { model.error = nil }
        typing = false
        search = ""
        open = on
    }

    private func select(_ user: DTUser) {
        preselectOffice(user.office)
        selectedId = user.id
        newName = nil
        setOpen(false)
    }

    /// Their last office, unless they tapped an office before choosing a name.
    private func preselectOffice(_ remembered: String?) {
        if nameChosen || office == nil {
            office = offices.contains { $0.id == remembered } ? remembered : nil
        }
    }

    private func create() {
        let name = query
        guard canCreate, !model.busy else { return }
        preselectOffice(nil)
        selectedId = nil
        newName = name
        setOpen(false)
        // With offices to choose from, a new person picks theirs before checking out.
        if offices.isEmpty { Task { await model.addAndCheckout(name: name, office: nil) } }
    }

    /// Done on the keyboard: pick the only match, or create the name when nobody matches.
    private func submitSearch() {
        if query.isEmpty { return }
        if matches.count == 1 { select(matches[0]) } else if matches.isEmpty { create() }
    }
}
