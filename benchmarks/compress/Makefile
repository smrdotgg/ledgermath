# What every benchmark directory offers the runner, in any language:
#
#   make BUILD=<name>   builds build/<name>/<benchmark>, one self-contained file
#   make -s compiler    prints one line naming the compiler and its version
#   make -s resolved    prints what the compiler resolved for this machine
#
# BUILD is `static` (the default, the kind that is recorded) or `dynamic`.

NAME    := compress
CC      ?= cc
CFLAGS  ?= -O3 -march=native -std=c11 -Wall -Wextra -Werror -D_GNU_SOURCE
VFLAGS  := $(filter-out -Wall -Wextra -Werror -Wpedantic -Werror=%,$(CFLAGS)) -DZSTD_LEGACY_SUPPORT=0 -DZSTD_DISABLE_ASM -Wno-unused-function
HARNESS := ../harness/c
BUILD   ?= static

ifeq ($(filter $(BUILD),static dynamic),)
$(error BUILD must be static or dynamic, got "$(BUILD)")
endif

LINK_static  := -static
LINK_dynamic :=

ZSTD_DIR := vendor/zstd
LZ4_DIR  := vendor/lz4
OBJ_DIR  := build/$(BUILD)/obj
OUT      := build/$(BUILD)/$(NAME)

ZSTD_SRCS := \
	$(ZSTD_DIR)/common/debug.c \
	$(ZSTD_DIR)/common/entropy_common.c \
	$(ZSTD_DIR)/common/error_private.c \
	$(ZSTD_DIR)/common/fse_decompress.c \
	$(ZSTD_DIR)/common/pool.c \
	$(ZSTD_DIR)/common/threading.c \
	$(ZSTD_DIR)/common/xxhash.c \
	$(ZSTD_DIR)/common/zstd_common.c \
	$(ZSTD_DIR)/compress/fse_compress.c \
	$(ZSTD_DIR)/compress/hist.c \
	$(ZSTD_DIR)/compress/huf_compress.c \
	$(ZSTD_DIR)/compress/zstd_compress.c \
	$(ZSTD_DIR)/compress/zstd_compress_literals.c \
	$(ZSTD_DIR)/compress/zstd_compress_sequences.c \
	$(ZSTD_DIR)/compress/zstd_compress_superblock.c \
	$(ZSTD_DIR)/compress/zstd_double_fast.c \
	$(ZSTD_DIR)/compress/zstd_fast.c \
	$(ZSTD_DIR)/compress/zstd_lazy.c \
	$(ZSTD_DIR)/compress/zstd_ldm.c \
	$(ZSTD_DIR)/compress/zstd_opt.c \
	$(ZSTD_DIR)/compress/zstd_preSplit.c \
	$(ZSTD_DIR)/compress/zstdmt_compress.c \
	$(ZSTD_DIR)/decompress/huf_decompress.c \
	$(ZSTD_DIR)/decompress/zstd_ddict.c \
	$(ZSTD_DIR)/decompress/zstd_decompress.c \
	$(ZSTD_DIR)/decompress/zstd_decompress_block.c

VENDOR_SRCS := $(LZ4_DIR)/lz4.c $(ZSTD_SRCS)
VENDOR_HDRS := $(wildcard $(ZSTD_DIR)/*.h $(ZSTD_DIR)/*/*.h $(LZ4_DIR)/*.h)
VENDOR_OBJS := $(patsubst %.c,$(OBJ_DIR)/%.o,$(VENDOR_SRCS))
VENDOR_LIB  := $(OBJ_DIR)/libvendor.a
SUBMAKE_J   = $(if $(findstring jobserver,$(MAKEFLAGS))$(filter -j%,$(MAKEFLAGS)),,-j$$(nproc 2>/dev/null || echo 4))

build: $(OUT)

$(OUT): $(NAME).c $(HARNESS)/lm.c $(HARNESS)/lm.h $(HARNESS)/lm_fixed.c $(HARNESS)/lm_fixed.h $(VENDOR_SRCS) $(VENDOR_HDRS)
	@mkdir -p $(@D) $(OBJ_DIR)
	@$(MAKE) --no-print-directory $(SUBMAKE_J) BUILD=$(BUILD) CC="$(CC)" CFLAGS="$(CFLAGS)" $(VENDOR_LIB)
	$(CC) $(CFLAGS) $(LINK_$(BUILD)) -I$(HARNESS) -I$(ZSTD_DIR) -I$(LZ4_DIR) -o $@ \
		$(NAME).c $(HARNESS)/lm.c $(HARNESS)/lm_fixed.c $(VENDOR_LIB) -pthread

$(VENDOR_LIB): $(VENDOR_OBJS)
	@mkdir -p $(@D)
	ar rcs $@ $(VENDOR_OBJS)

$(OBJ_DIR)/%.o: %.c $(VENDOR_HDRS)
	@mkdir -p $(@D)
	$(CC) $(VFLAGS) -I$(ZSTD_DIR) -I$(ZSTD_DIR)/common -I$(LZ4_DIR) -c $< -o $@

compiler:
	@$(CC) --version | head -n 1

resolved:
	@$(CC) $(CFLAGS) -Q --help=target

clean:
	rm -rf build

.PHONY: build compiler resolved clean
