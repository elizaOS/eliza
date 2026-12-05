# Setting

A setting a package reads from its agent's runtime, as a kind. The package
whose spec declares an instance owns that key: it says whether the key holds a
credential, which other names it is also configured under, and whether the
process environment may supply it when the agent's own layers hold none. Core
seals every key an instance declares secret, so the runtime never reads it as
text; the owner takes it in through its own Schema and lets it out only through
its own `declassifyTo<Sink>` functions in an egress module
([Runtime settings](../core/settings.md)).

## A setting

### A setting is a key, its aliases, whether it is a credential and whether the process may supply it

`aliases` are read, in order, after `key`. A credential is `secret`: the
runtime never reads it as text, and its owner's input type for it is a
`Secret…`. `fromProcess` lets the process environment supply a value that no
layer of the agent holds.

```quint
type Setting = { key: str, aliases: List[str], secret: bool, fromProcess: bool }
pure def names(x: Setting): Set[str] = x.aliases.foldl(Set(x.key), (s, a) => s.union(Set(a)))
```

### A setting names its key

```quint
pure def wfKeyNamed(x: Setting): Set[str] = if (x.key == "") Set("key") else Set()
```

### An alias is neither empty nor the key itself

```quint
pure def wfAliasesDistinct(x: Setting): Set[str] = x.aliases.foldl(Set(), (p, a) => if (a == x.key or a == "") p.union(Set(a)) else p)
```

### Every name is declared by one setting of the project

Two packages that declared one key would disagree on who owns it and whether
it is sealed; a public declaration could then unseal another package's
credential.

```quint
pure def wfAllOneDeclaration(xs: List[Setting]): Set[str] =
  xs.foldl(Set(), (s, x) => s.union(names(x))).filter(n => xs.select(x => names(x).contains(n)).length() > 1)
```
