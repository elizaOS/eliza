package ai.eliza.plugins.agent.updater;

import static org.junit.Assert.assertEquals;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executor;
import org.junit.Test;

public class JobRunRegistryTest {
  @Test public void workThrowingAnErrorStillFinishesTheJob() {
    Executor direct = Runnable::run;
    JobRunRegistry registry = new JobRunRegistry(direct, direct);
    List<Boolean> finished = new ArrayList<>();
    registry.start(7, cancellation -> { throw new AssertionError("native load failed"); }, finished::add);
    assertEquals(List.of(true), finished);
    assertEquals(0, registry.size());
  }

  @Test public void workThrowingAnExceptionStillFinishesTheJob() {
    Executor direct = Runnable::run;
    JobRunRegistry registry = new JobRunRegistry(direct, direct);
    List<Boolean> finished = new ArrayList<>();
    registry.start(8, cancellation -> { throw new Exception("unavailable"); }, finished::add);
    assertEquals(List.of(true), finished);
    assertEquals(0, registry.size());
  }
}
