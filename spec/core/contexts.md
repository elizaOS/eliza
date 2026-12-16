# Contexts

The first-party contexts an action, provider or evaluator is offered in. A
plugin may name a context of its own beside them; the
[context registry](./contextRegistry.md) resolves both.

## Story: Offer a component in the contexts it serves

> As a plugin author, I want one closed list of the first-party contexts, so
> that a component names a context the planner knows and the list I read is
> every context there is.

### The first-party contexts are one closed list

Each context's wire id is its name in snake case: `ScreenTime` is
`screen_time`. Every context appears in the list exactly once, in the order
the catalogue reads it.

```quint
type Context = Simple | General | Memory | Documents | Knowledge | Research | Web | Browser | Code | Files | Terminal
  | Email | Calendar | Contacts | Tasks | Goals | Todos | Productivity | Health | ScreenTime | Subscriptions | Finance
  | Payments | Wallet | Crypto | Messaging | Phone | Social | SocialPosting | Media | Automation | Connectors | Settings
  | Character | Secrets | Admin | System | State | World | Game | AgentInternal
pure val contexts: List[Context] = [Simple, General, Memory, Documents, Knowledge, Research, Web, Browser, Code, Files, Terminal,
  Email, Calendar, Contacts, Tasks, Goals, Todos, Productivity, Health, ScreenTime, Subscriptions, Finance,
  Payments, Wallet, Crypto, Messaging, Phone, Social, SocialPosting, Media, Automation, Connectors, Settings,
  Character, Secrets, Admin, System, State, World, Game, AgentInternal]
pure def listedTimes(context: Context): int = contexts.foldl(0, (count, listed) => if (listed == context) count + 1 else count)
pure def lawEveryContextIsListedOnce(context: Context): bool = listedTimes(context) == 1
```
