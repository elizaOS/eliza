// SPDX-License-Identifier: Apache-2.0
package com.android.server.pm.permission;

final class SharedStoragePolicy {
    static final String GRANTED_SETTING = "eliza_shared_storage_default_granted";

    private SharedStoragePolicy() {}

    static boolean shouldGrant(
            int userId,
            String configuredPackage,
            String name,
            boolean enabledAndInstalled,
            boolean preinstalled,
            boolean requested,
            boolean unconfigured) {
        return userId == 0
                && configuredPackage != null
                && !configuredPackage.isEmpty()
                && configuredPackage.equals(name)
                && enabledAndInstalled
                && preinstalled
                && requested
                && unconfigured;
    }

    static boolean shouldGrant(
            int userId,
            String configuredPackage,
            String name,
            boolean enabledAndInstalled,
            boolean preinstalled,
            boolean requested,
            boolean unconfigured,
            boolean alreadyApplied) {
        return !alreadyApplied
                && shouldGrant(
                        userId,
                        configuredPackage,
                        name,
                        enabledAndInstalled,
                        preinstalled,
                        requested,
                        unconfigured);
    }
}
