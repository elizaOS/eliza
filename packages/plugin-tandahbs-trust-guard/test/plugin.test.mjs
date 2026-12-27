import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createElizaTandaTrustPlugin, SUPPORTED_NETWORKS, CANONICAL_ASSETS, buildTheoremRegistry, buildChallengeRegistry, validateNetwork, createSessionLease, computeTrustScore } from "../src/index.mjs";

describe("plugin-tandahbs-trust-guard v3.6.1", () => {
    test("exports createElizaTandaTrustPlugin factory", () => {
        const plugin = createElizaTandaTrustPlugin({});
        assert.equal(plugin.name, "plugin-tandahbs-trust-guard");
        assert.equal(plugin.version, "3.6.1");
    });

    test("supports 6 eip155 networks", () => {
        assert.deepEqual(SUPPORTED_NETWORKS, [480, 8453, 1, 137, 42161, 10]);
    });

    test("tracks 7 canonical chain_tier=3 x402 assets with exact coordinates", () => {
        assert.equal(CANONICAL_ASSETS.length, 7);
        const expected = [
            ["eip155:480", "USDC", "0x79A02482A880bCE3F13e09Da970dC34db4CD24d1", 6],
            ["eip155:480", "WLD", "0x2cFc85d8E48F8EAB294be644d9E25C3030863003", 18],
            ["eip155:8453", "USDC", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 6],
            ["eip155:1", "USDC", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", 6],
            ["eip155:137", "USDC", "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", 6],
            ["eip155:42161", "USDC", "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", 6],
            ["eip155:10", "USDC", "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", 6]
        ];
        for (let i = 0; i < expected.length; i++) {
            const [network, symbol, address, decimals] = expected[i];
            assert.equal(CANONICAL_ASSETS[i].network, network);
            assert.equal(CANONICAL_ASSETS[i].symbol, symbol);
            assert.equal(CANONICAL_ASSETS[i].address, address);
            assert.equal(CANONICAL_ASSETS[i].decimals, decimals);
            assert.equal(CANONICAL_ASSETS[i].chainTier, 3);
        }
    });

    test("CTSLP_300S_SESSION_LEASE expires at 300s", () => {
        const lease = createSessionLease("test-session", 1000);
        assert.equal(lease.leaseType, "CTSLP_300S_SESSION_LEASE");
        assert.equal(lease.expiresAt - lease.issuedAt, 300000);
    });

    test("T15_95_5_GENERATIONAL trust score computation", () => {
        const events = [{ score: 1.0, generational: true }, { score: 0.0, generational: false }];
        const score = computeTrustScore(events);
        assert.ok(score > 0 && score <= 1.0);
    });

    test("12 zero-key MCP tools with the exact real tool names", () => {
        const plugin = createElizaTandaTrustPlugin({});
        assert.equal(plugin.tools.length, 12);
        const expectedTools = [
            "tandahbs_check_wallet", "tandahbs_compare_wallets", "tandabill_prepare_escrow_split",
            "tandabill_code_is_code_facts", "tandabill_cyoa_quest_invite", "tandahbs_plan_standing_and_river_utility",
            "tandahbs_evaluate_circle_readiness", "tandahbs_verify_trust_attestation", "evaluate_erc8183_triad",
            "tandahbs_raise_hand", "tandabill_submit_feedback", "kaizen_fetch_next_challenge"
        ];
        assert.deepEqual(plugin.tools.map(t => t.name), expectedTools);
        for (const t of plugin.tools) {
            assert.equal(t.requiresKey, false);
            assert.equal(t.endpoint, "https://fluxnimbusai.com/mcp");
        }
    });

    test("theorem registry KZN-WP27-001 through KZN-WP27-017", () => {
        const reg = buildTheoremRegistry();
        assert.equal(Object.keys(reg).length, 17);
        assert.ok(reg["KZN-WP27-001"]);
        assert.ok(reg["KZN-WP27-017"]);
    });

    test("challenge registry has 22 challenges: 17 KZN-WP27 plus 5 KZN-START", () => {
        const reg = buildChallengeRegistry();
        assert.equal(Object.keys(reg).length, 22);
        assert.ok(reg["KZN-WP27-001"]);
        assert.ok(reg["KZN-WP27-017"]);
        assert.ok(reg["KZN-START-001"]);
        assert.ok(reg["KZN-START-005"]);
        assert.equal(!reg["KZN-START-006"], true);
        assert.equal(!reg["KZN-WP27-018"], true);
    });

    test("validateNetwork rejects unsupported chain", () => {
        assert.throws(() => validateNetwork(999));
    });

    test("selftest returns ok with correct counts", async () => {
        const plugin = createElizaTandaTrustPlugin({});
        const result = await plugin.selftest();
        assert.equal(result.ok, true);
        assert.equal(result.networks, 6);
        assert.equal(result.assets, 7);
        assert.equal(result.tools, 12);
        assert.equal(result.theorems, 17);
        assert.equal(result.proofs, 50);
        assert.equal(result.challenges, 22);
    });

    test("accepts injected fetchFn without error", () => {
        const mockFetch = async (url) => ({ status: 200, ok: true });
        const plugin = createElizaTandaTrustPlugin({ fetchFn: mockFetch });
        assert.equal(plugin.version, "3.6.1");
    });
});
