// spec/core/serviceInstances.md, "Story: Share starts and stop each returned object once"
import { expect, it, onTestFinished } from "vitest";
import { AgentRuntime } from "../src/runtime.vibe";
import { Service } from "../src/types/service.vibe";

class DuplicateRegistrationService extends Service {
  static override serviceType = "duplicate_registration_test";
  override capabilityDescription = "duplicate registration test service";
  static override async start(runtime: AgentRuntime): Promise<DuplicateRegistrationService> {
    return new DuplicateRegistrationService(runtime);
  }
  override async stop(): Promise<void> {}
}

it("registers one instance when the same service class is registered twice", async () => {
  const runtime = new AgentRuntime();
  onTestFinished(() => runtime.stop());
  await runtime.registerService(DuplicateRegistrationService);
  await runtime.registerService(DuplicateRegistrationService);
  const service = await runtime.getServiceLoadPromise("duplicate_registration_test");
  expect(runtime.getServicesByType("duplicate_registration_test")).toEqual([service]);
  expect(runtime.getServiceRegistrationStatus("duplicate_registration_test")).toBe("registered");
  await runtime.registerService(DuplicateRegistrationService);
  expect(runtime.getServiceRegistrationStatus("duplicate_registration_test")).toBe("registered");
});

it("keeps a registered shared service registered when a second plugin declares it", async () => {
  const runtime = new AgentRuntime();
  onTestFinished(() => runtime.stop());
  await runtime.registerPlugin({
    name: "duplicate-registration-first",
    description: "first declarer",
    services: [DuplicateRegistrationService],
  });
  const service = await runtime.getServiceLoadPromise("duplicate_registration_test");
  expect(runtime.getServiceRegistrationStatus("duplicate_registration_test")).toBe("registered");
  await runtime.registerPlugin({
    name: "duplicate-registration-second",
    description: "second declarer",
    services: [DuplicateRegistrationService],
  });
  expect(runtime.getServicesByType("duplicate_registration_test")).toEqual([service]);
  expect(runtime.getServiceRegistrationStatus("duplicate_registration_test")).toBe("registered");
});
