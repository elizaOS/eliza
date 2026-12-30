// spec/os/android/messages.md, "A repeated operation ID answers its journal record and never sends again"; spec/os/android/messages.md, "A message's status is supported by the evidence of every part, and an interrupted send reads unknown"; spec/os/android/messages.md, "A page of conversations or messages is read only on an unlocked phone with the SMS grant, with a limit of 1 to 50 rows"; spec/os/android/phone.md, "Story: Read my recent calls"; spec/os/voice/cloudSpeech.md, "Story: Talk to the agent through the cloud speech relay"
package ai.eliza.test;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import org.junit.Test;

public final class HostSuites {
  public static List<String> run(Class<?>... suites) throws ReflectiveOperationException {
    var passed = new ArrayList<String>();
    for (Class<?> suite : suites) {
      Method[] methods = suite.getMethods();
      Arrays.sort(methods, Comparator.comparing(Method::getName));
      for (Method method : methods) {
        if (!method.isAnnotationPresent(Test.class)) continue;
        String name = suite.getSimpleName() + "." + method.getName();
        try {
          method.invoke(suite.getDeclaredConstructor().newInstance());
          passed.add("passed " + name);
        } catch (InvocationTargetException thrown) {
          throw new AssertionError(name, thrown.getCause());
        }
      }
    }
    return passed;
  }
}
