// spec/signal/index.md, "The loopback Signal bridge admits only authenticated local requests"
import { assert, it } from "@effect/vitest"
import { wsUrlOf } from "../src/account/backends.ts"

it("Signal websocket urls keep the service base path HTTP requests use (spec/signal/index.md, \"The loopback Signal bridge admits only authenticated local requests\")", () => {
  assert.strictEqual(
    wsUrlOf("https://example.com/signal", "/v1/websocket/provisioning/"),
    "wss://example.com/signal/v1/websocket/provisioning/",
  )
  assert.strictEqual(
    wsUrlOf("https://example.com/signal/", "/v1/websocket/?login=alice"),
    "wss://example.com/signal/v1/websocket/?login=alice",
  )
  assert.strictEqual(wsUrlOf("https://example.com", "/v1/websocket/"), "wss://example.com/v1/websocket/")
  assert.strictEqual(
    wsUrlOf("http://127.0.0.1:8080/signal", "/v1/websocket/"),
    "ws://127.0.0.1:8080/signal/v1/websocket/",
  )
})
