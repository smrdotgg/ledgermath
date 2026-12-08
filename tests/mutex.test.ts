import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const DIR = join(ROOT, "benchmarks", "mutex");
const HARNESS = join(ROOT, "benchmarks", "harness", "c");
const BIN = join(DIR, "build", "static", "mutex");
const CHECK_EVENTS = join(ROOT, "scripts", "check-events.py");
const RUN_TIMEOUT_MS = 60_000;

const scratch = mkdtempSync(join(tmpdir(), "mutex-test-"));
const driverBin = join(scratch, "place_test");

afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});

beforeAll(() => {
	const built = spawnSync("make", ["--no-print-directory", "-s", "-C", DIR, "-B", "BUILD=static"], { encoding: "utf8" });
	if (built.status !== 0) throw new Error(`mutex static did not build:\n${built.stdout}${built.stderr}`);
	if (built.stderr.trim() !== "") throw new Error(`mutex static emitted compiler warnings:\n${built.stderr}`);

	const driverSrc = join(scratch, "place_test.c");
	writeFileSync(
		driverSrc,
		`#define main lm_mutex_main
#include "mutex.c"
#undef main

static void print_placed(const cpu_info_t *placed, int threads) {
    for (int i = 0; i < threads; i++) {
        printf("%s%d:%d:%d", i ? "," : "", placed[i].cpu, placed[i].package_id, placed[i].core_id);
    }
    putchar('\\n');
}

int main(int argc, char **argv) {
    if (argc < 2) return 99;
    const char *scenario = argv[1];
    cpu_info_t placed[64];

    /* Exercise the core_id fallback path (when thread_siblings_list is absent and socket-local
     * core IDs repeat across packages) so place_from_info must key on (package_id, core). */
    if (strcmp(scenario, "dual_socket_distinct") == 0) {
        cpu_info_t allowed[2] = {
            { .cpu = 0,  .core = 0, .core_id = 0, .package_id = 0 },
            { .cpu = 24, .core = 0, .core_id = 0, .package_id = 1 },
        };
        place_from_info("distinct_cores", 2, allowed, 2, placed);
        print_placed(placed, 2);
        return 0;
    }
    if (strcmp(scenario, "dual_socket_no_fake_smt") == 0) {
        cpu_info_t allowed[2] = {
            { .cpu = 0,  .core = 0, .core_id = 0, .package_id = 0 },
            { .cpu = 24, .core = 0, .core_id = 0, .package_id = 1 },
        };
        place_from_info("smt_siblings", 2, allowed, 2, placed);
        print_placed(placed, 2);
        return 0;
    }
    if (strcmp(scenario, "dual_socket_smt_pair") == 0) {
        cpu_info_t allowed[4] = {
            { .cpu = 0,  .core = 0, .core_id = 0, .package_id = 0 },
            { .cpu = 24, .core = 0, .core_id = 0, .package_id = 1 },
            { .cpu = 48, .core = 0, .core_id = 0, .package_id = 0 },
            { .cpu = 72, .core = 0, .core_id = 0, .package_id = 1 },
        };
        place_from_info("smt_siblings", 2, allowed, 4, placed);
        print_placed(placed, 2);
        return 0;
    }
    if (strcmp(scenario, "dual_socket_smt_no_merge") == 0) {
        cpu_info_t allowed[4] = {
            { .cpu = 0,  .core = 0, .core_id = 0, .package_id = 0 },
            { .cpu = 24, .core = 0, .core_id = 0, .package_id = 1 },
            { .cpu = 48, .core = 0, .core_id = 0, .package_id = 0 },
            { .cpu = 72, .core = 0, .core_id = 0, .package_id = 1 },
        };
        place_from_info("smt_siblings", 3, allowed, 4, placed);
        print_placed(placed, 3);
        return 0;
    }
    if (strcmp(scenario, "dual_socket_96vcpu_distinct_48") == 0 ||
        strcmp(scenario, "dual_socket_96vcpu_distinct_49") == 0 ||
        strcmp(scenario, "dual_socket_96vcpu_smt_2") == 0) {
        cpu_info_t allowed[96];
        for (int c = 0; c < 24; c++) {
            allowed[c]      = (cpu_info_t){ .cpu = c,      .core = c,      .core_id = c, .package_id = 0 };
            allowed[24 + c] = (cpu_info_t){ .cpu = 24 + c, .core = 24 + c, .core_id = c, .package_id = 1 };
            allowed[48 + c] = (cpu_info_t){ .cpu = 48 + c, .core = c,      .core_id = c, .package_id = 0 };
            allowed[72 + c] = (cpu_info_t){ .cpu = 72 + c, .core = 24 + c, .core_id = c, .package_id = 1 };
        }
        if (strcmp(scenario, "dual_socket_96vcpu_distinct_48") == 0) {
            place_from_info("distinct_cores", 48, allowed, 96, placed);
            printf("%d,%d,%d\\n", placed[0].cpu, placed[23].cpu, placed[24].cpu);
            return 0;
        }
        if (strcmp(scenario, "dual_socket_96vcpu_distinct_49") == 0) {
            place_from_info("distinct_cores", 49, allowed, 96, placed);
            return 0;
        }
        place_from_info("smt_siblings", 2, allowed, 96, placed);
        print_placed(placed, 2);
        return 0;
    }
    return 98;
}
`,
	);
	const compiled = spawnSync(
		"cc",
		[
			"-O2",
			"-std=c11",
			"-Wall",
			"-Wextra",
			"-D_GNU_SOURCE",
			"-I",
			DIR,
			"-I",
			HARNESS,
			"-o",
			driverBin,
			driverSrc,
			join(HARNESS, "lm.c"),
			join(HARNESS, "lm_event.c"),
			"-pthread",
		],
		{ encoding: "utf8" },
	);
	if (compiled.status !== 0) throw new Error(`mutex place_test did not compile:\n${compiled.stdout}${compiled.stderr}`);
}, RUN_TIMEOUT_MS);

describe("mutex dual-socket (package, core) topology placement", () => {
	test("distinct_cores treats identical core indices on different packages as separate cores", () => {
		const res = spawnSync(driverBin, ["dual_socket_distinct"], { encoding: "utf8" });
		expect(res.status, res.stderr).toBe(0);
		expect(res.stdout.trim()).toBe("0:0:0,24:1:0");
	});

	test("smt_siblings refuses to alias CPUs with the same core index across different packages", () => {
		const res = spawnSync(driverBin, ["dual_socket_no_fake_smt"], { encoding: "utf8" });
		expect(res.status).toBe(2);
		expect(res.stderr).toContain("placement smt_siblings is impossible here");
	});

	test("smt_siblings selects siblings sharing both package_id and core, and never merges counts across sockets", () => {
		const ok = spawnSync(driverBin, ["dual_socket_smt_pair"], { encoding: "utf8" });
		expect(ok.status, ok.stderr).toBe(0);
		expect(ok.stdout.trim()).toBe("0:0:0,48:0:0");

		const bad = spawnSync(driverBin, ["dual_socket_smt_no_merge"], { encoding: "utf8" });
		expect(bad.status).toBe(2);
		expect(bad.stderr).toContain("placement smt_siblings is impossible here");
	});

	test("handles dual-socket 96-vCPU topology (48 physical cores across 2 packages with repeated core_id 0..23)", () => {
		const d48 = spawnSync(driverBin, ["dual_socket_96vcpu_distinct_48"], { encoding: "utf8" });
		expect(d48.status, d48.stderr).toBe(0);
		expect(d48.stdout.trim()).toBe("0,23,24");

		const d49 = spawnSync(driverBin, ["dual_socket_96vcpu_distinct_49"], { encoding: "utf8" });
		expect(d49.status).toBe(2);
		expect(d49.stderr).toContain("48 cores");

		const smt2 = spawnSync(driverBin, ["dual_socket_96vcpu_smt_2"], { encoding: "utf8" });
		expect(smt2.status, smt2.stderr).toBe(0);
		expect(smt2.stdout.trim()).toBe("0:0:0,48:0:0");
	});

	test("static mutex --quick produces a valid event stream", () => {
		const ran = spawnSync(BIN, ["--quick"], { encoding: "utf8", timeout: RUN_TIMEOUT_MS, env: { ...process.env, LM_SAMPLES: "1" } });
		expect(ran.status, ran.stderr).toBe(0);
		const checked = spawnSync("python3", [CHECK_EVENTS, "--quick"], { input: ran.stdout, encoding: "utf8" });
		expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);
	});
});
