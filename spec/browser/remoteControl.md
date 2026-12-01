# Browser remote control

The agent drives a browser it does not host: the browser surface mounted in
the device's app. A command runs only against the tab and revision it was
bound to, and never turns an unverified outcome into success.
[Request grounding](./requestGrounding.md) decides which destination a
message may open; [Browser controls](./control.md) decides which controls
are offered and how their results are reported.

## Story: Go back, forward or reload only on the tab the turn observed

> As the person, I want "go back" to act on the page I was looking at when I
> asked, and to do nothing if that page has since changed.

### A history command carries the observed tab and revision, and the renderer refuses a changed page

A history command (back, forward or reload) copies the tab and its revision
from the turn's client observation, but only when the observation is a
browser view that is not sensitive, selects a browser tab, has a revision,
and both identifiers fit their token bounds. The mounted renderer refuses a
command whose observed tab or revision no longer matches its current tab
and document. When the turn supplies no usable browser selection, the
unbound history command addresses the renderer's current tab.

```quint
type TabSelection = { tabId: str, revision: str }
type TurnObservation = { present: bool, sensitive: bool, browserView: bool, browserTab: bool, hasRevision: bool, tokensValid: bool, observedTab: str, observedRevision: str }
pure val noSelection: TabSelection = { tabId: "", revision: "" }
pure def observedSelection(observation: TurnObservation, historyCommand: bool): TabSelection =
  if (historyCommand and observation.present and not(observation.sensitive) and observation.browserView and observation.browserTab and observation.hasRevision and observation.tokensValid)
    { tabId: observation.observedTab, revision: observation.observedRevision }
  else noSelection
pure def rendererRunsHistory(selection: TabSelection, currentTab: str, currentRevision: str): bool =
  selection == noSelection or (selection.tabId == currentTab and selection.revision == currentRevision)
pure def lawChangedPageRefusesHistory(selection: TabSelection, currentTab: str, currentRevision: str): bool =
  (selection != noSelection and (selection.tabId != currentTab or selection.revision != currentRevision)) implies not(rendererRunsHistory(selection, currentTab, currentRevision))
pure def lawSensitiveObservationBindsNoTab(observation: TurnObservation, historyCommand: bool): bool =
  observation.sensitive implies observedSelection(observation, historyCommand) == noSelection
pure val seenTab: TurnObservation = { present: true, sensitive: false, browserView: true, browserTab: true, hasRevision: true, tokensValid: true, observedTab: "tab-a", observedRevision: "r1" }
pure val observationValues = Set(seenTab, { ...seenTab, sensitive: true }, { ...seenTab, hasRevision: false }, { ...seenTab, browserView: false }, { ...seenTab, tokensValid: false })
pure val selectionValues = Set(noSelection, { tabId: "tab-a", revision: "r1" }, { tabId: "tab-a", revision: "r2" })
pure val currentTabValues = Set("tab-a", "tab-b")
pure val currentRevisionValues = Set("r1", "r2")
```
