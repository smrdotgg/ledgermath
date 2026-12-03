NAME    := s3_throughput
CC      ?= cc
CXX     ?= c++
CFLAGS  ?= -O3 -march=native -std=c11 -Wall -Wextra -D_GNU_SOURCE
HARNESS := ../harness/c
BUILD   ?= static

include $(HARNESS)/vendor/aws-lc.lock

AWS_LC_ARCHIVE ?=
AWS_LC_DIR     ?= build/aws-lc
AWS_LC_JOBS    ?= 2

ifeq ($(filter $(BUILD),static dynamic),)
$(error BUILD must be static or dynamic, got "$(BUILD)")
endif

LINK_static  := -static
LINK_dynamic :=

OUT := build/$(BUILD)/$(NAME)

AWS_LC_BUILT   := $(AWS_LC_DIR)/built
AWS_LC_INCLUDE := $(AWS_LC_DIR)/src/include
AWS_LC_LIBS    := $(AWS_LC_DIR)/build/ssl/libssl.a $(AWS_LC_DIR)/build/crypto/libcrypto.a
AWS_LC_DEFINES := -DLM_AWS_LC_VERSION='"$(AWS_LC_VERSION)"' -DLM_AWS_LC_SHA256='"$(AWS_LC_SHA256)"'

PARTS   := $(HARNESS)/lm_lines.c $(HARNESS)/lm_dns.c $(HARNESS)/lm_http.c $(HARNESS)/lm_sigv4.c \
           $(HARNESS)/lm_tls.c $(HARNESS)/lm_s3_common.c $(HARNESS)/lm_event.c $(HARNESS)/lm_hist.c
HEADERS := $(HARNESS)/lm.h $(HARNESS)/lm_lines.h $(HARNESS)/lm_dns.h $(HARNESS)/lm_http.h $(HARNESS)/lm_sigv4.h \
           $(HARNESS)/lm_tls.h $(HARNESS)/lm_fixture.h $(HARNESS)/lm_s3_common.h $(HARNESS)/lm_event.h $(HARNESS)/lm_hist.h $(HARNESS)/lm_progress.h
SOURCES := $(NAME).c $(HARNESS)/lm.c $(PARTS)

build: $(OUT)

$(AWS_LC_BUILT): $(HARNESS)/vendor/aws-lc.lock $(HARNESS)/vendor/build-aws-lc.sh
	@AWS_LC_VERSION='$(AWS_LC_VERSION)' AWS_LC_SHA256='$(AWS_LC_SHA256)' AWS_LC_ARCHIVE_ROOT='$(AWS_LC_ARCHIVE_ROOT)' \
	  AWS_LC_CMAKE_FLAGS='$(AWS_LC_CMAKE_FLAGS)' AWS_LC_TARGETS='$(AWS_LC_TARGETS)' AWS_LC_URL='$(AWS_LC_URL)' \
	  AWS_LC_JOBS='$(AWS_LC_JOBS)' CC='$(CC)' CXX='$(CXX)' \
	  sh $(HARNESS)/vendor/build-aws-lc.sh '$(AWS_LC_ARCHIVE)' '$(AWS_LC_DIR)'

$(OUT): $(SOURCES) $(HEADERS) $(AWS_LC_BUILT)
	mkdir -p $(@D)
	$(CC) $(CFLAGS) $(LINK_$(BUILD)) -I$(HARNESS) -I$(AWS_LC_INCLUDE) $(AWS_LC_DEFINES) -o $@ $(SOURCES) $(AWS_LC_LIBS) -lm -pthread

compiler:
	@$(CC) --version | head -n 1

resolved:
	@$(CC) $(CFLAGS) -Q --help=target

clean:
	rm -rf build/static build/dynamic

.PHONY: build compiler resolved clean
