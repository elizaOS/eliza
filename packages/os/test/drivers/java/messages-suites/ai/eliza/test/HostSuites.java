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
