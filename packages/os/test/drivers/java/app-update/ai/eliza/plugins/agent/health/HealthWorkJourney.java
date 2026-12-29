// spec/os/appUpdate/health.md, "Story: Accept an update only after the app proves healthy"; spec/os/appUpdate/health.md, "Story: Check the screen without disturbing me"
package ai.eliza.plugins.agent.health;

import java.util.Objects;
import java.util.Optional;

public final class HealthWorkJourney {
  private static int checks;

  private static void equal(Object actual, Object expected) {
    checks++;
    if (!Objects.equals(actual, expected))
      throw new AssertionError("Check " + checks + ": " + actual + " != " + expected);
  }

  public static void main(String[] args) {
    equal(HealthWork.admission(false, true, 1, 1, 3000, 0), HealthWork.Admission.UNAUTHORIZED);
    equal(HealthWork.admission(false, false, 99, 1, 0, 1000), HealthWork.Admission.UNAUTHORIZED);
    equal(HealthWork.admission(true, true, 1, 1, 3000, 0), HealthWork.Admission.ADMITTED);
    equal(HealthWork.admission(true, true, 1, 1, 20000, 0), HealthWork.Admission.ADMITTED);
    equal(HealthWork.admission(true, true, 1, 1, 20001, 0), HealthWork.Admission.INVALID_OR_BUSY);
    equal(HealthWork.admission(true, true, 1, 1, 1000, 1000), HealthWork.Admission.INVALID_OR_BUSY);
    equal(HealthWork.admission(true, true, 2, 1, 3000, 0), HealthWork.Admission.INVALID_OR_BUSY);
    equal(HealthWork.admission(true, false, 1, 1, 3000, 0), HealthWork.Admission.INVALID_OR_BUSY);

    equal(HealthWork.agentHalf(HealthWork.Probe.OK, 2, 2), HealthWork.Agent.HEALTHY);
    equal(HealthWork.agentHalf(HealthWork.Probe.DEAD, 0, 0), HealthWork.Agent.WAITING);
    equal(HealthWork.agentHalf(HealthWork.Probe.BUSY, 0, 0), HealthWork.Agent.WAITING);
    equal(HealthWork.agentHalf(HealthWork.Probe.DEAD, 2, 0), HealthWork.Agent.FAILING);
    equal(HealthWork.agentHalf(HealthWork.Probe.BUSY, 0, 2), HealthWork.Agent.FAILING);
    equal(HealthWork.agentHalf(HealthWork.Probe.DEAD, Integer.MAX_VALUE, 0), HealthWork.Agent.FAILING);
    equal(HealthWork.agentHalf(HealthWork.Probe.BUSY, 0, Integer.MAX_VALUE), HealthWork.Agent.FAILING);

    equal(HealthWork.storage(HealthWork.Agent.HEALTHY, HealthWork.Storage.OK), HealthWork.Storage.OK);
    equal(HealthWork.storage(HealthWork.Agent.HEALTHY, HealthWork.Storage.NOT_LOADED), HealthWork.Storage.NOT_LOADED);
    equal(HealthWork.storage(HealthWork.Agent.WAITING, HealthWork.Storage.OK), HealthWork.Storage.UNAVAILABLE);
    equal(HealthWork.storage(HealthWork.Agent.FAILING, HealthWork.Storage.OK), HealthWork.Storage.UNAVAILABLE);

    equal(HealthWork.conclude(HealthWork.Agent.HEALTHY, HealthWork.Storage.OK, HealthWork.Screen.CONTENT, true), Optional.of(HealthWork.Verdict.PASSED));
    equal(HealthWork.conclude(HealthWork.Agent.HEALTHY, HealthWork.Storage.NOT_LOADED, HealthWork.Screen.CONTENT, true), Optional.of(HealthWork.Verdict.PASSED));
    equal(HealthWork.conclude(HealthWork.Agent.HEALTHY, HealthWork.Storage.DEFERRED, HealthWork.Screen.CONTENT, true), Optional.empty());
    equal(HealthWork.conclude(HealthWork.Agent.HEALTHY, HealthWork.Storage.OK, HealthWork.Screen.BACKGROUND, true), Optional.empty());
    equal(HealthWork.conclude(HealthWork.Agent.HEALTHY, HealthWork.Storage.OK, HealthWork.Screen.ABSENT, true), Optional.empty());
    equal(HealthWork.conclude(HealthWork.Agent.HEALTHY, HealthWork.Storage.OK, HealthWork.Screen.EMPTY, true), Optional.empty());
    equal(HealthWork.conclude(HealthWork.Agent.HEALTHY, HealthWork.Storage.OK, HealthWork.Screen.CONTENT, false), Optional.empty());
    equal(HealthWork.conclude(HealthWork.Agent.FAILING, HealthWork.Storage.UNAVAILABLE, HealthWork.Screen.ABSENT, true), Optional.of(HealthWork.Verdict.FAILED));
    equal(HealthWork.conclude(HealthWork.Agent.FAILING, HealthWork.Storage.UNAVAILABLE, HealthWork.Screen.CONTENT, false), Optional.empty());

    equal(HealthWork.uiDeadline(1000, 5000), 2500L);
    equal(HealthWork.uiDeadline(1000, 1800), 1800L);
    System.out.println("HealthWorkJourney checks: " + checks);
  }
}
