package android.content.res;

import android.os.ParcelFileDescriptor;

public final class AssetFileDescriptor {
    public AssetFileDescriptor(ParcelFileDescriptor descriptor, long offset, long length) {
        throw new AssertionError("The engine descriptor is outside the host replay");
    }
}
