package ai.eliza.plugins.messages;

import android.app.Activity;
import android.content.BroadcastReceiver;

/**
 * Host identity of the default-SMS-app components. A host that can hold the SMS role declares its own
 * SMS deliver receiver, respond-via-message service and compose activity, thin subclasses of
 * {@link MmsWapPushReceiver} and {@link MmsResultReceiver}, plus {@link MmsFileProvider} under
 * {@link #mmsFileAuthority}. The channel ID, actions and authority are installed identity.
 */
public final class SmsRoleConfiguration {
 /**
  * String extra of the intent a new-message notification opens {@link #openActivity} with: the
  * conversation's thread ID in the form the messaging bridge reports ({@code thread:<row>}).
  * Absent when the provider did not name a conversation.
  */
 public static final String EXTRA_THREAD_ID = "ai.eliza.plugins.messages.extra.THREAD_ID";
 public final SmsTelephonyConfiguration telephony;
 public final String channelId, channelName, mmsDownloadedAction, mmsResponseSentAction, mmsFileAuthority;
 public final int notificationIcon;
 public final Class<? extends BroadcastReceiver> mmsResultReceiver;
 public final Class<? extends Activity> composeActivity, openActivity;

 /**
  * @param openActivity what a new-message notification opens (for example the host's main activity).
  *     The intent carries {@link #EXTRA_THREAD_ID} so the host can show that conversation.
  * @param composeActivity the host's compose activity, which reviews every send.
  */
 public SmsRoleConfiguration(SmsTelephonyConfiguration telephony, String channelId, String channelName, int notificationIcon,
   String mmsDownloadedAction, String mmsResponseSentAction, String mmsFileAuthority,
   Class<? extends BroadcastReceiver> mmsResultReceiver, Class<? extends Activity> composeActivity, Class<? extends Activity> openActivity) {
  this.telephony = java.util.Objects.requireNonNull(telephony);
  if (channelId == null || !channelId.matches("[A-Za-z0-9_.-]{1,64}") || channelName == null || blank(channelName) || channelName.length() > 64
    || mmsDownloadedAction == null || !mmsDownloadedAction.matches("[A-Za-z0-9_.]{1,200}") || mmsResponseSentAction == null || !mmsResponseSentAction.matches("[A-Za-z0-9_.]{1,200}")
    || mmsDownloadedAction.equals(mmsResponseSentAction) || mmsFileAuthority == null || !mmsFileAuthority.matches("[A-Za-z0-9_.-]{1,200}"))
   throw new IllegalArgumentException("Invalid SMS role configuration");
  this.channelId = channelId; this.channelName = channelName; this.notificationIcon = notificationIcon;
  this.mmsDownloadedAction = mmsDownloadedAction; this.mmsResponseSentAction = mmsResponseSentAction; this.mmsFileAuthority = mmsFileAuthority;
  this.mmsResultReceiver = java.util.Objects.requireNonNull(mmsResultReceiver);
  this.composeActivity = java.util.Objects.requireNonNull(composeActivity);
  this.openActivity = java.util.Objects.requireNonNull(openActivity);
 }

 private static boolean blank(String value) {
  // String.trim() only removes ASCII controls/spaces, so a name of only
  // unicode spaces (NBSP, em space, narrow NBSP) would pass as a real name.
  for (int i = 0; i < value.length(); i++) {
   char c = value.charAt(i);
   if (c > ' ' && !Character.isWhitespace(c) && !Character.isSpaceChar(c)) return false;
  }
  return true;
 }
}
