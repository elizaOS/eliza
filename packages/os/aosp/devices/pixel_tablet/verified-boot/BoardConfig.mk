eliza_tangorpro_avb := vendor/@VENDOR_DIRECTORY@/brand/image-features/verified-boot
eliza_tangorpro_vendor := vendor/google_devices/tangorpro/proprietary
eliza_tangorpro_fstabs := vendor/etc/fstab.gs201 vendor_ramdisk/system/etc/fstab.gs201 vendor/etc/fstab.gs201-fips vendor_ramdisk/system/etc/fstab.gs201-fips
$(foreach file,$(eliza_tangorpro_fstabs),$(eval PRODUCT_COPY_FILES := $(patsubst $(eliza_tangorpro_vendor)/$(file):%,$(eliza_tangorpro_avb)/$(file):%,$(PRODUCT_COPY_FILES))))
TARGET_RECOVERY_FSTAB := $(eliza_tangorpro_avb)/recovery/system/etc/recovery.fstab

BOARD_AVB_VBMETA_SYSTEM := pvmfw product system system_dlkm system_ext
BOARD_AVB_VBMETA_VENDOR := vendor
AB_OTA_PARTITIONS += vbmeta_system vbmeta_vendor
ifneq ($(wildcard $(eliza_tangorpro_avb)/stock-firmware.avbmeta),)
BOARD_AVB_MAKE_VBMETA_IMAGE_ARGS += --include_descriptors_from_image $(eliza_tangorpro_avb)/stock-firmware.avbmeta
endif

eliza_tangorpro_stock_rollback := 1791158400
BOARD_AVB_ROLLBACK_INDEX := $(if $(shell test "$(PLATFORM_SECURITY_PATCH_TIMESTAMP)" -gt $(eliza_tangorpro_stock_rollback) && echo newer),$(PLATFORM_SECURITY_PATCH_TIMESTAMP),$(eliza_tangorpro_stock_rollback))
BOARD_AVB_VBMETA_SYSTEM_ROLLBACK_INDEX_LOCATION := 1
BOARD_AVB_BOOT_ROLLBACK_INDEX_LOCATION := 2
BOARD_AVB_VBMETA_VENDOR_ROLLBACK_INDEX_LOCATION := 3
BOARD_AVB_INIT_BOOT_ROLLBACK_INDEX_LOCATION := 4
$(foreach part,VBMETA_SYSTEM BOOT VBMETA_VENDOR INIT_BOOT, \
  $(eval BOARD_AVB_$(part)_ALGORITHM := SHA256_RSA4096) \
  $(eval BOARD_AVB_$(part)_KEY_PATH := external/avb/test/data/testkey_rsa4096.pem) \
  $(eval BOARD_AVB_$(part)_ROLLBACK_INDEX := $(BOARD_AVB_ROLLBACK_INDEX)))
