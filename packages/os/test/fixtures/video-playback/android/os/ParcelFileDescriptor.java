package android.os;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.IOException;

public class ParcelFileDescriptor implements AutoCloseable {
  final File file;
  public boolean closed;

  public ParcelFileDescriptor(File file) {
    this.file = file;
  }

  public long getStatSize() { return file.length(); }

  @Override
  public void close() throws IOException { closed = true; }

  public static class AutoCloseInputStream extends FileInputStream {
    private final ParcelFileDescriptor descriptor;

    public AutoCloseInputStream(ParcelFileDescriptor descriptor) throws FileNotFoundException {
      super(descriptor.file);
      this.descriptor = descriptor;
    }

    @Override
    public void close() throws IOException {
      try { super.close(); } finally { descriptor.close(); }
    }
  }
}
