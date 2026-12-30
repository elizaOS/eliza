// spec/network/index.md, "A stated weekday or day of the month is read on the member's own calendar"
lemma NetworkRemNonNeg(a: int)
  requires a >= 0
  ensures remainder_network(a, 7) == a % 7
  ensures 0 <= remainder_network(a, 7) < 7
{
  assert quotient_network(a, 7) == a / 7;
}

lemma lawABareWeekdayComesWithinAWeek_ensures(today: int, weekday: int)
  ensures (lawABareWeekdayComesWithinAWeek(today, weekday) == true)
{
  if today >= 0 && 0 <= weekday <= 6 {
    NetworkRemNonNeg(today + 4);
    var w := networkWeekday(today);
    var q := (today + 4) / 7;
    assert today + 4 == 7 * q + w;
    var diff := (weekday - w) + 7;
    NetworkRemNonNeg(diff);
    var d := remainder_network(diff, 7);
    if d == 0 {
      assert w == weekday;
      NetworkRemNonNeg(today + 7 + 4);
      assert today + 7 + 4 == 7 * (q + 1) + weekday;
    } else if weekday > w {
      assert d == weekday - w;
      NetworkRemNonNeg(today + d + 4);
      assert today + d + 4 == 7 * q + weekday;
    } else {
      assert d == weekday - w + 7;
      NetworkRemNonNeg(today + d + 4);
      assert today + d + 4 == 7 * (q + 1) + weekday;
    }
  }
}

lemma NetworkRemainderOfNatural(a: int, b: int)
  requires a >= 0 && b > 0
  ensures remainder_network(a, b) == a % b
{
  assert quotient_network(a, b) == a / b;
}

lemma NetworkLeapYearOfNatural(year: int)
  requires year >= 0
  ensures networkLeapYear(year) == ((year % 4 == 0 && year % 100 != 0) || year % 400 == 0)
{
  NetworkRemainderOfNatural(year, 4);
  NetworkRemainderOfNatural(year, 100);
  NetworkRemainderOfNatural(year, 400);
}

lemma NetworkNextFourthYear(year: int, fourth: int)
  requires year >= 0
  requires fourth == year + remainder_network(4 - remainder_network(year, 4), 4)
  ensures year <= fourth <= year + 3 && fourth % 4 == 0
{
  NetworkRemainderOfNatural(year, 4);
  NetworkRemainderOfNatural(4 - year % 4, 4);
  var quarter := year / 4;
  if year % 4 == 0 {
    assert fourth == 4 * quarter;
  } else {
    assert fourth == 4 * (quarter + 1);
  }
}

lemma NetworkYearAfterACenturyIsLeap(fourth: int)
  requires fourth >= 0 && fourth % 4 == 0 && !networkLeapYear(fourth)
  ensures networkLeapYear(fourth + 4)
{
  NetworkLeapYearOfNatural(fourth);
  NetworkLeapYearOfNatural(fourth + 4);
  var century := fourth / 100;
  assert fourth == 100 * century;
  assert fourth + 4 == 100 * century + 4;
  assert (fourth + 4) % 100 == 4;
  assert (fourth + 4) % 4 == 0;
}

lemma NetworkOnlyFourthYearsAreLeap(fourth: int, between: int)
  requires between >= 0 && fourth % 4 == 0 && fourth - 4 < between < fourth + 4 && between != fourth
  ensures !networkLeapYear(between)
{
  NetworkLeapYearOfNatural(between);
  var quarter := fourth / 4;
  assert fourth == 4 * quarter;
  if between < fourth {
    assert between == 4 * (quarter - 1) + (between - fourth + 4);
  } else {
    assert between == 4 * quarter + (between - fourth);
  }
  assert between % 4 != 0;
  var hundreds := between / 400;
  assert between % 400 == between - 400 * hundreds;
  assert between % 400 != 0;
}

lemma NetworkFirstLeapYear(year: int)
  requires year >= 0
  ensures year <= networkLeapYearFrom(year) <= year + 7 && networkLeapYear(networkLeapYearFrom(year))
{
  var fourth := year + remainder_network(4 - remainder_network(year, 4), 4);
  NetworkNextFourthYear(year, fourth);
  if !networkLeapYear(fourth) {
    NetworkYearAfterACenturyIsLeap(fourth);
  }
}

lemma NetworkNoLeapYearBefore(year: int, between: int)
  requires 0 <= year <= between < networkLeapYearFrom(year)
  ensures !networkLeapYear(between)
{
  var fourth := year + remainder_network(4 - remainder_network(year, 4), 4);
  NetworkNextFourthYear(year, fourth);
  if between != fourth {
    NetworkOnlyFourthYearsAreLeap(fourth, between);
  }
}

lemma NetworkLeapYearFromIsTheFirst(year: int)
  requires year >= 0
  ensures year <= networkLeapYearFrom(year) <= year + 7 && networkLeapYear(networkLeapYearFrom(year))
  ensures forall between :: year <= between < networkLeapYearFrom(year) ==> !networkLeapYear(between)
{
  NetworkFirstLeapYear(year);
  forall between | year <= between < networkLeapYearFrom(year)
    ensures !networkLeapYear(between)
  {
    NetworkNoLeapYearBefore(year, between);
  }
}

lemma lawANamedMonthDayIsItsNextOccurrence_ensures(now: NetworkCivilDay, dayOfMonth: int, namedMonth: int)
  ensures (lawANamedMonthDayIsItsNextOccurrence(now, dayOfMonth, namedMonth) == true)
{
  var stated := nextNetworkDayOfMonth(now, dayOfMonth, InMonth(namedMonth));
  assert stated == nextNetworkDayOfNamedMonth(now, dayOfMonth, namedMonth);
  if networkCivilDate(now) && now.year >= 0 && 1 <= namedMonth <= 12 && 1 <= dayOfMonth <= networkLongestMonth(namedMonth) {
    var after := namedMonth > now.month || (namedMonth == now.month && dayOfMonth >= now.day);
    var year := if after then now.year else now.year + 1;
    if namedMonth == 2 && dayOfMonth == 29 {
      NetworkLeapYearFromIsTheFirst(year);
      var leap := networkLeapYearFrom(year);
      assert stated == NetworkCivilDay(leap, 2, 29);
      assert networkLeapYear(leap);
      assert networkDaysInMonth(leap, 2) == 29;
      assert networkCivilDate(stated);
      assert !networkCivilBefore(stated, now);
      forall sooner | sooner in [1, 2, 3, 4, 5, 6, 7, 8]
        ensures (leap - sooner < now.year) || !networkCivilDate(NetworkCivilDay(leap - sooner, 2, 29)) || networkCivilBefore(NetworkCivilDay(leap - sooner, 2, 29), now)
      {
        var earlier := leap - sooner;
        if earlier >= now.year {
          if earlier >= year {
            assert !networkLeapYear(earlier);
            assert networkDaysInMonth(earlier, 2) == 28;
          } else {
            assert earlier == now.year && !after;
            assert networkCivilBefore(NetworkCivilDay(earlier, 2, 29), now);
          }
        }
      }
    } else {
      assert stated == NetworkCivilDay(year, namedMonth, dayOfMonth);
      assert dayOfMonth <= networkDaysInMonth(year, namedMonth);
      assert networkCivilDate(stated);
      assert !networkCivilBefore(stated, now);
      forall sooner | sooner in [1, 2, 3, 4, 5, 6, 7, 8]
        ensures (year - sooner < now.year) || !networkCivilDate(NetworkCivilDay(year - sooner, namedMonth, dayOfMonth)) || networkCivilBefore(NetworkCivilDay(year - sooner, namedMonth, dayOfMonth), now)
      {
        if year - sooner >= now.year {
          assert year == now.year + 1 && sooner == 1 && !after;
          assert networkCivilBefore(NetworkCivilDay(now.year, namedMonth, dayOfMonth), now);
        }
      }
    }
    assert stated.month == namedMonth;
    assert stated != noNetworkCivilDay;
  }
}
