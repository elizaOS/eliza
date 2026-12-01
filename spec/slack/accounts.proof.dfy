// spec/slack/accounts.md, "A sign-in waits ten minutes for its code, and only a pending sign-in's code is exchanged, once"; spec/slack/accounts.md, "Only a user token connects a workspace, as one account per team"; spec/slack/accounts.md, "Signing out revokes the token, and a revoked or expired token ends its account"
lemma beginSignIn_ensures(s: SlackAccounts, nonce: int, at: int, callback: string)
  ensures (inv(s) ==> canBeginSignIn(s, nonce, at, callback) ==> alwaysSlackSpentSignInsStaySpent(beginSignIn(s, nonce, at, callback)))
  ensures (inv(s) ==> canBeginSignIn(s, nonce, at, callback) ==> alwaysSlackConnectedWorkspacesHoldACredential(beginSignIn(s, nonce, at, callback)))
  ensures (inv(s) ==> canBeginSignIn(s, nonce, at, callback) ==> stepSlackExchangesOnlyAPendingSignInOnce(s, beginSignIn(s, nonce, at, callback), []))
  ensures (inv(s) ==> canBeginSignIn(s, nonce, at, callback) ==> stepSlackConnectsOnlyByAUserGrant(s, "beginSignIn", beginSignIn(s, nonce, at, callback)))
  ensures (inv(s) ==> canBeginSignIn(s, nonce, at, callback) ==> stepSlackCredentialsOnlyGrow(s, beginSignIn(s, nonce, at, callback)))
  ensures (inv(s) ==> canBeginSignIn(s, nonce, at, callback) ==> stepSlackActionsLeaveWithTheLastWorkspace(s, beginSignIn(s, nonce, at, callback)))
{
  if inv(s) && canBeginSignIn(s, nonce, at, callback) {
    var after := beginSignIn(s, nonce, at, callback);
    forall n | n in after.waiting ensures !(n in after.spent) {
      ProofLib.FilterMember((n: int) => ((n in s.startOf) && (at < (s.startOf[n].at + slackSignInSeconds))), s.waiting, n);
      ProofLib.FilterMember((set_x: int) => !((set_x in slackLiveSignIns(s, at))), [nonce], n);
    }
    assert alwaysSlackSpentSignInsStaySpent(after);
  }
}

lemma codeReturned_ensures(s: SlackAccounts, nonce: int, at: int)
  ensures (inv(s) ==> canCodeReturned(s, nonce, at) ==> alwaysSlackSpentSignInsStaySpent(codeReturned(s, nonce, at).state))
  ensures (inv(s) ==> canCodeReturned(s, nonce, at) ==> alwaysSlackConnectedWorkspacesHoldACredential(codeReturned(s, nonce, at).state))
  ensures (inv(s) ==> canCodeReturned(s, nonce, at) ==> stepSlackExchangesOnlyAPendingSignInOnce(s, codeReturned(s, nonce, at).state, codeReturned(s, nonce, at).out))
  ensures (inv(s) ==> canCodeReturned(s, nonce, at) ==> stepSlackConnectsOnlyByAUserGrant(s, "codeReturned", codeReturned(s, nonce, at).state))
  ensures (inv(s) ==> canCodeReturned(s, nonce, at) ==> stepSlackCredentialsOnlyGrow(s, codeReturned(s, nonce, at).state))
  ensures (inv(s) ==> canCodeReturned(s, nonce, at) ==> stepSlackActionsLeaveWithTheLastWorkspace(s, codeReturned(s, nonce, at).state))
{
  if inv(s) && canCodeReturned(s, nonce, at) {
    var after := codeReturned(s, nonce, at).state;
    assert !(nonce in s.spent);
    ProofLib.FilterMember((set_x: int) => !((set_x in s.spent)), [nonce], nonce);
    ProofLib.FilterMember((set_x: int) => !((set_x in [nonce])), s.waiting, nonce);
    assert nonce in after.spent;
    assert !(nonce in after.waiting);
    forall x | x in after.exchanging ensures x in after.spent {
      ProofLib.FilterMember((set_x: int) => !((set_x in s.exchanging)), [nonce], x);
    }
    forall n | n in after.waiting ensures !(n in after.spent) {
      ProofLib.FilterMember((set_x: int) => !((set_x in [nonce])), s.waiting, n);
      ProofLib.FilterMember((set_x: int) => !((set_x in s.spent)), [nonce], n);
    }
    assert alwaysSlackSpentSignInsStaySpent(after);
  }
}

lemma exchangeFailed_ensures(s: SlackAccounts, nonce: int)
  ensures (inv(s) ==> canExchangeFailed(s, nonce) ==> alwaysSlackSpentSignInsStaySpent(exchangeFailed(s, nonce)))
  ensures (inv(s) ==> canExchangeFailed(s, nonce) ==> alwaysSlackConnectedWorkspacesHoldACredential(exchangeFailed(s, nonce)))
  ensures (inv(s) ==> canExchangeFailed(s, nonce) ==> stepSlackExchangesOnlyAPendingSignInOnce(s, exchangeFailed(s, nonce), []))
  ensures (inv(s) ==> canExchangeFailed(s, nonce) ==> stepSlackConnectsOnlyByAUserGrant(s, "exchangeFailed", exchangeFailed(s, nonce)))
  ensures (inv(s) ==> canExchangeFailed(s, nonce) ==> stepSlackCredentialsOnlyGrow(s, exchangeFailed(s, nonce)))
  ensures (inv(s) ==> canExchangeFailed(s, nonce) ==> stepSlackActionsLeaveWithTheLastWorkspace(s, exchangeFailed(s, nonce)))
{
  if inv(s) && canExchangeFailed(s, nonce) {
    var after := exchangeFailed(s, nonce);
    forall x | x in after.exchanging ensures x in after.spent {
      ProofLib.FilterMember((set_x: int) => !((set_x in [nonce])), s.exchanging, x);
    }
    assert alwaysSlackSpentSignInsStaySpent(after);
  }
}

lemma granted_ensures(s: SlackAccounts, nonce: int, team: int, user: int, kind: SlackTokenKind)
  ensures (inv(s) ==> canGranted(s, nonce, team, user, kind) ==> alwaysSlackSpentSignInsStaySpent(granted(s, nonce, team, user, kind)))
  ensures (inv(s) ==> canGranted(s, nonce, team, user, kind) ==> alwaysSlackConnectedWorkspacesHoldACredential(granted(s, nonce, team, user, kind)))
  ensures (inv(s) ==> canGranted(s, nonce, team, user, kind) ==> stepSlackExchangesOnlyAPendingSignInOnce(s, granted(s, nonce, team, user, kind), []))
  ensures (inv(s) ==> canGranted(s, nonce, team, user, kind) ==> stepSlackConnectsOnlyByAUserGrant(s, "granted", granted(s, nonce, team, user, kind)))
  ensures (inv(s) ==> canGranted(s, nonce, team, user, kind) ==> stepSlackCredentialsOnlyGrow(s, granted(s, nonce, team, user, kind)))
  ensures (inv(s) ==> canGranted(s, nonce, team, user, kind) ==> stepSlackActionsLeaveWithTheLastWorkspace(s, granted(s, nonce, team, user, kind)))
{
  if inv(s) && canGranted(s, nonce, team, user, kind) {
    var after := granted(s, nonce, team, user, kind);
    assert after.spent == s.spent;
    assert after.waiting == s.waiting;
    forall x | x in after.exchanging ensures x in after.spent {
      ProofLib.FilterMember((set_x: int) => !((set_x in [nonce])), s.exchanging, x);
      assert x in s.exchanging;
      assert x in s.spent;
    }
    forall t | t in after.teams ensures slackHolds(after, t) {
      ProofLib.FilterMember((set_x: int) => !((set_x in s.teams)), [team], t);
      if t != team {
        assert t in s.teams;
        assert slackHolds(s, t);
        assert after.credentialOf[t] == s.credentialOf[t];
        assert after.userOf[t] == s.userOf[t];
        assert after.credentialOf[t] <= after.credentials;
      } else {
        assert after.credentialOf[team] == s.credentials + 1;
        assert after.credentials == s.credentials + 1;
      }
    }
    assert alwaysSlackSpentSignInsStaySpent(after);
    assert alwaysSlackConnectedWorkspacesHoldACredential(after);
  }
}

lemma grantRefused_ensures(s: SlackAccounts, nonce: int, kind: SlackTokenKind)
  ensures (inv(s) ==> canGrantRefused(s, nonce, kind) ==> alwaysSlackSpentSignInsStaySpent(grantRefused(s, nonce, kind)))
  ensures (inv(s) ==> canGrantRefused(s, nonce, kind) ==> alwaysSlackConnectedWorkspacesHoldACredential(grantRefused(s, nonce, kind)))
  ensures (inv(s) ==> canGrantRefused(s, nonce, kind) ==> stepSlackExchangesOnlyAPendingSignInOnce(s, grantRefused(s, nonce, kind), []))
  ensures (inv(s) ==> canGrantRefused(s, nonce, kind) ==> stepSlackConnectsOnlyByAUserGrant(s, "grantRefused", grantRefused(s, nonce, kind)))
  ensures (inv(s) ==> canGrantRefused(s, nonce, kind) ==> stepSlackCredentialsOnlyGrow(s, grantRefused(s, nonce, kind)))
  ensures (inv(s) ==> canGrantRefused(s, nonce, kind) ==> stepSlackActionsLeaveWithTheLastWorkspace(s, grantRefused(s, nonce, kind)))
{
  if inv(s) && canGrantRefused(s, nonce, kind) {
    var after := grantRefused(s, nonce, kind);
    forall x | x in after.exchanging ensures x in after.spent {
      ProofLib.FilterMember((set_x: int) => !((set_x in [nonce])), s.exchanging, x);
    }
    assert alwaysSlackSpentSignInsStaySpent(after);
  }
}

lemma signOut_ensures(s: SlackAccounts, team: int, credential: int)
  ensures (inv(s) ==> canSignOut(s, team, credential) ==> alwaysSlackSpentSignInsStaySpent(signOut(s, team, credential).state))
  ensures (inv(s) ==> canSignOut(s, team, credential) ==> alwaysSlackConnectedWorkspacesHoldACredential(signOut(s, team, credential).state))
  ensures (inv(s) ==> canSignOut(s, team, credential) ==> stepSlackExchangesOnlyAPendingSignInOnce(s, signOut(s, team, credential).state, signOut(s, team, credential).out))
  ensures (inv(s) ==> canSignOut(s, team, credential) ==> stepSlackConnectsOnlyByAUserGrant(s, "signOut", signOut(s, team, credential).state))
  ensures (inv(s) ==> canSignOut(s, team, credential) ==> stepSlackCredentialsOnlyGrow(s, signOut(s, team, credential).state))
  ensures (inv(s) ==> canSignOut(s, team, credential) ==> stepSlackActionsLeaveWithTheLastWorkspace(s, signOut(s, team, credential).state))
{
  if inv(s) && canSignOut(s, team, credential) {
    var after := signOut(s, team, credential).state;
    ProofLib.FilterMember((set_x: int) => !((set_x in [team])), s.teams, team);
    forall t | t in after.teams ensures t in s.teams && slackHolds(after, t) {
      ProofLib.FilterMember((set_x: int) => !((set_x in [team])), s.teams, t);
      assert slackHolds(s, t);
    }
    assert alwaysSlackConnectedWorkspacesHoldACredential(after);
  }
}

lemma credentialEnded_ensures(s: SlackAccounts, team: int, credential: int)
  ensures (inv(s) ==> canCredentialEnded(s, team, credential) ==> alwaysSlackSpentSignInsStaySpent(credentialEnded(s, team, credential)))
  ensures (inv(s) ==> canCredentialEnded(s, team, credential) ==> alwaysSlackConnectedWorkspacesHoldACredential(credentialEnded(s, team, credential)))
  ensures (inv(s) ==> canCredentialEnded(s, team, credential) ==> stepSlackExchangesOnlyAPendingSignInOnce(s, credentialEnded(s, team, credential), []))
  ensures (inv(s) ==> canCredentialEnded(s, team, credential) ==> stepSlackConnectsOnlyByAUserGrant(s, "credentialEnded", credentialEnded(s, team, credential)))
  ensures (inv(s) ==> canCredentialEnded(s, team, credential) ==> stepSlackCredentialsOnlyGrow(s, credentialEnded(s, team, credential)))
  ensures (inv(s) ==> canCredentialEnded(s, team, credential) ==> stepSlackActionsLeaveWithTheLastWorkspace(s, credentialEnded(s, team, credential)))
{
  if inv(s) && canCredentialEnded(s, team, credential) {
    var after := credentialEnded(s, team, credential);
    forall t | t in after.teams ensures t in s.teams && slackHolds(after, t) {
      ProofLib.FilterMember((set_x: int) => !((set_x in [team])), s.teams, t);
      assert slackHolds(s, t);
    }
    assert alwaysSlackConnectedWorkspacesHoldACredential(after);
  }
}
