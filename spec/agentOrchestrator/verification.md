# Completion verification, evidence gates, and fast-eval routing

This specification defines pure verification rules for acceptance-criteria refinement, sentence-end file path mining, pre-commit diff review gates, and multi-model fast-eval routing (including Cerebras).

## Story: Verify subagent deliverables against concrete evidence and route fast evaluations cleanly

> As an owner, I want the commit gate to reject leaked secrets and oversized diffs, preserve paths mentioned at the end of sentences, and route bounded verification checks to fast low-latency evaluators.

### Sentence-end punctuation keeps named files while longer names are never truncated

Mining file paths from a completion summary or stdout trims trailing sentence punctuation without truncating a longer filename that shares a prefix with an existing file.

```quint
type PathFollower = FollowEnd | FollowSpace | FollowNewline | FollowCloseParen | FollowCloseQuote | FollowNameChars
pure def sentencePathMatchesFile(follower: PathFollower): bool =
  follower != FollowNameChars
pure def lawSentencePunctuationPreservesFile(follower: PathFollower): bool =
  (follower != FollowNameChars) implies sentencePathMatchesFile(follower)
pure def lawLongerFileNameNotMatched(follower: PathFollower): bool =
  (follower == FollowNameChars) implies not(sentencePathMatchesFile(follower))
```

### Diff secrets, critical findings and oversized diffs block a commit, and refined criteria keep a floor

Verification measures tracked and untracked changes relative to the assigned workspace, including a subdirectory of a larger repository. The baseline, changed paths and diff all use that same scope. A native session coordinating a single lane keeps its initial Git baseline across corrective prompts in the same generation. A correction to the same file remains visible to verification. Paths that already held owner changes at the start are excluded. An unavailable baseline supplies no evidence of a clean workspace. Before a workspace commit, any secret-leak finding, critical diff finding, or oversized diff (`overSizeLimit`) in the staged diff blocks the commit, so nothing reaches a push or pull request. Refined acceptance criteria drop invented unnamed-file checks and maintain a floor of at least three concrete criteria.

The workspace shell checks the staged tree against the last reviewed commit, starting at the provisioned revision. A push names that reviewed commit and the provisioned branch explicitly. During the workspace session, retrying an unfinished submission on a clean checkout reuses its commit only while the branch, revision, destination and push-only or pull-request choice still match. A pull request retry must preserve its base branch, draft status, title and body. A completed submission leaves no retry pending. New edits require a new review.

```quint
type GateOutcome = GatePass | GateBlock
pure def evaluateDiffReviewGate(secretFindings: int, criticalFindings: int, overSizeLimit: bool): GateOutcome =
  if (secretFindings > 0 or criticalFindings > 0 or overSizeLimit) GateBlock else GatePass
pure def refinedCriteriaCount(keptTemplate: int, goalChecks: int, fallbackFloor: int): int =
  if (keptTemplate + goalChecks >= fallbackFloor) keptTemplate + goalChecks else fallbackFloor
pure def lawDiffSecretAlwaysBlocks(secretFindings: int, criticalFindings: int, overSizeLimit: bool): bool =
  (secretFindings > 0) implies evaluateDiffReviewGate(secretFindings, criticalFindings, overSizeLimit) == GateBlock
pure def lawRefinedCriteriaMeetsFloor(keptTemplate: int, goalChecks: int): bool =
  refinedCriteriaCount(keptTemplate, goalChecks, 3) >= 3
```

### Bounded verification and classification tasks route to fast low-latency evaluators

Fast code verification, diff scoring, stall detection, and compact summarization route to the fast-eval lane (Cerebras when configured, else `TEXT_SMALL`), while complex multi-file planning and architecture route to the frontier planner (`TEXT_LARGE`). The evaluator forwards an explicit caller completion limit when present.

```quint
type EvalTaskKind = EvalDiffCheck | EvalAcceptanceJudge | EvalStallClassify | EvalDigestSummary | EvalArchitecturePlan | EvalComplexDebug
type EvalModelLane = LaneCerebrasFast | LaneTextSmall | LaneTextLarge
pure def selectEvalModelLane(kind: EvalTaskKind, cerebrasAvailable: bool): EvalModelLane = match kind {
  | EvalArchitecturePlan => LaneTextLarge
  | EvalComplexDebug => LaneTextLarge
  | EvalDiffCheck => if (cerebrasAvailable) LaneCerebrasFast else LaneTextSmall
  | EvalAcceptanceJudge => if (cerebrasAvailable) LaneCerebrasFast else LaneTextSmall
  | EvalStallClassify => if (cerebrasAvailable) LaneCerebrasFast else LaneTextSmall
  | EvalDigestSummary => if (cerebrasAvailable) LaneCerebrasFast else LaneTextSmall
}
pure def lawFastEvalUsesCerebrasWhenAvailable(kind: EvalTaskKind): bool =
  (kind == EvalDiffCheck or kind == EvalAcceptanceJudge or kind == EvalStallClassify or kind == EvalDigestSummary) implies
    selectEvalModelLane(kind, true) == LaneCerebrasFast
pure def lawArchitectureAlwaysUsesLargePlanner(cerebrasAvailable: bool): bool =
  selectEvalModelLane(EvalArchitecturePlan, cerebrasAvailable) == LaneTextLarge
```
