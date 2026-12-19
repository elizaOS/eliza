package ai.eliza.plugins.media;

import static org.junit.Assert.*;

import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.pdf.PdfDocument;
import android.net.Uri;
import android.view.View;
import android.widget.ImageView;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.uiautomator.By;
import androidx.test.uiautomator.UiDevice;
import androidx.test.uiautomator.Until;
import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import org.junit.After;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public final class ReviewedPdfTest {
  private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
  private final UiDevice device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation());
  private final ReviewedFileHandoff files = files(context);

  private static ReviewedFileHandoff files(Context context) {
    return new ReviewedFileHandoff(context, context.getPackageName() + ".reviewed", "handoff", "reviewed");
  }

  public static final class Renderer extends IsolatedPdfRenderService {}

  public static final class Viewer extends IsolatedPdfViewerActivity {
    @Override protected Class<Renderer> renderer() { return Renderer.class; }
    @Override protected boolean admits(Uri uri) { return files(this).admits(uri); }
  }

  private ActivityScenario<Viewer> open(Uri uri) {
    return ActivityScenario.launch(new Intent(context, Viewer.class).setData(uri));
  }

  private Uri writePdf() throws Exception {
    PdfDocument pdf = new PdfDocument();
    try {
      for (int number = 1; number <= 2; number++) {
        PdfDocument.Page page = pdf.startPage(new PdfDocument.PageInfo.Builder(160, 200, number).create());
        page.getCanvas().drawColor(number == 1 ? Color.RED : Color.BLUE);
        pdf.finishPage(page);
      }
      ByteArrayOutputStream bytes = new ByteArrayOutputStream();
      pdf.writeTo(bytes);
      return files.uri(files.write("review.pdf", bytes.toByteArray()));
    } finally {
      pdf.close();
    }
  }

  @After public void cleanup() { files.cleanup(); }

  // spec/os/android/media/isolatedPdf.md, "The viewer starts only for the exact handoff URI"
  @Test public void refusesForeignAndRetiredCopies() throws Exception {
    Uri retired = writePdf();
    writePdf();
    try (ActivityScenario<Viewer> scenario = open(retired.buildUpon().appendPath("extra").build())) {
      assertTrue(device.wait(Until.hasObject(By.text("Only the reviewed document can be opened.")), 5000));
      assertFalse(device.findObject(By.text("Next page")).isEnabled());
    }
    try (ActivityScenario<Viewer> scenario = open(retired)) {
      assertTrue(device.wait(Until.hasObject(By.textStartsWith("The reviewed PDF expired")), 15000));
      assertFalse(device.findObject(By.text("Next page")).isEnabled());
    }
  }

  private void shows(ActivityScenario<Viewer> scenario, int number) {
    String label = "PDF page " + number + " of 2";
    assertTrue(label, device.wait(Until.hasObject(By.desc(label)), 15000));
    assertEquals(number > 1, device.findObject(By.text("Previous page")).isEnabled());
    assertEquals(number < 2, device.findObject(By.text("Next page")).isEnabled());
    scenario.onActivity(viewer -> {
      ArrayList<View> pages = new ArrayList<>();
      viewer.getWindow().getDecorView().findViewsWithText(pages, label, View.FIND_VIEWS_WITH_CONTENT_DESCRIPTION);
      assertEquals(1, pages.size());
      assertNotNull(((ImageView) pages.get(0)).getDrawable());
    });
  }

  // spec/os/android/media/isolatedPdf.md, "Only the reply to the current page ticket can replace the displayed pixels"
  @Test public void displaysOnePageAcrossNavigationAndRestart() throws Exception {
    try (ActivityScenario<Viewer> scenario = open(writePdf())) {
      shows(scenario, 1);
      device.findObject(By.text("Next page")).click();
      shows(scenario, 2);
      scenario.recreate();
      shows(scenario, 2);
      device.findObject(By.text("Previous page")).click();
      shows(scenario, 1);
    }
  }
}
