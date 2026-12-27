// spec/os/agentService/health.md, "A host that allows only so many restarts counts only the exits since the last stable run"
package ai.eliza.plugins.agent.runtime;

import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

public final class RestartBudgetJourney {
    private static final int ALLOWED = 2;
    private static final long WAIT_MS = 10_000;

    private static int exitsSurvived(long stableRunMs, long runMs, int exits) throws Exception {
        LinkedBlockingQueue<Process> children = new LinkedBlockingQueue<>();
        LinkedBlockingQueue<NativeProcessSupervisor.Snapshot> changes = new LinkedBlockingQueue<>();
        try (NativeProcessSupervisor supervisor = new NativeProcessSupervisor(
                scope -> children.add(scope.start(new ProcessBuilder("sleep", "60"))), 5, 1, ALLOWED, stableRunMs)) {
            supervisor.observe(() -> changes.add(supervisor.snapshot()));
            supervisor.start();
            for (int survived = 0; ; survived++) {
                NativeProcessSupervisor.Snapshot now;
                do {
                    now = changes.poll(WAIT_MS, TimeUnit.MILLISECONDS);
                    if (now == null) throw new AssertionError("The supervisor stopped changing after " + survived + " exits");
                } while (now.state != NativeProcessSupervisor.State.RUNNING && now.state != NativeProcessSupervisor.State.FAILED);
                if (now.state == NativeProcessSupervisor.State.FAILED) {
                    if (!(now.failure instanceof NativeProcessSupervisor.RestartsExhausted)) throw new AssertionError(now.failure);
                    return survived - 1;
                }
                if (survived == exits) return survived;
                TimeUnit.MILLISECONDS.sleep(runMs);
                children.remove().destroyForcibly().waitFor();
            }
        }
    }

    public static void main(String[] args) throws Exception {
        System.out.println("{\"stableRunMs\":" + NativeProcessSupervisor.STABLE_RUN_MS
                + ",\"spaced\":" + exitsSurvived(100, 500, 3 * ALLOWED)
                + ",\"looping\":" + exitsSurvived(NativeProcessSupervisor.STABLE_RUN_MS, 0, 3 * ALLOWED) + "}");
    }
}
