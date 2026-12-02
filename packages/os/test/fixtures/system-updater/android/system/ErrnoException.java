package android.system;

public final class ErrnoException extends Exception {
    public final int errno;

    public ErrnoException(String operation, int errno, Throwable cause) {
        super(operation, cause);
        this.errno = errno;
    }
}
