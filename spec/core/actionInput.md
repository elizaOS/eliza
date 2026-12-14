# Action input

The values an action's input may leave out, for the specs that declare an
action's input (`<Name>Input`) beside an instance of the
[agent kind](../kinds/agent.md).

## Story: Leave out what an action does not need

> As the planner, I want an action's optional fields typed as absent or
> present, so that a field I leave out means absent and never a value I did
> not choose.

### An optional field of an action's input is absent or holds a value

A field the model may omit is a `Maybe…`, never required of it. A default the
spec states for one is a `pure val` of the spec that reads it. A list the
model may leave out is a `MaybeTexts`, so that leaving it out and giving an
empty list stay two answers. An action may tell the adapter to preserve a
provided empty or invalid text value as present so its own validation can
refuse it. Leaving that field out still produces `NoText`. An action that
accepts empty text as a value can instead declare `allowEmptyText`. Its
adapter preserves the empty string and rejects a supplied null or non-string
before the action runs. This lets an edit remove matched text without
interpreting a malformed replacement as a deletion.

```quint
type MaybeInt = NoInt | SomeInt({ given: int })
type MaybeText = NoText | SomeText({ given: str })
type MaybeFlag = NoFlag | SomeFlag({ given: bool })
type MaybeTexts = NoTexts | SomeTexts({ given: List[str] })
```
