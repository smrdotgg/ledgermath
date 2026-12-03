# hash

How long one thread takes to hash an input of a given size, from 64 bytes to 100 MiB, with
CRC32C, with SipHash-1-3 under a fixed key (the variant Rust's `DefaultHasher` uses), or with
SHA-256, using the processor's CRC and SHA instructions when it has them.

## What a figure means

How long one core takes to hash an input of `size_bytes`, at three points between a
checksum and a cryptographic hash. One repetition hashes the whole input once, front to back:

| `algorithm` | What runs |
|---|---|
| `crc32` | CRC32C (Castagnoli): one chain of the `crc32` instruction (SSE4.2, or the ARMv8 CRC32 extension), 8 bytes each, then one byte at a time for the last 0 to 7 bytes |
| `siphash` | SipHash-1-3 with a fixed key, the shape Rust's `DefaultHasher` uses: one round per 8-byte word, then the last 0 to 7 bytes and the length in a final word |
| `sha256` | SHA-256 (FIPS 180-4): every whole 64-byte block, then the padding, which takes one more block, or two when `size_bytes` mod 64 is 56 or more; with the SHA extensions (`sha256rnds2` and friends, or ARMv8's SHA2 instructions) when the processor has them, otherwise in scalar code |

Each Run that Method `runs` v1 counts gives one figure, the time of one repetition in
nanoseconds (`time_per_repetition_ns`): the median, over the Run's counted samples, of a
sample's time divided by its repetitions. A Run it does not count gives none. The harness
reads the clock once at each edge of a sample, around the whole loop of its repetitions,
and never inside that loop. Before the counted samples it runs warmup samples, doubling the
repetitions until a sample lasts at least a second; each of the 10 counted samples the
schedule asks for then runs that many repetitions. Bytes per second (`bytes_per_second`) is
`bytes_per_repetition` × 10^9 divided by the time per repetition, where
`bytes_per_repetition` is `size_bytes`. A Series gives the 5th, 50th and 95th percentiles
of its counted Runs' figures ([Methods](https://ledgermath.com/docs/methods)).

So a figure is the time of one hash of `size_bytes`, computed again and again by one thread,
on one instance type.

## What a figure does not show

- Every repetition hashes the same input, which the program fills in before measuring
  (byte *i* holds *i* mod 256). An input that fits a cache stays there between
  repetitions: 64 bytes and 1 MiB come from the core's caches, so their figures include
  no cost of bringing new data to the processor. 100 MiB fits no cache of any scheduled
  instance type, so it is read from memory on every repetition; the Run's dump sections
  `lscpu` and `sys_cpu` record the cache sizes.
- For 64 bytes no repetition uses the result of the one before: the figure is the time per
  hash of hashes computed back to back, which the processor may overlap, not a measurement
  of one hash on its own. For long inputs there is nothing left to overlap but the
  repetition's edges.
- `crc32` is one dependent chain of `crc32` instructions, not the interleaved or
  carry-less-multiply forms that libraries such as zlib-ng, ISA-L or the Linux kernel use
  on long inputs, which run several times faster on the same processor. Nor is it CRC32C
  as iSCSI or ext4 define it: it starts from 0 and is not inverted at the end. The work is
  the same either way.
- `bytes_per_second` for `sha256` at 64 bytes is a rate of 64-byte messages, each hashed
  whole: two blocks of SHA-256's work, the message's and its padding's, for every 64 bytes.
  At 1 MiB and 100 MiB the one padding block is lost in the rest, and it is close to a rate
  of hashing a long input.
- `sha256` takes the SHA extensions where the processor has them and scalar code where it
  does not, so its code can differ between instance types; `path_taken` says which (see
  "Findings").
- For 64 bytes the program calls the July 2026 functions, written for exactly 64 bytes and
  unrolled; for any other size, the streaming ones (`input_handling` says which). Both
  give the same hash, but a 64-byte figure is not the streaming code's time for 64 bytes:
  for `crc32` that was about a quarter slower when tried on one Ice Lake core.

## Parameters

Each parameter set runs on every instance type in the schedule. Each parameter set and
instance type is a Series of its own.

The benchmark's Series and their figures are listed at
[https://api.ledgermath.com/v1/benchmarks/hash.json](https://api.ledgermath.com/v1/benchmarks/hash.json),
which says in `left_out` how many it leaves out.

| Variable | Scheduled | Meaning |
|---|---|---|
| `LM_PARAM_ALGORITHM` | `crc32`, `siphash`, `sha256` | The hash one repetition computes |
| `LM_PARAM_SIZE_BYTES` | `64`, `1048576` (all three); `104857600` (`crc32`, `sha256`) | Bytes hashed per repetition, 1 to 1073741824; any other value exits 2 |

`--quick` uses `crc32` and 64 bytes when the variables are unset. `crc32` needs SSE4.2 on
x86_64; on a processor without it the program exits 1 and says so.

The longest Run should be `sha256` of 100 MiB on `m5.large`, whose processor has no SHA
extensions: its 64-byte Series (two blocks in about 570 ns) puts scalar SHA-256 there at
about 220 MB/s, half a second a repetition, so the warmup settles on samples of about two
seconds and the Run lasts under 30 seconds, inside its timeout of 120.

## Observed values

| Key | What it is |
|---|---|
| `bytes_per_repetition` | Bytes one repetition hashes: `size_bytes` |
| `algorithm_run` | The function the measured loop calls: `crc32c`, `siphash-1-3` or `sha256` |
| `path_taken` | How it computes: on x86_64, `sse4.2` (`crc32c`), `scalar` (`siphash-1-3`, or `sha256` without the SHA extensions), or `sha-ni` (`sha256` with them); on arm64, `armv8-crc` or `software` (`crc32c`), `scalar` (`siphash-1-3`), `sha2-ce` or `software` (`sha256`) |
| `input_handling` | `fixed_64`: 64 bytes, hashed by the July 2026 function; `streaming`: any other size |

The input is allocated once, 64-byte aligned, `size_bytes` long; a repetition allocates
nothing. Peak memory is about `size_bytes`.

## Findings

`sha256` has two paths and the processor decides which: of the five instance types in the
schedule, `m5.large` has no SHA extensions and takes `scalar`; the others take `sha-ni`
(each Series' newest Run on 2026-11-26 observed so). A Series
of `sha256` therefore means the fastest SHA-256 this program has for that processor, and
`path_taken` says which it was.

## How it works

### Padding

SHA-256 hashes each whole 64-byte block of the input where it lies. What is left, 0 to 63
bytes, is copied into a 128-byte buffer on the stack, followed by `0x80`, zeros, and the
input's length in bits as 8 big-endian bytes, which end the first 64 bytes when at most
55 bytes were left, and the second 64 otherwise. SipHash-1-3 reads the last 0 to 7 bytes
little-endian into its final word, under the length's low byte.

### Elision guard

One repetition returns 64 bits of the hash (the CRC itself; SipHash's 64-bit result; the
last 8 bytes of the SHA-256 digest). Before measuring, the program checks the hash it
will measure, and exits 1 if any check fails:

- The 64-byte input's known answer, from both the 64-byte function and the streaming one:
  `0xf8a5dd8c` for `crc32`, `0xf17997ec4b4a6065` for `siphash`, `0x8c447cd1d9151108` for
  `sha256`.
- For `sha256`, FIPS 180-2's answers for `"abc"`, the empty message and the 56-byte
  message whose padding takes a second block, from the scalar code and, when it is taken,
  from the SHA extensions.
- The streaming function against a reference written another way, for every length from 0
  to 256 bytes and for the whole input: a bitwise CRC32C for `crc32`; SipHash-1-3 one byte
  at a time for `siphash`; the scalar code for `sha256` when the SHA extensions are taken.

## Building and testing

```bash
make -C benchmarks/hash                            # build/static/hash
LM_PARAM_ALGORITHM=sha256 LM_PARAM_SIZE_BYTES=1048576 LM_SAMPLES=10 ./benchmarks/hash/build/static/hash
bun test tests/hash.test.ts                        # known answers at every boundary length
```
