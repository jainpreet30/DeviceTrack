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
                              detail: "Shortcuts → Automation → + → App → choose the apps you test (or Settings) → Is Opened → Run Immediately → action “Check in to DeviceTrack”.")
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

/// Full screen: pick your name from the dropdown, or add it. The name field sits near the top,
/// so the keyboard never covers it, and the dropdown is a system menu, so nothing moves when it opens.
struct CheckInView: View {
    @EnvironmentObject var model: AppModel
    @State private var selectedId: String?
    @State private var adding = false
    @State private var newName = ""
    @FocusState private var nameFocused: Bool

    /// Whoever already has the phone isn't offered again.
    private var users: [DTUser] { model.state?.otherUsers ?? [] }
    private var selected: DTUser? { users.first { $0.id == selectedId } }
    private var cleanName: String {
        newName.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
    private var subtitle: String {
        [model.state?.holder.map { "Now with \($0.name)" }, model.state?.device.name, model.state?.office?.name]
            .compactMap { $0 }.joined(separator: "  ·  ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("Who's using\nthis iPhone?").font(.largeTitle.bold()).foregroundStyle(.white)
            Text(subtitle).font(.subheadline).foregroundStyle(Look.muted).padding(.top, 8)

            Text(adding ? "ADD YOUR NAME" : "YOUR NAME")
                .font(.caption.bold()).foregroundStyle(Look.muted)
                .padding(.top, 28).padding(.bottom, 8)
            if adding { addField } else { nameMenu }

            if let error = model.error {
                Text(error).font(.subheadline).foregroundStyle(.red).padding(.top, 12)
            } else if users.isEmpty && !adding {
                Text("Couldn't load names. Check Wi-Fi, or add your name.")
                    .font(.subheadline).foregroundStyle(Look.muted).padding(.top, 12)
            }

            Spacer(minLength: 16)

            if !adding {
                Button {
                    if let user = selected { Task { await model.checkout(user) } }
                } label: {
                    Text(model.busy && selected != nil ? "Checking out…" : "Check out").frame(maxWidth: .infinity)
                }
                .buttonStyle(FilledButton())
                .disabled(model.busy || selected == nil)
            }
            HStack {
                Button(adding ? "← Back to list" : "+ Add my name") { setAdding(!adding) }
                    .foregroundStyle(Look.accent)
                Spacer()
                Button("Just looking") { model.showCheckIn = false }
                    .foregroundStyle(Look.muted)
            }
            .font(.subheadline.bold())
            .padding(.vertical, 14)
        }
        .padding(.horizontal, 24)
        .padding(.top, 24)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Look.page.ignoresSafeArea())
        .preferredColorScheme(.dark)
    }

    private var nameMenu: some View {
        Menu {
            Picker("Your name", selection: $selectedId) {
                ForEach(users) { user in
                    Text(user.name).tag(Optional(user.id))
                }
            }
        } label: {
            HStack {
                Text(selected?.name ?? "Select your name")
                    .foregroundStyle(selected == nil ? Look.muted : Color.white)
                    .lineLimit(1)
                Spacer()
                Image(systemName: "chevron.down").font(.footnote.bold()).foregroundStyle(Look.muted)
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 54)
            .background(Look.field, in: RoundedRectangle(cornerRadius: Look.radius))
            .contentShape(Rectangle())
        }
        .disabled(model.busy || users.isEmpty)
    }

    private var addField: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                TextField("Your full name", text: $newName)
                    .textContentType(.name)
                    .textInputAutocapitalization(.words)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
                    .focused($nameFocused)
                    .onSubmit(add)
                    .foregroundStyle(.white)
                    .padding(.horizontal, 16)
                    .frame(minHeight: 54)
                    .background(Look.field, in: RoundedRectangle(cornerRadius: Look.radius))
                    .overlay(RoundedRectangle(cornerRadius: Look.radius).stroke(Look.accent))
                Button(model.busy ? "Adding…" : "Add", action: add)
                    .buttonStyle(FilledButton())
                    .disabled(model.busy || cleanName.count < 2)
            }
            Text("You'll be added to the list and checked out.").font(.footnote).foregroundStyle(Look.muted)
        }
        .onAppear { nameFocused = true }
    }

    private func setAdding(_ on: Bool) {
        model.error = nil
        newName = ""
        nameFocused = false
        adding = on
    }

    private func add() {
        let name = cleanName
        guard !model.busy, name.count >= 2 else { return }
        nameFocused = false
        Task { await model.addAndCheckout(name: name) }
    }
}
