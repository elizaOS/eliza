-keep class ai.eliza.plugins.gateway.** { *; }
-keepclassmembers class ai.eliza.plugins.gateway.** {
  @com.getcapacitor.PluginMethod <methods>;
}
