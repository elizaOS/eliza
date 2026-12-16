-keep class ai.eliza.plugins.appblocker.** { *; }
-keepclassmembers class ai.eliza.plugins.appblocker.** {
  @com.getcapacitor.PluginMethod <methods>;
}
