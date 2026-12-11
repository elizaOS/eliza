package ai.eliza.plugins.browsersurface;

import static org.junit.Assert.*;
import org.junit.Test;

public class BrowserHttpAuthAttemptsTest {
    @Test public void repeatedChallengesFromTheSameHostAndRealmCountUp() {
        BrowserHttpAuthAttempts attempts = new BrowserHttpAuthAttempts();
        assertEquals(1, attempts.challenge("bank.example", "members"));
        assertEquals(2, attempts.challenge("BANK.example", "members"));
        assertEquals(3, attempts.challenge("bank.example", "members"));
        assertEquals(4, attempts.challenge("bank.example", "members"));
    }

    @Test public void aChallengeFromAnotherHostOrRealmStartsAgain() {
        BrowserHttpAuthAttempts attempts = new BrowserHttpAuthAttempts();
        assertEquals(1, attempts.challenge("a.example", "members"));
        assertEquals(1, attempts.challenge("b.example", "members"));
        assertEquals(1, attempts.challenge("c.example", "members"));
        assertEquals(1, attempts.challenge("d.example", "members"));
        assertEquals(1, attempts.challenge("d.example", "admin"));
        assertEquals(2, attempts.challenge("d.example", "admin"));
    }

    @Test public void aCommittedDocumentEndsTheSequence() {
        BrowserHttpAuthAttempts attempts = new BrowserHttpAuthAttempts();
        assertEquals(1, attempts.challenge("bank.example", "members"));
        attempts.documentCommitted();
        assertEquals(1, attempts.challenge("bank.example", "members"));
        assertEquals(2, attempts.challenge("bank.example", "members"));
    }

    @Test public void resetForgetsTheSequence() {
        BrowserHttpAuthAttempts attempts = new BrowserHttpAuthAttempts();
        assertEquals(1, attempts.challenge("bank.example", null));
        assertEquals(2, attempts.challenge("bank.example", null));
        attempts.reset();
        assertEquals(1, attempts.challenge("bank.example", null));
    }

    @Test public void interleavedChallengesCountEachHostAndRealmUp() {
        BrowserHttpAuthAttempts attempts = new BrowserHttpAuthAttempts();
        assertEquals(1, attempts.challenge("a.example", "members"));
        assertEquals(1, attempts.challenge("b.example", "members"));
        assertEquals(2, attempts.challenge("a.example", "members"));
        assertEquals(2, attempts.challenge("b.example", "members"));
        assertEquals(3, attempts.challenge("a.example", "members"));
        assertEquals(4, attempts.challenge("a.example", "members"));
        assertEquals(1, attempts.challenge("a.example", "admin"));
        assertEquals(3, attempts.challenge("b.example", "members"));
        attempts.documentCommitted();
        assertEquals(1, attempts.challenge("a.example", "members"));
        assertEquals(1, attempts.challenge("b.example", "members"));
    }
}
