# What every benchmark directory offers the runner, in any language:
#
#   make BUILD=<name>   builds build/<name>/<benchmark>, one self-contained file
#   make -s compiler    prints one line naming the compiler and its version
#   make -s resolved    prints what the compiler resolved for this machine
#
# BUILD is `static` (the default, the kind that is recorded) or `dynamic`.

NAME    := hash
CC      ?= cc
CFLAGS  ?= -O3 -march=native -std=c11 -Wall -Wextra -Werror -D_GNU_SOURCE
VFLAGS  := -O3 -std=c11 -D_GNU_SOURCE
HARNESS := ../harness/c
BUILD   ?= static

ifeq ($(filter $(BUILD),static dynamic),)
$(error BUILD must be static or dynamic, got "$(BUILD)")
endif

LINK_static  := -static
LINK_dynamic :=

TARGET_ARCH := $(shell $(CC) -dumpmachine | cut -d- -f1)

BLAKE3_DIR := vendor/blake3
XXHASH_DIR := vendor/xxhash
OBJ_DIR    := build/$(BUILD)/obj
OUT        := build/$(BUILD)/$(NAME)

BLAKE3_COMMON := \
	$(OBJ_DIR)/blake3.o \
	$(OBJ_DIR)/blake3_dispatch.o \
	$(OBJ_DIR)/blake3_portable.o

ifeq ($(TARGET_ARCH),x86_64)
BLAKE3_OBJS := \
	$(BLAKE3_COMMON) \
	$(OBJ_DIR)/blake3_sse2.o \
	$(OBJ_DIR)/blake3_sse41.o \
	$(OBJ_DIR)/blake3_avx2.o \
	$(OBJ_DIR)/blake3_avx512.o
BLAKE3_DEFS :=
else ifeq ($(TARGET_ARCH),aarch64)
BLAKE3_OBJS := \
	$(BLAKE3_COMMON) \
	$(OBJ_DIR)/blake3_neon.o
BLAKE3_DEFS := -DBLAKE3_USE_NEON=1
else
BLAKE3_OBJS := $(BLAKE3_COMMON)
BLAKE3_DEFS := -DBLAKE3_NO_SSE2 -DBLAKE3_NO_SSE41 -DBLAKE3_NO_AVX2 -DBLAKE3_NO_AVX512 -DBLAKE3_USE_NEON=0
endif

VENDOR_HDRS := $(wildcard $(XXHASH_DIR)/*.h $(BLAKE3_DIR)/*.h)

build: $(OUT)

$(OUT): $(NAME).c hash_modern.h $(HARNESS)/lm.c $(HARNESS)/lm.h $(HARNESS)/lm_fixed.c $(HARNESS)/lm_fixed.h $(VENDOR_HDRS) $(BLAKE3_OBJS)
	mkdir -p $(@D)
	$(CC) $(CFLAGS) $(LINK_$(BUILD)) -I$(HARNESS) -I$(BLAKE3_DIR) -I$(XXHASH_DIR) -o $@ \
		$(NAME).c $(HARNESS)/lm.c $(HARNESS)/lm_fixed.c $(BLAKE3_OBJS) -pthread

$(OBJ_DIR)/blake3.o: $(BLAKE3_DIR)/blake3.c $(BLAKE3_DIR)/blake3.h $(BLAKE3_DIR)/blake3_impl.h
	mkdir -p $(@D)
	$(CC) $(VFLAGS) $(BLAKE3_DEFS) -I$(BLAKE3_DIR) -c $< -o $@

$(OBJ_DIR)/blake3_dispatch.o: $(BLAKE3_DIR)/blake3_dispatch.c $(BLAKE3_DIR)/blake3.h $(BLAKE3_DIR)/blake3_impl.h
	mkdir -p $(@D)
	$(CC) $(VFLAGS) $(BLAKE3_DEFS) -I$(BLAKE3_DIR) -c $< -o $@

$(OBJ_DIR)/blake3_portable.o: $(BLAKE3_DIR)/blake3_portable.c $(BLAKE3_DIR)/blake3.h $(BLAKE3_DIR)/blake3_impl.h
	mkdir -p $(@D)
	$(CC) $(VFLAGS) $(BLAKE3_DEFS) -I$(BLAKE3_DIR) -c $< -o $@

$(OBJ_DIR)/blake3_sse2.o: $(BLAKE3_DIR)/blake3_sse2.c $(BLAKE3_DIR)/blake3.h $(BLAKE3_DIR)/blake3_impl.h
	mkdir -p $(@D)
	$(CC) $(VFLAGS) -msse2 -I$(BLAKE3_DIR) -c $< -o $@

$(OBJ_DIR)/blake3_sse41.o: $(BLAKE3_DIR)/blake3_sse41.c $(BLAKE3_DIR)/blake3.h $(BLAKE3_DIR)/blake3_impl.h
	mkdir -p $(@D)
	$(CC) $(VFLAGS) -msse4.1 -I$(BLAKE3_DIR) -c $< -o $@

$(OBJ_DIR)/blake3_avx2.o: $(BLAKE3_DIR)/blake3_avx2.c $(BLAKE3_DIR)/blake3.h $(BLAKE3_DIR)/blake3_impl.h
	mkdir -p $(@D)
	$(CC) $(VFLAGS) -mavx2 -I$(BLAKE3_DIR) -c $< -o $@

$(OBJ_DIR)/blake3_avx512.o: $(BLAKE3_DIR)/blake3_avx512.c $(BLAKE3_DIR)/blake3.h $(BLAKE3_DIR)/blake3_impl.h
	mkdir -p $(@D)
	$(CC) $(VFLAGS) -mavx512f -mavx512vl -I$(BLAKE3_DIR) -c $< -o $@

$(OBJ_DIR)/blake3_neon.o: $(BLAKE3_DIR)/blake3_neon.c $(BLAKE3_DIR)/blake3.h $(BLAKE3_DIR)/blake3_impl.h
	mkdir -p $(@D)
	$(CC) $(VFLAGS) -DBLAKE3_USE_NEON=1 -I$(BLAKE3_DIR) -c $< -o $@

compiler:
	@$(CC) --version | head -n 1

resolved:
	@$(CC) $(CFLAGS) -Q --help=target

clean:
	rm -rf build

.PHONY: build compiler resolved clean
