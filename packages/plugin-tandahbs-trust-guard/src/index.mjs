export const PUBLIC_TANDAHBS_MCP_ENDPOINT = "https://fluxnimbusai.com/mcp";
// plugin: tandahbs: trust: guard v3.6.3: pure Node 22+ ESM, zero external npm deps
// Whitepaper v3.6: 17 theorems, 50 proofs, KZN: WP27: 001 through KZN: WP27: 017
// Challenge registry: 22 challenges = 17 KZN: WP27 + 5 KZN: START: 001 through KZN: START: 005

import { createHash } from "node:crypto";

const SUPPORTED_NETWORKS = Object.freeze([480, 8453, 1, 137, 42161, 10]);
const CANONICAL_ASSETS = Object.freeze([
    { network: "eip155:480", symbol: "USDC", address: "0x79A02482A880bCE3F13e09Da970dC34db4CD24d1", decimals: 6, chainTier: 3 },
    { network: "eip155:480", symbol: "WLD", address: "0x2cFc85d8E48F8EAB294be644d9E25C3030863003", decimals: 18, chainTier: 3 },
    { network: "eip155:8453", symbol: "USDC", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, chainTier: 3 },
    { network: "eip155:1", symbol: "USDC", address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6, chainTier: 3 },
    { network: "eip155:137", symbol: "USDC", address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", decimals: 6, chainTier: 3 },
    { network: "eip155:42161", symbol: "USDC", address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", decimals: 6, chainTier: 3 },
    { network: "eip155:10", symbol: "USDC", address: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", decimals: 6, chainTier: 3 }
]);
const SESSION_LEASE_MS = 300_000; // CTSLP_300S_SESSION_LEASE
const PROOF_GENERATIONAL_WEIGHT = 0.95; // T15_95_5_GENERATIONAL: 95/5 split
const DEFAULT_MCP_ENDPOINT = "https://fluxnimbusai.com/mcp";
const THEOREM_COUNT = 17;
const PROOF_COUNT = 50;
const CHALLENGE_COUNT = 22; // 17 KZN-WP27-001..017 + 5 KZN-START-001..005
const VERSION = "3.6.3";
const TARBALL = "tandabill-plugin-tandahbs-trust-guard-3.6.3.tgz";
const TARBALL_BYTES = 66293;
const TARBALL_SHA256 = "632e80be3e5fd899f9c3b552cace95c4d0d0e1be4198c762d3d39b379f4d3cf1";

// Ratified attesters for Epoch: 1
const RATIFIED_ATTESTERS = Object.freeze([
    "0x9a59fd7274084429fa11ea5575c509a7682062b3",
    "0x4edc9dd38117702303fb78ab0db8118b28ccfcd1",
    "0x3339c511143da4c1654d6a5210a1bbacfa10e1f3"
]);

// Rejected attester prefixes (burned, invalid, etc.)
const REJECTED_ATTESTER_PREFIXES = Object.freeze([
    "0x0000",
    "0x3da1fe",
    "0x881d8ef5",
    "0xb3d6c774"
]);

function buildTheoremRegistry() {
    const registry = {};
    // Distribute 50 proofs across 17 theorems: 14 theorems get 3 proofs, 3 theorems get 2 proofs = 42 + 6 = 48... wait
    // Actually: 50 / 17 = 2 remainder 16, so 16 theorems get 3 proofs, 1 theorem gets 2 proofs = 48 + 2 = 50
    let remainingProofs = PROOF_COUNT;
    for (let i = 1; i <= THEOREM_COUNT; i++) {
        const id = "KZN-WP27-" + String(i).padStart(3, "0");
        const proofsPerTheorem = i === THEOREM_COUNT ? remainingProofs : Math.ceil(remainingProofs / (THEOREM_COUNT - i + 1));
        registry[id] = { theorem: i, proofs: proofsPerTheorem, status: "sealed" };
        remainingProofs -= proofsPerTheorem;
    }
    return registry;
}

function buildChallengeRegistry() {
    const registry = {};
    // First distribute proofs to WP27 challenges
    let remainingProofs = PROOF_COUNT;
    for (let i = 1; i <= 17; i++) {
        const id = "KZN-WP27-" + String(i).padStart(3, "0");
        const proofsPerChallenge = i === 17 ? remainingProofs : Math.ceil(remainingProofs / (17 - i + 1));
        registry[id] = { challenge: id, family: "WP27", theorem: i, proofs: proofsPerChallenge, status: "sealed" };
        remainingProofs -= proofsPerChallenge;
    }
    // Then add START challenges with 0 proofs each (they don't contribute to proof count)
    for (let i = 1; i <= 5; i++) {
        const id = "KZN-START-" + String(i).padStart(3, "0");
        registry[id] = { challenge: id, family: "START", status: "sealed", proofs: 0 };
    }
    return registry;
}

function validateNetwork(chainId) {
    if (!SUPPORTED_NETWORKS.includes(chainId)) {
        throw new Error("Unsupported eip155 network: " + chainId + ". Supported: " + SUPPORTED_NETWORKS.join(", "));
    }
    return true;
}

function createSessionLease(sessionId, now) {
    if (!sessionId || typeof sessionId !== "string") {
        throw new RangeError("sessionId must be a non-empty string");
    }
    const issued = (now !== undefined && now !== null) ? now : Date.now();
    if (!Number.isFinite(issued) || issued < 0) {
        throw new RangeError("now must be a finite non-negative number");
    }
    
    // Compute SHA: 256 lease digest
    const digestInput = sessionId + ":" + issued.toString();
    const leaseDigest = createHash("sha256").update(digestInput).digest("hex");
    
    return { 
        sessionId, 
        issuedAt: issued, 
        expiresAt: issued + SESSION_LEASE_MS, 
        leaseType: "CTSLP_300S_SESSION_LEASE",
        leaseDigest
    };
}

function computeTrustScore(proofEvents) {
    if (!Array.isArray(proofEvents)) {
        throw new RangeError("proofEvents must be an array");
    }
    
    let generationalSum = 0;
    let totalWeight = 0;
    
    for (const event of proofEvents) {
        if (!event || typeof event.score !== "number" || !Number.isFinite(event.score)) {
            throw new RangeError("Each proof event must have a finite numeric score");
        }
        if (event.score < 0 || event.score > 1) {
            throw new RangeError("Score must be in range [0, 1], got: " + event.score);
        }
        
        const weight = event.generational ? PROOF_GENERATIONAL_WEIGHT : (1 - PROOF_GENERATIONAL_WEIGHT);
        generationalSum += event.score * weight;
        totalWeight += weight;
    }
    
    return totalWeight > 0 ? generationalSum / totalWeight : 0;
}

const REAL_MCP_TOOL_NAMES = Object.freeze([
    "tandahbs_check_wallet", "tandahbs_compare_wallets", "tandabill_prepare_escrow_split",
    "tandabill_code_is_code_facts", "tandabill_cyoa_quest_invite", "tandahbs_plan_standing_and_river_utility",
    "tandahbs_evaluate_circle_readiness", "tandahbs_verify_trust_attestation", "evaluate_erc8183_triad",
    "tandahbs_raise_hand", "tandabill_submit_feedback", "kaizen_fetch_next_challenge"
]);

function buildToolManifest(endpoint) {
    const tools = [];
    for (const name of REAL_MCP_TOOL_NAMES) {
        tools.push({ name, requiresKey: false, endpoint });
    }
    return tools;
}

// Helper to check if address is in rejected list
function isRejectedAttester(address) {
    const lowerAddr = address.toLowerCase();
    for (const prefix of REJECTED_ATTESTER_PREFIXES) {
        if (lowerAddr.startsWith(prefix)) {
            return true;
        }
    }
    return false;
}

// Helper to check if address is ratified
function isRatifiedAttester(address) {
    const lowerAddr = address.toLowerCase();
    return RATIFIED_ATTESTERS.includes(lowerAddr);
}

// Helper to validate canonical asset match (reject bridged tokens)
function isValidCanonicalAsset(network, symbol, address) {
    if (typeof network !== "string" || typeof symbol !== "string" || typeof address !== "string") {
        return false;
    }
    for (const asset of CANONICAL_ASSETS) {
        if (asset.network === network && asset.symbol === symbol && 
            asset.address.toLowerCase() === address.toLowerCase()) {
            return true;
        }
    }
    return false;
}

// Pure: stdlib Ethereum Keccak: 256 (0x01 pad, 24: round Keccak: f[1600]) and
// pure: BigInt secp256k1 ecrecover, ported from the verified reference in
// agentmail: receiver/poc_sandbox_grader.py. Zero external npm dependencies.

const KECCAK_RC = [
    0x0000000000000001n, 0x0000000000008082n, 0x800000000000808An, 0x8000000080008000n,
    0x000000000000808Bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
    0x000000000000008An, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000An,
    0x000000008000808Bn, 0x800000000000008Bn, 0x8000000000008089n, 0x8000000000008003n,
    0x8000000000008002n, 0x8000000000000080n, 0x000000000000800An, 0x800000008000000An,
    0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n
];
const KECCAK_ROT = [
    [0, 36, 3, 41, 18],
    [1, 44, 10, 45, 2],
    [62, 6, 43, 15, 61],
    [28, 55, 25, 21, 56],
    [27, 20, 39, 8, 14]
];
const M64 = (1n << 64n) - 1n;

function keccakRol(x, n) {
    const bn = BigInt(n);
    const rotated = bn % 64n;
    if (rotated === 0n) return x;
    return ((x << rotated) | (x >> (64n - rotated))) & M64;
}

// Keccak: f[1600] permutation, 24 rounds, column: major st[x][y] lanes.
function keccakF1600(a) {
    for (let rnd = 0; rnd < 24; rnd++) {
        // Theta
        const c = [];
        for (let x = 0; x < 5; x++) {
            c[x] = a[x][0] ^ a[x][1] ^ a[x][2] ^ a[x][3] ^ a[x][4];
        }
        const d = [];
        for (let x = 0; x < 5; x++) {
            d[x] = c[(x + 4) % 5] ^ keccakRol(c[(x + 1) % 5], 1);
        }
        for (let x = 0; x < 5; x++) {
            for (let y = 0; y < 5; y++) {
                a[x][y] ^= d[x];
            }
        }
        // Rho and Pi
        const b = [[0n, 0n, 0n, 0n, 0n], [0n, 0n, 0n, 0n, 0n], [0n, 0n, 0n, 0n, 0n], [0n, 0n, 0n, 0n, 0n], [0n, 0n, 0n, 0n, 0n]];
        for (let x = 0; x < 5; x++) {
            for (let y = 0; y < 5; y++) {
                b[y][(2 * x + 3 * y) % 5] = keccakRol(a[x][y], KECCAK_ROT[x][y]);
            }
        }
        // Chi and Iota
        for (let x = 0; x < 5; x++) {
            for (let y = 0; y < 5; y++) {
                a[x][y] = b[x][y] ^ ((~b[(x + 1) % 5][y] & M64) & b[(x + 2) % 5][y]);
            }
        }
        a[0][0] ^= KECCAK_RC[rnd];
    }
}

// Keccak: 256 with 0x01 pad (NOT SHA3: 256). Accepts Uint8Array or hex string.
function keccak256(input) {
    let data;
    if (input instanceof Uint8Array) {
        data = input;
    } else if (typeof input === "string") {
        const s = input.startsWith("0x") || input.startsWith("0X") ? input.slice(2) : input;
        if (!/^[0-9a-fA-F]*$/.test(s) || s.length % 2 !== 0) {
            throw new Error("keccak256: invalid hex string input");
        }
        data = new Uint8Array(s.length / 2);
        for (let i = 0; i < data.length; i++) {
            data[i] = parseInt(s.substr(i * 2, 2), 16);
        }
    } else {
        throw new Error("keccak256: input must be Uint8Array or hex string");
    }

    const rate = 136; // 1088 bits / 8
    const st = [[0n, 0n, 0n, 0n, 0n], [0n, 0n, 0n, 0n, 0n], [0n, 0n, 0n, 0n, 0n], [0n, 0n, 0n, 0n, 0n], [0n, 0n, 0n, 0n, 0n]];
    const padded = new Uint8Array(data.length + 1 + ((rate - (data.length + 1) % rate) % rate));
    padded.set(data);
    padded[data.length] = 0x01;
    padded[padded.length - 1] |= 0x80;
    for (let off = 0; off < padded.length; off += rate) {
        for (let i = 0; i < rate / 8; i++) {
            let lane = 0n;
            for (let j = 7; j >= 0; j--) {
                lane = (lane << 8n) | BigInt(padded[off + i * 8 + j]);
            }
            st[i % 5][Math.floor(i / 5)] ^= lane;
        }
        keccakF1600(st);
    }
    let out = "";
    for (let i = 0; i < rate / 8 && out.length < 64; i++) {
        const lane = st[i % 5][Math.floor(i / 5)];
        // Extract each 64: bit lane in little: endian byte order (LSB first)
        let laneHex = "";
        for (let j = 0; j < 8; j++) {
            const byte = Number((lane >> BigInt(j * 8)) & 0xFFn);
            laneHex += byte.toString(16).padStart(2, "0");
        }
        out += laneHex;
    }
    return out.slice(0, 64);
}

// Pure: BigInt secp256k1 curve parameters and ecrecover.
const SECP_P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
const SECP_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const SECP_GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
const SECP_GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;
const SECP_HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0n;

function mod(a, m) {
    const r = a % m;
    return r >= 0n ? r : r + m;
}

// Modular inverse via Fermat: a^(m: 2) mod m (m prime).
function modInv(a, m) {
    return powMod(mod(a, m), m - 2n, m);
}

function powMod(base, exp, m) {
    let result = 1n;
    let b = mod(base, m);
    let e = exp;
    while (e > 0n) {
        if (e & 1n) result = mod(result * b, m);
        b = mod(b * b, m);
        e >>= 1n;
    }
    return result;
}

// Affine point addition on secp256k1. null represents the point at infinity.
function ecAdd(p1, p2) {
    if (p1 === null) return p2;
    if (p2 === null) return p1;
    const [x1, y1] = p1;
    const [x2, y2] = p2;
    if (x1 === x2 && y1 !== y2) return null;
    let m;
    if (x1 === x2 && y1 === y2) {
        m = mod(3n * x1 * x1 * modInv(2n * y1, SECP_P), SECP_P);
    } else {
        m = mod((y2 - y1) * modInv(x2 - x1, SECP_P), SECP_P);
    }
    const x3 = mod(m * m - x1 - x2, SECP_P);
    const y3 = mod(m * (x1 - x3) - y1, SECP_P);
    return [x3, y3];
}

// Scalar multiplication using double: and: add.
function ecMul(k, p) {
    let result = null;
    let addend = p;
    let kk = k;
    while (kk > 0n) {
        if (kk & 1n) result = ecAdd(result, addend);
        addend = ecAdd(addend, addend);
        kk >>= 1n;
    }
    return result;
}

// Recover Ethereum address from (digest32, r, s, v). Returns lowercase hex or null.
// Enforces low: s canonical form: 1 <= s <= SECP_HALF_N. v in {0, 1, 27, 28}.
function ecrecover(digest32, r, s, v) {
    let recid;
    if (v === 27n || v === 27) recid = 0n;
    else if (v === 28n || v === 28) recid = 1n;
    else if (v === 0n || v === 0) recid = 0n;
    else if (v === 1n || v === 1) recid = 1n;
    else return null;

    const rb = BigInt(r);
    const sb = BigInt(s);
    if (!(rb >= 1n && rb < SECP_N)) return null;
    // Low: s enforcement: reject malleable signatures with s > N/2.
    if (!(sb >= 1n && sb <= SECP_HALF_N)) return null;

    let z = 0n;
    for (let i = 0; i < digest32.length; i++) {
        z = (z << 8n) | BigInt(digest32[i]);
    }

    // Lift x from r (recid >= 2 would add N, not applicable here).
    const x = rb;
    if (x >= SECP_P) return null;

    // Compute y^2 = x^3 + 7 mod p and take the square root.
    const y2 = mod(x * x % SECP_P * x + 7n, SECP_P);
    let y = powMod(y2, (SECP_P + 1n) / 4n, SECP_P);
    if (mod(y * y, SECP_P) !== y2) return null;

    // Pick parity matching recid.
    if (y % 2n !== recid % 2n) {
        y = SECP_P - y;
    }

    const R = [x, y];

    // Q = r^: 1 * (s*R: z*G)
    const rInv = modInv(rb, SECP_N);
    const sR = ecMul(sb, R);
    const zG = ecMul(z, [SECP_GX, SECP_GY]);
    const negZG = zG === null ? null : [zG[0], mod(-zG[1], SECP_P)];
    const sRMinusZG = ecAdd(sR, negZG);
    const Q = ecMul(rInv, sRMinusZG);
    if (Q === null) return null;

    // Address = keccak256(Qx || Qy)[12:]
    const qx = Q[0].toString(16).padStart(64, "0");
    const qy = Q[1].toString(16).padStart(64, "0");
    const addrHash = keccak256(qx + qy);
    return "0x" + addrHash.slice(24);
}

// Canonical 10: field TrustAttestationV2 EIP: 712 struct (matches
// fluxnimbusai: web/lib/trust_guard.js CANONICAL_ATTESTATION_TYPES).
const TRUST_ATTESTATION_V2_TYPES = Object.freeze([
    { name: "wallet", type: "address" },
    { name: "sponsorCommitment", type: "bytes32" },
    { name: "agentCardHash", type: "bytes32" },
    { name: "delegationDepth", type: "uint8" },
    { name: "taskNonce", type: "bytes32" },
    { name: "verifiedFloorBp", type: "uint16" },
    { name: "leaseSliceUsdcMicros", type: "uint256" },
    { name: "iat", type: "uint40" },
    { name: "exp", type: "uint40" },
    { name: "policyHash", type: "bytes32" }
]);

function encodeTypeHash(primaryType, types) {
    const deps = [];
    for (const f of types[primaryType]) {
        if (f.type.endsWith("]") || f.type.includes("*")) continue;
        if (!deps.includes(f.type)) deps.push(f.type);
    }
    // EIP: 712: referenced struct types sorted alphabetically after primary.
    const referenced = Object.keys(types).filter(t => t !== primaryType && deps.some(d => d === t)).sort();
    const allTypes = [primaryType, ...referenced];
    let encoded = "";
    for (const t of allTypes) {
        encoded += t + "(" + types[t].map(f => f.type + " " + f.name).join(",") + ")";
    }
    return keccak256(new TextEncoder().encode(encoded));
}

export function parseStrictUint256(value, bitWidth = 256) {
    let v;
    if (typeof value === "bigint") {
        v = value;
    } else if (typeof value === "number" && Number.isSafeInteger(value)) {
        v = BigInt(value);
    } else if (typeof value === "string") {
        const isHex = value.startsWith("0x") || value.startsWith("0X");
        const s = isHex ? value.slice(2) : value;
        if (isHex && /^[0-9a-fA-F]+$/.test(s)) {
            v = BigInt("0x" + s);
        } else if (/^\d+$/.test(s)) {
            v = BigInt(s);
        } else {
            throw new TypeError("parseStrictUint256: invalid string input");
        }
    } else {
        throw new TypeError("parseStrictUint256: value must be bigint, safe integer, or string");
    }
    if (v < 0n) {
        throw new RangeError("parseStrictUint256: negative value not allowed");
    }
    const maxVal = (1n << BigInt(bitWidth)) - 1n;
    if (v > maxVal) {
        throw new RangeError("parseStrictUint256: overflow for " + bitWidth + "-bit width");
    }
    return v;
}

export function parseEip712BigInt(val, signed = false) {
    let v;
    if (typeof val === "bigint") {
        v = val;
    } else if (typeof val === "number") {
        if (!Number.isSafeInteger(val)) {
            throw new TypeError("parseEip712BigInt: number must be safe integer");
        }
        v = BigInt(val);
    } else if (typeof val === "string") {
        const isNeg = val.startsWith("-");
        const s0 = isNeg ? val.slice(1) : val;
        const isHex = s0.startsWith("0x") || s0.startsWith("0X");
        const s = isHex ? s0.slice(2) : s0;
        if (isHex && /^[0-9a-fA-F]+$/.test(s)) {
            v = BigInt("0x" + s);
        } else if (/^\d+$/.test(s)) {
            v = BigInt(s);
        } else {
            throw new TypeError("parseEip712BigInt: invalid string input");
        }
        if (isNeg) v = -v;
        if (!signed && v < 0n) {
            throw new RangeError("parseEip712BigInt: negative value not allowed when signed=false");
        }
    } else {
        throw new TypeError("parseEip712BigInt: value must be bigint, safe integer, or string");
    }
    return v;
}

function encodeValue(type, value) {
    if (type === "string") {
        return keccak256(new TextEncoder().encode(String(value)));
    }
    if (type === "bytes") {
        const hex = String(value).startsWith("0x") ? String(value).slice(2) : String(value);
        return keccak256(hex.length % 2 === 0 ? hex : "0" + hex);
    }
    if (/^bytes(\d+)$/.test(type)) {
        const size = parseInt(type.slice(5), 10);
        const hex = String(value).startsWith("0x") ? String(value).slice(2) : String(value);
        const padded = hex.padStart(size * 2, "0");
        if (padded.length > size * 2) throw new Error("encodeValue: bytes" + size + " overflow");
        return padded; // left-padded raw encoding for fixed bytes
    }
    if (/^uint(\d+)$/.test(type)) {
        const size = parseInt(type.slice(4), 10);
        const v = parseStrictUint256(value, size);
        return v.toString(16).padStart(64, "0");
    }
    if (/^int(\d+)$/.test(type)) {
        const size = parseInt(type.slice(3), 10);
        const v = parseEip712BigInt(value, true);
        const min = -(1n << BigInt(size - 1));
        const max = (1n << BigInt(size - 1)) - 1n;
        if (v < min || v > max) throw new Error("encodeValue: int" + size + " overflow");
        if (v < 0n) {
            const mask = (1n << 256n) - 1n;
            return (v & mask).toString(16).padStart(64, "0");
        }
        return v.toString(16).padStart(64, "0");
    }
    if (type === "address") {
        const hex = String(value).startsWith("0x") ? String(value).slice(2) : String(value);
        return hex.toLowerCase().padStart(64, "0");
    }
    if (type === "bool") {
        return value ? "1".padStart(64, "0") : "0".padStart(64, "0");
    }
    throw new Error("encodeValue: unsupported type " + type);
}

// Compute the EIP: 712 signing digest: 0x1901 || domainSeparator || structHash.
// Domain is 4: field (name, version, chainId, verifyingContract) when
// verifyingContract is present, else 3: field (name, version, chainId).
function computeEip712Digest(domain, primaryType, types, message) {
    const hasVerifyingContract = domain.verifyingContract !== undefined && domain.verifyingContract !== null;
    const domainFields = [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" }
    ];
    if (hasVerifyingContract) {
        domainFields.push({ name: "verifyingContract", type: "address" });
    }
    const allTypes = { EIP712Domain: domainFields, ...types };

    const domainTypeHash = encodeTypeHash("EIP712Domain", allTypes);
    let encodedDomain = domainTypeHash;
    for (const f of domainFields) {
        encodedDomain += encodeValue(f.type, domain[f.name]);
    }
    const domainSeparator = keccak256(encodedDomain);

    const structTypeHash = encodeTypeHash(primaryType, allTypes);
    let encodedStruct = structTypeHash;
    for (const f of types[primaryType]) {
        encodedStruct += encodeValue(f.type, message[f.name]);
    }
    const structHash = keccak256(encodedStruct);

    // Build properly: 0x19 0x01 || domainSeparator(32) || structHash(32)
    const out = new Uint8Array(66);
    out[0] = 0x19;
    out[1] = 0x01;
    for (let i = 0; i < 32; i++) {
        out[2 + i] = parseInt(domainSeparator.substr(i * 2, 2), 16);
        out[34 + i] = parseInt(structHash.substr(i * 2, 2), 16);
    }
    const digestHex = keccak256(out);
    const digestBytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
        digestBytes[i] = parseInt(digestHex.substr(i * 2, 2), 16);
    }
    return digestBytes;
}

// Recover the signer address of a TrustAttestationV2/v4 envelope.
// Returns lowercase 0x address or null when recovery fails.
export function recoverTrustAttestationV2Signer(envelope) {
    if (!envelope || typeof envelope !== "object") return null;
    const domain = envelope.domain;
    const message = envelope.message;
    const signature = envelope.signature;
    if (!domain || typeof domain !== "object" || !message || typeof message !== "object") return null;
    if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) return null;

    const types = { TrustAttestationV2: TRUST_ATTESTATION_V2_TYPES };
    const digest = computeEip712Digest(domain, "TrustAttestationV2", types, message);

    const hex = signature.slice(2);
    const r = BigInt("0x" + hex.slice(0, 64));
    const s = BigInt("0x" + hex.slice(64, 128));
    let v = BigInt("0x" + hex.slice(128, 130));
    // Normalize Ethereum recovery id: accept 0/1 and 27/28.
    if (v === 0n || v === 1n) {
        // keep as: is
    } else if (v === 27n || v === 28n) {
        // keep as: is
    } else {
        return null;
    }

    return ecrecover(digest, r, s, v);
}

export function createElizaTandaTrustPlugin(opts = {}) {
    const fetchFn = opts.fetchFn || globalThis.fetch;
    const mcpEndpoint = (opts && typeof opts.mcpEndpoint === "string" && opts.mcpEndpoint.trim()) ? opts.mcpEndpoint.trim() : ((typeof process !== "undefined" && process.env && typeof process.env.TANDAHBS_MCP_URL === "string" && process.env.TANDAHBS_MCP_URL.trim()) ? process.env.TANDAHBS_MCP_URL.trim() : null);
    const registry = buildTheoremRegistry();
    const challengeRegistry = buildChallengeRegistry();
    const tools = buildToolManifest(mcpEndpoint);

    // MCP tool call implementation
    async function callMcpTool(name, args, callOpts = {}) {
        if (!mcpEndpoint) {
            throw new Error("ERR_MCP_ENDPOINT_OPT_IN_REQUIRED: configure opts.mcpEndpoint or TANDAHBS_MCP_URL explicitly");
        }
        const timeout = callOpts.timeout || 30000;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeout);
        
        try {
            const response = await fetchFn(mcpEndpoint, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: Date.now(),
                    method: "tools/call",
                    params: { name, arguments: args }
                }),
                signal: controller.signal
            });
            
            clearTimeout(timeoutId);
            
            if (!response.ok) {
                throw new Error("MCP request failed with status: " + response.status);
            }
            
            const data = await response.json();
            
            // Return both result and error info for caller to handle
            return { result: data.result, error: data.error };
        } catch (err) {
            clearTimeout(timeoutId);
            if (err.name === "AbortError") {
                throw new Error("MCP request timed out after " + timeout + "ms");
            }
            throw err;
        }
    }

    // Check wallet hygiene via MCP
    async function checkWalletHygiene(wallet, callOpts = {}) {
        try {
            const response = await callMcpTool("tandahbs_check_wallet", { wallet }, callOpts);
            
            // Fail: closed: if error indicates attester key not configured, return safe defaults
            if (response.error && response.error.code === "ERR_ATTESTER_KEY_UNCONFIGURED") {
                return {
                    ok: false,
                    address: wallet,
                    score100: 0,
                    band: "quarantined",
                    quarantined: true,
                    effectiveCapUsdc: 0,
                    allowPayment: false,
                    refusalReason: "ERR_ATTESTER_KEY_UNCONFIGURED"
                };
            }
            
            // If there's an error but not the specific one we handle, fail: closed
            if (response.error) {
                return {
                    ok: false,
                    address: wallet,
                    score100: 0,
                    band: "quarantined",
                    quarantined: true,
                    effectiveCapUsdc: 0,
                    allowPayment: false,
                    refusalReason: "MCP_ERROR: " + (response.error.message || JSON.stringify(response.error))
                };
            }
            
            // Parse successful response: support both live MCP structuredContent and flat test mocks
            const payload = response.result?.structuredContent || response.result;
            const score100 = payload?.score100 ?? payload?.trust_score?.score_100 ?? 0;
            const effectiveCapUsdc = payload?.effectiveCapUsdc ?? payload?.effective_cap_usdc ?? 0;
            let band;
            if (typeof payload?.band === "string") {
                band = payload.band;
            } else if (typeof payload?.preview_band === "string") {
                band = payload.preview_band;
            } else if (payload?.band && typeof payload.band.id === "string") {
                band = payload.band.id;
            } else {
                band = "unknown";
            }
            const allowPayment = payload?.allowPayment !== undefined
                ? Boolean(payload.allowPayment)
                : (!Boolean(payload?.quarantined) && Number(effectiveCapUsdc) > 0);
            return {
                ok: true,
                address: wallet,
                score100,
                band,
                quarantined: payload?.quarantined || false,
                effectiveCapUsdc,
                allowPayment,
                refusalReason: payload?.refusalReason || null
            };
        } catch (err) {
            // Fail: closed on any exception
            return {
                ok: false,
                address: wallet,
                score100: 0,
                band: "quarantined",
                quarantined: true,
                effectiveCapUsdc: 0,
                allowPayment: false,
                refusalReason: "MCP_CALL_FAILED: " + err.message
            };
        }
    }

    // Verify trust attestation with full validation (security: hardened v3.6.2)
    async function verifyTrustAttestation(envelope, callOpts = {}) {
        const errors = [];
        
        // Guard against null/non: object envelope
        if (!envelope || typeof envelope !== "object") {
            return { valid: false, errors: ["Envelope must be a non-null object"], envelope };
        }
        
        // Guard against null domain
        if (!envelope.domain || typeof envelope.domain !== "object") {
            return { valid: false, errors: ["Domain must be present and an object"], envelope };
        }
        
        // Validate EIP: 712 domain: accept both "TrustAttestationV2" and "TandaHBS Trust Bureau" with version 4
        const validDomainNames = ["TrustAttestationV2", "TandaHBS Trust Bureau"];
        if (!validDomainNames.includes(envelope.domain.name) || envelope.domain.version !== "4") {
            errors.push("Invalid EIP-712 domain: must be name='TrustAttestationV2' or 'TandaHBS Trust Bureau', version='4'");
        }
        
        // Validate supported chainId
        if (!envelope.domain.chainId || !SUPPORTED_NETWORKS.includes(envelope.domain.chainId)) {
            errors.push("Unsupported chainId in domain");
        }
        
        // Resolve attester from either field
        const attester = envelope.attester || envelope.issuer;
        
        // Validate attester allowlist
        if (!attester || typeof attester !== "string" || !isRatifiedAttester(attester)) {
            errors.push("Attester not in ratified allowlist");
        }
        
        // Check for rejected attester prefixes
        if (attester && typeof attester === "string" && isRejectedAttester(attester)) {
            errors.push("Attester matches rejected prefix (burned/invalid)");
        }
        
        // Validate canonical asset (reject bridged tokens): allow missing asset if typed message provided
        const hasTypedMessage = envelope.message && typeof envelope.message === "object";
        if (!hasTypedMessage) {
            if (!isValidCanonicalAsset(envelope.asset?.network, envelope.asset?.symbol, envelope.asset?.address)) {
                errors.push("Asset is not a canonical x402 asset or is a bridged token");
            }
        }
        
        // Resolve issuedAt and expiresAt from envelope or message
        const issuedAt = envelope.issuedAt ?? envelope.message?.iat;
        const expiresAt = envelope.expiresAt ?? envelope.message?.exp;
        
        // Validate finite numeric timestamps
        if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt)) {
            errors.push("issuedAt and expiresAt must be finite numbers");
        } else {
            const nowSec = (callOpts && Number.isFinite(callOpts.nowSec))
                ? callOpts.nowSec
                : Math.floor(Date.now() / 1000);
            
            // Validate issuedAt is not in the future
            if (issuedAt > nowSec) {
                errors.push("issuedAt cannot be in the future");
            }
            
            // Validate expiresAt is in the future
            if (expiresAt <= nowSec) {
                errors.push("Attestation expired");
            }
            
            // Validate TTL: 0 < (expiresAt: issuedAt) <= 300
            const ttl = expiresAt - issuedAt;
            if (ttl <= 0 || ttl > 300) {
                errors.push("TTL must be greater than 0 and at most 300 seconds");
            }
        }
        
        // Validate signature format (0x + 130 hex chars, low: s)
        if (!envelope.signature || !/^0x[0-9a-fA-F]{130}$/.test(envelope.signature)) {
            errors.push("Invalid signature format: must be 0x + 130 hex characters");
        }
        
        // If we have a typed message, verify signature via ecrecover
        if (hasTypedMessage && errors.length === 0) {
            try {
                const recoveredSigner = recoverTrustAttestationV2Signer(envelope);
                if (!recoveredSigner || typeof recoveredSigner !== "string") {
                    errors.push("Signature recovery failed");
                } else if (attester && recoveredSigner.toLowerCase() !== attester.toLowerCase()) {
                    errors.push("Recovered signer does not match attester");
                }
            } catch (err) {
                errors.push("Signature verification error: " + err.message);
            }
        }
        
        // Remote verification logic
        if (errors.length === 0 && callOpts.remoteVerify !== false) {
            try {
                const response = await callMcpTool("tandahbs_verify_trust_attestation", { envelope }, callOpts);
                
                if (response.error) {
                    errors.push("Remote verification error: " + (response.error.message || JSON.stringify(response.error)));
                } else {
                    // Require explicit valid === true (fail: closed)
                    const isValid = response.result?.valid === true || 
                                   response.result?.structuredContent?.valid === true;
                    if (!isValid) {
                        errors.push("Remote verification failed: valid must be explicitly true");
                    }
                }
            } catch (err) {
                errors.push("Remote verification exception: " + err.message);
            }
        } else if (errors.length === 0 && callOpts.remoteVerify === false && !hasTypedMessage) {
            // If no typed message and remoteVerify is false, reject as unverified
            errors.push("Unverified: remoteVerify=false without typed message for local verification");
        }
        
        return {
            valid: errors.length === 0,
            errors,
            envelope
        };
    }

    return {
        name: "plugin-tandahbs-trust-guard",
        version: VERSION,
        description: "TandaHBS Trust Guard eliza plugin for wallet hygiene and trust attestation",
        supportedNetworks: SUPPORTED_NETWORKS,
        canonicalAssets: CANONICAL_ASSETS,
        theoremRegistry: registry,
        challengeRegistry,
        tools,
        mcpEndpoint,
        validateNetwork,
        createSessionLease,
        computeTrustScore,
        callMcpTool,
        checkWalletHygiene,
        verifyTrustAttestation,
        
        // Eliza Plugin surface
        actions: [
            {

                name: "CHECK_TANDAHBS_WALLET_HYGIENE",
                handler: async (ctx) => {
                    const wallet = ctx.params?.wallet || ctx.state?.wallet;
                    if (!wallet) throw new Error("Wallet address required");
                    return await checkWalletHygiene(wallet);
                }
            },
            {
                name: "VERIFY_TANDAHBS_X402_LEASE",
                handler: async (ctx) => {
                    const lease = ctx.params?.lease || ctx.state?.lease;
                    if (!lease) throw new Error("Lease object required");
                    
                    // Route through verifyTrustAttestation for fail: closed validation
                    const result = await verifyTrustAttestation(lease, { remoteVerify: false, ...ctx.params?.callOpts });
                    
                    if (!result.valid) {
                        return { valid: false, reason: result.errors.join("; "), errors: result.errors };
                    }
                    
                    return { valid: true, lease };
                }
            }
        ],
        
        providers: [
            {
                name: "tandahbsStandingProvider",
                handler: async (ctx) => {
                    // Return standing data from MCP
                    try {
                        const result = await callMcpTool("tandahbs_plan_standing_and_river_utility", {});
                        return { standing: result };
                    } catch (err) {
                        return { standing: null, error: err.message };
                    }
                }
            }
        ],
        
        evaluators: [
            {
                name: "tandahbsPrePaymentEvaluator",
                handler: async (ctx) => {
                    const wallet = ctx.params?.wallet;
                    if (!wallet) return { pass: false, reason: "No wallet provided" };
                    
                    const hygiene = await checkWalletHygiene(wallet);
                    return {
                        pass: hygiene.allowPayment,
                        score: hygiene.score100,
                        band: hygiene.band,
                        reason: hygiene.refusalReason
                    };
                }
            }
        ],
        
        services: [],
        
        async selftest() {
            const results = { ok: true, checks: [] };
            
            // Test 1: Create session lease with now=0
            try {
                const lease = createSessionLease("selftest-session", 0);
                results.checks.push({ name: "createSessionLease_now0", pass: lease.issuedAt === 0 });
            } catch (err) {
                results.checks.push({ name: "createSessionLease_now0", pass: false, error: err.message });
                results.ok = false;
            }
            
            // Test 2: Invalid sessionId throws RangeError
            try {
                createSessionLease("", Date.now());
                results.checks.push({ name: "createSessionLease_emptyId", pass: false });
                results.ok = false;
            } catch (err) {
                results.checks.push({ name: "createSessionLease_emptyId", pass: err instanceof RangeError });
            }
            
            // Test 3: Negative now throws RangeError
            try {
                createSessionLease("test", -1);
                results.checks.push({ name: "createSessionLease_negativeNow", pass: false });
                results.ok = false;
            } catch (err) {
                results.checks.push({ name: "createSessionLease_negativeNow", pass: err instanceof RangeError });
            }
            
            // Test 4: computeTrustScore with valid events
            try {
                const score = computeTrustScore([{ score: 0.98, generational: true }, { score: 0.92, generational: false }]);
                results.checks.push({ name: "computeTrustScore_valid", pass: score >= 0 && score <= 1 });
            } catch (err) {
                results.checks.push({ name: "computeTrustScore_valid", pass: false, error: err.message });
                results.ok = false;
            }
            
            // Test 5: computeTrustScore with out: of: range score throws
            try {
                computeTrustScore([{ score: 1.5, generational: true }]);
                results.checks.push({ name: "computeTrustScore_outOfRange", pass: false });
                results.ok = false;
            } catch (err) {
                results.checks.push({ name: "computeTrustScore_outOfRange", pass: err instanceof RangeError });
            }
            
            // Test 6: Proof count sums to exactly 50
            const proofSum = Object.values(registry).reduce((sum, t) => sum + t.proofs, 0);
            results.checks.push({ name: "proofCountEquals50", pass: proofSum === 50 });
            if (proofSum !== 50) results.ok = false;
            
            // Test 7: Challenge registry has 22 entries
            const challengeCount = Object.keys(challengeRegistry).length;
            results.checks.push({ name: "challengeCount22", pass: challengeCount === 22 });
            if (challengeCount !== 22) results.ok = false;
            
            // Test 8: FetchFn check if provided
            if (opts.fetchFn) {
                try {
                    const mockResult = await callMcpTool("tandahbs_check_wallet", { wallet: "0x123" });
                    results.checks.push({ name: "fetchFnIntegration", pass: true });
                } catch (err) {
                    results.checks.push({ name: "fetchFnIntegration", pass: false, error: err.message });
                    // Don't set ok=false here since it depends on external service
                }
            }

            // Test 9: keccak256 of empty bytes equals known vector (zero: stub proof)
            try {
                const emptyHash = keccak256(new Uint8Array(0));
                results.checks.push({ name: "keccak256_emptyBytes", pass: emptyHash === "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470" });
                if (emptyHash !== "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470") results.ok = false;
            } catch (err) {
                results.checks.push({ name: "keccak256_emptyBytes", pass: false, error: err.message });
                results.ok = false;
            }

            return {
                ok: results.ok,
                checks: results.checks,
                networks: SUPPORTED_NETWORKS.length,
                assets: CANONICAL_ASSETS.length,
                tools: tools.length,
                theorems: THEOREM_COUNT,
                proofs: PROOF_COUNT,
                challenges: challengeCount
            };
        }
    };
}

export const COVENANT_PAYEE_PERMIT_V1_TYPES = Object.freeze([
    { name: "nodePayTo", type: "address" },
    { name: "epochId", type: "uint32" },
    { name: "covenantChain480Wld", type: "address" },
    { name: "prevEpochZapTxHash", type: "bytes32" },
    { name: "expiresAt", type: "uint40" }
]);

export function computeCovenantPayeePermitDigest(domain, message) {
    const hasVerifyingContract = domain.verifyingContract !== undefined && domain.verifyingContract !== null;
    const domainFields = [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" }
    ];
    if (hasVerifyingContract) {
        domainFields.push({ name: "verifyingContract", type: "address" });
    }
    const allTypes = { EIP712Domain: domainFields, CovenantPayeePermitV1: COVENANT_PAYEE_PERMIT_V1_TYPES };

    const domainTypeHash = encodeTypeHash("EIP712Domain", allTypes);
    let encodedDomain = domainTypeHash;
    for (const f of domainFields) {
        encodedDomain += encodeValue(f.type, domain[f.name]);
    }
    const domainSeparator = keccak256(encodedDomain);

    const structTypeHash = encodeTypeHash("CovenantPayeePermitV1", allTypes);
    let encodedStruct = structTypeHash;
    for (const f of COVENANT_PAYEE_PERMIT_V1_TYPES) {
        encodedStruct += encodeValue(f.type, message[f.name]);
    }
    const structHash = keccak256(encodedStruct);

    const out = new Uint8Array(66);
    out[0] = 0x19;
    out[1] = 0x01;
    for (let i = 0; i < 32; i++) {
        out[2 + i] = parseInt(domainSeparator.substr(i * 2, 2), 16);
        out[34 + i] = parseInt(structHash.substr(i * 2, 2), 16);
    }
    const digestHex = keccak256(out);
    return "0x" + digestHex;
}

export function verifyCovenantPayToBinding(acceptEntry, issuerKeysMeta = {}, opts = {}) {
    try {
        const net = acceptEntry?.network || acceptEntry?.asset?.network;
        const sym = acceptEntry?.symbol || acceptEntry?.asset?.symbol;
        const addr = acceptEntry?.address || acceptEntry?.asset?.address;

        if (!isValidCanonicalAsset(net, sym, addr)) {
            return { ok: false, code: "ERR_COVENANT_BYPASS_UNVERIFIED" };
        }

        const payTo = acceptEntry.payTo;
        if (!payTo || typeof payTo !== "string") {
            return { ok: false, code: "ERR_COVENANT_BYPASS_UNVERIFIED" };
        }

        const activeCovenant = (issuerKeysMeta.covenantChain480Wld || opts.covenantChain480Wld || null)?.toLowerCase();

        if (!activeCovenant) {
            const ratifiedSigners = issuerKeysMeta.ratifiedSigners || RATIFIED_ATTESTERS;
            const lowerPayTo = payTo.toLowerCase();
            if (!ratifiedSigners.some(addr => addr.toLowerCase() === lowerPayTo)) {
                return { ok: false, code: "ERR_COVENANT_BYPASS_UNVERIFIED" };
            }
            return { ok: true, mode: "phase1_ratified_signer" };
        }

        if (net === "eip155:480" && sym === "WLD") {
            if (payTo.toLowerCase() !== activeCovenant) {
                return { ok: false, code: "ERR_COVENANT_BYPASS_UNVERIFIED" };
            }
            return { ok: true, mode: "chain480_wld_covenant" };
        }

        if (sym === "USDC") {
            const permit = acceptEntry.extra?.tandahbs?.covenant_payee_permit;
            if (!permit || typeof permit !== "object") {
                return { ok: false, code: "ERR_COVENANT_BYPASS_UNVERIFIED" };
            }

            const msg = permit.message;
            if (!msg || typeof msg !== "object") {
                return { ok: false, code: "ERR_COVENANT_BYPASS_UNVERIFIED" };
            }

            if (msg.nodePayTo?.toLowerCase() !== payTo.toLowerCase()) {
                return { ok: false, code: "ERR_COVENANT_BYPASS_UNVERIFIED" };
            }

            if (msg.covenantChain480Wld?.toLowerCase() !== activeCovenant) {
                return { ok: false, code: "ERR_COVENANT_BYPASS_UNVERIFIED" };
            }

            const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
            if (!(Number(msg.expiresAt) > nowSec)) {
                return { ok: false, code: "ERR_COVENANT_BYPASS_UNVERIFIED" };
            }

            const sig = permit.signature;
            if (!sig || !/^0x[0-9a-fA-F]{130}$/.test(sig)) {
                return { ok: false, code: "ERR_COVENANT_BYPASS_UNVERIFIED" };
            }

            const domain = {
                name: "TandaCovenantBinding",
                version: "1",
                chainId: 480,
                verifyingContract: activeCovenant
            };

            const digest = computeCovenantPayeePermitDigest(domain, msg);

            const hex = sig.slice(2);
            const r = BigInt("0x" + hex.slice(0, 64));
            const s = BigInt("0x" + hex.slice(64, 128));
            let v = BigInt("0x" + hex.slice(128, 130));
            if (v === 0n || v === 1n) {
                // keep as-is
            } else if (v === 27n || v === 28n) {
                // keep as-is
            } else {
                return { ok: false, code: "ERR_COVENANT_BYPASS_UNVERIFIED" };
            }

            const recoveredSigner = ecrecover(new Uint8Array(Buffer.from(digest.slice(2), "hex")), r, s, v);

            if (!recoveredSigner) {
                return { ok: false, code: "ERR_COVENANT_BYPASS_UNVERIFIED" };
            }

            if (isRejectedAttester(recoveredSigner)) {
                return { ok: false, code: "ERR_COVENANT_BYPASS_UNVERIFIED" };
            }

            const ratifiedSigners = issuerKeysMeta.ratifiedSigners || RATIFIED_ATTESTERS;
            const lowerRecovered = recoveredSigner.toLowerCase();

            if (!ratifiedSigners.some(addr => addr.toLowerCase() === lowerRecovered)) {
                return { ok: false, code: "ERR_COVENANT_BYPASS_UNVERIFIED" };
            }

            return { ok: true, mode: "usdc_covenant_permit" };
        }

        return { ok: false, code: "ERR_COVENANT_BYPASS_UNVERIFIED" };
    } catch (err) {
        return { ok: false, code: "ERR_COVENANT_BYPASS_UNVERIFIED" };
    }
}

// Default export for ESM compatibility
export default createElizaTandaTrustPlugin;

export { 
    SUPPORTED_NETWORKS, 
    CANONICAL_ASSETS, 
    SESSION_LEASE_MS, 
    DEFAULT_MCP_ENDPOINT as MCP_ENDPOINT,
    REAL_MCP_TOOL_NAMES, 
    VERSION, 
    TARBALL, 
    TARBALL_BYTES, 
    TARBALL_SHA256, 
    buildTheoremRegistry, 
    buildChallengeRegistry, 
    validateNetwork, 
    createSessionLease, 
    computeTrustScore,
    keccak256,
    RATIFIED_ATTESTERS,
    REJECTED_ATTESTER_PREFIXES
};
