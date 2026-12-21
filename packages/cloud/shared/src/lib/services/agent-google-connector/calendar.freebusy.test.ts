import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { logger } from "../../utils/logger";
import { fetchManagedGoogleCalendarFreeBusy } from "./calendar";
import { AgentGoogleConnectorError, managedGoogleConnectorDeps } from "./shared";

const FREE_BUSY_ARGS = {
  organizationId: "org-1",
  userId: "user-1",
  side: "owner" as const,
  calendarId: "primary",
  timeMin: "2026-12-21T18:00:00.000Z",
  timeMax: "2026-12-29T18:00:00.000Z",
};

const savedFetch = globalThis.fetch;
const savedGetToken =
  managedGoogleConnectorDeps.oauthService.getValidTokenByPlatformWithConnectionId;

beforeEach(() => {
  managedGoogleConnectorDeps.oauthService.getValidTokenByPlatformWithConnectionId = (async () => ({
    token: { accessToken: "test-token" },
    connectionId: "conn-1",
  })) as typeof savedGetToken;
  spyOn(logger, "error").mockImplementation(() => {});
  spyOn(logger, "warn").mockImplementation(() => {});
});

afterEach(() => {
  globalThis.fetch = savedFetch;
  managedGoogleConnectorDeps.oauthService.getValidTokenByPlatformWithConnectionId = savedGetToken;
  mock.restore();
});

describe("fetchManagedGoogleCalendarFreeBusy", () => {
  test("queries Google FreeBusy API and returns anonymous numeric busy intervals", async () => {
    let sentUrl = "";
    let sentBody = "";
    globalThis.fetch = mock(async (input, init) => {
      sentUrl = String(input);
      sentBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          calendars: {
            primary: {
              busy: [
                {
                  start: "2026-12-22T15:00:00.000Z",
                  end: "2026-12-22T16:30:00.000Z",
                },
              ],
            },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const result = await fetchManagedGoogleCalendarFreeBusy(FREE_BUSY_ARGS);
    expect(sentUrl).toBe("https://www.googleapis.com/calendar/v3/freeBusy");
    expect(JSON.parse(sentBody)).toEqual({
      timeMin: FREE_BUSY_ARGS.timeMin,
      timeMax: FREE_BUSY_ARGS.timeMax,
      items: [{ id: "primary" }],
    });
    expect(result.busy).toEqual([
      {
        start: Date.parse("2026-12-22T15:00:00.000Z"),
        end: Date.parse("2026-12-22T16:30:00.000Z"),
      },
    ]);
  });

  test("fails closed when Google reports calendar free/busy errors (incomplete coverage)", async () => {
    globalThis.fetch = mock(
      async () =>
        new Response(
          JSON.stringify({
            calendars: {
              primary: {
                errors: [{ domain: "global", reason: "notFound" }],
                busy: [],
              },
            },
          }),
          { status: 200 },
        ),
    ) as typeof fetch;

    await expect(fetchManagedGoogleCalendarFreeBusy(FREE_BUSY_ARGS)).rejects.toBeInstanceOf(
      AgentGoogleConnectorError,
    );
  });
});
