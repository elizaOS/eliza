LOCAL_PATH := $(call my-dir)
ifeq ($(TARGET_PRODUCT),@PRODUCT_NAME@)
$(call add-radio-file,stock-firmware.avbmeta)
$(PRODUCT_OUT)/vbmeta.img: $(LOCAL_PATH)/stock-firmware.avbmeta
endif
