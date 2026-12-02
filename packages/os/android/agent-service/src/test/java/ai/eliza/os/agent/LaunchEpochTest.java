// spec/os/agentService/lifecycle.md, "A start begins a new launch only from Stopped or Failed, and a start asked during a stop runs after the exit"; spec/os/agentService/lifecycle.md, "A failure no check names fails a checking launch as Runtime at once, and a spawned or running one after its child exits"; spec/os/agentService/channel.md, "Retiring the serving launch fails every pending call with Restarted and drops its late frames"
package ai.eliza.os.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.OptionalLong;
import org.junit.Test;

public final class LaunchEpochTest {
  private static final ChildJournal.Processes NO_PROCESSES = new ChildJournal.Processes() {
    @Override public OptionalLong startTime(int pid) { return OptionalLong.empty(); }
    @Override public void kill(int pid) {}
  };

  private static ChildJournal journalAt(long epoch) throws Exception {
    ChildJournal journal = new ChildJournal(Files.createTempDirectory("launch-epoch").resolve("child"), NO_PROCESSES, directory -> {});
    for (long next = 1; next <= epoch; next++) journal.reserveLaunch(next);
    return journal;
  }

  private static AgentPolicy policyOver(ChildJournal journal, ChannelPolicy channel) throws Exception {
    return new AgentPolicy("account", null, journal.lastEpoch(), 0, next -> {
      long epoch = channel.firstOpenable(next);
      journal.reserveLaunch(epoch);
      return epoch;
    });
  }

  @Test public void aLaunchAfterAnotherRunnerServedTheChannelNumbersItselfAboveItAndIsServed() throws Exception {
    ChannelPolicy channel = new ChannelPolicy();
    assertTrue(channel.open(1001, "other-runner").allowed());
    assertTrue(channel.retire(1001).allowed());
    ChildJournal journal = journalAt(35);
    AgentPolicy policy = policyOver(journal, channel);

    policy.step(new AgentPolicy.CredentialArrived(1, null));
    AgentPolicy.Step started = policy.step(new AgentPolicy.Start());

    long epoch = started.state().epoch();
    assertEquals(1002, epoch);
    assertEquals(1002, journal.lastEpoch());
    assertTrue(channel.open(epoch, "service").allowed());
    assertEquals(epoch, channel.servingEpoch());
  }

  @Test public void aLaunchTheChannelRefusesEndsFailedNotRunning() throws Exception {
    ChannelPolicy channel = new ChannelPolicy();
    AgentPolicy policy = policyOver(journalAt(0), channel);
    policy.step(new AgentPolicy.CredentialArrived(1, null));
    policy.step(new AgentPolicy.Start());
    policy.step(new AgentPolicy.ReapStale());
    policy.step(new AgentPolicy.LaunchHook(false, null));
    assertTrue(policy.step(new AgentPolicy.Spawned()).accepted());
    long epoch = policy.state().epoch();
    assertTrue(channel.open(epoch + 5, "other-runner").allowed());

    assertEquals(false, channel.open(epoch, "service").allowed());
    policy.step(new AgentPolicy.FailUnclassified("The agent channel refused epoch " + epoch));
    policy.step(new AgentPolicy.ObserveExit(0));

    AgentPolicy.Status status = policy.status(0);
    assertEquals("failed", status.state());
    assertEquals("runtime", status.failure());
  }
}
