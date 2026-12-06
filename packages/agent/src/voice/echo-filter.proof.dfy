// spec/agent/voice/session.md, "Filler, sound annotations and the assistant's own echo are never a turn"
lemma overlapPercent_ensures(count: int, words: int)
  requires (0 <= count)
  requires (count <= words)
  ensures (0 <= overlapPercent(count, words))
  ensures (overlapPercent(count, words) <= 100)
  ensures ((words > 0) ==> forall threshold: int :: ((overlapPercent(count, words) >= threshold) == ((count * 100) >= (threshold * words))))
{
  hide *;
  reveal overlapPercent, JSFloorDiv;
  if words > 0 {
    var numerator := count * 100;
    assert overlapPercent(count, words) == numerator / words;
    EchoOverlapThreshold(numerator, words, 0);
    EchoOverlapThreshold(numerator, words, 101);
    forall threshold: int
      ensures (overlapPercent(count, words) >= threshold) == (numerator >= threshold * words)
    {
      EchoOverlapThreshold(numerator, words, threshold);
    }
  }
}

lemma MulLe(a: int, b: int, c: int)
  requires a <= b
  requires c > 0
  ensures a * c <= b * c
  decreases b - a
{
  hide *;
  if a < b {
    MulLe(a, b - 1, c);
    calc {
      a * c;
      <= (b - 1) * c;
      <= (b - 1) * c + c;
      == b * c;
    }
  }
}

lemma EchoOverlapThreshold(numerator: int, words: int, threshold: int)
  requires words > 0
  ensures (numerator / words >= threshold) == (numerator >= threshold * words)
{
  hide *;
  var quotient := numerator / words;
  var remainder := numerator % words;
  assert numerator == quotient * words + remainder;
  assert 0 <= remainder < words;
  if quotient >= threshold {
    MulLe(threshold, quotient, words);
  } else {
    MulLe(quotient + 1, threshold, words);
    calc {
      numerator;
      == quotient * words + remainder;
      < quotient * words + words;
      == (quotient + 1) * words;
      <= threshold * words;
    }
  }
}
