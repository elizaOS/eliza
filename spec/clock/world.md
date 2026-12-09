# World Clock

The owner's pinned world cities, kept by the agent, unique and ordered, with
add, remove and reorder. A city is named by its number in the city catalog
the Clock client ships, which gives each its name, region and time zone.
Each catalog city keeps its number forever, and a city added to the catalog
takes the next unused number, so the cities kept on the agent and those the
phone names stay the same cities.

## Story: Track times around the world

> As the owner, I want to add cities to my World Clock, reorder them, and
> remove them without duplicates, from the Clock screen or by asking the
> agent.

### World Clock keeps an ordered list of unique positive city ids up to twenty-four

```quint
type WorldClock = { cities: List[int] }

pure val maxCities = 24
pure val initial: WorldClock = { cities: List() }

pure def uniqueCities(cities: List[int]): bool =
  cities.every(c => cities.select(other => other == c).length() == 1)

pure val cityIdValues = Set(1, 2, 3)
pure val ontoValues = Set(1, 2, 3)
```

### Adding a city appends it once while under the limit

```quint
pure val weight_addCity = 4

pure def canAddCity(s: WorldClock, cityId: int): bool =
  cityId > 0 and not(s.cities.includes(cityId)) and s.cities.length() < maxCities

pure def addCity(s: WorldClock, cityId: int): WorldClock =
  { cities: s.cities.append(cityId) }
```

### Removing a city drops it from the list

```quint
pure def canRemoveCity(s: WorldClock, cityId: int): bool = s.cities.includes(cityId)

pure def removeCity(s: WorldClock, cityId: int): WorldClock =
  { cities: s.cities.select(c => c != cityId) }
```

### Moving a city places it immediately before or after another pinned city without changing the set of cities

```quint
pure def placedCity(cities: List[int], cityId: int, onto: int, behind: bool): List[int] =
  cities.foldl(List(), (acc, c) => acc.concat(
    if (c == cityId) List()
    else if (c == onto) (if (behind) List(c, cityId) else List(cityId, c))
    else List(c)))

pure def canMoveCity(s: WorldClock, cityId: int, onto: int): bool =
  cityId != onto and s.cities.includes(cityId) and s.cities.includes(onto)

pure def moveCity(s: WorldClock, cityId: int, onto: int, behind: bool): WorldClock =
  { cities: placedCity(s.cities, cityId, onto, behind) }

pure def stepMovePreservesSet(before: WorldClock, via: str, after: WorldClock): bool =
  via == "moveCity" implies (
    after.cities.every(c => before.cities.includes(c))
    and before.cities.every(c => after.cities.includes(c)))
```

### Reopening after a restart keeps the pinned cities as they were

```quint
pure def reopen(s: WorldClock): WorldClock = s
```

### Cities stay positive, unique, and bounded, and multiple cities and reordering are reachable

```quint
pure def alwaysCitiesUnique(s: WorldClock): bool = uniqueCities(s.cities)

pure def alwaysCitiesBounded(s: WorldClock): bool = s.cities.length() <= maxCities

pure def alwaysValidCityIds(s: WorldClock): bool = s.cities.every(c => c > 0)

pure def sometimesMultipleCities(s: WorldClock): bool = s.cities.length() >= 2

pure def sometimesReordered(s: WorldClock): bool = s.cities.length() >= 2 and s.cities.nthOr(0, 0) > s.cities.nthOr(1, 0)
```

### CLOCK_WORLD tells me the time in a city and pins, unpins and lists my world cities for me

The owner's agent offers `CLOCK_WORLD` to the owner alone, in the general
context. Telling the time in a city or a time zone, and listing the pinned
cities, read and change nothing. Adding and removing a city name it by its
catalogue id, its name or its time zone, and each files the receipt of its
effect on the world clock, as a debt until the keeper returns the proof of
the event it sends to this machine.

```quint
import agent.* from "../kinds/agent"
import actionInput as AI from "../core/actionInput"
type ClockWorldInput = TimeIn({ city: AI::MaybeText, timeZone: AI::MaybeText })
  | AddCity({ id: AI::MaybeInt, city: AI::MaybeText, timeZone: AI::MaybeText })
  | RemoveCity({ id: AI::MaybeInt, city: AI::MaybeText, timeZone: AI::MaybeText })
  | ListCities
pure val keeperKeepsNoProof = "the keeper sends this event and returns its snapshot, not the event's proof"
pure val clockWorld: Action = { name: "CLOCK_WORLD", contexts: Set(C::General), ownContexts: Set(), role: Z::Owner, via: Map(), machine: reflected, effects: [
  { name: "world.add_city", on: "AddCity", resource: "clock.world", binding: Unmodeled(keeperKeepsNoProof), commit: Durable },
  { name: "world.remove_city", on: "RemoveCity", resource: "clock.world", binding: Unmodeled(keeperKeepsNoProof), commit: Durable } ] }
```
