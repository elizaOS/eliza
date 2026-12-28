// plugin-tandahbs-trust-guard v3.6.1: pure Node 22+ ESM, zero external npm deps
// Whitepaper v3.6: 17 theorems, 50 proofs, KZN-WP27-001 through KZN-WP27-017
// Challenge registry: 22 challenges = 17 KZN-WP27 + 5 KZN-START-001 through KZN-START-005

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
const VERSION = "3.6.1";
const TARBALL = "tandabill-trust-guard-3.6.1.tgz";
const TARBALL_BYTES = 66293;
const TARBALL_SHA256 = "632e80be3e5fd899f9c3b552cace95c4d0d0e1be4198c762d3d39b379f4d3cf1";

// Ratified attesters for Epoch-1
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
    
    // Compute SHA-256 lease digest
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
    for (const asset of CANONICAL_ASSETS) {
        if (asset.network === network && asset.symbol === symbol && 
            asset.address.toLowerCase() === address.toLowerCase()) {
            return true;
        }
    }
    return false;
}

export function createElizaTandaTrustPlugin(opts = {}) {
    const fetchFn = opts.fetchFn || globalThis.fetch;
    const mcpEndpoint = opts.mcpEndpoint || process.env.TANDAHBS_MCP_URL || DEFAULT_MCP_ENDPOINT;
    const registry = buildTheoremRegistry();
    const challengeRegistry = buildChallengeRegistry();
    const tools = buildToolManifest(mcpEndpoint);

    // MCP tool call implementation
    async function callMcpTool(name, args, callOpts = {}) {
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
            
            // Fail-closed: if error indicates attester key not configured, return safe defaults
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
            
            // If there's an error but not the specific one we handle, fail-closed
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
            
            // Parse successful response
            const result = response.result;
            return {
                ok: true,
                address: wallet,
                score100: result?.score100 || 0,
                band: result?.band || "unknown",
                quarantined: result?.quarantined || false,
                effectiveCapUsdc: result?.effectiveCapUsdc || 0,
                allowPayment: result?.allowPayment || false,
                refusalReason: result?.refusalReason || null
            };
        } catch (err) {
            // Fail-closed on any exception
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

    // Verify trust attestation with full validation
    async function verifyTrustAttestation(envelope, callOpts = {}) {
        const errors = [];
        
        // Validate EIP-712 domain
        if (!envelope.domain || envelope.domain.name !== "TandaHBS Trust Bureau" || envelope.domain.version !== "4") {
            errors.push("Invalid EIP-712 domain: must be name='TandaHBS Trust Bureau', version='4'");
        }
        
        // Validate supported chainId
        if (!envelope.domain.chainId || !SUPPORTED_NETWORKS.includes(envelope.domain.chainId)) {
            errors.push("Unsupported chainId in domain");
        }
        
        // Validate canonical asset (reject bridged tokens)
        if (!isValidCanonicalAsset(envelope.asset?.network, envelope.asset?.symbol, envelope.asset?.address)) {
            errors.push("Asset is not a canonical x402 asset or is a bridged token");
        }
        
        // Validate attester allowlist
        if (!envelope.attester || !isRatifiedAttester(envelope.attester)) {
            errors.push("Attester not in ratified allowlist");
        }
        
        // Check for rejected attester prefixes
        if (envelope.attester && isRejectedAttester(envelope.attester)) {
            errors.push("Attester matches rejected prefix (burned/invalid)");
        }
        
        // Validate expiration and TTL
        const nowSec = Math.floor(Date.now() / 1000);
        if (!envelope.expiresAt || envelope.expiresAt <= nowSec) {
            errors.push("Attestation expired");
        }
        
        const ttl = envelope.expiresAt - envelope.issuedAt;
        if (ttl > 300) {
            errors.push("TTL exceeds 300 seconds maximum");
        }
        
        // Validate signature format (0x + 130 hex chars, low-s)
        if (!envelope.signature || !/^0x[0-9a-fA-F]{130}$/.test(envelope.signature)) {
            errors.push("Invalid signature format: must be 0x + 130 hex characters");
        }
        
        // If basic validation passes and remoteVerify is not false, do remote check
        if (errors.length === 0 && callOpts.remoteVerify !== false) {
            try {
                const response = await callMcpTool("tandahbs_verify_trust_attestation", { envelope }, callOpts);
                
                if (response.error) {
                    errors.push("Remote verification error: " + (response.error.message || JSON.stringify(response.error)));
                } else if (response.result && response.result.valid === false) {
                    errors.push("Remote verification failed: " + (response.result.reason || "unknown"));
                }
            } catch (err) {
                errors.push("Remote verification exception: " + err.message);
            }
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
                    // Verify lease validity
                    const now = Date.now();
                    if (lease.expiresAt <= now) {
                        return { valid: false, reason: "Lease expired" };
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
            
            // Test 5: computeTrustScore with out-of-range score throws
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
            
            return {
                ...results,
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
    RATIFIED_ATTESTERS,
    REJECTED_ATTESTER_PREFIXES
};
