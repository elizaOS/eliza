package com.getcapacitor;

import android.content.Context;

public class Bridge {
  private final String localUrl;
  private final Context context;

  public Bridge(String localUrl, Context context) {
    this.localUrl = localUrl;
    this.context = context;
  }

  public String getLocalUrl() { return localUrl; }
  public Context getContext() { return context; }
}
