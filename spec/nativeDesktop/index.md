# Native desktop

The native desktop bridge exposes system tray controls, global shortcuts, auto-launch, window bounds and visibility, notifications, power state, clipboard, safe external URL launch, and explicit permission probing on desktop hosts and browser fallbacks.

## Story: Manage desktop tray, shortcuts, window state, and notifications safely

> As the desktop owner, I want tray icons, shortcuts, window opacity and fullscreen modes, notifications, and external URL opens governed by explicit bounds and lifecycle checks so that desktop host state never drifts out of range or launches unsafe URL schemes.

### Desktop host state keeps opacity, shortcut counts, notifications, and lifecycle transitions bounded

Creating (`createTray`) and destroying (`destroyTray`) the tray toggle `trayActive` without duplicating an existing tray. Registering (`registerShortcut`) and unregistering (`unregisterShortcut`) global shortcuts keep `shortcutCount` within `0..32`, and showing (`showNotification`) and closing (`closeNotification`) notifications keep `activeNotifications` within `0..64`. Toggling auto-launch (`setAutoLaunch`) updates `autoLaunchEnabled` when it changes. Window opacity (`setWindowOpacity`) requires `0 <= opacityHundredths <= 100`. Minimizing (`minimizeWindow`) requires not already minimized and clears `fullscreen` and `maximized`, maximizing (`maximizeWindow`) requires not already maximized and clears `minimized` and `fullscreen`, unmaximizing (`unmaximizeWindow`) requires `maximized`, toggling fullscreen (`setFullscreen`) clears `minimized` and `maximized` when enabled, and toggling visibility (`setWindowVisibility`) clears `minimized` when hidden. Every transition strictly increments `generation`, and `safeExternalScheme` permits only `http`, `https`, `mailto`, and `tel`.

```quint
type DesktopState = {
  trayActive: bool,
  shortcutCount: int,
  autoLaunchEnabled: bool,
  visible: bool,
  minimized: bool,
  maximized: bool,
  fullscreen: bool,
  opacityHundredths: int,
  activeNotifications: int,
  generation: int,
}

pure val initial: DesktopState = {
  trayActive: false,
  shortcutCount: 0,
  autoLaunchEnabled: false,
  visible: true,
  minimized: false,
  maximized: false,
  fullscreen: false,
  opacityHundredths: 100,
  activeNotifications: 0,
  generation: 0,
}

pure def validOpacity(opacityHundredths: int): bool =
  opacityHundredths >= 0 and opacityHundredths <= 100

pure def safeExternalScheme(scheme: str): bool =
  scheme == "http" or scheme == "https" or scheme == "mailto" or scheme == "tel"

pure def canCreateTray(s: DesktopState): bool = not(s.trayActive)
pure def createTray(s: DesktopState): DesktopState = {
  ...s, trayActive: true, generation: s.generation + 1,
}

pure def canDestroyTray(s: DesktopState): bool = s.trayActive
pure def destroyTray(s: DesktopState): DesktopState = {
  ...s, trayActive: false, generation: s.generation + 1,
}

pure def canRegisterShortcut(s: DesktopState): bool = s.shortcutCount < 32
pure def registerShortcut(s: DesktopState): DesktopState = {
  ...s, shortcutCount: s.shortcutCount + 1, generation: s.generation + 1,
}

pure def canUnregisterShortcut(s: DesktopState): bool = s.shortcutCount > 0
pure def unregisterShortcut(s: DesktopState): DesktopState = {
  ...s, shortcutCount: s.shortcutCount - 1, generation: s.generation + 1,
}

pure def canSetAutoLaunch(s: DesktopState, autoLaunch: bool): bool = autoLaunch != s.autoLaunchEnabled
pure def setAutoLaunch(s: DesktopState, autoLaunch: bool): DesktopState = {
  ...s, autoLaunchEnabled: autoLaunch, generation: s.generation + 1,
}

pure def canMinimizeWindow(s: DesktopState): bool = not(s.minimized)
pure def minimizeWindow(s: DesktopState): DesktopState = {
  ...s, minimized: true, maximized: false, fullscreen: false, generation: s.generation + 1,
}

pure def canMaximizeWindow(s: DesktopState): bool = not(s.maximized)
pure def maximizeWindow(s: DesktopState): DesktopState = {
  ...s, maximized: true, minimized: false, fullscreen: false, generation: s.generation + 1,
}

pure def canUnmaximizeWindow(s: DesktopState): bool = s.maximized
pure def unmaximizeWindow(s: DesktopState): DesktopState = {
  ...s, maximized: false, generation: s.generation + 1,
}

pure def canSetWindowVisibility(s: DesktopState, visible: bool): bool = visible != s.visible
pure def setWindowVisibility(s: DesktopState, visible: bool): DesktopState = {
  ...s,
  visible: visible,
  minimized: if (not(visible)) false else s.minimized,
  generation: s.generation + 1,
}

pure def canSetWindowOpacity(s: DesktopState, opacityHundredths: int): bool =
  validOpacity(opacityHundredths) and opacityHundredths != s.opacityHundredths
pure def setWindowOpacity(s: DesktopState, opacityHundredths: int): DesktopState = {
  ...s, opacityHundredths: opacityHundredths, generation: s.generation + 1,
}

pure def canSetFullscreen(s: DesktopState, flag: bool): bool = flag != s.fullscreen
pure def setFullscreen(s: DesktopState, flag: bool): DesktopState = {
  ...s,
  fullscreen: flag,
  minimized: if (flag) false else s.minimized,
  maximized: if (flag) false else s.maximized,
  generation: s.generation + 1,
}

pure def canShowNotification(s: DesktopState): bool = s.activeNotifications < 64
pure def showNotification(s: DesktopState): DesktopState = {
  ...s, activeNotifications: s.activeNotifications + 1, generation: s.generation + 1,
}

pure def canCloseNotification(s: DesktopState): bool = s.activeNotifications > 0
pure def closeNotification(s: DesktopState): DesktopState = {
  ...s, activeNotifications: s.activeNotifications - 1, generation: s.generation + 1,
}

pure def alwaysOpacityBounded(s: DesktopState): bool =
  s.opacityHundredths >= 0 and s.opacityHundredths <= 100

pure def alwaysCountsNonnegative(s: DesktopState): bool =
  s.shortcutCount >= 0 and s.shortcutCount <= 32 and
  s.activeNotifications >= 0 and s.activeNotifications <= 64 and
  s.generation >= 0

pure def alwaysWindowModesExclusive(s: DesktopState): bool =
  (s.fullscreen implies not(s.minimized) and not(s.maximized)) and
  (s.maximized implies not(s.minimized))

pure def stepDesktopGenerationIncreases(before: DesktopState, after: DesktopState): bool =
  after.generation > before.generation

pure def lawUnsafeExternalSchemeRejected(scheme: str): bool =
  (scheme != "http" and scheme != "https" and scheme != "mailto" and scheme != "tel") implies not(safeExternalScheme(scheme))

pure def sometimesTrayAndShortcutActive(s: DesktopState): bool =
  s.trayActive and s.shortcutCount >= 1

pure def sometimesNotificationShown(s: DesktopState): bool =
  s.activeNotifications >= 1

pure val opacityHundredthsValues = Set(-1, 0, 50, 100, 101)
pure val schemeValues = Set("http", "https", "mailto", "tel", "javascript", "file")
```
