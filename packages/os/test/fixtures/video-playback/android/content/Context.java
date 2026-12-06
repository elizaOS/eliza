package android.content;

import android.app.KeyguardManager;
import android.os.UserManager;

public class Context {
  private final String packageName;
  private final ContentResolver resolver;
  private final KeyguardManager keyguard;
  private final UserManager users;

  public Context(String packageName, ContentResolver resolver, KeyguardManager keyguard, UserManager users) {
    this.packageName = packageName;
    this.resolver = resolver;
    this.keyguard = keyguard;
    this.users = users;
  }

  public String getPackageName() { return packageName; }
  public ContentResolver getContentResolver() { return resolver; }

  @SuppressWarnings("unchecked")
  public <T> T getSystemService(Class<T> serviceClass) {
    if (serviceClass == KeyguardManager.class) return (T) keyguard;
    if (serviceClass == UserManager.class) return (T) users;
    return null;
  }
}
