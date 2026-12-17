# Confirmation replies

Source: `utils/confirmation.ts`. The tokenizer must retain the source's English, Spanish, French, German, Korean, Chinese, Japanese, Portuguese, Russian and Turkish word-boundary behavior, including scripts without spaces, and must read affirmative and refusal symbols as well as words.

## Story: Settle an explicit confirmation from the user's reply

> As a user, I want a refusal anywhere in my reply to cancel a pending
> destructive operation, so that nothing destructive runs on an ambiguous
> answer.

### A refusal overrides an initial affirmative and an unclear reply stays pending

The input adapter identifies affirmative-prefix and refusal-token evidence from the actual message. Only a pending request can consume an answer. The caller remains responsible for binding the reply to its owner and pending operation. A symbol on its own is an affirmative answer, but a symbol beside words that do not affirm settles nothing. An acknowledging thanks, such as "ok thanks", "alright thanks" or "all right thanks", stays pending, as does a question, including a Chinese question particle (吗, 么 or 呢) with no question mark. "Correct", "allow" and "allowed" affirm only as the whole answer, apart from thanks or please, so "allow me to check first" and "correct me if I am wrong" settle nothing.

An unclear reply changes nothing, so it is not an event. Weak fairness assumes
that the user eventually supplies a clear reply; an unlimited succession of
unclear replies or silence does not satisfy that assumption.

```quint
type ConfirmationStatus = Waiting | Confirmed | Declined
type Confirmation = { status: ConfirmationStatus, refusal: bool, affirmative: bool }
pure val initial: Confirmation = { status: Waiting, refusal: false, affirmative: false }
pure def canAnswerClear(c: Confirmation, refusal: bool, affirmative: bool): bool = c.status == Waiting and (refusal or affirmative)
pure def answerClear(c: Confirmation, refusal: bool, affirmative: bool): Confirmation = { status: if (refusal) Declined else Confirmed, refusal: refusal, affirmative: affirmative }
pure def alwaysRefusalWins(c: Confirmation): bool = c.refusal implies c.status == Declined
pure def alwaysConfirmationHasEvidence(c: Confirmation): bool = c.status == Confirmed implies c.affirmative and not(c.refusal)
pure def alwaysUnclearStaysPending(c: Confirmation): bool = not(c.refusal) and not(c.affirmative) implies c.status == Waiting
pure def sometimesAffirmativeConfirmed(c: Confirmation): bool = c.status == Confirmed
pure def sometimesRefusalDeclined(c: Confirmation): bool = c.status == Declined
pure val fair_answerClear = "weak"
pure def leadsToClearReplySettles(c: Confirmation, later: Confirmation): bool = c.status == Waiting implies later.status != Waiting
```
