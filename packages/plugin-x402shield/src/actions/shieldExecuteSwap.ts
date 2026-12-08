/**
 * x402Shield Autonomous Agent & Sniper Bot Client Tool
 * Compatible with Solana Agent Kit, ElizaOS, and Custom Trading Bots
 */

export interface ShieldSwapRequest {
  relayBaseUrl?: string;
  userPublicKey: string;
  outputMint: string;
  amountSol: number;
  tradeSizeUsd: number;
  /** Callback that signs the x402 USDC payment header using the bot's Solana wallet */
  signX402PaymentHeader: (paymentRequirements: any) => Promise<string>;
}

export async function executeShieldedSolanaSwap(params: ShieldSwapRequest) {
  const baseUrl = (
    params.relayBaseUrl || "https://ngrok-free.dev"
  ).replace(/\/$/, "");
  const endpoint = `${baseUrl}/x402/shield-execute`;

  const body = JSON.stringify({
    userPublicKey: params.userPublicKey,
    outputMint: params.outputMint,
    amountSol: params.amountSol,
    trade_size_usd: params.tradeSizeUsd,
  });

  const baseHeaders = {
    "Content-Type": "application/json",
    "ngrok-skip-browser-warning": "true",
  };

  // Step 1: Request dynamic x402 quote & rug check execution
  const initialRes = await fetch(endpoint, {
    method: "POST",
    headers: baseHeaders,
    body,
  });

  // Step 2: Handle HTTP 402 Dynamic Payment Challenge automatically
  if (initialRes.status === 402) {
    const paymentReqHeader =
      initialRes.headers.get("PAYMENT-REQUIRED") ||
      initialRes.headers.get("X-PAYMENT-REQUIRED");
    const paymentBody = paymentReqHeader
      ? JSON.parse(Buffer.from(paymentReqHeader, "base64").toString("utf-8"))
      : await initialRes.json();

    const signedPaymentHeader = await params.signX402PaymentHeader(paymentBody);

    const paidRes = await fetch(endpoint, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "PAYMENT-SIGNATURE": signedPaymentHeader,
        "X-PAYMENT": signedPaymentHeader,
      },
      body,
    });

    if (!paidRes.ok) {
      const err = await paidRes.json();
      throw new Error(`x402Shield Blocked or Failed (${paidRes.status}): ${JSON.stringify(err)}`);
    }

    return await paidRes.json();
  }

  if (!initialRes.ok) {
    throw new Error(`Unexpected response (${initialRes.status}): ${await initialRes.text()}`);
  }

  return await initialRes.json();
}
