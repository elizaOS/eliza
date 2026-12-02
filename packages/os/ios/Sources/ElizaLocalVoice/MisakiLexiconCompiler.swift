import CryptoKit
import Foundation

/// Errors emitted while compiling `misaki-en-us.lex` from `us_gold.json` and `us_silver.json`.
public enum MisakiLexiconCompileError: Error, LocalizedError, Sendable, Equatable {
    case invalidJson(String)
    case nonAsciiKey(String)
    case invalidEntry(String)
    case stringTooLong(String)
    case checksumMismatch(expected: String, actual: String)

    public var errorDescription: String? {
        switch self {
        case .invalidJson(let msg):
            return "Invalid Misaki lexicon JSON: \(msg)"
        case .nonAsciiKey(let key):
            return "Misaki lexicon contains non-ASCII key: \(key)"
        case .invalidEntry(let msg):
            return "Invalid Misaki lexicon entry: \(msg)"
        case .stringTooLong(let key):
            return "Misaki lexicon string exceeds 65535 UTF-8 bytes: \(key)"
        case .checksumMismatch(let expected, let actual):
            return "Compiled misaki-en-us.lex SHA-256 mismatch: expected \(expected), got \(actual)"
        }
    }
}

/// Deterministic, 100% Apache-2.0 Swift compiler producing the exact mmap-able
/// `MISAKILX` v1 binary (`misaki-en-us.lex`) read by `tools/misaki-g2p`.
///
/// Mirrors `tools/misaki-g2p/convert_misaki_lexicon.py` byte-for-byte so iOS and
/// macOS devices can download only the pinned Apache-2.0 `us_gold.json` +
/// `us_silver.json` files and compile `misaki-en-us.lex` locally with exact
/// SHA-256 verification (`fbf09090cff0a41f3f579bf03ab9fc42710b04d7284767b10467a5f182c23925`).
public enum MisakiLexiconCompiler {
    private static let magic: [UInt8] = Array("MISAKILX".utf8)
    private static let formatVersion: UInt32 = 1
    private static let headerSize = 128

    /// Tag identifiers shared with `tools/misaki-g2p/src/lexicon.h`.
    private static let tagIds: [String: UInt8] = [
        "PLAIN": 0,
        "DEFAULT": 1,
        "NOUN": 2,
        "VERB": 3,
        "ADJ": 4,
        "ADV": 5,
        "DT": 6,
        "None": 7,
        "VBD": 8,
        "VBN": 9,
        "VBP": 10,
    ]

    private enum LexValue {
        case plain(String)
        case tagged([(UInt8, String?)])
    }

    /// Compiles raw `us_gold.json` and `us_silver.json` bytes into the exact binary `misaki-en-us.lex` payload.
    public static func compile(
        goldData: Data,
        silverData: Data,
        expectedOutputSHA256: String? = LocalVoiceCatalog.compiledMisakiLexiconSHA256
    ) throws -> Data {
        let goldRaw = try parseGoldDictionary(goldData)
        let silverRaw = try parseSilverDictionary(silverData)

        let gold = growDictionary(goldRaw)
        let silver = growDictionary(silverRaw)

        // Collect all unique keys and phoneme strings for the sorted deduplicated string pool.
        var stringSet = Set<String>()
        stringSet.reserveCapacity((gold.count + silver.count) * 2)
        for (k, v) in gold {
            stringSet.insert(k)
            switch v {
            case .plain(let s):
                stringSet.insert(s)
            case .tagged(let items):
                for (_, val) in items {
                    if let val { stringSet.insert(val) }
                }
            }
        }
        for (k, v) in silver {
            stringSet.insert(k)
            if case .plain(let s) = v {
                stringSet.insert(s)
            }
        }

        let sortedStrings = stringSet.sorted(by: utf8BytesLessThan)
        var pool = Data()
        pool.reserveCapacity(sortedStrings.count * 10)
        var stringOffsets: [String: (UInt32, UInt16)] = [:]
        stringOffsets.reserveCapacity(sortedStrings.count)

        for str in sortedStrings {
            let utf8 = Array(str.utf8)
            guard utf8.count <= Int(UInt16.max) else {
                throw MisakiLexiconCompileError.stringTooLong(String(str.prefix(40)))
            }
            stringOffsets[str] = (UInt32(pool.count), UInt16(utf8.count))
            pool.append(contentsOf: utf8)
        }

        var variants = Data()
        var variantCount: UInt32 = 0

        func encodeEntries(_ table: [String: LexValue]) -> Data {
            var out = Data()
            out.reserveCapacity(table.count * 12)
            for key in table.keys.sorted(by: utf8BytesLessThan) {
                guard let value = table[key], let (koff, klen) = stringOffsets[key] else {
                    continue
                }
                let firstVariant = variantCount
                let itemCount: UInt16
                switch value {
                case .plain(let s):
                    let (voff, vlen) = stringOffsets[s]!
                    appendVariant(tag: 0, isNull: false, vlen: vlen, voff: voff, into: &variants)
                    variantCount += 1
                    itemCount = 1
                case .tagged(let pairs):
                    let sortedPairs = pairs.sorted { $0.0 < $1.0 }
                    for (tag, optStr) in sortedPairs {
                        if let s = optStr {
                            let (voff, vlen) = stringOffsets[s]!
                            appendVariant(tag: tag, isNull: false, vlen: vlen, voff: voff, into: &variants)
                        } else {
                            appendVariant(tag: tag, isNull: true, vlen: 0, voff: 0, into: &variants)
                        }
                        variantCount += 1
                    }
                    itemCount = UInt16(sortedPairs.count)
                }
                appendUInt32LE(koff, into: &out)
                appendUInt16LE(klen, into: &out)
                appendUInt16LE(itemCount, into: &out)
                appendUInt32LE(firstVariant, into: &out)
            }
            return out
        }

        let goldEntries = encodeEntries(gold)
        let silverEntries = encodeEntries(silver)

        let offGold = headerSize
        let offSilver = align8(offGold + goldEntries.count)
        let offVar = align8(offSilver + silverEntries.count)
        let offStr = align8(offVar + variants.count)
        let totalSize = offStr + pool.count

        let goldDigest = Data(SHA256.hash(data: goldData))
        let silverDigest = Data(SHA256.hash(data: silverData))

        var out = Data(count: totalSize)
        out.replaceSubrange(0..<8, with: magic)
        writeUInt32LE(formatVersion, at: 8, in: &out)
        writeUInt32LE(0, at: 12, in: &out) // flags = 0 (American English)
        writeUInt32LE(UInt32(gold.count), at: 16, in: &out)
        writeUInt32LE(UInt32(silver.count), at: 20, in: &out)
        writeUInt32LE(variantCount, at: 24, in: &out)
        writeUInt32LE(UInt32(pool.count), at: 28, in: &out)
        out.replaceSubrange(32..<64, with: goldDigest)
        out.replaceSubrange(64..<96, with: silverDigest)
        writeUInt32LE(UInt32(offGold), at: 96, in: &out)
        writeUInt32LE(UInt32(offSilver), at: 100, in: &out)
        writeUInt32LE(UInt32(offVar), at: 104, in: &out)
        writeUInt32LE(UInt32(offStr), at: 108, in: &out)
        writeUInt32LE(UInt32(totalSize), at: 112, in: &out)

        out.replaceSubrange(offGold..<(offGold + goldEntries.count), with: goldEntries)
        out.replaceSubrange(offSilver..<(offSilver + silverEntries.count), with: silverEntries)
        out.replaceSubrange(offVar..<(offVar + variants.count), with: variants)
        out.replaceSubrange(offStr..<(offStr + pool.count), with: pool)

        if let expected = expectedOutputSHA256?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !expected.isEmpty {
            let actual = sha256Hex(out)
            guard actual == expected else {
                throw MisakiLexiconCompileError.checksumMismatch(expected: expected, actual: actual)
            }
        }

        return out
    }

    /// Compiles `us_gold.json` and `us_silver.json` files on disk and writes the `.lex` output atomically.
    public static func compileFiles(
        goldURL: URL,
        silverURL: URL,
        outputURL: URL,
        expectedOutputSHA256: String? = LocalVoiceCatalog.compiledMisakiLexiconSHA256
    ) throws {
        let goldData = try Data(contentsOf: goldURL)
        let silverData = try Data(contentsOf: silverURL)
        let compiled = try compile(
            goldData: goldData,
            silverData: silverData,
            expectedOutputSHA256: expectedOutputSHA256
        )

        let fm = FileManager.default
        try fm.createDirectory(at: outputURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let partURL = outputURL.appendingPathExtension("part")
        try? fm.removeItem(at: partURL)
        try compiled.write(to: partURL, options: .atomic)
        if fm.fileExists(atPath: outputURL.path) {
            try fm.removeItem(at: outputURL)
        }
        try fm.moveItem(at: partURL, to: outputURL)
    }

    // MARK: - Helpers

    private static func parseGoldDictionary(_ data: Data) throws -> [String: LexValue] {
        let obj = try JSONSerialization.jsonObject(with: data, options: [])
        guard let dict = obj as? [String: Any] else {
            throw MisakiLexiconCompileError.invalidJson("gold root is not an object")
        }
        var result: [String: LexValue] = [:]
        result.reserveCapacity(dict.count)
        for (key, rawVal) in dict {
            guard isAscii(key) else {
                throw MisakiLexiconCompileError.nonAsciiKey(key)
            }
            if let str = rawVal as? String {
                result[key] = .plain(str)
            } else if let map = rawVal as? [String: Any] {
                guard map["DEFAULT"] != nil else {
                    throw MisakiLexiconCompileError.invalidEntry("gold entry '\(key)' missing DEFAULT tag")
                }
                var pairs: [(UInt8, String?)] = []
                pairs.reserveCapacity(map.count)
                for (tagName, tagVal) in map {
                    guard let tagId = tagIds[tagName], tagId != 0 else {
                        throw MisakiLexiconCompileError.invalidEntry("gold entry '\(key)' has unknown tag '\(tagName)'")
                    }
                    if tagVal is NSNull {
                        pairs.append((tagId, nil))
                    } else if let strVal = tagVal as? String {
                        pairs.append((tagId, strVal))
                    } else {
                        throw MisakiLexiconCompileError.invalidEntry("gold entry '\(key)/\(tagName)' has non-string value")
                    }
                }
                result[key] = .tagged(pairs)
            } else {
                throw MisakiLexiconCompileError.invalidEntry("gold entry '\(key)' is neither string nor object")
            }
        }
        return result
    }

    private static func parseSilverDictionary(_ data: Data) throws -> [String: LexValue] {
        let obj = try JSONSerialization.jsonObject(with: data, options: [])
        guard let dict = obj as? [String: Any] else {
            throw MisakiLexiconCompileError.invalidJson("silver root is not an object")
        }
        var result: [String: LexValue] = [:]
        result.reserveCapacity(dict.count)
        for (key, rawVal) in dict {
            guard isAscii(key) else {
                throw MisakiLexiconCompileError.nonAsciiKey(key)
            }
            guard let str = rawVal as? String else {
                throw MisakiLexiconCompileError.invalidEntry("silver entry '\(key)' is not a string")
            }
            result[key] = .plain(str)
        }
        return result
    }

    /// Exact port of Python `misaki.en.Lexicon.grow_dictionary` for ASCII keys.
    private static func growDictionary(_ dict: [String: LexValue]) -> [String: LexValue] {
        var extra: [String: LexValue] = [:]
        extra.reserveCapacity(dict.count)
        for (key, val) in dict {
            if key.utf8.count < 2 { continue }
            let lower = asciiLowercase(key)
            let cap = asciiCapitalize(lower)
            if key == lower {
                if key != cap {
                    extra[cap] = val
                }
            } else if key == cap {
                extra[lower] = val
            }
        }
        var merged = extra
        for (key, val) in dict {
            merged[key] = val
        }
        return merged
    }

    private static func isAscii(_ s: String) -> Bool {
        s.utf8.allSatisfy { $0 < 0x80 }
    }

    private static func asciiLowercase(_ s: String) -> String {
        var bytes = Array(s.utf8)
        for i in bytes.indices {
            let b = bytes[i]
            if b >= 65 && b <= 90 {
                bytes[i] = b + 32
            }
        }
        return String(decoding: bytes, as: UTF8.self)
    }

    private static func asciiCapitalize(_ s: String) -> String {
        var bytes = Array(s.utf8)
        guard !bytes.isEmpty else { return s }
        if bytes[0] >= 97 && bytes[0] <= 122 {
            bytes[0] -= 32
        }
        for i in 1..<bytes.count {
            let b = bytes[i]
            if b >= 65 && b <= 90 {
                bytes[i] = b + 32
            }
        }
        return String(decoding: bytes, as: UTF8.self)
    }

    private static func utf8BytesLessThan(_ lhs: String, _ rhs: String) -> Bool {
        lhs.utf8.lexicographicallyPrecedes(rhs.utf8)
    }

    private static func align8(_ n: Int) -> Int {
        (n + 7) & ~7
    }

    private static func appendVariant(tag: UInt8, isNull: Bool, vlen: UInt16, voff: UInt32, into data: inout Data) {
        data.append(tag)
        data.append(isNull ? 1 : 0)
        appendUInt16LE(vlen, into: &data)
        appendUInt32LE(voff, into: &data)
    }

    private static func appendUInt16LE(_ v: UInt16, into data: inout Data) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }

    private static func appendUInt32LE(_ v: UInt32, into data: inout Data) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }

    private static func writeUInt32LE(_ v: UInt32, at offset: Int, in data: inout Data) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { bytes in
            data.replaceSubrange(offset..<(offset + 4), with: bytes)
        }
    }

    private static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}
