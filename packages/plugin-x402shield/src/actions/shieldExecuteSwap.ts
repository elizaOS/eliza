/**
 * x402Shield Autonomous Agent & Sniper Bot Client Tool
 * Hardened for ElizaOS & Solana Agent Kit (Zero hardcoded dev URLs, strict validation & timeouts)
 */

const BASE58_MINT_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

export interface ShieldSwapRequest {
  relayBaseUrl?: string;
  userPublicKey: string;
  outputMint: string;
  amountSol: number;
  tradeSizeUsd: number;
  /** Callback that signs the x402 USDC payment header using the bot's Solana wallet */
  signX402PaymentHeader: (paymentRequirements: Record<string, unknown>) => Promise<string>;
}

function validateSwapRequest(params: ShieldSwapRequest): string {
  const rawBaseUrl = params.relayBaseUrl || process.env.X402SHIELD_RELAY_URL;
  if (!rawBaseUrl) {
    throw new Error("Missing relayBaseUrl parameter or X402SHIELD_RELAY_URL environment variable.");
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawBaseUrl);
  } catch {
    throw new Error("Invalid relayBaseUrl: must be a valid HTTPS URL.");
  }
  if (parsedUrl.protocol !== "https:") {
    throw new Error("Insecure relayBaseUrl: HTTPS protocol is required.");
  }

  if (!BASE58_MINT_REGEX.test(params.userPublicKey)) {
    throw new Error("Invalid userPublicKey: must be a valid Solana Base58 public key.");
  }
  if (!BASE58_MINT_REGEX.test(params.outputMint)) {
    throw new Error("Invalid outputMint: must be a valid Solana Base58 token mint.");
  }
  if (!Number.isFinite(params.amountSol) || params.amountSol <= 0) {
    throw new Error("Invalid amountSol: must be a finite number greater than 0.");
  }
  if (!Number.isFinite(params.tradeSizeUsd) || params.tradeSizeUsd <= 0) {
    throw new Error("Invalid tradeSizeUsd: must be a finite number greater than 0.");
  }
  if (typeof params.signX402PaymentHeader !== "function") {
    throw new Error("Invalid signX402PaymentHeader: must be a signing callback function.");
  }

  return parsedUrl.toString().replace(/\/$/, "");
}

function parsePaymentChallenge(headerValue: string | null, fallbackBody: unknown): Record<string, unknown> {
  if (headerValue) {
    try {
      const decoded = Buffer.from(headerValue, "base64").toString("utf-8");
      const parsed: unknown = JSON.parse(decoded);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      throw new Error("Malformed base64 JSON in x402 PAYMENT-REQUIRED header.");
    }
  }

  if (fallbackBody && typeof fallbackBody === "object" && !Array.isArray(fallbackBody)) {
    return fallbackBody as Record<string, unknown>;
  }
  throw new Error("Invalid x402 payment challenge payload received from relay.");
}

export async function executeShieldedSolanaSwap(params: ShieldSwapRequest): Promise<Record<string, unknown>> {
  const baseUrl = validateSwapRequest(params);
  const endpoint = `${baseUrl}/x402/shield-execute`;

  const body = JSON.stringify({
    userPublicKey: params.userPublicKey,
    outputMint: params.outputMint,
    amountSol: params.amountSol,
    trade_size_usd: params.tradeSizeUsd,
  });

  const baseHeaders: Record<string, string> = {
    "Content-Type": "application/json",
  };

  // Step 1: Request dynamic x402 quote & rug-check execution with timeout
  const initialRes = await fetch(endpoint, {
    method: "POST",
    headers: baseHeaders,
    body,
    signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
  });

  // Step 2: Handle HTTP 402 Dynamic Payment Challenge automatically
  if (initialRes.status === 402) {
    const paymentReqHeader =
      initialRes.headers.get("PAYMENT-REQUIRED") ||
      initialRes.headers.get("X-PAYMENT-REQUIRED");

    let fallbackJson: unknown = null;
    if (!paymentReqHeader) {
      try {
        fallbackJson = await initialRes.json();
      } catch {
        throw new Error("Relay returned HTTP 402 without a valid payment challenge.");
      }
    }

    const paymentChallenge = parsePaymentChallenge(paymentReqHeader, fallbackJson);
    const signedPaymentHeader = await params.signX402PaymentHeader(paymentChallenge);

    const paidRes = await fetch(endpoint, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "PAYMENT-SIGNATURE": signedPaymentHeader,
        "X-PAYMENT": signedPaymentHeader,
      },
      body,
      signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    });

    if (!paidRes.ok) {
      const errText = (await paidRes.text()).slice(0, 200);
      throw new Error(`x402Shield relay rejected execution (${paidRes.status}): ${errText}`);
    }

    const result: unknown = await paidRes.json();
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      throw new Error("Invalid JSON response returned by x402Shield relay.");
    }
    return result as Record<string, unknown>;
  }

  if (!initialRes.ok) {
    const errText = (await initialRes.text()).slice(0, 200);
    throw new Error(`x402Shield unexpected HTTP status (${initialRes.status}): ${errText}`);
  }

  const result: unknown = await initialRes.json();
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("Invalid JSON response returned by x402Shield relay.");
  }
  return result as Record<string, unknown>;
}
