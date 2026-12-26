// SPDX-License-Identifier: Apache-2.0
/* Tests for the run recorder (src/cockpit-cronjobs-run) with dash and bash,
 * and for lib/runs.js. Run with: node test/wrapper.test.js */
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync, spawn } = require("child_process");
const C = require("../src/lib/cron.js");
const R = require("../src/lib/runs.js");

const WRAPPER = path.join(__dirname, "..", "src", "cockpit-cronjobs-run");
let passed = 0;
function t(name, fn) {
    try { fn(); passed++; } catch (e) { console.error("FAIL", name, "\n ", e.stack || e.message); process.exitCode = 1; }
}

const SHELLS = ["/bin/dash", "/bin/bash", "/bin/sh"].filter(s => fs.existsSync(s));

function run(shell, args, opts) {
    opts = opts || {};
    const env = Object.assign({ PATH: "/usr/bin:/bin", SHELL: "/bin/sh", CRONJOBS_STATE_DIR: opts.state }, opts.env || {});
    const r = spawnSync(shell, [WRAPPER].concat(args), { env, input: opts.input || "", maxBuffer: 64 << 20, timeout: opts.timeout });
    return { rc: r.status, out: r.stdout.toString(), err: r.stderr.toString() };
}
function records(state, id) {
    const f = runsDir(state, id, "runs.jsonl");
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
}
function tmpState() { return fs.mkdtempSync(path.join(os.tmpdir(), "cronjobs-state-")); }

/* Where the recorder keeps the runs of job id: root's under runs/, another user's
   (as these tests run in CI) under users/USER/runs/. */
const ME = os.userInfo().username;
const AS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;
function runsDir(state, id, ...rest) {
    return AS_ROOT ? path.join(state, "runs", id, ...rest) : path.join(state, "users", ME, "runs", id, ...rest);
}

t("version marker matches the page", () => {
    const text = fs.readFileSync(WRAPPER, "utf8");
    assert.ok(text.startsWith("#!/bin/sh\n"));
    assert.ok(new RegExp("^CRONJOBS_RUN_VERSION=" + C.WRAPPER_VERSION + "$", "m").test(text));
});

for (const sh of SHELLS) {
    t(sh + ": records result and output, passes output through", () => {
        const state = tmpState();
        const r = run(sh, ["job-1", "echo hello; echo oops >&2; exit 3"], { state });
        assert.strictEqual(r.rc, 3);
        assert.strictEqual(r.out, "hello\noops\n");
        const recs = records(state, "job-1");
        assert.strictEqual(recs.length, 1);
        const x = recs[0];
        assert.strictEqual(x.rc, 3);
        assert.strictEqual(x.trigger, "schedule");
        assert.strictEqual(x.bytes, 11);
        assert.strictEqual(x.truncated, false);
        assert.ok(x.end >= x.start && x.start > 1.7e9);
        assert.strictEqual(fs.readFileSync(runsDir(state, "job-1", x.out + ".out"), "utf8"), "hello\noops\n");
        const dir = fs.readdirSync(runsDir(state, "job-1")).filter(f => !f.startsWith("."));
        assert.deepStrictEqual(dir.sort(), [x.out + ".out", "runs.jsonl"].sort());
        assert.strictEqual(fs.statSync(runsDir(state, "job-1")).mode & 0o777, 0o700);
    });

    t(sh + ": big output is cut to the last 64 KiB, but passed through in full", () => {
        const state = tmpState();
        const r = run(sh, ["big", "i=0; while [ $i -lt 2000 ]; do printf '%099d\\n' $i; i=$((i+1)); done"], { state });
        assert.strictEqual(r.rc, 0);
        assert.strictEqual(r.out.length, 200000);
        const x = records(state, "big")[0];
        assert.strictEqual(x.truncated, true);
        assert.strictEqual(x.bytes, 65536);
        const kept = fs.readFileSync(runsDir(state, "big", x.out + ".out"), "utf8");
        assert.strictEqual(kept, r.out.slice(-65536));
    });

    t(sh + ": a tail that opens its standard input again, as uutils' does (Ubuntu 26.04), does not hang a short job", () => {
        const state = tmpState();
        const bin = fs.mkdtempSync(path.join(os.tmpdir(), "cronjobs-bin-"));
        /* Only without a file, and late: the job is long over by then. */
        fs.writeFileSync(path.join(bin, "tail"),
                         "#!/bin/sh\nif [ $# = 2 ]; then sleep 0.3; exec /usr/bin/tail \"$@\" < /dev/stdin; fi\nexec /usr/bin/tail \"$@\"\n",
                         { mode: 0o755 });
        const r = run(sh, ["short", "echo quick; exit 5"], { state, timeout: 10000, env: { PATH: bin + ":/usr/bin:/bin" } });
        assert.strictEqual(r.rc, 5);
        assert.strictEqual(r.out, "quick\n");
        const x = records(state, "short")[0];
        assert.strictEqual(x.rc, 5);
        assert.strictEqual(fs.readFileSync(runsDir(state, "short", x.out + ".out"), "utf8"), "quick\n");
    });

    t(sh + ": no output, no file", () => {
        const state = tmpState();
        const r = run(sh, ["quiet", "true"], { state });
        assert.strictEqual(r.rc, 0);
        const x = records(state, "quiet")[0];
        assert.strictEqual(x.out, "");
        assert.strictEqual(x.bytes, 0);
        assert.deepStrictEqual(fs.readdirSync(runsDir(state, "quiet")).filter(f => !f.startsWith(".")), ["runs.jsonl"]);
    });

    t(sh + ": keeps the last 20 runs and their output", () => {
        const state = tmpState();
        for (let k = 0; k < 25; k++) run(sh, ["many", "echo run " + k], { state });
        const recs = records(state, "many");
        assert.strictEqual(recs.length, 20);
        const outs = fs.readdirSync(runsDir(state, "many")).filter(f => f.endsWith(".out"));
        assert.strictEqual(outs.length, 20);
        assert.deepStrictEqual(outs.sort(), recs.map(x => x.out + ".out").sort());
        assert.strictEqual(fs.readFileSync(runsDir(state, "many", recs[19].out + ".out"), "utf8"), "run 24\n");
    });

    t(sh + ": manual trigger is recorded and not passed on", () => {
        const state = tmpState();
        const r = run(sh, ["man", "echo \"[${CRONJOBS_TRIGGER-unset}]\""], { state, env: { CRONJOBS_TRIGGER: "manual" } });
        assert.strictEqual(r.out, "[unset]\n");
        assert.strictEqual(records(state, "man")[0].trigger, "manual");
        run(sh, ["man", "true"], { state, env: { CRONJOBS_TRIGGER: "bogus\"" } });
        assert.strictEqual(records(state, "man")[1].trigger, "schedule");
    });

    t(sh + ": uses $SHELL like cron", () => {
        const state = tmpState();
        const r = run(sh, ["shell", "echo ${BASH_VERSION:+bash}"], { state, env: { SHELL: "/bin/bash" } });
        assert.strictEqual(r.out, "bash\n");
    });

    t(sh + ": standard input reaches the command", () => {
        const state = tmpState();
        const r = run(sh, ["in", "cat"], { state, input: "line 1\nline 2\n" });
        assert.strictEqual(r.out, "line 1\nline 2\n");
    });

    t(sh + ": runs the command even when nothing can be recorded", () => {
        const r = run(sh, ["x", "echo still; exit 4"], { state: "/proc/version/nope" });
        assert.strictEqual(r.rc, 4);
        assert.strictEqual(r.out, "still\n");
    });

    if (!AS_ROOT) {
        t(sh + ": another user's job: its runs in users/USER/runs, root's directory untouched", () => {
            const state = tmpState();
            const r = run(sh, ["mine-1", "echo mine"], { state });
            assert.strictEqual(r.rc, 0, r.err);
            assert.strictEqual(r.out, "mine\n");
            assert.strictEqual(records(state, "mine-1").length, 1);
            assert.ok(fs.existsSync(path.join(state, "users", ME, "runs", "mine-1", "runs.jsonl")));
            assert.ok(!fs.existsSync(path.join(state, "runs")));
        });

        t(sh + ": a user directory that cannot be written: the command runs anyway", () => {
            const state = tmpState();
            fs.mkdirSync(path.join(state, "users"));
            fs.mkdirSync(path.join(state, "users", ME), { mode: 0o500 });
            const r = run(sh, ["ro-1", "echo still; exit 3"], { state });
            assert.strictEqual(r.rc, 3);
            assert.strictEqual(r.out, "still\n");
            assert.deepStrictEqual(fs.readdirSync(path.join(state, "users", ME)), []);
            fs.chmodSync(path.join(state, "users", ME), 0o700);
        });
    }

    t(sh + ": bad id runs without recording", () => {
        const state = tmpState();
        const r = run(sh, ["../evil", "echo ok"], { state });
        assert.strictEqual(r.out, "ok\n");
        assert.deepStrictEqual(fs.readdirSync(state), [], "nothing made");
    });

    t(sh + ": wrong usage", () => {
        const r = run(sh, ["only-id"], { state: tmpState() });
        assert.strictEqual(r.rc, 2);
        assert.ok(/usage/.test(r.err));
    });

    t(sh + ": the job keeps its umask", () => {
        const state = tmpState();
        const r = spawnSync(sh, ["-c", "umask 022; " + sh + " " + WRAPPER + " um 'umask; touch " + state + "/made'"],
                            { env: { PATH: "/usr/bin:/bin", SHELL: "/bin/sh", CRONJOBS_STATE_DIR: state } });
        assert.strictEqual(r.stdout.toString(), "0022\n");
        assert.strictEqual(fs.statSync(path.join(state, "made")).mode & 0o777, 0o644);
        assert.strictEqual(fs.statSync(runsDir(state, "um")).mode & 0o777, 0o700);
    });

    t(sh + ": the job keeps its environment", () => {
        const state = tmpState();
        const r = run(sh, ["envx", "echo \"$dir|$max|$start|$id|$cmd|$sh\""], { state,
            env: { dir: "/srv/backup", max: "3", start: "yes", id: "i", cmd: "c", sh: "s" } });
        assert.strictEqual(r.out, "/srv/backup|3|yes|i|c|s\n");
    });

    t(sh + ": a failing recorder never breaks the job", () => {
        const state = tmpState();
        const shim = fs.mkdtempSync(path.join(os.tmpdir(), "cronjobs-shim-"));
        fs.writeFileSync(path.join(shim, "tail"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        const r = run(sh, ["tailfail", "i=0; while [ $i -lt 3000 ]; do echo line $i; i=$((i+1)); done; echo done"],
                      { state, env: { PATH: shim + ":/usr/bin:/bin" } });
        assert.strictEqual(r.rc, 0);
        assert.ok(r.out.endsWith("line 2999\ndone\n"));
        assert.strictEqual(records(state, "tailfail")[0].rc, 0);
    });

    t(sh + ": a run that died is recorded as aborted", () => {
        const state = tmpState();
        const dir = runsDir(state, "dead");
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(dir, "20261012T020000Z-999999.running"), '{"start":1791770400,"pid":999999,"trigger":"schedule"}\n');
        run(sh, ["dead", "echo next"], { state });
        const recs = records(state, "dead");
        assert.strictEqual(recs.length, 2);
        assert.deepStrictEqual(recs[0], { start: 1791770400, end: null, rc: null, trigger: "schedule", bytes: 0,
                                          truncated: false, out: "", aborted: true });
        assert.ok(!fs.existsSync(path.join(dir, "20261012T020000Z-999999.running")));
    });

    t(sh + ": crontab line through cron's shell", () => {
        /* The wrapped line as cron hands it to /bin/sh, with a command full of quotes. */
        const state = tmpState();
        const cmd = "echo 'it'\\''s' \"$HOME\" date +\\%F | tr a-z A-Z";
        const line = C.wrapCommand("q-0001", cmd, WRAPPER);
        const r = spawnSync(sh, ["-c", C.cronCommand(line).command],
                            { env: { PATH: "/usr/bin:/bin", SHELL: "/bin/sh", HOME: "/root", CRONJOBS_STATE_DIR: state } });
        const direct = spawnSync(sh, ["-c", C.cronCommand(cmd).command], { env: { PATH: "/usr/bin:/bin", HOME: "/root" } });
        assert.strictEqual(r.stdout.toString(), direct.stdout.toString());
        assert.strictEqual(records(state, "q-0001").length, 1);
    });
}

/* Parallel runs of one job: every record is complete JSON. */
t("parallel runs", () => {
    const state = tmpState();
    const sh = SHELLS[0];
    const env = { PATH: "/usr/bin:/bin", SHELL: "/bin/sh", CRONJOBS_STATE_DIR: state };
    const procs = [];
    for (let k = 0; k < 6; k++) {
        procs.push(spawnSync(sh, ["-c", `for i in 1 2 3; do ${sh} ${WRAPPER} par 'echo ${k}; sleep 0.05' & done; wait`], { env }));
    }
    const recs = records(state, "par");
    assert.strictEqual(recs.length, 18);
    recs.forEach(x => assert.strictEqual(x.rc, 0));
});

/* While running: a marker with the pid; afterwards it is gone. */
t("running marker", () => {
    const state = tmpState();
    const sh = SHELLS[0];
    const child = spawn(sh, [WRAPPER, "slow", "sleep 1"], { env: { PATH: "/usr/bin:/bin", SHELL: "/bin/sh", CRONJOBS_STATE_DIR: state } });
    const dir = runsDir(state, "slow");
    const until = Date.now() + 3000;
    let marker = null;
    while (Date.now() < until && !marker) {
        if (fs.existsSync(dir)) marker = fs.readdirSync(dir).find(f => f.endsWith(".running")) || null;
        if (!marker) spawnSync("sleep", ["0.05"]);
    }
    assert.ok(marker, "marker appears");
    const m = JSON.parse(fs.readFileSync(path.join(dir, marker), "utf8"));
    assert.strictEqual(m.pid, child.pid);
    assert.strictEqual(m.trigger, "schedule");
    spawnSync("sleep", ["1.3"]);
    assert.ok(!fs.readdirSync(dir).some(f => f.endsWith(".running")));
});

/* A job set not to overlap (the file no-overlap in its directory): a start while a run of
   it goes on is skipped with 75 and noted in skipped.jsonl, said only when started by hand.
   A run goes on while the marker's process is the recorder for this ID; here first a
   stand-in with that command line, then the recorder itself. A marker whose process is
   gone, a run of another job, and the same job without no-overlap do not hold it back. */
for (const sh of SHELLS) t(`no overlap (${path.basename(sh)})`, () => {
    const state = tmpState();
    const dir = runsDir(state, "single");
    fs.mkdirSync(dir, { recursive: true });
    const setting = path.join(dir, "no-overlap");
    fs.writeFileSync(setting, "");
    const goingOn = id => spawn("sleep", ["30"], { argv0: `cockpit-cronjobs-run ${id} 'sleep 30'`, stdio: "ignore" });
    const marker = (name, pid) => fs.writeFileSync(path.join(dir, name + ".running"), `{"start":1,"pid":${pid},"trigger":"schedule"}\n`);
    const skipped = () => {
        const f = path.join(dir, "skipped.jsonl");
        return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").map(l => JSON.parse(l)) : [];
    };
    const markers = () => fs.readdirSync(dir).filter(f => f.endsWith(".running")).sort();
    const live = goingOn("single");
    const other = goingOn("single-2");
    try {
        marker("20261020T000001Z-1", live.pid);
        let r = run(sh, ["single", "echo second"], { state });
        assert.deepStrictEqual([r.rc, r.out, r.err], [75, "", ""], "skipped, without a word");
        r = run(sh, ["single", "echo third"], { state, env: { CRONJOBS_TRIGGER: "manual" } });
        assert.deepStrictEqual([r.rc, r.out, r.err], [75, "", "cockpit-cronjobs-run: not started, a run of single is still going on\n"]);
        assert.deepStrictEqual(skipped().map(x => [x.trigger, Object.keys(x).sort().join()]),
                               [["schedule", "start,trigger"], ["manual", "start,trigger"]]);
        assert.ok(skipped().every(x => Math.abs(x.start - Date.now() / 1000) < 60), "when");
        assert.deepStrictEqual([records(state, "single"), markers()], [[], ["20261020T000001Z-1.running"]], "no run, no marker");
        for (let k = 0; k < 20; k++) run(sh, ["single", "true"], { state });
        assert.strictEqual(skipped().length, 20, "the last 20 skipped starts");
        /* without no-overlap: it starts beside the run, as with cron */
        fs.unlinkSync(setting);
        r = run(sh, ["single", "echo beside"], { state });
        assert.deepStrictEqual([r.rc, r.out], [0, "beside\n"]);
        fs.writeFileSync(setting, "");
        /* a run of another job, even one whose ID begins the same, does not hold it back */
        fs.unlinkSync(path.join(dir, "20261020T000001Z-1.running"));
        marker("20261020T000002Z-2", other.pid);
        r = run(sh, ["single", "echo another"], { state });
        assert.deepStrictEqual([r.rc, r.out], [0, "another\n"]);
        fs.unlinkSync(path.join(dir, "20261020T000002Z-2.running"));
        /* a marker whose process is gone (killed, power loss): the run starts, the old one is aborted */
        marker("20261020T000003Z-3", 999999999);
        r = run(sh, ["single", "exit 3"], { state });
        assert.strictEqual(r.rc, 3, "the command's exit code");
        assert.deepStrictEqual(records(state, "single").map(x => [x.rc, !!x.aborted]), [[0, false], [0, false], [null, true], [3, false]]);
    } finally {
        live.kill();
        other.kill();
    }
    /* the recorder itself: a slow run, and a start beside it */
    const env = { PATH: "/usr/bin:/bin", SHELL: "/bin/sh", CRONJOBS_STATE_DIR: state };
    const slow = spawn(sh, [WRAPPER, "single", "sleep 1.5"], { env, stdio: "ignore" });
    const until = Date.now() + 3000;
    while (Date.now() < until && !markers().length) spawnSync("sleep", ["0.05"]);
    assert.strictEqual(markers().length, 1, "the slow run's marker");
    const beside = run(sh, ["single", "echo beside"], { state });
    assert.strictEqual(beside.rc, 75, "not beside the recorder's own run");
    const done = Date.now() + 5000;
    while (Date.now() < done && markers().length) spawnSync("sleep", ["0.05"]);
    assert.deepStrictEqual(markers(), [], "the slow run ended");
    assert.ok(slow.pid > 0);
    assert.strictEqual(run(sh, ["single", "echo after"], { state }).out, "after\n", "starts again once it ended");
});

/* ---------- lib/runs.js ---------- */

t("parse runs", () => {
    const text = "\x1ebackup-db-1a2b\n" +
        '{"start":100,"end":103,"rc":0,"trigger":"schedule","bytes":5,"truncated":false,"out":"20261012T000140Z-1"}\n' +
        '{"start":200,"end":212,"rc":1,"trigger":"manual","bytes":0,"truncated":false,"out":""}\n' +
        "not json\n" +
        'running 1 {"start":300,"pid":42,"trigger":"schedule"}\n' +
        'running 0 {"start":250,"pid":41,"trigger":"schedule"}\n' +
        "\x1e../evil\n{\"start\":1}\n" +
        "\x1eempty\n";
    const r = R.parseRuns(text);
    assert.deepStrictEqual(Object.keys(r).sort(), ["backup-db-1a2b", "empty"]);
    const j = r["backup-db-1a2b"];
    assert.deepStrictEqual(j.running, [{ start: 300, pid: 42, trigger: "schedule" }]);
    assert.deepStrictEqual(j.runs.map(x => [x.start, R.outcome(x), R.duration(x)]), [[250, "aborted", null], [200, "failed", 12], [100, "ok", 3]]);
    assert.strictEqual(j.runs[1].trigger, "manual");
    assert.deepStrictEqual(r.empty, { runs: [], running: [], skipped: [], noOverlap: false, kb: null });
});
t("parse runs: a job that may not overlap, and the starts the recorder skipped", () => {
    const r = R.parseRuns("\x1esingle\noption no-overlap\n" +
        'skipped {"start":300,"trigger":"schedule"}\nskipped {"start":400,"trigger":"manual"}\nskipped {"start":"x"}\n' +
        'skipped not json\n{"start":100,"end":101,"rc":0,"trigger":"schedule","bytes":0,"truncated":false,"out":""}\n' +
        "\x1eother\noption something-else\n");
    assert.deepStrictEqual([r.single.noOverlap, r.single.skipped], [true, [{ start: 400, trigger: "manual" }, { start: 300, trigger: "schedule" }]]);
    assert.strictEqual(r.single.runs.length, 1, "skipped starts are no runs");
    assert.deepStrictEqual([r.other.noOverlap, r.other.skipped], [false, []]);
});
t("parse runs: bad output names are dropped", () => {
    const r = R.parseRuns('\x1ea\n{"start":1,"end":2,"rc":0,"out":"../../etc/shadow"}\n');
    assert.strictEqual(r.a.runs[0].out, "");
});
t("parse runs: disk use of the directory", () => {
    const r = R.parseRuns("\x1ea\nsize 24\n\x1eb\nsize \n\x1ec\nsize 1x\n");
    assert.strictEqual(r.a.kb, 24);
    assert.strictEqual(r.b.kb, null);
    assert.strictEqual(r.c.kb, null);
});

t("mentioned: the ID as a word, anywhere", () => {
    assert.ok(R.mentioned("0 1 * * *\t/usr/local/libexec/cockpit-cronjobs-run job-1a2b 'x'", "job-1a2b"));
    assert.ok(R.mentioned("# job-1a2b, converted", "job-1a2b"));
    assert.ok(R.mentioned("job-1a2b", "job-1a2b"));
    assert.ok(R.mentioned("a\njob-1a2b\nb", "job-1a2b"));
    assert.ok(!R.mentioned("old-job-1a2b", "job-1a2b"));
    assert.ok(!R.mentioned("job-1a2b3 job-1a2b_x xjob-1a2b", "job-1a2b"));
    assert.ok(!R.mentioned("", "job-1a2b"));
    assert.ok(!R.mentioned("a.b", "a.b"), "only valid IDs");
});
t("orphans: recorded jobs that no crontab mentions, not while running", () => {
    const byId = R.parseRuns(
        "\x1eused-0001\nsize 8\n" + '{"start":500,"end":501,"rc":0}\n' +
        "\x1ecomment-0002\n" +
        "\x1egone-0003\nsize 12\n" + '{"start":300,"end":301,"rc":1}\n' +
        "\x1egone-0004\n" + '{"start":100,"end":101,"rc":0}\n{"start":200,"end":201,"rc":0}\n' +
        "\x1erunning-0005\n" + 'running 1 {"start":400,"pid":7}\n' +
        "\x1edead-0006\n" + 'running 0 {"start":50,"pid":8}\n' +
        "\x1enever-0007\n");
    const text = "0 1 * * * /usr/local/libexec/cockpit-cronjobs-run used-0001 'x'\n" +
                 "# comment-0002 was here\n" +
                 "0 2 * * * root echo xgone-0004 gone-00041 gone-0004x\n";
    const o = R.orphans(byId, text);
    assert.deepStrictEqual(o.map(x => x.id), ["gone-0003", "gone-0004", "dead-0006", "never-0007"]);
    assert.deepStrictEqual(o[0], { key: "gone-0003", user: "root", id: "gone-0003", count: 1, last: byId["gone-0003"].runs[0], kb: 12 });
    assert.strictEqual(o[1].count, 2);
    assert.strictEqual(o[1].last.start, 200);
    assert.strictEqual(o[2].last.aborted, true);
    assert.strictEqual(o[3].last, null);
    assert.deepStrictEqual(R.orphans({}, text), []);
    const users = R.orphans(R.parseRuns("\x1ealice/gone-0008\n" + '{"start":600,"end":601,"rc":0}\n' + "\x1ealice/used-0001\n"), text);
    assert.deepStrictEqual(users.map(x => [x.key, x.user, x.id]), [["alice/gone-0008", "alice", "gone-0008"]],
                           "another user's runs by USER/ID, used when a crontab mentions the ID");
});

/* journalctl -o json from systemd 259: four runs of a throwaway service (see journal-sample.js). */
const JOURNAL = require("./journal-sample.js");
t("journal runs: one per invocation, newest first, as recorded runs", () => {
    const runs = R.parseJournal(JOURNAL.join("\n") + "\n", 20, 65536);
    assert.deepStrictEqual(runs.map(r => [r.out.slice(0, 6), R.outcome(r), r.rc, r.running]), [
        ["9ddd96", "aborted", null, false], ["786931", "failed", 2, false], ["4f7c73", "failed", 3, false], ["6d6e2f", "ok", 0, false]]);
    const ok = runs[3];
    assert.strictEqual(ok.start, 1792094339.047083);
    assert.strictEqual(ok.end, 1792094339.082235);
    assert.strictEqual(ok.output, "first line\nto stderr");
    assert.strictEqual(ok.trigger, null);
    assert.strictEqual(runs[1].output, "caf�\n/usr/bin/sh: 1: kill: Illegal number: $", "bytes that are not UTF-8 decoded leniently");
    assert.strictEqual(runs[0].output, "before the signal");
    assert.strictEqual(runs[0].aborted, true, "killed: aborted");
    assert.strictEqual(R.parseJournal(JOURNAL.join("\n"), 2, 0).length, 2, "at most keep");
});
t("journal runs: running, lost ends, cut output, lines that are no runs", () => {
    const start = JOURNAL.slice(0, 3).join("\n");
    assert.deepStrictEqual(R.parseJournal(start, 20, 65536).map(r => [r.running, r.end, R.outcome(r)]), [[true, null, "aborted"]],
                           "the newest without an end is running");
    const lost = R.parseJournal(start + "\n" + JOURNAL.slice(5).join("\n"), 20, 65536);
    assert.deepStrictEqual(lost.map(r => [r.out.slice(0, 6), r.running, r.aborted]).pop(), ["6d6e2f", false, true],
                           "an older one without an end lost it");
    const cut = R.parseJournal(JOURNAL.slice(0, 5).join("\n"), 20, 9)[0];
    assert.strictEqual(cut.output, "to stderr");
    assert.strictEqual(cut.truncated, true);
    assert.deepStrictEqual(R.parseJournal("-- No entries --\n{broken\n{\"_PID\":\"1\",\"INVOCATION_ID\":\"x\",\"__REALTIME_TIMESTAMP\":\"1\"}\n", 20, 0), []);
});

/* Rocky Linux 10.2 (systemd 257), `systemd-run --on-calendar=... /bin/sh -c 'echo failing from systemd;
   exit 1'`, the fields the page asks for: journald stored the service's one line without
   _SYSTEMD_INVOCATION_ID (the shell had ended when it looked in /proc), so it is the output of the
   run started before it. */
t("journal runs: output without an invocation belongs to the run started before it", () => {
    const id = "f7a9791f5ef74e2fbcdb657c26edd488";
    const lines = [
        { _PID: "1", INVOCATION_ID: id, MESSAGE_ID: "39f53479d3a045ac8e11786248231fbf", JOB_RESULT: "done",
          MESSAGE: "Started cj-e2e-fail.service - [systemd-run] /bin/sh -c \"echo failing from systemd; exit 1\".",
          __REALTIME_TIMESTAMP: "1792967100522192" },
        { _PID: "10381", MESSAGE: "failing from systemd", __REALTIME_TIMESTAMP: "1792967100531883" },
        { _PID: "1", INVOCATION_ID: id, MESSAGE_ID: "98e322203f7a4ed290d09fe03c09fe15", EXIT_CODE: "exited", EXIT_STATUS: "1",
          MESSAGE: "cj-e2e-fail.service: Main process exited, code=exited, status=1/FAILURE", __REALTIME_TIMESTAMP: "1792967100533323" },
        { _PID: "1", INVOCATION_ID: id, MESSAGE_ID: "d9b373ed55a64feb8242e02dbe79a49c", UNIT_RESULT: "exit-code",
          MESSAGE: "cj-e2e-fail.service: Failed with result 'exit-code'.", __REALTIME_TIMESTAMP: "1792967100533376" },
    ].map(o => JSON.stringify(o));
    const runs = R.parseJournal(lines.join("\n") + "\n", 20, 65536);
    assert.deepStrictEqual(runs.map(r => [r.out, R.outcome(r), r.rc, r.output]), [[id, "failed", 1, "failing from systemd"]]);
    assert.deepStrictEqual(R.parseJournal(lines.slice(1).join("\n"), 20, 65536).map(r => r.output), [""],
                           "a line before any run with an invocation belongs to none");
    const two = R.parseJournal(JOURNAL.concat(lines).join("\n"), 20, 65536);
    assert.strictEqual(two[0].output, "failing from systemd", "after the other runs, to the newest");
    assert.strictEqual(two.slice(1).map(r => r.output).join("\n"), R.parseJournal(JOURNAL.join("\n"), 20, 65536).map(r => r.output).join("\n"),
                       "the others keep theirs");
});

t("missed runs: the next run after the last one cron started, once its time is past", () => {
    const at = iso => Date.parse(iso);
    const run = (iso, trigger) => ({ start: at(iso) / 1000 + 0.4, trigger: trigger || "schedule" });
    const every10 = ms => C.nextRun("*/10 * * * *", ms, "UTC");
    const grace = 5 * 60 * 1000;
    const runs = [run("2026-10-20T10:20:00Z")];
    assert.strictEqual(R.missed(runs, every10, at("2026-10-20T10:34:59Z"), grace), null, "10:30 within the grace");
    assert.strictEqual(R.missed(runs, every10, at("2026-10-20T10:35:00Z"), grace), at("2026-10-20T10:30:00Z"), "10:30 missed");
    assert.strictEqual(R.missed([run("2026-10-20T10:30:00Z")].concat(runs), every10, at("2026-10-20T10:35:00Z"), grace), null, "10:30 ran");
    assert.strictEqual(R.missed([run("2026-10-20T10:33:00Z", "manual")].concat(runs), every10, at("2026-10-20T10:40:00Z"), grace),
                       at("2026-10-20T10:30:00Z"), "a run by hand does not stand in for it");
    assert.strictEqual(R.missed([run("2026-10-20T10:33:00Z", "manual"), run("2026-10-20T10:31:00Z", "manual")], every10,
                                at("2026-10-20T10:46:00Z"), grace), at("2026-10-20T10:40:00Z"), "only runs by hand: after the oldest");
    assert.strictEqual(R.missed([], every10, at("2026-10-20T12:00:00Z"), grace), null, "no run: not known when recording began");
    assert.strictEqual(R.missed(runs, () => null, at("2027-01-01T00:00:00Z"), grace), null, "no next run");
    /* cron's rules for the clock: a job daily at 02:30 runs once on the day summer time ends */
    const daily = ms => C.nextRun("30 2 * * *", ms, "Europe/Berlin");
    assert.strictEqual(R.missed([run("2026-10-24T00:30:00Z")], daily, at("2026-10-25T01:00:00Z"), grace), at("2026-10-25T00:30:00Z"));
    assert.strictEqual(R.missed([run("2026-10-25T00:30:00Z")], daily, at("2026-10-25T01:40:00Z"), grace), null,
                       "not again in the repeated hour");
});

console.log(`${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
