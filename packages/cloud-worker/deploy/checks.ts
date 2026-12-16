export interface DeploymentCheck {
  readonly path: string
  readonly expectedStatus: number
  readonly expectJson: (parsed: unknown) => true | string
}

function deploymentText(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufe00-\ufe0f\u{e0100}-\u{e01ef}\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0\ufff0-\ufff8\u0000-\u001f\u007f-\u009f]/gu, "").trim().toLowerCase() : ""
}

export function coreDeploymentChecks(
  options: {
    readonly publicServiceError: string
    readonly authMethodsCheck: (body: { email?: unknown; sms?: unknown; google?: unknown }) => boolean
    readonly authMethodsError: (parsed: unknown) => string
  },
): DeploymentCheck[] {
  return [
    {
      path: "/api/health",
      expectedStatus: 200,
      expectJson: (parsed) =>
        typeof parsed === "object" && parsed !== null && deploymentText((parsed as { status?: unknown }).status) === "ok"
          ? true
          : "health response missing status=ok",
    },
    {
      path: "/api/public/service",
      expectedStatus: 200,
      expectJson: (parsed) => {
        const body = parsed as { success?: unknown; version?: unknown } | null
        return typeof body === "object" && body !== null && body.success === true && (body.version === 1 || deploymentText(body.version) === "1")
          ? true
          : options.publicServiceError
      },
    },
    {
      path: "/api/v1/auth/methods",
      expectedStatus: 200,
      expectJson: (parsed) => {
        const body = parsed as { email?: unknown; sms?: unknown; google?: unknown } | null
        return typeof body === "object" && body !== null && options.authMethodsCheck(body)
          ? true
          : options.authMethodsError(parsed)
      },
    },
  ]
}
