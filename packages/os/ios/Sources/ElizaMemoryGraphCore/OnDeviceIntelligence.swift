import Foundation
import NaturalLanguage

#if canImport(FoundationModels)
import FoundationModels
#endif

public struct ExtractedMemorySignal: Sendable {
    public let kind: MemoryKind
    public let title: String
    public let summary: String
    public let placeName: String?
    public let merchant: String?
    public let amountText: String?
    public let deadlineAt: Date?
    public let url: String?
    public let tags: [String]
    public let entities: [MemoryEntity]
}

public enum OnDeviceIntelligence {
    public static var appleIntelligenceAvailable: Bool {
        #if canImport(FoundationModels)
        if #available(iOS 26.0, *) {
            return SystemLanguageModel.default.isAvailable
        }
        #endif
        return false
    }

    public static var activeEngineLabel: String {
        let settings = AppGroupContainer.loadAISettings()
        switch settings.mode {
        case .onDevice:
            return appleIntelligenceAvailable
                ? "Apple FoundationModels (On-Device)"
                : "On-Device Vision + NLTagger ($0)"
        case .elizaCloud:
            return "Eliza / Alpha Cloud"
        case .customOpenAI:
            return "Custom API (\(settings.cloudModel))"
        }
    }

    public static func extract(
        text: String,
        titleHint: String? = nil,
        urlHint: String? = nil,
        capturedAt: Date = Date()
    ) async -> ExtractedMemorySignal {
        let heuristic = extractHeuristically(
            text: text,
            titleHint: titleHint,
            urlHint: urlHint,
            capturedAt: capturedAt
        )

        #if canImport(FoundationModels)
        if #available(iOS 26.0, *), SystemLanguageModel.default.isAvailable {
            let promptText = """
            Summarize this captured iPhone content in 1 crisp sentence (max 140 chars).
            Keep exact merchant, place name, price, or deadline if present.
            Title hint: \(heuristic.title)
            Content:
            \(String(text.prefix(1800)))
            """
            if let enhanced = try? await runAppleFoundationModel(
                instructions: "You extract crisp, factual one-line summaries for a private personal memory graph.",
                prompt: promptText
            ), !enhanced.isEmpty {
                return ExtractedMemorySignal(
                    kind: heuristic.kind,
                    title: heuristic.title,
                    summary: enhanced,
                    placeName: heuristic.placeName,
                    merchant: heuristic.merchant,
                    amountText: heuristic.amountText,
                    deadlineAt: heuristic.deadlineAt,
                    url: heuristic.url,
                    tags: heuristic.tags,
                    entities: heuristic.entities
                )
            }
        }
        #endif

        return heuristic
    }

    public static func analyzeWebPage(
        title: String,
        url: String,
        text: String,
        question: String?,
        relatedMemories: [MemoryRecord]
    ) async -> MemoryAnswer {
        let effectiveQuestion = (question?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap {
            $0.isEmpty ? nil : $0
        } ?? "Give a sharp BS-check and key takeaways for this page: hidden fees, hype vs facts, pricing, and how it connects to my saved memories."

        let memoryContext = relatedMemories.prefix(5).map { rec in
            "- [\(rec.source.label) | \(rec.kind.label)] \(rec.title): \(rec.summary)"
        }.joined(separator: "\n")

        let prompt = """
        Active Safari Page:
        Title: \(title)
        URL: \(url)
        Page Extract:
        \(String(text.prefix(3200)))

        Related Personal Memories:
        \(memoryContext.isEmpty ? "None found yet." : memoryContext)

        User Request: \(effectiveQuestion)
        """

        let systemInstructions = """
        You are a crisp, private iOS Safari co-pilot. Answer concisely with bullet points.
        Call out hidden fees, return/cancellation traps, prices, or relevant prior memories.
        Never invent facts not present in the page extract or memories.
        """

        if let response = await generateWithConfiguredEngine(instructions: systemInstructions, prompt: prompt) {
            return MemoryAnswer(answer: response.text, engineUsed: response.engine, citedRecords: relatedMemories)
        }

        let extracted = extractHeuristically(text: text, titleHint: title, urlHint: url, capturedAt: Date())
        var lines: [String] = []
        lines.append("Page type: \(extracted.kind.label) (\(URL(string: url)?.host ?? "Safari"))")
        if let price = extracted.amountText {
            lines.append("Detected price / total: \(price)")
        }
        if let deadline = extracted.deadlineAt {
            let formatted = DateFormatter.localizedString(from: deadline, dateStyle: .medium, timeStyle: .none)
            lines.append("Detected date / deadline: \(formatted)")
        }
        if let place = extracted.placeName {
            lines.append("Location mentioned: \(place)")
        }
        let flags = detectWatchOutFlags(in: text)
        if !flags.isEmpty {
            lines.append("Watch-outs: " + flags.joined(separator: "; "))
        }
        if !relatedMemories.isEmpty {
            let titles = relatedMemories.prefix(3).map(\.title).joined(separator: ", ")
            lines.append("Related in your Memory Graph: \(titles)")
        }
        lines.append("Summary: \(extracted.summary)")

        return MemoryAnswer(
            answer: lines.joined(separator: "\n"),
            engineUsed: "On-Device Deterministic Analyzer ($0)",
            citedRecords: relatedMemories
        )
    }

    public static func askMemory(question: String, records: [MemoryRecord]) async -> MemoryAnswer {
        let context = records.prefix(8).map { rec in
            var parts = ["[\(rec.source.label) • \(rec.kind.label)] \(rec.title)"]
            if let place = rec.placeName { parts.append("Place: \(place)") }
            if let merchant = rec.merchant { parts.append("Merchant: \(merchant)") }
            if let amount = rec.amountText { parts.append("Amount: \(amount)") }
            if let deadline = rec.deadlineAt {
                parts.append("Deadline: \(DateFormatter.localizedString(from: deadline, dateStyle: .medium, timeStyle: .none))")
            }
            if let url = rec.url { parts.append("URL: \(url)") }
            parts.append("Detail: \(rec.summary)")
            return parts.joined(separator: " | ")
        }.joined(separator: "\n")

        let prompt = """
        Question: \(question)

        Matching items from the user's private iPhone Memory Graph (Safari + Screenshots):
        \(context.isEmpty ? "No matching records." : context)
        """

        let instructions = """
        Answer the user's question directly using only their private Memory Graph records above.
        Cite exact titles, prices, places, and deadlines. Be concise and practical.
        """

        if !records.isEmpty, let response = await generateWithConfiguredEngine(instructions: instructions, prompt: prompt) {
            return MemoryAnswer(answer: response.text, engineUsed: response.engine, citedRecords: records)
        }

        if records.isEmpty {
            return MemoryAnswer(
                answer: "I didn't find any saved Safari pages or screenshots matching \"\(question)\" yet. Try scanning screenshots or capturing a page in Safari first.",
                engineUsed: activeEngineLabel,
                citedRecords: []
            )
        }

        let bullets = records.prefix(5).map { rec in
            var meta: [String] = [rec.source.label]
            if let amount = rec.amountText { meta.append(amount) }
            if let place = rec.placeName { meta.append(place) }
            if let days = rec.daysUntilDeadline, days >= 0 {
                meta.append(days == 0 ? "due today" : "in \(days)d")
            }
            return "• \(rec.title) (\(meta.joined(separator: " · "))): \(rec.summary)"
        }.joined(separator: "\n")

        return MemoryAnswer(
            answer: "Found \(records.count) match\(records.count == 1 ? "" : "es") on-device:\n\(bullets)",
            engineUsed: "On-Device FTS5 Retrieval ($0)",
            citedRecords: records
        )
    }

    private static func generateWithConfiguredEngine(
        instructions: String,
        prompt: String
    ) async -> (text: String, engine: String)? {
        let settings = AppGroupContainer.loadAISettings()

        switch settings.mode {
        case .onDevice:
            #if canImport(FoundationModels)
            if #available(iOS 26.0, *), SystemLanguageModel.default.isAvailable {
                if let text = try? await runAppleFoundationModel(instructions: instructions, prompt: prompt),
                   !text.isEmpty {
                    return (text, "Apple FoundationModels (On-Device)")
                }
            }
            #endif
            return nil

        case .elizaCloud, .customOpenAI:
            guard !settings.apiKey.isEmpty,
                  let endpoint = resolvedChatCompletionsURL(base: settings.cloudBaseURL) else {
                return nil
            }
            if let text = try? await runOpenAICompatible(
                endpoint: endpoint,
                apiKey: settings.apiKey,
                model: settings.cloudModel,
                instructions: instructions,
                prompt: prompt
            ), !text.isEmpty {
                return (text, settings.mode == .elizaCloud ? "Eliza / Alpha Cloud" : settings.cloudModel)
            }
            return nil
        }
    }

    #if canImport(FoundationModels)
    @available(iOS 26.0, *)
    private static func runAppleFoundationModel(instructions: String, prompt: String) async throws -> String {
        let session = LanguageModelSession(instructions: instructions)
        let response = try await session.respond(to: Prompt(prompt))
        return response.content.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    #endif

    private static func resolvedChatCompletionsURL(base: String) -> URL? {
        let trimmed = base.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !trimmed.isEmpty else { return nil }
        if trimmed.hasSuffix("/chat/completions") {
            return URL(string: trimmed)
        }
        return URL(string: "\(trimmed)/v1/chat/completions")
    }

    private static func runOpenAICompatible(
        endpoint: URL,
        apiKey: String,
        model: String,
        instructions: String,
        prompt: String
    ) async throws -> String {
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 20
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")

        let payload: [String: Any] = [
            "model": model.isEmpty ? "gpt-4o-mini" : model,
            "messages": [
                ["role": "system", "content": instructions],
                ["role": "user", "content": prompt]
            ],
            "temperature": 0.2
        ]
        req.httpBody = try JSONSerialization.data(withJSONObject: payload)

        let (data, response) = try await URLSession.shared.data(for: req)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            return ""
        }
        struct ChatResponse: Decodable {
            struct Choice: Decodable {
                struct Message: Decodable { let content: String? }
                let message: Message
            }
            let choices: [Choice]
        }
        let decoded = try JSONDecoder().decode(ChatResponse.self, from: data)
        return decoded.choices.first?.message.content?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    private static let statusBarTokens: Set<String> = [
        "5g", "5guw", "5ge", "5guc", "4g", "3g", "lte", "wi-fi", "wifi", "sos",
        "carrier", "at&t", "att", "verizon", "t-mobile", "sprint", "mint",
        "visible", "vpn", "am", "pm", "uw", "uc", "hd", "silent",
        "ll", "ill", "ull", "all"
    ]

    private static let noisyChromeLines: Set<String> = [
        "back", "done", "cancel", "close", "skip", "next", "edit", "share", "save",
        "saved", "more", "menu", "home", "search", "explore", "profile", "inbox",
        "notifications", "settings", "dismiss", "ok", "got it", "continue", "finish",
        "open", "open in app", "get the app", "view all", "see all", "show more", "show less",
        "read more", "learn more", "no service", "airplane mode", "safari", "messages", "photos",
        "search or type url", "search or enter website name", "aa", "reload",
        "reader available", "private", "tabs", "bookmarks", "hide toolbar",
        "following", "for you", "following for you", "for you following",
        "live", "friends", "shop", "discover", "personal", "encrypted",
        "add comment", "add a comment", "reply", "post", "repost", "retweet",
        "like", "likes", "comment", "comments", "subscribe", "subscribed",
        "follow", "message", "send", "send message", "imessage", "text message",
        "type a message", "delivered", "read", "today", "yesterday",
        "view all comments", "original sound", "promoted", "ad", "sponsored"
    ]

    public static func looksLikeChromeTitle(_ title: String) -> Bool {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true }
        if isScreenshotChromeLine(trimmed) {
            return true
        }
        let letterCount = trimmed.unicodeScalars.filter { CharacterSet.letters.contains($0) }.count
        if letterCount < 2 {
            return true
        }
        return false
    }

    public static func stripScreenshotChrome(_ text: String) -> String {
        let rawLines = text
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }

        let kept = rawLines.filter { !isScreenshotChromeLine($0) }
        return kept.joined(separator: "\n")
    }

    private static func isScreenshotChromeLine(_ line: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true }

        if trimmed.rangeOfCharacter(from: .alphanumerics) == nil {
            return true
        }

        if trimmed.count <= 2 && !trimmed.contains("$") {
            return true
        }

        if isStatusBarLine(trimmed) {
            return true
        }

        // Pure standalone 1-4 digit numbers (battery %, unread counts, tab counts) without currency.
        let strippedDigits = trimmed.trimmingCharacters(in: CharacterSet(charactersIn: "•·|()[]<>‹›←→✕×,.\\/-+ "))
        if !strippedDigits.isEmpty,
           strippedDigits.count <= 4,
           strippedDigits.allSatisfy(\.isNumber),
           !trimmed.contains("$") {
            return true
        }

        let normalized = normalizeChromeCandidate(trimmed)
        if normalized.isEmpty || normalized.count <= 2 {
            return true
        }
        if noisyChromeLines.contains(normalized) {
            return true
        }

        let dividerParts = trimmed
            .components(separatedBy: CharacterSet(charactersIn: "|•·/"))
            .map { normalizeChromeCandidate($0) }
            .filter { !$0.isEmpty }
        if dividerParts.count >= 2 && dividerParts.allSatisfy({ noisyChromeLines.contains($0) || isStatusBarLine($0) }) {
            return true
        }

        return false
    }

    private static func normalizeChromeCandidate(_ line: String) -> String {
        let chromeEdgeChars = CharacterSet(charactersIn: "<‹«←>›»→✕×✖•·….,!?|/+-—–:;()[]{}\\")
            .union(.whitespacesAndNewlines)
        let stripped = line.trimmingCharacters(in: chromeEdgeChars).lowercased()
        return stripped
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }

    private static func isStatusBarLine(_ line: String) -> Bool {
        // Dynamic Island / iOS status-bar clock with optional trailing OCR artifact (e.g. "11:21 M", "7:07 A", "4:231", "1:50 \", "3:07 ·").
        if line.range(
            of: #"^[•·◀‹<\s]*\d{1,2}:\d{2}\d?(?:\s*(?:[ap]m|[A-Za-z\\/|•·.,!?\-]{1,2}))?$"#,
            options: [.regularExpression, .caseInsensitive]
        ) != nil {
            return true
        }

        let tokens = line
            .components(separatedBy: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "|•·")))
            .map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "()[]<>‹›←→✕×,.\\/-")) }
            .filter { !$0.isEmpty }
        guard !tokens.isEmpty else { return true }

        var matchedStatusToken = false
        for token in tokens {
            let lower = token.lowercased()
            if lower.rangeOfCharacter(from: .alphanumerics) == nil {
                continue
            }
            if statusBarTokens.contains(lower) {
                matchedStatusToken = true
                continue
            }
            // OCR-mangled cellular indicators like "5gč", "5g&", "5g+", "lte+", "4g+"
            if lower.range(of: #"^(?:5g|4g|3g|lte)[^\s]{0,2}$"#, options: .regularExpression) != nil {
                matchedStatusToken = true
                continue
            }
            if lower.range(of: #"^\d{1,2}:\d{2}\d?(?:[ap]m)?$"#, options: .regularExpression) != nil {
                matchedStatusToken = true
                continue
            }
            if lower.range(of: #"^\d{1,3}%?$"#, options: .regularExpression) != nil {
                // Only counts as status bar if paired with another status token (e.g. "5G 58", "LTE 82%"), or ends in %
                if lower.hasSuffix("%") {
                    matchedStatusToken = true
                }
                continue
            }
            if lower.count == 1 && matchedStatusToken {
                continue
            }
            return false
        }
        return matchedStatusToken
    }

    public static func extractHeuristically(
        text: String,
        titleHint: String? = nil,
        urlHint: String? = nil,
        capturedAt: Date = Date()
    ) -> ExtractedMemorySignal {
        let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawLines = cleaned
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let chromeStrippedText = stripScreenshotChrome(cleaned)
        let strippedLines = chromeStrippedText
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let lines = strippedLines.isEmpty ? rawLines : strippedLines
        let lower = cleaned.lowercased()

        var entities: [MemoryEntity] = []
        var tags = Set<String>()

        var detectedURL = urlHint
        var detectedDates: [Date] = []
        var detectedAddress: String?

        if let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue
            | NSTextCheckingResult.CheckingType.date.rawValue
            | NSTextCheckingResult.CheckingType.address.rawValue) {
            let range = NSRange(cleaned.startIndex..<cleaned.endIndex, in: cleaned)
            for match in detector.matches(in: cleaned, options: [], range: range) {
                switch match.resultType {
                case .link:
                    if let url = match.url?.absoluteString {
                        if detectedURL == nil { detectedURL = url }
                        entities.append(MemoryEntity(kind: "url", value: url))
                    }
                case .date:
                    if let date = match.date {
                        detectedDates.append(date)
                    }
                case .address:
                    if let components = match.addressComponents {
                        let pieces = [
                            components[.street],
                            components[.city],
                            components[.state]
                        ].compactMap { $0 }
                        if !pieces.isEmpty {
                            let addr = pieces.joined(separator: ", ")
                            if detectedAddress == nil { detectedAddress = addr }
                            entities.append(MemoryEntity(kind: "place", value: addr))
                        }
                    }
                default:
                    break
                }
            }
        }

        let tagger = NLTagger(tagSchemes: [.nameType])
        tagger.string = cleaned
        var nlpPlaces: [String] = []
        var nlpOrgs: [String] = []
        tagger.enumerateTags(
            in: cleaned.startIndex..<cleaned.endIndex,
            unit: .word,
            scheme: .nameType,
            options: [.omitPunctuation, .omitWhitespace, .joinNames]
        ) { tag, tokenRange in
            let token = String(cleaned[tokenRange]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard token.count >= 3 else { return true }
            if tag == .placeName {
                nlpPlaces.append(token)
            } else if tag == .organizationName {
                nlpOrgs.append(token)
            }
            return true
        }

        let amountText = firstRegexMatch(in: cleaned, pattern: #"(?:USD\s*)?\$\s?[0-9]{1,5}(?:,[0-9]{3})*(?:\.[0-9]{2})?"#)
        if let amountText {
            entities.append(MemoryEntity(kind: "price", value: amountText))
        }

        let returnDays = firstRegexCaptureInt(in: lower, pattern: #"return(?:\s+window|\s+within|\s+policy)?[^0-9]{0,20}(\d{1,3})\s*days?"#)
        var deadlineAt: Date?
        if let returnDays, returnDays > 0, returnDays <= 365 {
            deadlineAt = Calendar.current.date(byAdding: .day, value: returnDays, to: capturedAt)
            tags.insert("return-window")
        } else if let futureDate = detectedDates.first(where: { $0 > Date().addingTimeInterval(-86_400) }) {
            if lower.contains("return") || lower.contains("due") || lower.contains("expire")
                || lower.contains("flight") || lower.contains("check-in") || lower.contains("reservation")
                || lower.contains("boarding") {
                deadlineAt = futureDate
            }
        }
        if let deadlineAt {
            let formatted = DateFormatter.localizedString(from: deadlineAt, dateStyle: .medium, timeStyle: .none)
            entities.append(MemoryEntity(kind: "deadline", value: formatted))
        }

        let kind = classifyKind(lower: lower, url: detectedURL, hasPrice: amountText != nil, hasAddress: detectedAddress != nil)
        tags.insert(kind.rawValue)

        let merchant = nlpOrgs.first ?? inferMerchant(lines: lines, url: detectedURL)
        if let merchant {
            entities.append(MemoryEntity(kind: "merchant", value: merchant))
        }

        var placeName: String?
        if kind == .place {
            placeName = detectedAddress ?? inferPlaceName(lines: lines, nlpPlaces: nlpPlaces, nlpOrgs: nlpOrgs)
        } else if let detectedAddress {
            placeName = detectedAddress
        }
        if let placeName {
            entities.append(MemoryEntity(kind: "place", value: placeName))
            tags.insert("geo-candidate")
        }

        let preferredTitleLine = lines.first(where: { line in
            let letters = line.unicodeScalars.filter { CharacterSet.letters.contains($0) }.count
            return letters >= 3
        }) ?? lines.first

        let rawTitle = titleHint?.trimmingCharacters(in: .whitespacesAndNewlines)
        let title: String
        if let rawTitle, !rawTitle.isEmpty {
            title = String(rawTitle.prefix(90))
        } else if kind == .place, let place = inferPlaceTitle(lines: lines, placeName: placeName) {
            title = place
        } else if kind == .receipt, let merchant {
            title = amountText.map { "\(merchant) Receipt (\($0))" } ?? "\(merchant) Receipt"
        } else if let firstLine = preferredTitleLine {
            title = String(firstLine.prefix(90))
        } else {
            title = "Captured \(kind.label)"
        }

        let matchedWatchOuts = watchOutRules.filter { rule in
            rule.keywords.contains(where: { lower.contains($0) })
        }
        if !matchedWatchOuts.isEmpty {
            tags.insert("watch-out")
            for rule in matchedWatchOuts {
                tags.insert(rule.tag)
                entities.append(MemoryEntity(kind: "watch-out", value: rule.flag))
            }
        }

        let summary = buildSummary(
            lines: lines,
            kind: kind,
            placeName: placeName,
            merchant: merchant,
            amountText: amountText,
            deadlineAt: deadlineAt
        )

        return ExtractedMemorySignal(
            kind: kind,
            title: title,
            summary: summary,
            placeName: placeName,
            merchant: merchant,
            amountText: amountText,
            deadlineAt: deadlineAt,
            url: detectedURL,
            tags: Array(tags).sorted(),
            entities: deduplicateEntities(entities)
        )
    }

    private static func classifyKind(lower: String, url: String?, hasPrice: Bool, hasAddress: Bool) -> MemoryKind {
        let combined = url.map { "\(lower) \($0.lowercased())" } ?? lower
        let strongReceiptKeywords = ["receipt", "order #", "order confirmed", "subtotal", "total:",
                                     "return by", "invoice", "charged", "visa ending", "mastercard"]
        let softReceiptKeywords = ["return window", "refunded", "refund issued"]
        let placeKeywords = ["ramen", "sushi", "cafe", "coffee", "bakery", "bistro", "bar", "restaurant",
                             "tacos", "pizza", "izakaya", "brunch", "matcha", "hotel", "speakeasy",
                             "must try", "hidden gem", "best food", "michelin", "yelp", "google maps",
                             "airbnb.com", "zillow.com", "townhouse", "/night"]
        let recipeKeywords = ["ingredients", "tbsp", "tsp", "preheat", "bake for", "simmer", "servings", "recipe"]
        let ticketKeywords = ["boarding pass", "flight", "confirmation code", "gate ", "departure", "check-in", "itinerary"]
        let productKeywords = ["add to cart", "buy now", "in stock", "free shipping", "reviews", "amazon.com", "shop"]

        if strongReceiptKeywords.contains(where: { lower.contains($0) }) { return .receipt }
        if ticketKeywords.contains(where: { lower.contains($0) }) { return .ticket }
        if recipeKeywords.contains(where: { lower.contains($0) }) { return .recipe }
        if placeKeywords.contains(where: { combined.contains($0) }) || hasAddress { return .place }
        if productKeywords.contains(where: { combined.contains($0) }) || (hasPrice && url != nil) { return .product }
        if softReceiptKeywords.contains(where: { lower.contains($0) }) { return .receipt }
        if let url, !url.isEmpty { return .article }
        return .note
    }

    private static func inferMerchant(lines: [String], url: String?) -> String? {
        if let url, let host = URL(string: url)?.host {
            let clean = host.replacingOccurrences(of: "www.", with: "")
            if let root = clean.split(separator: ".").first {
                return root.prefix(1).uppercased() + root.dropFirst()
            }
        }
        return lines.first(where: { $0.count >= 3 && $0.count <= 32 && !$0.contains("http") })
    }

    private static func inferPlaceName(lines: [String], nlpPlaces: [String], nlpOrgs: [String]) -> String? {
        if let firstLine = lines.first, firstLine.count <= 60 {
            if let city = nlpPlaces.first, !firstLine.localizedCaseInsensitiveContains(city) {
                return "\(firstLine), \(city)"
            }
            return firstLine
        }
        return nlpPlaces.first ?? nlpOrgs.first
    }

    private static func inferPlaceTitle(lines: [String], placeName: String?) -> String? {
        if let first = lines.first, first.count >= 3 && first.count <= 64 {
            return first
        }
        return placeName
    }

    private static func buildSummary(
        lines: [String],
        kind: MemoryKind,
        placeName: String?,
        merchant: String?,
        amountText: String?,
        deadlineAt: Date?
    ) -> String {
        var bits: [String] = []
        if let placeName, kind == .place { bits.append(placeName) }
        if let merchant, kind == .receipt || kind == .product { bits.append(merchant) }
        if let amountText { bits.append(amountText) }
        if let deadlineAt {
            let dateStr = DateFormatter.localizedString(from: deadlineAt, dateStyle: .medium, timeStyle: .none)
            bits.append("Deadline \(dateStr)")
        }
        let remainingLines = lines.dropFirst().filter { line in
            guard let placeName else { return true }
            return line.localizedCaseInsensitiveCompare(placeName) != .orderedSame
        }
        let bodyPreview = remainingLines.prefix(2).joined(separator: " — ")
        if !bodyPreview.isEmpty {
            bits.append(String(bodyPreview.prefix(130)))
        } else if let first = lines.first {
            bits.append(String(first.prefix(130)))
        }
        return bits.isEmpty ? "Saved \(kind.label.lowercased()) memory." : bits.joined(separator: " · ")
    }

    private static func firstRegexMatch(in text: String, pattern: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else { return nil }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        guard let match = regex.firstMatch(in: text, options: [], range: range),
              let swiftRange = Range(match.range, in: text) else {
            return nil
        }
        return String(text[swiftRange])
    }

    private static func firstRegexCaptureInt(in text: String, pattern: String) -> Int? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else { return nil }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        guard let match = regex.firstMatch(in: text, options: [], range: range),
              match.numberOfRanges > 1,
              let swiftRange = Range(match.range(at: 1), in: text) else {
            return nil
        }
        return Int(text[swiftRange])
    }

    private static func deduplicateEntities(_ entities: [MemoryEntity]) -> [MemoryEntity] {
        var seen = Set<String>()
        var result: [MemoryEntity] = []
        for entity in entities {
            let key = "\(entity.kind)::\(entity.value.lowercased())"
            if seen.insert(key).inserted {
                result.append(entity)
            }
        }
        return result
    }

    private struct WatchOutRule {
        let tag: String
        let flag: String
        let keywords: [String]
    }

    private static let watchOutRules: [WatchOutRule] = [
        WatchOutRule(
            tag: "auto-renew",
            flag: "Auto-renewing subscription terms detected",
            keywords: ["auto-renew", "renews automatically"]
        ),
        WatchOutRule(
            tag: "extra-fees",
            flag: "Extra service/resort/cleaning fee language detected",
            keywords: ["service fee", "cleaning fee", "resort fee"]
        ),
        WatchOutRule(
            tag: "non-refundable",
            flag: "Final sale / non-refundable policy detected",
            keywords: ["final sale", "non-refundable"]
        ),
        WatchOutRule(
            tag: "sponsored",
            flag: "Sponsored / affiliate disclosure present",
            keywords: ["sponsored", "affiliate"]
        )
    ]

    public static func detectWatchOutFlags(in text: String) -> [String] {
        let lower = text.lowercased()
        return watchOutRules.compactMap { rule in
            rule.keywords.contains(where: { lower.contains($0) }) ? rule.flag : nil
        }
    }
}
