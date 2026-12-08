package android.database;

public interface Cursor extends AutoCloseable {
  boolean moveToFirst();
  @Override
  void close();
}
