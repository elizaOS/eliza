import { runWithCloudBindingsAsync } from "@elizaos/cloud-shared/lib/runtime/cloud-bindings";
import { personalSharedAgentId } from "@elizaos/cloud-shared/lib/services/shared-runtime/personal-shared-agent";
import { mintVoiceSessionToken } from "@elizaos/cloud-shared/lib/voice-session/jwt";
import type { Bindings } from "@elizaos/cloud-shared/types/cloud-worker-env";
import { handlePublicInferenceExposure } from "../../src/public-inference-exposure";
import socket from "../../v1/voice/session/ws/route";

export { HostedVoiceConnection } from "../../src/hosted-voice-connection";

export class AgentBoundary {
  fetch() {
    throw Error("Unexpected local conversation store access");
  }
}

export class Exposure {
  constructor(
    private state: DurableObjectState,
    private env: Bindings,
  ) {}
  fetch(request: Request) {
    return handlePublicInferenceExposure(
      this.state,
      this.state.id.name!,
      request,
      this.env.PUBLIC_INFERENCE_EXPOSURE_LIMITS,
    );
  }
  async alarm() {}
}

export default {
  fetch(request: Request, env: Bindings) {
    return runWithCloudBindingsAsync(
      env as Record<string, unknown>,
      async () => {
        const url = new URL(request.url);
        if (url.pathname === "/mint") {
          const claims = {
            sessionId: crypto.randomUUID(),
            organizationId: "22222222-2222-4222-8222-222222222222",
            userId: "11111111-1111-4111-8111-111111111111",
            conversationId: crypto.randomUUID(),
          };
          const agentId = personalSharedAgentId(claims);
          const token = await mintVoiceSessionToken({
            ...claims,
            agentId,
            ttlSeconds: 120,
          });
          const minted = await env
            .HOSTED_VOICE_CONNECTIONS!.getByName(claims.sessionId)
            .fetch("https://internal/issue", {
              method: "POST",
              body: JSON.stringify({
                ...claims,
                agentId,
                jti: token.jti,
                expiresAt: token.expSeconds * 1000,
                caller: {
                  user: {
                    id: claims.userId,
                    organization_id: claims.organizationId,
                  },
                  credential: {
                    kind: "api_key",
                    credentialId: "fixture-key",
                    rateLimit: 40,
                  },
                },
              }),
            });
          return minted.status === 201
            ? Response.json({ ...claims, ...token })
            : minted;
        }
        if (url.pathname === "/revoke")
          return env
            .HOSTED_VOICE_CONNECTIONS!.getByName(
              url.searchParams.get("sessionId")!,
            )
            .fetch("https://internal/revoke", {
              method: "POST",
              body: await request.text(),
            });
        return socket.fetch(request, env);
      },
    );
  },
};
