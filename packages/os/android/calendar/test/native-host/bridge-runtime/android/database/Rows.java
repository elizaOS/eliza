package android.database;

import java.util.List;

public final class Rows implements Cursor {
  private final List<Object[]> rows;
  private int at = -1;

  public Rows(List<Object[]> rows) { this.rows = rows; }
  public boolean moveToFirst() { at = 0; return !rows.isEmpty(); }
  public boolean moveToNext() { return ++at < rows.size(); }
  public int getCount() { return rows.size(); }
  public boolean isNull(int column) { return rows.get(at)[column] == null; }
  public int getType(int column) { return rows.get(at)[column] instanceof Number ? FIELD_TYPE_INTEGER : 3; }
  public long getLong(int column) { return Long.parseLong(getString(column)); }
  public int getInt(int column) { return (int) getLong(column); }
  public String getString(int column) {
    Object value = rows.get(at)[column];
    return value == null ? null : value.toString();
  }
  public void close() {}
}
