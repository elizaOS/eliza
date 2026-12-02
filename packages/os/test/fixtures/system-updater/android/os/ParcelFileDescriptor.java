package android.os;

import java.io.File;

public final class ParcelFileDescriptor {
    public static final int MODE_READ_ONLY = 0x10000000;

    public static ParcelFileDescriptor open(File file, int mode) {
        throw new AssertionError("The engine descriptor is outside the host replay");
    }
}
