export interface DeploymentCheck {
  readonly path: string
  readonly expectedStatus: number
  readonly expectJson: (parsed: unknown) => true | string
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
        typeof parsed === "object" && parsed !== null && (parsed as { status?: unknown }).status === "ok"
          ? true
          : "health response missing status=ok",
    },
    {
      path: "/api/public/service",
      expectedStatus: 200,
      expectJson: (parsed) => {
        const body = parsed as { success?: unknown; version?: unknown } | null
        return typeof body === "object" && body !== null && body.success === true && body.version === 1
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
