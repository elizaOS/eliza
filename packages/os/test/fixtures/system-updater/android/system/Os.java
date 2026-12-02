package android.system;

import static android.system.OsConstants.*;

import java.io.FileDescriptor;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.IdentityHashMap;

public final class Os {
    private record OpenFile(Path path, FileChannel channel) {}

    private static final IdentityHashMap<FileDescriptor, OpenFile> open = new IdentityHashMap<>();
    private static String fault;
    private static int errno;
    private static boolean wrotePrefix;
    private static String interruptAfter;
    private static long interruptBytes;
    private static int payloadSyncs;

    public static void interruptAfter(String operation, long bytes) {
        interruptAfter = operation;
        interruptBytes = bytes;
    }

    public static int payloadSyncs() { return payloadSyncs; }

    public static void failNext(String operation, int code) {
        fault = operation;
        errno = code;
        wrotePrefix = false;
    }

    private static void checkFault(String operation, Path path) throws ErrnoException {
        if ((operation + ":" + path.getFileName()).equals(fault)) {
            if (operation.equals("write") && !wrotePrefix) {
                wrotePrefix = true;
                return;
            }
            fault = null;
            throw new ErrnoException(operation, errno, null);
        }
    }

    public static void mkdir(String name, int mode) throws ErrnoException {
        Path path = Path.of(name);
        checkFault("mkdir", path);
        try { Files.createDirectory(path); }
        catch (IOException error) { throw new ErrnoException("mkdir", EIO, error); }
    }

    public static FileDescriptor open(String name, int flags, int mode) throws ErrnoException {
        Path path = Path.of(name);
        checkFault("open", path);
        if ((flags & (O_NOFOLLOW | O_CLOEXEC)) != (O_NOFOLLOW | O_CLOEXEC)) {
            throw new AssertionError("Scratch descriptor requires nofollow and close-on-exec");
        }
        if ((flags & O_CREAT) != 0 && (flags & O_EXCL) == 0) {
            throw new AssertionError("Scratch creation must be exclusive");
        }
        try {
            FileChannel channel = (flags & O_CREAT) != 0
                    ? FileChannel.open(path, StandardOpenOption.WRITE, StandardOpenOption.CREATE_NEW, LinkOption.NOFOLLOW_LINKS)
                    : FileChannel.open(path, (flags & O_WRONLY) != 0 ? StandardOpenOption.WRITE : StandardOpenOption.READ,
                            LinkOption.NOFOLLOW_LINKS);
            FileDescriptor descriptor = new FileDescriptor();
            open.put(descriptor, new OpenFile(path, channel));
            return descriptor;
        } catch (IOException error) { throw new ErrnoException("open", EIO, error); }
    }

    public static int write(FileDescriptor descriptor, byte[] bytes, int offset, int count) throws ErrnoException {
        OpenFile file = open.get(descriptor);
        checkFault("write", file.path());
        try {
            int written = file.channel().write(ByteBuffer.wrap(bytes, offset, Math.min(count, 4096)));
            if (("write:" + file.path().getFileName()).equals(interruptAfter) && file.channel().position() == interruptBytes) {
                interruptAfter = null;
                Thread.currentThread().interrupt();
            }
            return written;
        } catch (IOException error) { throw new ErrnoException("write", EIO, error); }
    }

    public static void fsync(FileDescriptor descriptor) throws ErrnoException {
        OpenFile file = open.get(descriptor);
        checkFault("fsync", file.path());
        if (file.path().getFileName().toString().equals("payload.partial")) payloadSyncs++;
        boolean interrupted = Thread.interrupted();
        try { file.channel().force(true); }
        catch (IOException error) { throw new ErrnoException("fsync", EIO, error); }
        finally { if (interrupted) Thread.currentThread().interrupt(); }
        if (("fsync:" + file.path().getFileName()).equals(interruptAfter)) {
            interruptAfter = null;
            Thread.currentThread().interrupt();
        }
    }

    public static void close(FileDescriptor descriptor) throws ErrnoException {
        try { open.remove(descriptor).channel().close(); }
        catch (IOException error) { throw new ErrnoException("close", EIO, error); }
    }
}
