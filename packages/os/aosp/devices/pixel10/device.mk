# Pixel 10 (frankel, Tensor G5 / laguna) hardware composition on AOSP.
# Derived from GrapheneOS adevtool (17df3b79a73e67ad68387b35c7d41c85e1d8103c / 17-qpr2)
# frankel and laguna device configurations.
$(call inherit-product, vendor/adevtool/config/mk/google_devices/platform/laguna/product-common.mk)

TARGET_BOARD_PLATFORM := laguna
TARGET_KERNEL_DIR := vendor/google_devices/frankel/stock-kernel
include vendor/@VENDOR_DIRECTORY@/frankel/device-common.mk

$(call inherit-product, $(SRC_TARGET_DIR)/product/virtual_ab_ota/android_t_baseline.mk)
PRODUCT_VIRTUAL_AB_COMPRESSION_METHOD := lz4
PRODUCT_BUILD_VENDOR_KERNEL_BOOT_IMAGE := true
$(call inherit-product, $(SRC_TARGET_DIR)/product/core_64_bit_only.mk)

PRODUCT_SOONG_NAMESPACES += vendor/adevtool/config/mk/google_devices/platform/laguna
AB_OTA_POSTINSTALL_CONFIG += FILESYSTEM_TYPE_system=ext4
TRUSTY_KEYMINT_IMPL := rust

PRODUCT_PACKAGES += init.laguna.grapheneos.rc
PRODUCT_PACKAGES += @PIXEL_CONFIG_MODULE@
PRODUCT_CHECK_VENDOR_SEAPP_VIOLATIONS := true
PRODUCT_CHECK_DEV_TYPE_VIOLATIONS := true
PRODUCT_NO_BIONIC_PAGE_SIZE_MACRO := true
