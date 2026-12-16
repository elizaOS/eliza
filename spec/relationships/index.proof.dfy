lemma SameEdgeEq(a: GraphEdge, b: GraphEdge)
  ensures sameEdge(a, b) <==> a == b
{
}

lemma AlwaysDistinctFilter(s: RelationshipGraph)
  ensures alwaysEdgesAreDistinct(s) == !((exists e :: e in s.edges && !((|ProofLib.Filter((o: GraphEdge) => sameEdge(o, e), s.edges)| == 1))))
{
}

lemma DistinctFromAlwaysDistinct(s: RelationshipGraph)
  requires alwaysEdgesAreDistinct(s)
  ensures ProofLib.Distinct(s.edges)
{
  AlwaysDistinctFilter(s);
  forall i, j | 0 <= i < j < |s.edges|
    ensures s.edges[i] != s.edges[j]
  {
    if s.edges[i] == s.edges[j] {
      var e := s.edges[i];
      assert e in s.edges;
      SameEdgeEq(s.edges[i], e);
      SameEdgeEq(s.edges[j], e);
      ProofLib.FilterTwo((o: GraphEdge) => sameEdge(o, e), s.edges, i, j);
      assert |ProofLib.Filter((o: GraphEdge) => sameEdge(o, e), s.edges)| >= 2;
    }
  }
}

lemma AlwaysDistinctFromDistinct(s: RelationshipGraph)
  requires ProofLib.Distinct(s.edges)
  ensures alwaysEdgesAreDistinct(s)
{
  AlwaysDistinctFilter(s);
  forall e | e in s.edges
    ensures |ProofLib.Filter((o: GraphEdge) => sameEdge(o, e), s.edges)| == 1
  {
    forall x ensures sameEdge(x, e) == (x == e) { SameEdgeEq(x, e); }
    ProofLib.FilterDistinctCountOne((o: GraphEdge) => sameEdge(o, e), s.edges, e);
  }
}

lemma CleanMergedFilterLink(edges: seq<GraphEdge>, tenant: string, targetId: string, sourceIds: seq<string>, mapped: seq<GraphEdge>, p: GraphEdge -> bool)
  requires |mapped| == |edges|
  requires forall i :: 0 <= i < |edges| ==> mapped[i] == redirectMergedEdge(edges[i], tenant, targetId, sourceIds)
  requires forall e :: p(e) == ((e.edgeSpace != tenant) || (e.fromId != e.toId))
  ensures cleanMergedEdges(edges, tenant, targetId, sourceIds) == dedupEdges(ProofLib.Filter(p, mapped))
{
  var raw := seq(|edges|, i_map requires 0 <= i_map < |edges| => var e := edges[i_map]; redirectMergedEdge(e, tenant, targetId, sourceIds));
  assert raw == mapped;
  ProofLib.FilterSamePredicate((e: GraphEdge) => ((e.edgeSpace != tenant) || (e.fromId != e.toId)), p, raw);
}

lemma DedupStepEq(acc: seq<GraphEdge>, y: GraphEdge)
  ensures (exists x :: x in acc && sameEdge(x, y)) <==> (y in acc)
{
  if y in acc {
    SameEdgeEq(y, y);
  }
  if exists x :: x in acc && sameEdge(x, y) {
    var x :| x in acc && sameEdge(x, y);
    SameEdgeEq(x, y);
  }
}

lemma DedupEdgesProps(xs: seq<GraphEdge>)
  ensures ProofLib.Distinct(dedupEdges(xs))
  ensures forall e :: e in dedupEdges(xs) ==> e in xs
{
  var f := (acc: seq<GraphEdge>, e: GraphEdge) => (if (exists x :: x in acc && sameEdge(x, e)) then acc else (acc + [e]));
  forall a: seq<GraphEdge>, y: GraphEdge
    ensures f(a, y) == (if y in a then a else a + [y])
  {
    DedupStepEq(a, y);
  }
  ProofLib.FoldLeftDedupDistinct(f, [], xs);
  forall e | e in dedupEdges(xs)
    ensures e in xs
  {
    ProofLib.FoldLeftDedupMember(f, [], xs, e);
  }
}

lemma addRelationship_ensures(s: RelationshipGraph, edge: GraphEdge)
  ensures (inv(s) ==> canAddRelationship(s, edge) ==> alwaysNoSelfEdges(addRelationship(s, edge)))
  ensures (inv(s) ==> canAddRelationship(s, edge) ==> alwaysRevisionIsNonNegative(addRelationship(s, edge)))
  ensures (inv(s) ==> canAddRelationship(s, edge) ==> alwaysEdgesAreDistinct(addRelationship(s, edge)))
  ensures (inv(s) ==> canAddRelationship(s, edge) ==> stepRevisionAdvancesOnEveryMutation(s, addRelationship(s, edge)))
{
  if inv(s) && canAddRelationship(s, edge) {
    DistinctFromAlwaysDistinct(s);
    var after := addRelationship(s, edge);
    assert !(edge in s.edges) by {
      if edge in s.edges {
        SameEdgeEq(edge, edge);
        assert hasEdge(s.edges, edge);
      }
    }
    assert ProofLib.Distinct(after.edges);
    AlwaysDistinctFromDistinct(after);
  }
}

lemma mergeGraphEntities_ensures(s: RelationshipGraph, tenant: string, targetId: string, sourceIds: seq<string>)
  ensures (inv(s) ==> canMergeGraphEntities(s, tenant, targetId, sourceIds) ==> alwaysNoSelfEdges(mergeGraphEntities(s, tenant, targetId, sourceIds)))
  ensures (inv(s) ==> canMergeGraphEntities(s, tenant, targetId, sourceIds) ==> alwaysRevisionIsNonNegative(mergeGraphEntities(s, tenant, targetId, sourceIds)))
  ensures (inv(s) ==> canMergeGraphEntities(s, tenant, targetId, sourceIds) ==> alwaysEdgesAreDistinct(mergeGraphEntities(s, tenant, targetId, sourceIds)))
  ensures (inv(s) ==> canMergeGraphEntities(s, tenant, targetId, sourceIds) ==> stepRevisionAdvancesOnEveryMutation(s, mergeGraphEntities(s, tenant, targetId, sourceIds)))
{
  if inv(s) && canMergeGraphEntities(s, tenant, targetId, sourceIds) {
    var after := mergeGraphEntities(s, tenant, targetId, sourceIds);
    var mapped := seq(|s.edges|, i_map requires 0 <= i_map < |s.edges| => var e := s.edges[i_map]; redirectMergedEdge(e, tenant, targetId, sourceIds));
    var p := (e: GraphEdge) => ((e.edgeSpace != tenant) || (e.fromId != e.toId));
    var filtered := ProofLib.Filter(p, mapped);
    CleanMergedFilterLink(s.edges, tenant, targetId, sourceIds, mapped, p);
    assert after.edges == dedupEdges(filtered);
    DedupEdgesProps(filtered);
    assert ProofLib.Distinct(after.edges);
    AlwaysDistinctFromDistinct(after);
    forall e | e in after.edges
      ensures e.fromId != e.toId
    {
      assert e in filtered;
      ProofLib.FilterMember(p, mapped, e);
      if e.edgeSpace != tenant {
        var idx :| 0 <= idx < |mapped| && mapped[idx] == e;
        var orig := s.edges[idx];
        assert orig in s.edges;
        assert orig.edgeSpace != tenant;
        assert orig.fromId != orig.toId;
      }
    }
  }
}
