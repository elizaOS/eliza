# Maps

The maps package plans routes, guides the person along a route they
started, and lets the agent see what the Maps screen shows. The agent
can prepare a route but never starts guidance; guidance continues with
the screen off only for the session the person started. Managed map
data comes from the Cloud's [maps](../cloud/index.md) service.

On a device, the [Maps screen](./screen/index.md)'s own machines keep the
mode, search, the place on the card, directions, the trip and its
guidance, the connection and the map's credits, and the saved places.

| Area | Specifications |
| --- | --- |
| Planning and guidance | [Planning and navigation](./navigation.md), [guidance speech](./guidanceVoice.md), [guidance recovery](./guidanceRecovery.md), [screen-off guidance](./navigationService.md), [relay delivery](./relay.md), [reroute of the owner's session](./sessionReroute.md), [turn routing](./routing.md) |
| Provider | [Cloud Maps connection](./cloudConnection.md), [request pause](./requests.md), [attribution](./attribution.md) |
| What the agent sees | [Observation and locate](./observation.md), [phone position for the turn](./phonePosition.md) |
| On the phone | [The Maps screen](./screen/index.md), [its connection](./screen/connection.md), [its trip](./screen/navigation.md), [credits and camera](./screen/credits.md), [its saved places](./screen/places.md), [saved places](./savedPlaces.md) |
