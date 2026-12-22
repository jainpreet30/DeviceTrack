import SwiftUI

struct ContentView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        NavigationStack {
            if model.enrolled { StatusView() } else { EnrollView() }
        }
        .sheet(isPresented: $model.showCheckIn) {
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

// MARK: - Status

struct StatusView: View {
    @EnvironmentObject var model: AppModel
    @State private var confirmUnenroll = false

    var body: some View {
        List {
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    Text(model.state?.headline ?? "Loading…").font(.title2.bold())
                    Text(model.state?.place ?? "").foregroundStyle(.secondary)
                }
                .padding(.vertical, 4)
                Button("Check in") { model.showCheckIn = true }
                if model.state?.holder != nil {
                    Button("Return device", role: .destructive) { Task { await model.giveBack() } }
                }
            }
            if let error = model.error {
                Section { Text(error).foregroundStyle(.red) }
            }

            Section("Set up on this iPhone (once)") {
                SetupStep(n: 1, title: "Lock Screen widget",
                          detail: "Long-press the Lock Screen → Customize → Lock Screen → tap the widget area → add “DeviceTrack”. Everyone sees who has the phone before unlocking it, and tapping it opens check-in.")
                SetupStep(n: 2, title: "Office Wi-Fi automation",
                          detail: "Shortcuts → Automation → + → Wi-Fi → choose the Office A network (and Office B) → Run Immediately → action “Update DeviceTrack location”. The server then knows which office the phone is in, and sends a check-in reminder if nobody is checked in.")
                SetupStep(n: 3, title: "Check in when testing starts",
                          detail: "Shortcuts → Automation → + → App → choose the apps you test (or Settings) → Is Opened → Run Immediately → action “Check in to DeviceTrack”.")
                SetupStep(n: 4, title: "Notifications",
                          detail: "Allow notifications for DeviceTrack so “Who's using this iPhone?” reminders arrive.")
            }

            Section("Server") {
                Text(DTStore.shared.serverURL).font(.footnote).foregroundStyle(.secondary)
                Button("Unenroll this iPhone", role: .destructive) { confirmUnenroll = true }
            }
        }
        .navigationTitle(model.state?.device.name ?? "DeviceTrack")
        .refreshable { await model.refresh() }
        .confirmationDialog("Remove this iPhone's DeviceTrack setup?", isPresented: $confirmUnenroll, titleVisibility: .visible) {
            Button("Unenroll", role: .destructive) { model.unenroll() }
        }
    }
}

private struct SetupStep: View {
    let n: Int
    let title: String
    let detail: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("\(n). \(title)").font(.headline)
            Text(detail).font(.footnote).foregroundStyle(.secondary)
        }
        .padding(.vertical, 2)
    }
}

// MARK: - Check-in sheet

struct CheckInView: View {
    @EnvironmentObject var model: AppModel
    @State private var search = ""

    private var users: [DTUser] {
        let all = model.state?.users ?? []
        let q = search.trimmingCharacters(in: .whitespaces).lowercased()
        return q.isEmpty ? all : all.filter { $0.name.lowercased().contains(q) }
    }

    var body: some View {
        NavigationStack {
            List {
                if let place = model.state?.place {
                    Text("\(model.state?.device.name ?? "This iPhone") · \(place)").foregroundStyle(.secondary)
                }
                if model.state?.users.isEmpty ?? true {
                    Text("Couldn't load the developer list. Pull to refresh.").foregroundStyle(.secondary)
                }
                ForEach(users) { user in
                    Button {
                        Task { await model.checkout(user) }
                    } label: {
                        HStack {
                            Text(user.name).font(.title3)
                            Spacer()
                            if model.state?.holder?.id == user.id { Image(systemName: "checkmark") }
                        }
                    }
                    .disabled(model.busy)
                }
                if let error = model.error {
                    Text(error).foregroundStyle(.red)
                }
            }
            .searchable(text: $search, prompt: "Search your name")
            .refreshable { await model.refresh() }
            .navigationTitle("Who's using this iPhone?")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Just looking") { model.showCheckIn = false }
                }
            }
        }
    }
}
