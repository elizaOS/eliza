// spec/slack/screen.md, "The screen shows only a connected workspace, and a thread only inside an open conversation"; spec/slack/screen.md, "A shown workspace can be chosen, and choosing one lists its conversations from the start"
lemma workspaceShown_ensures(s: SlackScreen, workspace: int)
  ensures (inv(s) ==> canWorkspaceShown(s, workspace) ==> alwaysSlackScreenShowsAConnectedWorkspace(workspaceShown(s, workspace).state))
  ensures (inv(s) ==> canWorkspaceShown(s, workspace) ==> stepSlackScreenReadsCarryANewTicket(s, workspaceShown(s, workspace).state, workspaceShown(s, workspace).out))
{
  if inv(s) && canWorkspaceShown(s, workspace) {
    var after := workspaceShown(s, workspace).state;
    ProofLib.FilterMember((set_x: int) => !((set_x in s.workspaces)), [workspace], workspace);
    assert workspace in after.workspaces;
    forall w | w in after.workspaces ensures w > 0 {
      ProofLib.FilterMember((set_x: int) => !((set_x in s.workspaces)), [workspace], w);
    }
    assert alwaysSlackScreenShowsAConnectedWorkspace(after);
  }
}

lemma workspaceGone_ensures(s: SlackScreen, workspace: int)
  ensures (inv(s) ==> canWorkspaceGone(s, workspace) ==> alwaysSlackScreenShowsAConnectedWorkspace(workspaceGone(s, workspace)))
  ensures (inv(s) ==> canWorkspaceGone(s, workspace) ==> stepSlackScreenReadsCarryANewTicket(s, workspaceGone(s, workspace), []))
{
  if inv(s) && canWorkspaceGone(s, workspace) {
    var after := workspaceGone(s, workspace);
    ProofLib.FilterMember((set_x: int) => !((set_x in [workspace])), s.workspaces, s.workspace);
    forall w | w in after.workspaces ensures w > 0 {
      ProofLib.FilterMember((set_x: int) => !((set_x in [workspace])), s.workspaces, w);
    }
    assert alwaysSlackScreenShowsAConnectedWorkspace(after);
  }
}

lemma chooseWorkspace_ensures(s: SlackScreen, workspace: int)
  ensures (inv(s) ==> canChooseWorkspace(s, workspace) ==> alwaysSlackScreenShowsAConnectedWorkspace(chooseWorkspace(s, workspace).state))
  ensures (inv(s) ==> canChooseWorkspace(s, workspace) ==> stepSlackScreenReadsCarryANewTicket(s, chooseWorkspace(s, workspace).state, chooseWorkspace(s, workspace).out))
{
  if inv(s) && canChooseWorkspace(s, workspace) {
    var after := chooseWorkspace(s, workspace).state;
    assert workspace > 0;
    assert alwaysSlackScreenShowsAConnectedWorkspace(after);
  }
}
