import SwiftUI

struct ContentView: View {
    @EnvironmentObject var model: AppModel
    @ObservedObject private var finder = Finder.shared

    var body: some View {
        NavigationStack {
            if model.enrolled { StatusView() } else { EnrollView() }
        }
        .fullScreenCover(isPresented: $model.showCheckIn) {
            CheckInView().environmentObject(model)
        }
        .task { await model.watchWhileLocked() }
        // Over everything, also over the check-in screen: a cover can't be shown on top of another one.
        .onChange(of: finder.ringing) { _, id in RingWindow.show(id) }
    }
}

// MARK: - Someone is looking for this phone

/// Its own window, so it covers whatever is open.
@MainActor
enum RingWindow {
    private static var window: UIWindow?

    static func show(_ id: String?) {
        window?.isHidden = true
        window = nil
        guard let id, let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
            .first(where: { $0.activationState == .foregroundActive }) else { return }
        let w = UIWindow(windowScene: scene)
        w.windowLevel = .alert
        w.rootViewController = UIHostingController(rootView: RingView(id: id))
        w.isHidden = false
        window = w
    }
}

private struct RingView: View {
    let id: String

    var body: some View {
        VStack(spacing: 8) {
            Text("Someone is looking for this \(DT.kind)").font(.largeTitle.bold()).multilineTextAlignment(.center)
            Text(DTStore.shared.state?.device.name ?? "").foregroundStyle(Look.muted)
            Button { Task { await Finder.shared.found(id) } } label: {
                Text("Found it").font(.title2.bold()).frame(maxWidth: .infinity, minHeight: 72)
            }
            .buttonStyle(FilledButton())
            .frame(maxWidth: 480)
            .padding(.top, 28)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Look.page.ignoresSafeArea())
        .preferredColorScheme(.light)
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
                    .limit($server, to: DTLimits.other)
                SecureField("Enrollment key", text: $key).limit($key, to: DTLimits.other)
                TextField("Device name, e.g. \(DT.kind) 13 (QA)", text: $name).limit($name, to: DTLimits.device)
            }
            if let error = model.error {
                Section { Text(error).foregroundStyle(.red) }
            }
            Section {
                Button(model.busy ? "Enrolling…" : "Enroll this \(DT.kind)") {
                    let url = server.hasPrefix("http") ? server : "https://\(server)"
                    Task { await model.enroll(server: url, key: key, name: name) }
                }
                .disabled(model.busy || server.isEmpty || key.isEmpty || name.isEmpty)
            }
        }
        .navigationTitle("Set up this \(DT.kind)")
    }
}

// MARK: - Shared look (same colours as the Android app)

private enum Look {
    static let accent = Color(red: 0.23, green: 0.51, blue: 0.96)
    static let page = Color(.systemGroupedBackground)
    static let field = Color(.secondarySystemGroupedBackground)
    static let muted = Color(.secondaryLabel)
    static let radius: CGFloat = 12
}

private extension View {
    /// Stops typing (or pasting) at `max` characters.
    func limit(_ text: Binding<String>, to max: Int) -> some View {
        onChange(of: text.wrappedValue) { _, new in
            if new.count > max { text.wrappedValue = String(new.prefix(max)) }
        }
    }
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
    @State private var lockAfterReturn = DTStore.shared.lockAfterReturn
    @State private var returnTurnsWifiOff = DTStore.shared.returnTurnsWifiOff
    @ObservedObject private var finder = Finder.shared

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
                    // Who has it, at a glance: a big initials circle, the name, then the office and since when.
                    HStack(spacing: 14) {
                        Text(model.state?.holder?.initials ?? "✓")
                            .font(.title2.bold()).foregroundStyle(.white)
                            .frame(width: 60, height: 60)
                            .background(held ? Look.accent : Color.green, in: Circle())
                        VStack(alignment: .leading, spacing: 2) {
                            Text(model.state?.holder?.name ?? "Free to use")
                                .font(.title.bold()).lineLimit(2).minimumScaleFactor(0.8)
                            Text([model.state?.place ?? "Office unknown", model.state?.holder?.sinceText.map { "since \($0)" }]
                                .compactMap { $0 }.joined(separator: "  ·  "))
                                .font(.subheadline).foregroundStyle(.secondary)
                        }
                    }
                    .padding(.top, 6)
                    if model.held {
                        Text(held ? "Unlocking… this can need Wi-Fi or mobile data." : "Locked until someone checks in.")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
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
                        }
                    }
                    .frame(maxWidth: 480) // not stretched across an iPad
                    .disabled(model.busy)
                    .padding(.top, 8)
                }
                .padding(.vertical, 6)
            }
            if let error = model.error {
                Section { Text(error).foregroundStyle(.red) }
            }
            if let notice = model.notice {
                Section {
                    Text(notice).foregroundStyle(.red)
                    Button("OK") { model.notice = nil }
                }
            }

            Section {
                DisclosureGroup("Set up on this \(DT.kind) (once)") {
                    SetupStep(n: 1, title: "Lock Screen widget",
                              detail: "Long-press the Lock Screen → Customize → Lock Screen → tap the widget area → add “DeviceTrack”. Everyone sees who has the phone before unlocking it, and tapping it opens check-in.")
                    SetupStep(n: 2, title: "Office Wi-Fi automation",
                              detail: "Shortcuts → Automation → + → Wi-Fi → choose each office's network → Run Immediately → action “Update DeviceTrack location”. The server then knows the phone is in use, and sends a check-in reminder if nobody is checked in.")
                    SetupStep(n: 3, title: "Check in when testing starts",
                              detail: "Shortcuts → Automation → + → App → choose the apps you test (or Settings) → Is Opened → Run Immediately → New Blank Automation. On iOS 26 or later, add “Require check-in”. On older versions, add “Does this device need check-in?”, then “If” (result is true), and put “Check in to DeviceTrack” inside the If. It only asks when nobody has the \(DT.kind). Don't choose DeviceTrack or Shortcuts.")
                    SetupStep(n: 4, title: "Notifications",
                              detail: "Allow notifications for DeviceTrack so “Who's using this \(DT.kind)?” reminders arrive, and so it can ring when someone is looking for it.")
                    SetupStep(n: 5, title: "Lock after returning",
                              detail: "Shortcuts → + → name it exactly “\(LockShortcut.returned)” → add “Lock Screen”. Then turn this on:")
                    Toggle("Lock after returning", isOn: $lockAfterReturn)
                        .onChange(of: lockAfterReturn) { _, on in
                            DTStore.shared.returnTurnsWifiOff = returnTurnsWifiOff // before it follows the other switch
                            DTStore.shared.lockAfterReturn = on
                        }
                    if lockAfterReturn {
                        Toggle("My shortcut also turns Wi-Fi off", isOn: $returnTurnsWifiOff)
                            .onChange(of: returnTurnsWifiOff) { _, on in DTStore.shared.returnTurnsWifiOff = on }
                        Text("Better leave Wi-Fi on: without it this \(DT.kind) can't be found. If you do turn it off, make a second shortcut named “\(LockShortcut.checkedIn)” with “Set Wi-Fi” (On).")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    SetupStep(n: 6, title: "Find a lost \(DT.kind)",
                              detail: "Lets the dashboard ask where this \(DT.kind) is. Only when someone asks, and the activity log shows who. Choose “Allow While Using App”, tap the button again, then “Change to Always Allow”. Keep Precise Location on.")
                    if finder.locationAllowed {
                        Text("✓ Location is allowed").font(.footnote).foregroundStyle(.green)
                    } else {
                        Button("Allow location") { finder.askForLocation() }.font(.footnote.bold()).buttonStyle(.borderless)
                    }
                }
            }

            Section {
                HStack {
                    Text(DTStore.shared.serverURL).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                    Spacer()
                    Button("Unenroll", role: .destructive) { confirmUnenroll = true }
                        .disabled(model.state?.lockWhenFree == true) // managed: remove it on the dashboard instead
                        .buttonStyle(.borderless)
                        // On the button itself: iPad shows this as a popover pointing at it.
                        .confirmationDialog("Remove this \(DT.kind)'s DeviceTrack setup?", isPresented: $confirmUnenroll, titleVisibility: .visible) {
                            Button("Unenroll", role: .destructive) { model.unenroll() }
                        }
                }
                .font(.footnote)
            }
        }
        .navigationTitle(model.state?.device.name ?? "DeviceTrack")
        .refreshable { await model.refresh() }
        .fullScreenCover(isPresented: $pickOffice) {
            ReturnView(selected: takenFrom).environmentObject(model)
        }
    }

    /// Where the phone was checked in, or else the holder's own office. Preselected when returning.
    private var takenFrom: String? {
        let holder = model.state?.holder?.id
        return [model.state?.office?.id, model.state?.users.first { $0.id == holder }?.office]
            .compactMap { $0 }.first { id in offices.contains { $0.id == id } }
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

/// One button per office, side by side; the chosen one is filled in.
private struct OfficeButtons: View {
    let title: String
    let offices: [DTOffice]
    @Binding var selected: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.caption.bold()).foregroundStyle(Look.muted)
            HStack(spacing: 10) {
                ForEach(offices) { o in
                    Button { selected = o.id } label: {
                        Text(o.name).font(.body.bold()).foregroundStyle(selected == o.id ? Color.white : Color.primary).lineLimit(1)
                            .frame(maxWidth: .infinity, minHeight: 52)
                            .background(selected == o.id ? Look.accent : Look.field,
                                        in: RoundedRectangle(cornerRadius: Look.radius))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(selected == o.id ? .isSelected : [])
                }
            }
        }
    }
}

// MARK: - Return screen

/// The counterpart of check-in. The office the phone was taken from is already selected.
struct ReturnView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State var selected: String?

    private var offices: [DTOffice] { model.state?.offices ?? [] }
    private var office: DTOffice? { offices.first { $0.id == selected } }
    private var subtitle: String {
        [model.state?.holder.map { "With \($0.name)" }, model.state?.device.name]
            .compactMap { $0 }.joined(separator: "  ·  ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("Returning\nthis \(DT.kind)?").font(.largeTitle.bold()).foregroundStyle(.primary)
            Text(subtitle).font(.subheadline).foregroundStyle(Look.muted).lineLimit(2).padding(.top, 8)
            OfficeButtons(title: "LEAVING IT IN", offices: offices, selected: $selected).padding(.top, 28)
            if let error = model.error {
                Text(error).font(.subheadline).foregroundStyle(.red).padding(.top, 12)
            }
            Spacer(minLength: 12)
            Button {
                Task {
                    await model.giveBack(office: office)
                    if model.error == nil { dismiss() }
                }
            } label: {
                Text(model.busy ? "Returning…" : "Return").frame(maxWidth: .infinity)
            }
            .buttonStyle(FilledButton())
            .disabled(office == nil)
            Button("Cancel") { dismiss() }
                .foregroundStyle(Look.muted)
                .font(.subheadline.bold())
                .frame(maxWidth: .infinity)
                .padding(.vertical, 14)
        }
        .disabled(model.busy)
        .padding(.horizontal, 24)
        .padding(.top, 24)
        .frame(maxWidth: 560, maxHeight: .infinity, alignment: .topLeading) // a centred column on iPad
        .frame(maxWidth: .infinity, alignment: .top)
        .background(Look.page.ignoresSafeArea())
        .preferredColorScheme(.light)
        .onAppear { model.error = nil }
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
    /// They opened the list or picked an office: stop suggesting a name.
    @State private var touched = false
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
        String(search.split(whereSeparator: \.isWhitespace).joined(separator: " ").prefix(DTLimits.person))
    }
    private var matches: [DTUser] {
        query.isEmpty ? users : users.filter { $0.name.localizedCaseInsensitiveContains(query) }
    }
    private var canCreate: Bool {
        query.count >= 2 && DTLimits.validName(query)
            && !users.contains { same($0.name, query) }
            && !same(holderName ?? "", query)
    }
    /// Shown under the names when there's nothing to tap there.
    private var note: String? {
        if canCreate { return nil }
        if let holderName, same(holderName, query) { return "\(holderName) already has this \(DT.kind)" }
        if !matches.isEmpty { return nil }
        if query.count >= 2 && !DTLimits.validName(query) { return "Use letters only, no emoji or symbols" }
        return query.isEmpty ? "Type your name to add it" : "Keep typing your full name"
    }
    private var atLimit: Bool { search.count >= DTLimits.person }
    private var subtitle: String {
        [holderName.map { "Now with \($0)" }, model.state?.device.name, model.state?.office?.name]
            .compactMap { $0 }.joined(separator: "  ·  ")
    }

    private func same(_ a: String, _ b: String) -> Bool { a.caseInsensitiveCompare(b) == .orderedSame }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("Who's using\nthis \(DT.kind)?").font(.largeTitle.bold()).foregroundStyle(.primary)
            Text(subtitle).font(.subheadline).foregroundStyle(Look.muted).padding(.top, 8)

            Text("YOUR NAME")
                .font(.caption.bold()).foregroundStyle(Look.muted)
                .padding(.top, 28).padding(.bottom, 8)
            nameField
            if open { dropdown.padding(.top, 8) }
            if !open && !offices.isEmpty {
                OfficeButtons(title: "OFFICE", offices: offices,
                              selected: Binding(get: { office }, set: { office = $0; touched = true })).padding(.top, 20).disabled(model.busy)
            }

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
        .onAppear { suggest() }
        .onChange(of: model.state?.lastHolderId) { _, _ in suggest() }
        .padding(.horizontal, 24)
        .padding(.top, 24)
        .frame(maxWidth: 560, maxHeight: .infinity, alignment: .topLeading) // a centred column on iPad
        .frame(maxWidth: .infinity, alignment: .top)
        .background(Look.page.ignoresSafeArea())
        .preferredColorScheme(.light)
    }

    private var nameField: some View {
        Button { setOpen(!open) } label: {
            HStack {
                Text(selected?.name ?? newName.map { "\($0)  (new)" } ?? "Select your name")
                    .foregroundStyle(nameChosen ? Color.primary : Look.muted)
                    .lineLimit(1)
                Spacer()
                Image(systemName: open ? "chevron.up" : "chevron.down").font(.footnote.bold()).foregroundStyle(Look.muted)
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 54)
            .background(Look.field, in: RoundedRectangle(cornerRadius: Look.radius))
            .overlay(RoundedRectangle(cornerRadius: Look.radius).stroke(open ? Look.accent : Color(.separator)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(model.busy)
    }

    private var dropdown: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass").foregroundStyle(Look.muted)
                TextField("Search or type a new name", text: $search)
                    .limit($search, to: DTLimits.person)
                    .textInputAutocapitalization(.words)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
                    .focused($typing)
                    .onSubmit { submitSearch() }
                    .foregroundStyle(.primary)
            }
            .padding(.horizontal, 16)
            .frame(height: 52)
            Divider()
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(matches) { user in
                        row(user.id == selectedId ? "✓  \(user.name)" : user.name,
                            color: user.id == selectedId ? Look.accent : Color.primary) { select(user) }
                    }
                    if canCreate {
                        row(offices.isEmpty ? "+  Create “\(query)” and check out" : "+  Create “\(query)”", color: Look.accent) { create() }
                    } else if let note {
                        Text(note).foregroundStyle(Look.muted)
                            .padding(.horizontal, 16)
                            .frame(maxWidth: .infinity, minHeight: rowHeight, alignment: .leading)
                    }
                    if atLimit {
                        Text("Names can be up to \(DTLimits.person) characters").foregroundStyle(Look.muted)
                            .padding(.horizontal, 16)
                            .frame(maxWidth: .infinity, minHeight: rowHeight, alignment: .leading)
                    }
                }
            }
            .frame(maxHeight: CGFloat(matches.count + (canCreate || note != nil ? 1 : 0) + (atLimit ? 1 : 0)) * rowHeight)
        }
        .background(Look.field, in: RoundedRectangle(cornerRadius: Look.radius))
        .clipShape(RoundedRectangle(cornerRadius: Look.radius))
        .overlay(RoundedRectangle(cornerRadius: Look.radius).stroke(Color(.separator)))
        .shadow(color: .black.opacity(0.12), radius: 12, y: 6)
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
            if model.held && model.state?.shouldLock == true { // really locked, not just meant to be
                Text("Check in to unlock this \(DT.kind)")
                    .foregroundStyle(Look.muted)
                    .font(.subheadline)
                    .padding(.vertical, 14)
            } else {
                Button("Just looking · 5 min") { model.snooze() }
                    .foregroundStyle(Look.muted)
                    .font(.subheadline.bold())
                    .padding(.vertical, 14)
                    .disabled(model.busy)
            }
        }
    }

    private func setOpen(_ on: Bool) {
        if on { model.error = nil; touched = true }
        typing = false
        search = ""
        open = on
    }

    /// Nobody has it: suggest whoever returned it last, with their office. Often they're just picking it up again.
    private func suggest() {
        guard !touched, !model.busy, let state = model.state, state.holder == nil else { return }
        let last = users.first { $0.id == state.lastHolderId }
        selectedId = last?.id
        office = offices.first { $0.id == last?.office }?.id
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
