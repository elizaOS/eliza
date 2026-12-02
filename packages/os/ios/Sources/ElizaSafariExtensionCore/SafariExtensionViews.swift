#if os(iOS)
import SwiftUI
import ElizaMemoryGraphCore

@MainActor
public final class SafariCopilotViewModel: ObservableObject {
    @Published public var pages: [MemoryRecord] = []
    @Published public var activeTab: SafariPageSnapshot?
    @Published public var policy = SafariBridgeStore.loadPolicy()
    @Published private(set) var actions: [SafariActionEntry] = []
    @Published private(set) var actionIssue: String?

    public var pendingActions: [SafariActionRequest] { actions.compactMap(\.request) }
    @Published public var searchText = ""
    @Published public var newDomainInput = ""
    @Published public var liveCheckResult: MemoryAnswer?
    @Published public var isAnalyzing = false

    private var reloadTask: Task<Void, Never>?

    public init() {}

    public func reload() {
        reloadTask?.cancel()
        reloadTask = Task {
            await reloadAsync()
        }
    }

    public func reloadAsync() async {
        policy = SafariBridgeStore.loadPolicy()
        activeTab = SafariBridgeStore.loadActiveTab()
        do {
            actions = try SafariBridgeStore.actionEntries().filter { $0.phase != .dismissed }
        } catch {
            actions = []
            actionIssue = "Safari approvals are unavailable."
        }
        let fetched: [MemoryRecord]
        if searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            fetched = (try? await MemoryGraphDatabase.shared.list(sources: [.safariPage], limit: 500)) ?? []
        } else {
            fetched = (try? await MemoryGraphDatabase.shared.search(query: searchText, sources: [.safariPage], limit: 250)) ?? []
        }
        guard !Task.isCancelled else { return }
        self.pages = fetched
    }

    public func savePolicy() {
        SafariBridgeStore.savePolicy(policy)
    }

    public func addAllowedDomain() {
        let normalized = policy.normalizedDomain(newDomainInput)
        guard !normalized.isEmpty, normalized.contains(".") else { return }
        if !policy.allowedDomains.contains(normalized) {
            policy.allowedDomains.insert(normalized, at: 0)
            savePolicy()
        }
        newDomainInput = ""
    }

    public func removeAllowedDomain(_ domain: String) {
        policy.allowedDomains.removeAll { $0 == domain }
        savePolicy()
    }

    public func seedDemoPages() {
        Task {
            await SafariNativeMessageRouter.seedSampleSafariMemories()
            reload()
        }
    }

    public func runBSCheckOnActiveTab() {
        guard let tab = activeTab else { return }
        isAnalyzing = true
        Task {
            let related = (try? await MemoryGraphDatabase.shared.search(query: tab.title, limit: 5)) ?? []
            let answer = await OnDeviceIntelligence.analyzeWebPage(
                title: tab.title,
                url: tab.url,
                text: tab.text,
                question: nil,
                relatedMemories: related
            )
            self.liveCheckResult = answer
            self.isAnalyzing = false
        }
    }

    public func approveAction(_ action: SafariActionRequest) {
        do {
            try SafariBridgeStore.approveAction(action)
            actionIssue = nil
            reload()
        } catch {
            actionIssue = "The reviewed action could not be approved."
        }
    }

    public func dismissAction(_ action: SafariActionRequest) {
        do {
            try SafariBridgeStore.dismissAction(action)
            actionIssue = nil
            reload()
        } catch {
            actionIssue = "The reviewed action could not be dismissed."
        }
    }
}

public struct SafariCopilotDashboardView: View {
    public let appName: String
    @StateObject private var vm = SafariCopilotViewModel()
    @State private var selectedRecord: MemoryRecord?
    @State private var showingSetup = false
    @State private var showingAsk = false

    public init(appName: String = "Safari Co-Pilot") {
        self.appName = appName
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 10) {
                    MemoryMetricPill(
                        value: "\(vm.pages.count)",
                        label: "Indexed Pages",
                        icon: "safari",
                        tint: Color.accentColor
                    )
                    MemoryMetricPill(
                        value: "\(vm.policy.allowedDomains.count)",
                        label: "Allowed Sites",
                        icon: "checkmark.shield",
                        tint: .green
                    )
                }

                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Label("iOS Safari Extension", systemImage: "puzzlepiece.extension.fill")
                            .font(.subheadline.weight(.semibold))
                        Spacer()
                        Button("Enable Guide") {
                            showingSetup = true
                        }
                        .font(.caption.weight(.semibold))
                        .buttonStyle(.borderedProminent)
                        .tint(Color.accentColor)
                    }

                    Text("Lives directly inside mobile Safari: captures pages into local memory, runs BS/fee checks, and executes owner-approved actions.")
                        .font(.caption)
                        .foregroundStyle(.secondary)

                    Toggle("Passive Web Memory Capture", isOn: $vm.policy.passiveCaptureEnabled)
                        .font(.subheadline)
                        .onChange(of: vm.policy.passiveCaptureEnabled) { _, _ in vm.savePolicy() }

                    Toggle("In-Page Co-Pilot Pill", isOn: $vm.policy.overlayPillEnabled)
                        .font(.subheadline)
                        .onChange(of: vm.policy.overlayPillEnabled) { _, _ in vm.savePolicy() }
                }
                .padding(14)
                .background(ElizaTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                )

                if let activeTab = vm.activeTab {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Label("Last Active Safari Tab", systemImage: "globe")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Color.accentColor)
                            Spacer()
                            Text(activeTab.domain)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Text(activeTab.title)
                            .font(.headline)
                        Button {
                            vm.runBSCheckOnActiveTab()
                        } label: {
                            Label(vm.isAnalyzing ? "Checking…" : "Run On-Device BS & Fee Check", systemImage: "shield.lefthalf.filled")
                                .font(.subheadline.weight(.semibold))
                                .lineLimit(1)
                                .minimumScaleFactor(0.85)
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(Color.accentColor)
                        .disabled(vm.isAnalyzing)

                        if let result = vm.liveCheckResult {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(result.engineUsed)
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(Color.accentColor)
                                Text(result.answer)
                                    .font(.footnote)
                            }
                            .padding(10)
                            .background(ElizaTheme.background, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                    }
                    .padding(14)
                    .background(ElizaTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                    )
                }

                if !vm.actions.isEmpty || vm.actionIssue != nil {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Owner Action Approvals")
                            .font(.headline)
                        if let issue = vm.actionIssue { Text(issue) }
                        ForEach(vm.actions) { entry in
                            HStack {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text("\(entry.kind.rawValue.uppercased()) on \(entry.domain)")
                                        .font(.caption.weight(.bold))
                                    if let action = entry.request {
                                        Text(action.reason)
                                        if let url = action.url { Text(url) }
                                        if let selector = action.selector { Text(selector) }
                                        if let value = action.value { Text(value) }
                                    }
                                }
                                Spacer()
                                switch entry.phase {
                                case .pending(let action):
                                    Button("Approve") { vm.approveAction(action) }
                                        .buttonStyle(.borderedProminent)
                                        .tint(Color.accentColor)
                                        .controlSize(.small)
                                case .approved:
                                    Text("Queued")
                                case .claimed, .settled(_, .unknown):
                                    Text("Outcome unknown")
                                case .settled(_, .dispatched):
                                    Text("Dispatched")
                                case .settled(_, .refused):
                                    Text("Refused")
                                case .dismissed:
                                    EmptyView()
                                }
                                if let action = entry.request {
                                    Button(role: .destructive) {
                                        vm.dismissAction(action)
                                    } label: {
                                        Image(systemName: "xmark")
                                    }
                                    .controlSize(.small)
                                }
                            }
                            .padding(12)
                            .background(ElizaTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                            )
                        }
                    }
                }

                Text("Captured Web Memory")
                    .font(.headline)

                if vm.pages.isEmpty {
                    let isSearching = !vm.searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    VStack(spacing: 10) {
                        Image(systemName: isSearching ? "magnifyingglass" : "safari")
                            .font(.largeTitle)
                            .foregroundStyle(Color.accentColor)
                        Text(isSearching ? "No Matching Safari Pages" : "No Safari Pages Captured Yet")
                            .font(.headline)
                        Text(
                            isSearching
                                ? "Try another keyword or clear your search query."
                                : "Enable \(appName) in Safari → Extensions to capture pages and run on-device fee checks privately."
                        )
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(24)
                    .background(ElizaTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                    )
                } else {
                    LazyVStack(spacing: 12) {
                        ForEach(vm.pages) { record in
                            Button { selectedRecord = record } label: {
                                MemoryRecordCard(record: record)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .padding()
        }
        .background(ElizaTheme.background)
        .navigationTitle(appName)
        .searchable(text: $vm.searchText, prompt: "Search everything you browsed…")
        .onChange(of: vm.searchText) { _, _ in vm.reload() }
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button { showingAsk = true } label: {
                    Label("Ask", systemImage: "sparkles")
                }
                Menu {
                    Button { showingSetup = true } label: {
                        Label("Safari Extension Setup", systemImage: "puzzlepiece.extension")
                    }
                    Divider()
                    Button { vm.seedDemoPages() } label: {
                        Label("Load Sample Tabs", systemImage: "wand.and.stars")
                    }
                } label: {
                    Label("More", systemImage: "ellipsis.circle")
                }
            }
        }
        .sheet(isPresented: $showingSetup) {
            SafariSetupGuideSheet(appName: appName, vm: vm)
        }
        .sheet(item: $selectedRecord) { rec in
            MemoryDetailSheet(record: rec) {
                Task {
                    try? await MemoryGraphDatabase.shared.delete(id: rec.id)
                    vm.reload()
                }
            }
        }
        .sheet(isPresented: $showingAsk) {
            AskMemorySheet(sources: [.safariPage])
        }
        .refreshable {
            await vm.reloadAsync()
        }
        .onAppear { vm.reload() }
        .onReceive(NotificationCenter.default.publisher(for: .elizaMemoryGraphDidChange)) { _ in
            vm.reload()
        }
    }
}

public struct SafariSetupGuideSheet: View {
    public let appName: String
    @ObservedObject public var vm: SafariCopilotViewModel
    @Environment(\.dismiss) private var dismiss

    public var body: some View {
        NavigationStack {
            List {
                Section("3-Step Safari Activation (15 seconds)") {
                    stepRow(num: "1", title: "Open Safari on your iPhone", detail: "Tap the page menu button (left side of the address bar).")
                    stepRow(num: "2", title: "Tap Manage Extensions", detail: "Toggle \(appName) ON.")
                    stepRow(num: "3", title: "Grant Site Access", detail: "Choose Allow on your favorite shopping/travel sites or Always Allow on Every Website.")
                }

                Section("Scoped Domain Allowlist") {
                    HStack {
                        TextField("Add domain (e.g. target.com)", text: $vm.newDomainInput)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        Button("Add") { vm.addAllowedDomain() }
                            .disabled(vm.newDomainInput.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                    ForEach(vm.policy.allowedDomains, id: \.self) { domain in
                        HStack {
                            Text(domain)
                            Spacer()
                            Button(role: .destructive) {
                                vm.removeAllowedDomain(domain)
                            } label: {
                                Image(systemName: "minus.circle")
                            }
                        }
                    }
                }

                Section("Privacy Blocklist (Never Captured)") {
                    ForEach(vm.policy.blockedDomains, id: \.self) { domain in
                        Label(domain, systemImage: "lock.shield")
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .navigationTitle("Safari Setup")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }

    private func stepRow(num: String, title: String, detail: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Text(num)
                .font(.caption.weight(.bold))
                .frame(width: 24, height: 24)
                .background(Color.accentColor, in: Circle())
                .foregroundStyle(.white)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.subheadline.weight(.semibold))
                Text(detail).font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 4)
    }
}
#endif
