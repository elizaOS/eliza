# Permission

A device permission: the microphone, the camera, location, the calendar,
photos, files, notifications. The device shows its own prompt once; after
that only its settings can change the answer.

## Story: Ask for access

> As the owner, I want the app to ask for each access once, and afterwards to
> send me to the device's settings rather than ask again.

### A permission is unasked, granted, limited to part, or denied, and the app remembers having asked

```quint
type Grant = Unasked | Granted | Limited | Denied
type Permission = { grant: Grant, asked: bool }

pure val unasked: Permission = { grant: Unasked, asked: false }

pure def allows(p: Permission): bool = p.grant == Granted or p.grant == Limited
```

### The app asks only for what it lacks, and only once

```quint
pure def canAsk(p: Permission): bool = not(allows(p)) and not(p.asked)

pure def ask(p: Permission): Permission = { ...p, asked: true }
```

### What the device reports replaces what the app believed

```quint
pure def observe(p: Permission, grant: Grant): Permission = { ...p, grant: grant }
```

### After asking, what is still lacking or limited is changed in the device's settings

```quint
pure def needsSettings(p: Permission): bool = p.asked and p.grant != Granted
```

### A permission is never asked for twice

```quint
pure def lawAskedOnce(grant: Grant, later: Grant): bool =
  not(canAsk(observe(ask({ grant: grant, asked: false }), later)))
```
