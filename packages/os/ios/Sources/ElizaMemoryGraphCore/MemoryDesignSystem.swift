#if os(iOS)
import SwiftUI
import UIKit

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

public struct AssetThumbnailView: View {
    public let assetId: String
    public let maxDimension: CGFloat
    public let contentMode: ContentMode

    @State private var image: UIImage?
    @State private var didAttemptLoad = false

    public init(
        assetId: String,
        maxDimension: CGFloat = 220,
        contentMode: ContentMode = .fill
    ) {
        self.assetId = assetId
        self.maxDimension = maxDimension
        self.contentMode = contentMode
        _image = State(initialValue: AssetImageCache.shared.cachedImage(forAssetId: assetId, maxDimension: maxDimension))
    }

    public var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .aspectRatio(contentMode: contentMode)
            } else {
                ZStack {
                    Color.primary.opacity(0.06)
                    Image(systemName: didAttemptLoad ? "photo" : "camera.viewfinder")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary.opacity(0.75))
                }
            }
        }
        .task(id: assetId) {
            if image == nil {
                let loaded = await AssetImageCache.shared.image(forAssetId: assetId, maxDimension: maxDimension)
                if !Task.isCancelled {
                    image = loaded
                    didAttemptLoad = true
                }
            }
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
                .trimmingCharacters(in: CharacterSet(charactersIn: " ,.-:—–•·|"))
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
        VStack(alignment: .leading, spacing: 10) {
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

                if record.pinned {
                    Image(systemName: "pin.fill")
                        .font(.caption2)
                        .foregroundStyle(Color.accentColor)
                }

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

            HStack(alignment: .top, spacing: 12) {
                if let assetId = record.localAssetId, !assetId.isEmpty {
                    AssetThumbnailView(assetId: assetId, maxDimension: 220, contentMode: .fill)
                        .frame(width: 56, height: 74)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .strokeBorder(Color.primary.opacity(0.12), lineWidth: 0.5)
                        )
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text(record.title)
                        .font(.headline)
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)

                    Text(displayedSummary)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(record.localAssetId != nil ? 2 : 3)
                        .multilineTextAlignment(.leading)

                    HStack(spacing: 8) {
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

                        Spacer(minLength: 4)

                        Text(record.capturedAt, style: .relative)
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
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

private struct FullScreenScreenshotLightbox: View {
    let image: UIImage
    let title: String
    @Environment(\.dismiss) private var dismiss

    @State private var scale: CGFloat = 1.0
    @State private var lastScale: CGFloat = 1.0
    @State private var offset: CGSize = .zero
    @State private var lastOffset: CGSize = .zero

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            Image(uiImage: image)
                .resizable()
                .aspectRatio(contentMode: .fit)
                .scaleEffect(scale)
                .offset(offset)
                .gesture(
                    MagnificationGesture()
                        .onChanged { value in
                            scale = min(max(lastScale * value, 1.0), 5.0)
                        }
                        .onEnded { _ in
                            if scale <= 1.05 {
                                withAnimation(.spring(response: 0.25)) {
                                    scale = 1.0
                                    offset = .zero
                                }
                                lastScale = 1.0
                                lastOffset = .zero
                            } else {
                                lastScale = scale
                            }
                        }
                )
                .simultaneousGesture(
                    DragGesture()
                        .onChanged { value in
                            guard scale > 1.02 else { return }
                            offset = CGSize(
                                width: lastOffset.width + value.translation.width,
                                height: lastOffset.height + value.translation.height
                            )
                        }
                        .onEnded { _ in
                            if scale <= 1.02 {
                                offset = .zero
                                lastOffset = .zero
                            } else {
                                lastOffset = offset
                            }
                        }
                )
                .onTapGesture(count: 2) {
                    withAnimation(.spring(response: 0.28)) {
                        if scale > 1.2 {
                            scale = 1.0
                            lastScale = 1.0
                            offset = .zero
                            lastOffset = .zero
                        } else {
                            scale = 2.5
                            lastScale = 2.5
                        }
                    }
                }
                .padding(8)

            VStack {
                HStack(spacing: 12) {
                    Text(title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    Spacer()
                    Button {
                        dismiss()
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.title2)
                            .foregroundStyle(.white.opacity(0.92))
                    }
                    .accessibilityLabel("Close")
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .background(.ultraThinMaterial.opacity(0.9), in: Capsule())
                .environment(\.colorScheme, .dark)
                .padding(.horizontal, 16)
                .padding(.top, 12)

                Spacer()

                if scale == 1.0 {
                    Text("Pinch or double-tap to zoom")
                        .font(.caption)
                        .foregroundStyle(.white.opacity(0.75))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(Color.black.opacity(0.55), in: Capsule())
                        .padding(.bottom, 20)
                }
            }
        }
        .statusBarHidden(true)
    }
}

public struct MemoryDetailSheet: View {
    public let record: MemoryRecord
    public let onDelete: (() -> Void)?
    public let onTogglePin: ((Bool) -> Void)?

    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    @State private var fullImage: UIImage?
    @State private var isLoadingImage = false
    @State private var showingLightbox = false
    @State private var isPinned: Bool
    @State private var copiedFeedback = false
    @State private var similarMatches: [SimilarMemoryMatch] = []
    @State private var activeSimilarRecord: MemoryRecord?
    @State private var visualLabels: [String] = []
    @State private var qrPayloads: [String] = []

    public init(
        record: MemoryRecord,
        onDelete: (() -> Void)? = nil,
        onTogglePin: ((Bool) -> Void)? = nil
    ) {
        self.record = record
        self.onDelete = onDelete
        self.onTogglePin = onTogglePin
        _isPinned = State(initialValue: record.pinned)
        if let assetId = record.localAssetId, !assetId.isEmpty {
            _fullImage = State(
                initialValue: AssetImageCache.shared.cachedImage(forAssetId: assetId, maxDimension: 1400)
                    ?? AssetImageCache.shared.cachedImage(forAssetId: assetId, maxDimension: 220)
            )
        }
    }

    private var appleMapsURL: URL? {
        guard record.hasLocation, let lat = record.latitude, let lon = record.longitude else {
            return nil
        }
        let label = (record.placeName ?? record.title)
            .addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? "Saved Spot"
        return URL(string: "https://maps.apple.com/?ll=\(lat),\(lon)&q=\(label)")
    }

    private var shareText: String {
        var parts = [record.title, record.summary]
        if let url = record.url, !url.isEmpty {
            parts.append(url)
        } else if let place = record.placeName, !place.isEmpty {
            parts.append(place)
        }
        return parts.joined(separator: "\n")
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let assetId = record.localAssetId, !assetId.isEmpty {
                        screenshotHeroView(assetId: assetId)
                    }

                    HStack(spacing: 8) {
                        Label(record.kind.label, systemImage: record.kind.systemImage)
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(ElizaTheme.color(for: record.kind).opacity(0.18), in: Capsule())
                            .foregroundStyle(ElizaTheme.color(for: record.kind))

                        Label(record.source.label, systemImage: record.source.systemImage)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)

                        if isPinned {
                            Label("Pinned", systemImage: "pin.fill")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(Color.accentColor.opacity(0.16), in: Capsule())
                                .foregroundStyle(Color.accentColor)
                        }

                        Spacer()
                    }

                    Text(record.title)
                        .font(.title2.weight(.bold))
                        .foregroundStyle(.primary)

                    Text(record.summary)
                        .font(.body)
                        .foregroundStyle(.secondary)

                    quickActionsRow

                    if !visualLabels.isEmpty || !qrPayloads.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(qrPayloads, id: \.self) { payload in
                                    Button {
                                        if let url = URL(string: payload), let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme) {
                                            openURL(url)
                                        } else {
                                            UIPasteboard.general.string = payload
                                            copiedFeedback = true
                                        }
                                    } label: {
                                        Label(String(payload.prefix(28)), systemImage: "qrcode")
                                            .font(.caption2.weight(.semibold))
                                            .padding(.horizontal, 9)
                                            .padding(.vertical, 5)
                                            .background(Color.accentColor.opacity(0.14), in: Capsule())
                                            .foregroundStyle(Color.accentColor)
                                    }
                                    .buttonStyle(.plain)
                                }
                                ForEach(visualLabels, id: \.self) { tag in
                                    Label(tag.capitalized, systemImage: "eye")
                                        .font(.caption2.weight(.medium))
                                        .padding(.horizontal, 9)
                                        .padding(.vertical, 5)
                                        .background(ElizaTheme.surface, in: Capsule())
                                        .overlay(Capsule().strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5))
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }

                    if !similarMatches.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Visually & Semantically Similar")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                                .textCase(.uppercase)
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 10) {
                                    ForEach(similarMatches) { match in
                                        Button {
                                            activeSimilarRecord = match.record
                                        } label: {
                                            VStack(alignment: .leading, spacing: 5) {
                                                if let simAssetId = match.record.localAssetId, !simAssetId.isEmpty {
                                                    AssetThumbnailView(assetId: simAssetId, maxDimension: 220, contentMode: .fill)
                                                        .frame(width: 96, height: 112)
                                                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                                } else {
                                                    ZStack {
                                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                            .fill(ElizaTheme.surface)
                                                            .frame(width: 96, height: 112)
                                                        Image(systemName: match.record.kind.systemImage)
                                                            .font(.title3)
                                                            .foregroundStyle(ElizaTheme.color(for: match.record.kind))
                                                    }
                                                }
                                                Text(match.record.title)
                                                    .font(.caption2.weight(.semibold))
                                                    .foregroundStyle(.primary)
                                                    .lineLimit(1)
                                                    .frame(width: 96, alignment: .leading)
                                                Text(match.matchKind == "visual" ? "Visual match" : "Related")
                                                    .font(.caption2)
                                                    .foregroundStyle(.secondary)
                                            }
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                            }
                        }
                    }

                    if record.placeName != nil || record.amountText != nil || record.deadlineAt != nil || record.url != nil || record.merchant != nil {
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
                        .overlay(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                        )
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text("Extracted Text")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                                .textCase(.uppercase)
                            Spacer()
                            Button {
                                copyRawText()
                            } label: {
                                Label(copiedFeedback ? "Copied" : "Copy", systemImage: copiedFeedback ? "checkmark" : "doc.on.doc")
                                    .font(.caption.weight(.semibold))
                            }
                            .tint(copiedFeedback ? .green : Color.accentColor)
                        }
                        Text(record.rawText)
                            .font(.footnote.monospaced())
                            .foregroundStyle(.primary)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                            .background(ElizaTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                            )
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
            .fullScreenCover(isPresented: $showingLightbox) {
                if let fullImage {
                    FullScreenScreenshotLightbox(image: fullImage, title: record.title)
                }
            }
            .sheet(item: $activeSimilarRecord) { nextRec in
                MemoryDetailSheet(record: nextRec, onDelete: nil, onTogglePin: onTogglePin)
            }
            .task(id: record.id) {
                if let meta = try? await MemoryGraphDatabase.shared.vectorMetadata(forId: record.id) {
                    if !Task.isCancelled {
                        visualLabels = meta.visualLabels
                        qrPayloads = meta.qrPayloads
                    }
                }
                if let found = try? await MemoryGraphDatabase.shared.findSimilar(toRecordId: record.id, limit: 6) {
                    if !Task.isCancelled {
                        similarMatches = found
                    }
                }
            }
            .task(id: record.localAssetId) {
                guard let assetId = record.localAssetId, !assetId.isEmpty else { return }
                isLoadingImage = true
                if let hiRes = await AssetImageCache.shared.fullImage(forAssetId: assetId, maxDimension: 1400) {
                    if !Task.isCancelled {
                        fullImage = hiRes
                    }
                }
                isLoadingImage = false
            }
        }
    }

    @ViewBuilder
    private func screenshotHeroView(assetId: String) -> some View {
        ZStack(alignment: .bottomTrailing) {
            Group {
                if let fullImage {
                    Button {
                        showingLightbox = true
                    } label: {
                        Image(uiImage: fullImage)
                            .resizable()
                            .aspectRatio(contentMode: .fit)
                            .frame(maxWidth: .infinity, maxHeight: 360)
                    }
                    .buttonStyle(.plain)
                } else {
                    ZStack {
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .fill(ElizaTheme.surface)
                            .frame(height: 200)
                        if isLoadingImage {
                            ProgressView()
                        } else {
                            VStack(spacing: 6) {
                                Image(systemName: "photo")
                                    .font(.title2)
                                    .foregroundStyle(.secondary)
                                Text("Original image unavailable")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity)
            .background(Color.primary.opacity(0.05))
            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .strokeBorder(Color.primary.opacity(0.10), lineWidth: 0.5)
            )

            if fullImage != nil {
                Button {
                    showingLightbox = true
                } label: {
                    Label("Zoom", systemImage: "arrow.up.left.and.arrow.down.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Color.black.opacity(0.65), in: Capsule())
                }
                .padding(10)
            }
        }
    }

    private var quickActionsRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                if let mapsURL = appleMapsURL {
                    Button {
                        openURL(mapsURL)
                    } label: {
                        Label("Apple Maps", systemImage: "map.fill")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(Color.accentColor)
                    .controlSize(.small)
                }

                Button {
                    copyRawText()
                } label: {
                    Label(copiedFeedback ? "Copied" : "Copy Text", systemImage: copiedFeedback ? "checkmark.circle.fill" : "doc.on.doc")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .tint(copiedFeedback ? .green : .primary)
                .controlSize(.small)

                ShareLink(item: shareText) {
                    Label("Share", systemImage: "square.and.arrow.up")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Button {
                    togglePin()
                } label: {
                    Label(isPinned ? "Unpin" : "Pin", systemImage: isPinned ? "pin.slash.fill" : "pin")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .tint(isPinned ? Color.accentColor : .primary)
                .controlSize(.small)

                if let onDelete {
                    Button(role: .destructive) {
                        onDelete()
                        dismiss()
                    } label: {
                        Label("Delete", systemImage: "trash")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }
        }
    }

    private func copyRawText() {
        UIPasteboard.general.string = record.rawText
        copiedFeedback = true
        Task {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            await MainActor.run {
                copiedFeedback = false
            }
        }
    }

    private func togglePin() {
        let next = !isPinned
        isPinned = next
        Task {
            try? await MemoryGraphDatabase.shared.setPinned(id: record.id, pinned: next)
            await MainActor.run {
                onTogglePin?(next)
            }
        }
    }
}

public struct AskMemorySheet: View {
    public let sources: [MemorySource]?
    @State private var question = ""
    @State private var answer: MemoryAnswer?
    @State private var isThinking = false
    @State private var selectedSource: MemoryRecord?
    @Environment(\.dismiss) private var dismiss

    private let suggestions = [
        "How much have I spent across saved receipts?",
        "What food or coffee spots did I save?",
        "Any return windows or flights coming up?",
        "Summarize my recent screenshots & Safari tabs"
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
                                Text("Searching hybrid semantic graph & reasoning…")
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
                                ForEach(answer.citedRecords.prefix(6)) { rec in
                                    Button {
                                        selectedSource = rec
                                    } label: {
                                        MemoryRecordCard(record: rec)
                                    }
                                    .buttonStyle(.plain)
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
            .sheet(item: $selectedSource) { rec in
                MemoryDetailSheet(record: rec)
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

public struct MemoryInsightsStripView: View {
    public let insights: MemoryGraphInsights
    public let isEnriching: Bool
    public let onEnrich: (() -> Void)?

    public init(
        insights: MemoryGraphInsights,
        isEnriching: Bool = false,
        onEnrich: (() -> Void)? = nil
    ) {
        self.insights = insights
        self.isEnriching = isEnriching
        self.onEnrich = onEnrich
    }

    public var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                Label(
                    insights.appleIntelligenceAvailable ? "Apple Intelligence" : "Vision + Semantic AI",
                    systemImage: "cpu.fill"
                )
                .font(.caption2.weight(.semibold))
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Color.accentColor.opacity(0.14), in: Capsule())
                .foregroundStyle(Color.accentColor)

                if insights.receiptCount > 0 {
                    Label(
                        "\(insights.receiptCount) receipts · \(insights.totalSpendFormatted)",
                        systemImage: "receipt"
                    )
                    .font(.caption2.weight(.semibold).monospacedDigit())
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(ElizaTheme.surface, in: Capsule())
                    .overlay(Capsule().strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5))
                    .foregroundStyle(.primary)
                }

                if insights.vectorIndexedCount > 0 {
                    Label("\(insights.vectorIndexedCount) semantic", systemImage: "sparkles")
                        .font(.caption2.weight(.medium).monospacedDigit())
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(ElizaTheme.surface, in: Capsule())
                        .overlay(Capsule().strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5))
                        .foregroundStyle(.secondary)
                }

                if insights.appleIntelligenceAvailable, let onEnrich, insights.totalCount > 0 {
                    Button {
                        onEnrich()
                    } label: {
                        Label(isEnriching ? "Enriching…" : "AI Clean Cards", systemImage: "wand.and.stars")
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(ElizaTheme.secondaryAccent.opacity(0.16), in: Capsule())
                            .foregroundStyle(ElizaTheme.secondaryAccent)
                    }
                    .buttonStyle(.plain)
                    .disabled(isEnriching)
                }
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
#endif
