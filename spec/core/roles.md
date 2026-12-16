# Roles

The roles a caller resolves to and the role names a gate is written in, shared
by every spec that gates on a caller's role. [Authorization](./authorization.md)
decides reads, role changes and role gates with them.

## Story: Rank callers the same way at every gate

> As an owner or administrator, I want every gate to rank a caller's role the
> same way, so that a role never passes one gate and fails another that asks
> for the same rank.

### Resolved roles rank from guest to owner

A caller resolves to one role. Guest, user, administrator and owner rank one
to four, and they are the roles a gate can name. An unresolved caller, the
agent and the runtime rank zero.

```quint
type Role = Unresolved | Guest | User | Admin | Owner | Agent | Runtime
pure def rank(role: Role): int = if (role == Owner) 4 else if (role == Admin) 3 else if (role == User) 2 else if (role == Guest) 1 else 0
pure val gateRoles = Set(Guest, User, Admin, Owner)
pure def lawGateRolesAreTheRankedRoles(role: Role): bool = gateRoles.contains(role) iff rank(role) > 0
```

### Gate role names map USER to MEMBER and rank unknown names zero

Gate names are separate from resolved world roles. The host supplies the
exact result of `String(value).trim().toUpperCase()`; the pure policy maps
USER to MEMBER. Custom and empty names retain their membership identity
and rank zero. A normalized blank name is a real member, so `Set("")` is
different from an empty set. Missing, NONE, custom and blank minimum names
all require rank zero.

```quint
pure def gateRoleKey(name: str): str = if (name == "USER") "MEMBER" else name
pure def gateRoleRank(name: str): int = {
  val key = gateRoleKey(name)
  if (key == "OWNER") 4 else if (key == "ADMIN") 3 else if (key == "MEMBER") 2 else if (key == "GUEST") 1 else 0
}
pure def gateRoleNames(names: Set[str]): Set[str] = names.map(name => gateRoleKey(name))
pure val nameValues = Set("", "NONE", "USER", "MEMBER", "OWNER", "CUSTOM", "AUDITOR")
pure def lawGateRoleAliasIsIdempotent(name: str): bool = gateRoleKey(gateRoleKey(name)) == gateRoleKey(name)
pure def lawGateRoleRankIsBounded(name: str): bool = gateRoleRank(name) >= 0 and gateRoleRank(name) <= 4
pure def lawUnknownGateRoleRetainsNameAndZeroRank(name: str): bool =
  not(Set("OWNER", "ADMIN", "USER", "MEMBER", "GUEST").contains(name)) implies gateRoleKey(name) == name and gateRoleRank(name) == 0
pure def lawGateUserAndMemberHaveOneIdentity(name: str): bool =
  name == "USER" or name == "MEMBER" implies gateRoleKey(name) == "MEMBER" and gateRoleRank(name) == 2
```
