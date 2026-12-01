// SPDX-License-Identifier: MIT
package ai.eliza.systemupdater;

import java.io.File;
import java.io.IOException;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.channels.OverlappingFileLockException;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.nio.file.attribute.PosixFileAttributes;
import java.nio.file.attribute.UserPrincipal;
import java.util.regex.Pattern;

/** Owner-scoped garbage collection for managed OS update cache artifacts. */
final class UpdateCache {
    private static final Pattern DIGEST = Pattern.compile("[0-9a-f]{64}");
    private static final Pattern MANAGED_FILE = Pattern.compile("[0-9a-f]{64}\\.(zip|payload|partial)");
    private static final String SCRATCH_DIR = "pre-apply-payload-scratch-v1";
    private static final String SCRATCH_OWNER = "owner";
    private static final String SCRATCH_PARTIAL = "payload.partial";

    private UpdateCache() {}

    /**
     * Reclaim managed cache files according to the durable journal state.
     * Active apply, reboot intent, post-apply failure and unknown states never delete anything.
     */
    static void reclaim(File directory, UpdateJournal journal) throws IOException {
        if (directory == null || journal == null) {
            throw new IOException("Update storage or journal is unavailable");
        }
        Path root = verifiedDirectory(directory);
        UserPrincipal owner = ownerOf(root);
        switch (journal.phase) {
            case APPLY_INTENT:
            case APPLYING:
            case REBOOT_INTENT:
            case RECOVERY_INTENT:
            case UNKNOWN:
                return;
            case FAILED:
                if (!journal.intentBoot.isEmpty()) return;
                if (!isDigest(journal.packageSha256)) return;
                sweepManagedFiles(root, owner, journal.packageSha256);
                reclaimOwnedScratch(root, owner);
                return;
            case REBOOT_READY:
                if (!isDigest(journal.packageSha256)) return;
                sweepManagedFiles(root, owner, journal.packageSha256);
                return;
            case DOWNLOADING:
            case VERIFIED:
                if (!isDigest(journal.packageSha256)) return;
                sweepManagedFiles(root, owner, journal.packageSha256);
                reclaimOwnedScratch(root, owner);
                return;
            case IDLE:
            case COMPLETE:
            case SOURCE_RETAINED:
                sweepManagedFiles(root, owner, "");
                reclaimOwnedScratch(root, owner);
                return;
            default:
                return;
        }
    }

    /** Delete managed candidate files except those matching digest (or all when digest is empty). */
    static void keepOnly(File directory, String digest) throws IOException {
        if (digest == null || (!digest.isEmpty() && !isDigest(digest))) {
            throw new IllegalArgumentException("Invalid update digest");
        }
        Path root = verifiedDirectory(directory);
        sweepManagedFiles(root, ownerOf(root), digest);
    }

    private static void sweepManagedFiles(Path root, UserPrincipal dirOwner, String keepDigest) throws IOException {
        String keepPrefix = keepDigest.isEmpty() ? null : keepDigest + ".";
        try (DirectoryStream<Path> entries = Files.newDirectoryStream(root)) {
            for (Path entry : entries) {
                Path fileName = entry.getFileName();
                if (fileName == null) continue;
                String name = fileName.toString();
                if (!MANAGED_FILE.matcher(name).matches()) continue;
                if (keepPrefix != null && name.startsWith(keepPrefix)) continue;
                deleteManagedFile(entry, dirOwner, name.endsWith(".partial"));
            }
        }
    }

    private static void deleteManagedFile(Path entry, UserPrincipal dirOwner, boolean partial) throws IOException {
        if (!isOwnedRegularFile(entry, dirOwner)) return;
        if (!partial) {
            Files.deleteIfExists(entry);
            return;
        }
        try (FileChannel channel = FileChannel.open(entry, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS)) {
            FileLock lock;
            try {
                lock = channel.tryLock();
            } catch (OverlappingFileLockException held) {
                return;
            }
            if (lock == null) return;
            try (FileLock held = lock) {
                if (!isOwnedRegularFile(entry, dirOwner)) return;
                Files.deleteIfExists(entry);
            }
        } catch (NoSuchFileException gone) {
            // Already removed.
        } catch (IOException raced) {
            // Preserve the entry if a symlink, permission or lock check prevented safe deletion.
            if (!isOwnedRegularFile(entry, dirOwner)) return;
            throw raced;
        }
    }

    private static void reclaimOwnedScratch(Path root, UserPrincipal dirOwner) throws IOException {
        Path slot = root.resolve(SCRATCH_DIR);
        BasicFileAttributes slotAttrs = attributesNoFollow(slot);
        if (slotAttrs == null || !slotAttrs.isDirectory() || !sameOwner(slot, dirOwner)) return;
        Path marker = slot.resolve(SCRATCH_OWNER);
        Path partial = slot.resolve(SCRATCH_PARTIAL);
        try (DirectoryStream<Path> entries = Files.newDirectoryStream(slot)) {
            for (Path entry : entries) {
                if (!entry.equals(marker) && !entry.equals(partial)) return;
            }
        }
        BasicFileAttributes ownerAttrs = attributesNoFollow(marker);
        BasicFileAttributes partialAttrs = attributesNoFollow(partial);
        if (ownerAttrs == null || !ownerAttrs.isRegularFile() || ownerAttrs.size() != 0
                || !sameOwner(marker, dirOwner)) {
            return;
        }
        if (partialAttrs == null || !partialAttrs.isRegularFile() || !sameOwner(partial, dirOwner)) {
            return;
        }
        Files.deleteIfExists(partial);
    }

    private static Path verifiedDirectory(File directory) throws IOException {
        if (directory == null || !directory.isDirectory()
                || !directory.getCanonicalFile().equals(directory.getAbsoluteFile())) {
            throw new IOException("Update storage is unavailable");
        }
        Path root = directory.toPath();
        BasicFileAttributes attrs = attributesNoFollow(root);
        if (attrs == null || !attrs.isDirectory()) {
            throw new IOException("Update storage is unavailable");
        }
        return root;
    }

    private static boolean isDigest(String value) {
        return value != null && DIGEST.matcher(value).matches();
    }

    private static boolean isOwnedRegularFile(Path path, UserPrincipal dirOwner) throws IOException {
        BasicFileAttributes attrs = attributesNoFollow(path);
        return attrs != null && attrs.isRegularFile() && sameOwner(path, dirOwner);
    }

    private static BasicFileAttributes attributesNoFollow(Path path) throws IOException {
        try {
            return Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
        } catch (NoSuchFileException absent) {
            return null;
        }
    }

    private static UserPrincipal ownerOf(Path path) throws IOException {
        try {
            return Files.readAttributes(path, PosixFileAttributes.class, LinkOption.NOFOLLOW_LINKS).owner();
        } catch (UnsupportedOperationException nonPosix) {
            return null;
        }
    }

    private static boolean sameOwner(Path path, UserPrincipal expected) throws IOException {
        if (expected == null) return true;
        try {
            UserPrincipal actual = Files.readAttributes(path, PosixFileAttributes.class,
                    LinkOption.NOFOLLOW_LINKS).owner();
            return expected.equals(actual);
        } catch (NoSuchFileException absent) {
            return false;
        } catch (UnsupportedOperationException nonPosix) {
            return true;
        }
    }
}
