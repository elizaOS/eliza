package android.os;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.zip.ZipFile;

public final class RecoverySystem {
    public static void verifyPackage(File file, Object listener, File trust) {
        try (ZipFile selected = new ZipFile(trust)) {
            if (selected.size() != 1) throw new AssertionError("Unexpected trust store size");
            byte[] certificate = selected.getInputStream(selected.entries().nextElement()).readAllBytes();
            if (!Arrays.equals(certificate, Files.readAllBytes(Path.of(System.getProperty("fixture.enrolled"))))) {
                throw new AssertionError("Wrong enrolled certificate selected");
            }
        } catch (IOException error) {
            throw new AssertionError(error);
        }
    }
}
