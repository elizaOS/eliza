// spec/os/agentService/inference.md, "Story: Embed, speak and transcribe on my phone through my app alone"
package ai.eliza.os.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import ai.eliza.os.agent.inference.InferenceHost;
import ai.eliza.os.agent.inference.InferenceNative;
import android.net.LocalSocket;
import android.net.LocalSocketAddress;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructPollfd;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public final class InferenceSocketTest {
  private static void query(LocalSocket socket, String name) throws Exception {
    socket.connect(new LocalSocketAddress(name));
    socket.setSoTimeout(3000);
    DataOutputStream out = new DataOutputStream(socket.getOutputStream());
    byte[] body = new JSONObject().put("op", "capabilities").toString().getBytes(StandardCharsets.UTF_8);
    out.writeInt(body.length);
    out.write(body);
    DataInputStream in = new DataInputStream(socket.getInputStream());
    byte[] reply = new byte[in.readInt()];
    in.readFully(reply);
    assertTrue(new JSONObject(new String(reply, StandardCharsets.UTF_8)).getBoolean("ok"));
  }

  private static void assertDisconnected(LocalSocket socket) throws Exception {
    StructPollfd peer = new StructPollfd();
    peer.fd = socket.getFileDescriptor();
    assertEquals(1, Os.poll(new StructPollfd[] { peer }, 3000));
    assertTrue((peer.revents & OsConstants.POLLHUP) != 0);
  }

  @Test public void stopRetiresIdleAndPartialRequestsBeforeRebinding() throws Exception {
    File root = InstrumentationRegistry.getInstrumentation().getTargetContext().getCacheDir();
    String name = "eliza-test-inference-" + android.os.Process.myPid();
    InferenceNative engine = (InferenceNative) Proxy.newProxyInstance(InferenceNative.class.getClassLoader(),
        new Class<?>[] { InferenceNative.class }, (proxy, method, args) -> switch (method.getName()) {
          case "available", "synthesisReady", "transcriptionReady" -> true;
          default -> throw new AssertionError(method.getName());
        });
    InferenceHost host = new InferenceHost(name, root.getPath(), root, engine, 0);
    try {
      for (int cycle = 0; cycle < 3; cycle++) {
        host.start();
        try (LocalSocket pooled = new LocalSocket(); LocalSocket partial = new LocalSocket()) {
          query(pooled, name);
          query(partial, name);
          new DataOutputStream(partial.getOutputStream()).writeShort(0);
          host.stop();
          assertDisconnected(pooled);
          assertDisconnected(partial);
        }
      }
    } finally {
      host.stop();
    }
  }
}
