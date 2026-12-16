# Pixel Tablet (tangorpro, Tensor G2 / gs201, Wi-Fi only) hardware composition on AOSP.
# Derived from GrapheneOS adevtool (17df3b79a73e67ad68387b35c7d41c85e1d8103c / 17-qpr2)
# tangorpro and gs201 device configurations.
BOARD_WITHOUT_RADIO := true
$(call inherit-product, vendor/adevtool/config/mk/google_devices/platform/gs201/product-common.mk)

TARGET_BOARD_PLATFORM := gs201
TARGET_KERNEL_DIR := vendor/google_devices/tangorpro/stock-kernel
include vendor/@VENDOR_DIRECTORY@/tangorpro/device-common.mk

$(call inherit-product, $(SRC_TARGET_DIR)/product/virtual_ab_ota/android_t_baseline.mk)
PRODUCT_VIRTUAL_AB_COMPRESSION_METHOD := lz4
PRODUCT_BUILD_VENDOR_KERNEL_BOOT_IMAGE := true
$(call inherit-product, $(SRC_TARGET_DIR)/product/core_64_bit_only.mk)

PRODUCT_SOONG_NAMESPACES += vendor/adevtool/config/mk/google_devices/platform/gs201
AB_OTA_POSTINSTALL_CONFIG += FILESYSTEM_TYPE_system=ext4

PRODUCT_PACKAGES += init.gs201.grapheneos.rc init.tangorpro.grapheneos.rc
PRODUCT_PACKAGES += @PIXEL_CONFIG_MODULE@
PRODUCT_CHECK_VENDOR_SEAPP_VIOLATIONS := true
PRODUCT_CHECK_DEV_TYPE_VIOLATIONS := true
