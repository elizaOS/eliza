import SwiftUI

public enum ElizaTheme {
    public static let accent = Color(red: 0.98, green: 0.45, blue: 0.18)
    public static let secondaryAccent = Color(red: 0.25, green: 0.72, blue: 0.96)
    public static let surface = Color(uiColor: .secondarySystemGroupedBackground)
    public static let background = Color(uiColor: .systemGroupedBackground)

    public static func color(for kind: MemoryKind) -> Color {
        switch kind {
        case .place: return Color(red: 0.95, green: 0.34, blue: 0.26)
        case .receipt: return Color(red: 0.96, green: 0.62, blue: 0.14)
        case .recipe: return Color(red: 0.22, green: 0.74, blue: 0.46)
        case .product: return Color(red: 0.44, green: 0.48, blue: 0.96)
        case .article: return Color(red: 0.18, green: 0.64, blue: 0.94)
        case .ticket: return Color(red: 0.76, green: 0.38, blue: 0.94)
        case .link: return .cyan
        case .note, .other: return .secondary
        }
    }
}

public struct MemoryMetricPill: View {
    public let value: String
    public let label: String
    public let icon: String
    public let tint: Color

    public init(value: String, label: String, icon: String, tint: Color = ElizaTheme.accent) {
        self.value = value
        self.label = label
        self.icon = icon
        self.tint = tint
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 5) {
                Image(systemName: icon)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(tint)
                Text(label)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            Text(value)
                .font(.title2.weight(.bold).monospacedDigit())
                .foregroundStyle(.primary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(ElizaTheme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
        )
    }
}

public struct MemoryRecordCard: View {
    public let record: MemoryRecord

    public init(record: MemoryRecord) {
        self.record = record
    }

    private var displayedSummary: String {
        let trimmed = record.summary.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let place = record.placeName?.trimmingCharacters(in: .whitespacesAndNewlines),
              !place.isEmpty else {
            return trimmed
        }
        if trimmed.lowercased().hasPrefix(place.lowercased()) {
            let remainder = String(trimmed.dropFirst(place.count))
                .trimmingCharacters(in: CharacterSet(charactersIn: " ,.-:—–•|"))
            if !remainder.isEmpty {
                return remainder
            }
        }
        return trimmed
    }

    private var shouldShowFooterPlace: Bool {
        guard let place = record.placeName?.trimmingCharacters(in: .whitespacesAndNewlines),
              !place.isEmpty else {
            return false
        }
        if !record.hasLocation,
           record.domain != nil,
           (record.title.localizedCaseInsensitiveContains(place) || displayedSummary.localizedCaseInsensitiveContains(place)) {
            return false
        }
        return true
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 8) {
                Label(record.kind.label, systemImage: record.kind.systemImage)
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(ElizaTheme.color(for: record.kind).opacity(0.16), in: Capsule())
                    .foregroundStyle(ElizaTheme.color(for: record.kind))

                Label(record.source.label, systemImage: record.source.systemImage)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(.secondary)

                Spacer()

                if let days = record.daysUntilDeadline, days >= 0 {
                    Text(days == 0 ? "Due Today" : "\(days)d left")
                        .font(.caption2.weight(.bold))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(days <= 5 ? Color.red.opacity(0.18) : Color.orange.opacity(0.16), in: Capsule())
                        .foregroundStyle(days <= 5 ? .red : .orange)
                } else if let amount = record.amountText {
                    Text(amount)
                        .font(.caption.weight(.semibold).monospacedDigit())
                        .foregroundStyle(.primary)
                }
            }

            Text(record.title)
                .font(.headline)
                .foregroundStyle(.primary)
                .lineLimit(2)

            Text(displayedSummary)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .lineLimit(3)

            HStack(spacing: 10) {
                if shouldShowFooterPlace, let place = record.placeName {
                    Label(place, systemImage: record.hasLocation ? "location.fill" : "mappin")
                        .font(.caption)
                        .foregroundStyle(record.hasLocation ? Color.accentColor : .secondary)
                        .lineLimit(1)
                } else if let domain = record.domain {
                    Label(domain, systemImage: "globe")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                Spacer()

                Text(record.capturedAt, style: .relative)
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(14)
        .background(ElizaTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
        )
    }
}

public struct MemoryDetailSheet: View {
    public let record: MemoryRecord
    public let onDelete: (() -> Void)?
    @Environment(\.dismiss) private var dismiss

    public init(record: MemoryRecord, onDelete: (() -> Void)? = nil) {
        self.record = record
        self.onDelete = onDelete
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    HStack {
                        Label(record.kind.label, systemImage: record.kind.systemImage)
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(ElizaTheme.color(for: record.kind).opacity(0.18), in: Capsule())
                            .foregroundStyle(ElizaTheme.color(for: record.kind))

                        Label(record.source.label, systemImage: record.source.systemImage)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)

                        Spacer()
                    }

                    Text(record.title)
                        .font(.title2.weight(.bold))

                    Text(record.summary)
                        .font(.body)
                        .foregroundStyle(.secondary)

                    if record.placeName != nil || record.amountText != nil || record.deadlineAt != nil || record.url != nil {
                        VStack(alignment: .leading, spacing: 10) {
                            if let place = record.placeName {
                                LabeledContent("Place") {
                                    Text(place)
                                        .multilineTextAlignment(.trailing)
                                }
                            }
                            if let lat = record.latitude, let lon = record.longitude {
                                LabeledContent("Geofence") {
                                    Text(String(format: "%.4f, %.4f", lat, lon))
                                        .font(.caption.monospaced())
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                            if let merchant = record.merchant {
                                LabeledContent("Merchant", value: merchant)
                            }
                            if let amount = record.amountText {
                                LabeledContent("Amount", value: amount)
                            }
                            if let deadline = record.deadlineAt {
                                LabeledContent("Deadline") {
                                    Text(deadline, style: .date)
                                        .foregroundStyle(.orange)
                                }
                            }
                            if let urlString = record.url, let url = URL(string: urlString) {
                                Link(destination: url) {
                                    HStack {
                                        Label("Open Original Link", systemImage: "arrow.up.right.square")
                                        Spacer()
                                        Text(record.domain ?? url.host ?? "")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                            }
                        }
                        .padding(14)
                        .background(ElizaTheme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        Text("Extracted Text")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .textCase(.uppercase)
                        Text(record.rawText)
                            .font(.footnote.monospaced())
                            .foregroundStyle(.primary)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                            .background(ElizaTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                }
                .padding()
            }
            .background(ElizaTheme.background)
            .navigationTitle("Memory")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if let onDelete {
                        Button(role: .destructive) {
                            onDelete()
                            dismiss()
                        } label: {
                            Image(systemName: "trash")
                        }
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}

public struct AskMemorySheet: View {
    public let sources: [MemorySource]?
    @State private var question = ""
    @State private var answer: MemoryAnswer?
    @State private var isThinking = false
    @Environment(\.dismiss) private var dismiss

    private let suggestions = [
        "What ramen or dinner spots did I save?",
        "Any return windows closing soon?",
        "Summarize what I browsed today",
        "Show me receipts or flights I saved"
    ]

    public init(sources: [MemorySource]? = nil) {
        self.sources = sources
    }

    public var body: some View {
        NavigationStack {
            VStack(spacing: 16) {
                HStack(spacing: 10) {
                    TextField("Ask your local memory graph…", text: $question)
                        .textFieldStyle(.plain)
                        .padding(12)
                        .background(ElizaTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .submitLabel(.search)
                        .onSubmit { runAsk() }

                    Button {
                        runAsk()
                    } label: {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.title2)
                            .foregroundStyle(Color.accentColor)
                    }
                    .disabled(question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isThinking)
                }
                .padding(.horizontal)

                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        if answer == nil && !isThinking {
                            Text("Try asking")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                                .textCase(.uppercase)
                            ForEach(suggestions, id: \.self) { prompt in
                                Button {
                                    question = prompt
                                    runAsk()
                                } label: {
                                    HStack {
                                        Text(prompt)
                                            .foregroundStyle(.primary)
                                        Spacer()
                                        Image(systemName: "sparkles")
                                            .foregroundStyle(Color.accentColor)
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

                        if isThinking {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text("Searching local FTS5 graph & reasoning…")
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                            }
                            .padding()
                        }

                        if let answer {
                            VStack(alignment: .leading, spacing: 10) {
                                HStack {
                                    Label(answer.engineUsed, systemImage: "cpu")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(Color.accentColor)
                                    Spacer()
                                }
                                Text(answer.answer)
                                    .font(.body)
                                    .textSelection(.enabled)
                            }
                            .padding(14)
                            .background(ElizaTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 16, style: .continuous)
                                    .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                            )

                            if !answer.citedRecords.isEmpty {
                                Text("Sources (\(answer.citedRecords.count))")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                    .textCase(.uppercase)
                                ForEach(answer.citedRecords.prefix(5)) { rec in
                                    MemoryRecordCard(record: rec)
                                }
                            }
                        }
                    }
                    .padding(.horizontal)
                }
            }
            .padding(.top, 8)
            .background(ElizaTheme.background)
            .navigationTitle("Ask Memory")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }

    private func runAsk() {
        let q = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return }
        isThinking = true
        Task {
            let matches = (try? await MemoryGraphDatabase.shared.search(query: q, sources: sources, limit: 8)) ?? []
            let fallback: [MemoryRecord]
            if matches.isEmpty {
                fallback = (try? await MemoryGraphDatabase.shared.list(sources: sources, limit: 8)) ?? []
            } else {
                fallback = matches
            }
            let result = await OnDeviceIntelligence.askMemory(question: q, records: fallback)
            await MainActor.run {
                self.answer = result
                self.isThinking = false
            }
        }
    }
}

public struct AIProviderSettingsView: View {
    @State private var settings = AppGroupContainer.loadAISettings()
    @State private var savedBanner = false

    public init() {}

    public var body: some View {
        Form {
            Section("AI Inference Engine") {
                Picker("Mode", selection: $settings.mode) {
                    ForEach(AIProviderMode.allCases) { mode in
                        Text(mode.label).tag(mode)
                    }
                }
                VStack(alignment: .leading, spacing: 3) {
                    Text("Active Runtime")
                        .font(.subheadline)
                    Text(OnDeviceIntelligence.activeEngineLabel)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Color.accentColor)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.vertical, 2)
                LabeledContent("Apple Intelligence") {
                    Text(OnDeviceIntelligence.appleIntelligenceAvailable ? "Available" : "Fallback Ready")
                        .font(.caption)
                        .foregroundStyle(OnDeviceIntelligence.appleIntelligenceAvailable ? .green : .secondary)
                }
            }

            if settings.mode != .onDevice {
                Section("Remote / Cloud Endpoint (Optional)") {
                    TextField("Base URL", text: $settings.cloudBaseURL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("Model", text: $settings.cloudModel)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField("API Key / Token (stored in Keychain)", text: $settings.apiKey)
                }
            }

            Section("Storage & Privacy") {
                VStack(alignment: .leading, spacing: 3) {
                    Text("App Group")
                        .font(.subheadline)
                    Text(AppGroupContainer.appGroupIdentifier)
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.vertical, 2)
                LabeledContent("Database", value: "Local SQLite FTS5")
                Text("All screenshots, OCR text, and Safari memories stay 100% on-device unless you explicitly switch to Cloud/API mode.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section {
                Button("Save Settings") {
                    AppGroupContainer.saveAISettings(settings)
                    savedBanner = true
                }
                .foregroundStyle(Color.accentColor)
                if savedBanner {
                    Text("Saved securely to Keychain + App Group.")
                        .font(.caption)
                        .foregroundStyle(.green)
                }
            }
        }
        .navigationTitle("AI & Privacy")
    }
}
