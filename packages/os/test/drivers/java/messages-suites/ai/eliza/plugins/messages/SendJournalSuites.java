// spec/os/android/messages.md, "A repeated operation ID answers its journal record and never sends again"; spec/os/android/messages.md, "A message's status is supported by the evidence of every part, and an interrupted send reads unknown"; spec/os/android/messages.md, "A page of conversations or messages is read only on an unlocked phone with the SMS grant, with a limit of 1 to 50 rows"; spec/os/android/phone.md, "Story: Read my recent calls"
package ai.eliza.plugins.messages;

import ai.eliza.test.HostSuites;

public final class SendJournalSuites {
  public static void main(String[] args) throws Exception {
    var passed = switch (args.length == 0 ? "send" : args[0]) {
      case "send" -> HostSuites.run(SmsSendJournalTest.class, MmsSendJournalTest.class, ReviewedSmsSendCoreTest.class);
      case "calls" -> HostSuites.run(CallLogRowsTest.class);
      default -> throw new IllegalArgumentException("Unknown message journey");
    };
    passed.forEach(System.out::println);
  }
}
