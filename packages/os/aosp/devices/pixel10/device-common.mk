# Derived from GrapheneOS adevtool laguna / frankel device configuration.
AB_OTA_POSTINSTALL_CONFIG += \
	RUN_POSTINSTALL_system=true \
	POSTINSTALL_PATH_system=system/bin/otapreopt_script \
	POSTINSTALL_OPTIONAL_system=true

VENDOR_SECURITY_PATCH = $(PLATFORM_SECURITY_PATCH)
BOOT_SECURITY_PATCH = $(PLATFORM_SECURITY_PATCH)

LOCAL_KERNEL := $(TARGET_KERNEL_DIR)/Image.lz4

PRODUCT_PRODUCT_VNDK_VERSION := current
PRODUCT_ENFORCE_PRODUCT_PARTITION_INTERFACE := true

TARGET_USES_VULKAN = true
TARGET_HAS_ARM_MTE := true

PRODUCT_COPY_FILES += \
	$(LOCAL_KERNEL):kernel

PRODUCT_COPY_FILES += \
	$(call find-copy-subdir-files,init.insmod.*.cfg,$(TARGET_KERNEL_DIR),$(TARGET_COPY_OUT_VENDOR_DLKM)/etc)

PRODUCT_HOST_PACKAGES += \
	mkdtimg

$(call inherit-product, $(SRC_TARGET_DIR)/product/emulated_storage.mk)
$(call inherit-product, $(SRC_TARGET_DIR)/product/generic_ramdisk.mk)

PRODUCT_CHARACTERISTICS := nosdcard

WIFI_PRIV_CMD_UPDATE_MBO_CELL_STATUS := enabled

$(call inherit-product, system/core/trusty/trusty-storage.mk)
$(call inherit-product, system/core/trusty/trusty-base.mk)

PRODUCT_USE_DYNAMIC_PARTITIONS := true
BOARD_SYSTEMIMAGE_FILE_SYSTEM_TYPE := ext4
BOARD_PERSISTIMAGE_FILE_SYSTEM_TYPE := f2fs
BOARD_KERNEL_CMDLINE += bootloader.pixel.MTE_FORCE_ON kasan.fault=panic
SANITIZE_TARGET += memtag_heap

SIM_COUNT := 2

$(call inherit-product, packages/modules/Virtualization/apex/product_packages.mk)
PRODUCT_BUILD_PVMFW_IMAGE := true

PRODUCT_COPY_FILES += \
	vendor/adevtool/config/mk/google_devices/common/init.pixel.grapheneos.rc:$(TARGET_COPY_OUT_VENDOR)/etc/init/init.pixel.grapheneos.rc

PRODUCT_PACKAGES += restrict-pixel-health-association

PRODUCT_PRODUCT_PROPERTIES += persist.vendor.intelligence=off
