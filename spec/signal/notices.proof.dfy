lemma arrived_ensures(s: Notices, point: int, incoming: Incoming, now: int)
  ensures (inv(s) ==> canArrived(s, point, incoming, now) ==> alwaysNoticesConsistent(arrived(s, point, incoming, now).state))
  ensures (inv(s) ==> canArrived(s, point, incoming, now) ==> stepNoNoticeBeforeBaselineOrSuppressed(s, "arrived", arrived(s, point, incoming, now).state, arrived(s, point, incoming, now).out))
  ensures (inv(s) ==> canArrived(s, point, incoming, now) ==> stepReadingWithdrawsNotices(s, "arrived", arrived(s, point, incoming, now).state, arrived(s, point, incoming, now).out))
  ensures (inv(s) ==> canArrived(s, point, incoming, now) ==> stepSignOutWithdrawsAll(s, "arrived", arrived(s, point, incoming, now).state, arrived(s, point, incoming, now).out))
{
  if inv(s) && canArrived(s, point, incoming, now) {
    var after := arrived(s, point, incoming, now).state;
    var front := openChat(s, now);
    ProofLib.FilterMember((set_x: string) => !((set_x in s.upChats)), [incoming.chat], incoming.chat);
    ProofLib.FilterMember((set_x: string) => !((set_x in s.upChats)), [incoming.chat], front);
    assert front == "" || front == s.frontChat;
    assert after.frontChat == front;
    if mayNotify(s, incoming, now) && !(incoming.chat in s.muted) && !(incoming.chat in s.archived) && !(incoming.chat in s.blocked) {
      assert front != incoming.chat;
      assert incoming.chat in after.upChats;
      assert front != "" ==> !(front in after.upChats);
    } else {
      assert after.upChats == s.upChats;
    }
  }
}

lemma chatRead_ensures(s: Notices, chat: string)
  ensures (inv(s) ==> canChatRead(s, chat) ==> alwaysNoticesConsistent(chatRead(s, chat).state))
  ensures (inv(s) ==> canChatRead(s, chat) ==> stepNoNoticeBeforeBaselineOrSuppressed(s, "chatRead", chatRead(s, chat).state, chatRead(s, chat).out))
  ensures (inv(s) ==> canChatRead(s, chat) ==> stepReadingWithdrawsNotices(s, "chatRead", chatRead(s, chat).state, chatRead(s, chat).out))
  ensures (inv(s) ==> canChatRead(s, chat) ==> stepSignOutWithdrawsAll(s, "chatRead", chatRead(s, chat).state, chatRead(s, chat).out))
{
  if inv(s) && canChatRead(s, chat) {
    ProofLib.FilterMember((set_x: string) => !((set_x in [chat])), s.upChats, s.frontChat);
    ProofLib.FilterMember((set_x: string) => !((set_x in [chat])), s.upChats, chat);
    if |s.upChats| == 0 {
      ProofLib.FilterNil((set_x: string) => !((set_x in [chat])), s.upChats);
    }
  }
}
