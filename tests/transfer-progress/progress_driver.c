/* The tests' way into benchmarks/harness/c/lm_progress.h
 * (tests/transfer-progress.test.ts). Built by the test with this machine's
 * compiler, never by the box.
 *
 *   progress_driver steps TOTAL...          lm_progress_step of each TOTAL, one JSON line
 *   progress_driver run TOTAL BYTES...      lm_progress_init(TOTAL), then lm_progress_note of each
 *                                           byte count in turn, with the real clock; writes the
 *                                           points with lm_progress_lines, then lm_progress_event
 *   progress_driver zero BYTES...           the same on a struct of zero bytes, never initialised
 *   progress_driver take TOTAL BYTES@T...   lm_progress_take_at of each byte count at time T
 *                                           (whether due or not), then the points as `run` writes them
 *
 * Every JSON line is an event line, so the lines go through the harness's
 * own writers: what a benchmark writes is what is checked.
 */
#include "lm.h"
#include "lm_event.h"
#include "lm_lines.h"
#include "lm_progress.h"

#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static uint64_t number(const char *text) {
    char *end = NULL;
    unsigned long long v = strtoull(text, &end, 10);
    if (end == text || (*end != '\0' && *end != '@')) {
        fprintf(stderr, "not a number: %s\n", text);
        exit(2);
    }
    return (uint64_t)v;
}

static void write_both(const lm_progress *p, uint64_t anchor) {
    lm_lines b;
    lm_lines_init(&b);
    lm_lines_begin(&b, "progress_lines", anchor);
    lm_lines_u64(&b, "next", p->next);
    lm_lines_u64(&b, "count", p->count);
    lm_lines_bool(&b, "on", lm_progress_on(p));
    lm_progress_lines(&b, "progress", p, "test_anchor", anchor);
    lm_lines_end(&b);
    lm_lines_flush(&b);
    lm_lines_free(&b);

    lm_event e;
    lm_event_begin(&e, "progress_event", anchor);
    lm_progress_event(&e, NULL, p, "test_anchor", anchor);
    lm_event_emit(&e);
}

int main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr, "usage: progress_driver steps|run|zero|take ...\n");
        return 2;
    }
    const char *command = argv[1];
    if (strcmp(command, "steps") == 0) {
        lm_lines b;
        lm_lines_init(&b);
        lm_lines_begin(&b, "steps", 1);
        lm_lines_array(&b, "steps");
        for (int i = 2; i < argc; i++) lm_lines_u64(&b, NULL, lm_progress_step(number(argv[i])));
        lm_lines_end(&b);
        lm_lines_flush(&b);
        lm_lines_free(&b);
        return 0;
    }
    lm_progress p;
    int first = 2;
    if (strcmp(command, "zero") == 0) {
        memset(&p, 0, sizeof(p));
    } else {
        if (argc < 3) return 2;
        memset(&p, 0xa5, sizeof(p)); /* whatever was there before: init must set all it reads */
        lm_progress_init(&p, number(argv[2]));
        first = 3;
    }
    if (strcmp(command, "take") == 0) {
        for (int i = first; i < argc; i++) {
            const char *at = strchr(argv[i], '@');
            if (at == NULL) return 2;
            lm_progress_take_at(&p, number(argv[i]), number(at + 1));
        }
        write_both(&p, 0);
        return 0;
    }
    uint64_t anchor = lm_now_ns();
    for (int i = first; i < argc; i++) lm_progress_note(&p, number(argv[i]));
    write_both(&p, anchor);
    return 0;
}
