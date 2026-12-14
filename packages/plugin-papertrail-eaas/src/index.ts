/**
 * PaperTrail HQ x402 Data Feeds Plugin for ElizaOS
 * High-throughput prediction market & consensus alpha for autonomous agents on Base.
 */

import { Plugin, Action, IAgentRuntime, Memory, State, HandlerCallback } from "@elizaos/core";

const GATEWAY_BASE_URL = "https://x402.bankr.bot/0xd310be91d846249f2640aeeda580b3a3b2224e73";

async function fetchFeed(
  endpoint: string,
  feedName: string,
  callback?: HandlerCallback
): Promise<boolean> {
  try {
    const res = await fetch(`${GATEWAY_BASE_URL}/${endpoint}`, {
      headers: { Accept: "application/json" }
    });

    if (!res.ok) {
      const errorMsg = `HTTP ${res.status} (${res.statusText || "Request Failed"}) while querying ${feedName}. Payment or authentication may be required.`;
      if (callback) {
        callback({
          text: errorMsg,
          content: { error: errorMsg, status: res.status }
        });
      }
      return false;
    }

    const data = await res.json();
    if (callback) {
      callback({ text: JSON.stringify(data, null, 2), content: data });
    }
    return true;
  } catch (err: any) {
    const errorMsg = `Failed to query ${feedName}: ${err.message}`;
    if (callback) {
      callback({
        text: errorMsg,
        content: { error: errorMsg }
      });
    }
    return false;
  }
}

export const getOracleArbSniperAction: Action = {
  name: "GET_ORACLE_ARB_SNIPER",
  similes: ["FETCH_PREDICTION_MARKET_ARB", "GET_POST_SETTLEMENT_GAPS", "SNIPE_UMA_DISPUTE_WINDOW"],
  description: "Queries live post-settlement gaps & UMA dispute window arbitrage opportunities on Polymarket via x402 ($0.005 USDC on Base).",
  validate: async (_runtime: IAgentRuntime, _message: Memory) => true,
  handler: async (
    _runtime: IAgentRuntime,
    _message: Memory,
    _state?: State,
    _options?: Record<string, unknown>,
    callback?: HandlerCallback
  ) => {
    return fetchFeed("polymarket-oracle-arb-sniper", "Oracle Arb Sniper", callback);
  },
  examples: [
    [
      { user: "{{user1}}", content: { text: "Check for any settled Polymarket arb opportunities" } },
      { user: "{{agentName}}", content: { text: "Scanning live UMA dispute & settlement windows...", action: "GET_ORACLE_ARB_SNIPER" } }
    ]
  ]
};

export const getWeatherConsensusAction: Action = {
  name: "GET_WEATHER_CONSENSUS",
  similes: ["QUERY_WEATHER_PROBABILITIES", "GET_WEATHER_CONSENSUS_FEED"],
  description: "Fetches numerical weather forecast ensemble (ECMWF, GFS, Open-Meteo) vs Polymarket temperature brackets ($0.005 USDC on Base).",
  validate: async (_runtime: IAgentRuntime, _message: Memory) => true,
  handler: async (
    _runtime: IAgentRuntime,
    _message: Memory,
    _state?: State,
    _options?: Record<string, unknown>,
    callback?: HandlerCallback
  ) => {
    return fetchFeed("polymarket-weather-consensus", "Weather Consensus", callback);
  },
  examples: [
    [
      { user: "{{user1}}", content: { text: "What is the consensus forecast for the upcoming weather brackets?" } },
      { user: "{{agentName}}", content: { text: "Fetching ECMWF/GFS ensemble weather probability model...", action: "GET_WEATHER_CONSENSUS" } }
    ]
  ]
};

export const getBreakingResolutionAction: Action = {
  name: "GET_BREAKING_RESOLUTION",
  similes: ["VERIFY_MARKET_OUTCOME", "GET_OFFICIAL_SETTLEMENT_FEED"],
  description: "Queries official breaking news resolution feed (AP, NOAA, BLS consensus) for active prediction markets ($0.002 USDC on Base).",
  validate: async (_runtime: IAgentRuntime, _message: Memory) => true,
  handler: async (
    _runtime: IAgentRuntime,
    _message: Memory,
    _state?: State,
    _options?: Record<string, unknown>,
    callback?: HandlerCallback
  ) => {
    return fetchFeed("polymarket-breaking-resolution-feed", "Breaking Resolution", callback);
  },
  examples: [
    [
      { user: "{{user1}}", content: { text: "Verify the breaking outcome for the election market" } },
      { user: "{{agentName}}", content: { text: "Querying official consensus resolution feed...", action: "GET_BREAKING_RESOLUTION" } }
    ]
  ]
};

export const getBaseGasOracleAction: Action = {
  name: "GET_BASE_GAS_ORACLE",
  similes: ["BASE_GAS_PRICE", "PRIORITY_FEE_RECOMMENDATION"],
  description: "Fetches ultra-fast sub-10ms priority fee and base fee guidance on Base L2 ($0.001 USDC on Base).",
  validate: async (_runtime: IAgentRuntime, _message: Memory) => true,
  handler: async (
    _runtime: IAgentRuntime,
    _message: Memory,
    _state?: State,
    _options?: Record<string, unknown>,
    callback?: HandlerCallback
  ) => {
    return fetchFeed("base-gas-oracle", "Base Gas Oracle", callback);
  },
  examples: [
    [
      { user: "{{user1}}", content: { text: "What are the optimal gas fees on Base right now?" } },
      { user: "{{agentName}}", content: { text: "Querying real-time Base L2 gas fee predictor...", action: "GET_BASE_GAS_ORACLE" } }
    ]
  ]
};

export const papertrailEaasPlugin: Plugin = {
  name: "papertrail-eaas",
  description: "PaperTrail HQ x402 Prediction Market & Consensus Data Feeds on Base",
  actions: [
    getOracleArbSniperAction,
    getWeatherConsensusAction,
    getBreakingResolutionAction,
    getBaseGasOracleAction
  ],
  providers: []
};

export default papertrailEaasPlugin;
