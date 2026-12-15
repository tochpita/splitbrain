// Shared test runner for the browser (tests/index.html) and Node (`node tests/node.js`).
function runSplitbrainTests(SB) {
  const { Sim, checkRegister, checkHistory, explain, fuzzOne, mulberry32 } = SB;
  const results = [];
  const test = (name, fn) => {
    try { const d = fn(); results.push({ name, ok: d === true || d === undefined, detail: d === true || d === undefined ? "" : String(d) }); }
    catch (e) { results.push({ name, ok: false, detail: "threw: " + e.message }); }
  };
  const P = (value, invoke, ret, status = "ok") => ({ kind: "put", value, invoke, ret, status });
  const G = (result, invoke, ret, status = "ok") => ({ kind: "get", result, invoke, ret, status });

  // ── linearizability checker

  test("sequential history is linearizable", () => checkRegister([P(1, 0, 1), G(1, 2, 3), P(2, 4, 5), G(2, 6, 7)]).ok === true);
  test("read of the initial value", () => checkRegister([G(null, 0, 1), P(1, 2, 3)]).ok === true);
  test("stale read is rejected", () => checkRegister([P(1, 0, 1), P(2, 2, 3), G(1, 4, 5)]).ok === false);
  test("overlapping read may see either value", () =>
    checkRegister([P(1, 0, 1), P(2, 2, 6), G(1, 3, 4)]).ok === true && checkRegister([P(1, 0, 1), P(2, 2, 6), G(2, 3, 4)]).ok === true);
  test("reads may not go back in time", () => checkRegister([P(1, 0, 1), P(2, 2, 10), G(2, 3, 4), G(1, 5, 6)]).ok === false);
  test("an unacknowledged write may take effect later", () => checkRegister([P(1, 0, 1), P(2, 2, null, "info"), G(1, 5, 6), G(2, 7, 8)]).ok === true);
  test("an unacknowledged write may never take effect", () => checkRegister([P(1, 0, 1), P(2, 2, null, "info"), G(1, 5, 6)]).ok === true);
  test("a read can't see a write that started after it returned", () => checkRegister([G(1, 0, 1), P(1, 2, 3)]).ok === false);

  test("checker agrees with brute force on 400 random histories", () => {
    const rnd = mulberry32(7);
    for (let k = 0; k < 400; k++) {
      const n = 2 + Math.floor(rnd() * 5), ops = [];
      let v = 0;
      for (let i = 0; i < n; i++) {
        const a = Math.floor(rnd() * 20), b = a + 1 + Math.floor(rnd() * 8);
        const status = rnd() < 0.15 ? "info" : "ok";
        if (rnd() < 0.5) ops.push(P(++v, a, status === "ok" ? b : null, status));
        else ops.push(G(rnd() < 0.2 ? null : 1 + Math.floor(rnd() * Math.max(1, v)), a, b));
      }
      const want = bruteLinearizable(ops), got = checkRegister(ops).ok;
      if (want !== got) return `history ${k}: brute force says ${want}, checker says ${got}: ${JSON.stringify(ops)}`;
    }
  });

  // Try every order of every subset of unacknowledged writes.
  function bruteLinearizable(ops) {
    const must = ops.filter((o) => o.status === "ok"), maybe = ops.filter((o) => o.status !== "ok");
    for (let m = 0; m < 1 << maybe.length; m++) {
      const use = must.concat(maybe.filter((_, i) => (m >> i) & 1));
      if (permute(use, [], null)) return true;
    }
    return false;
    function permute(left, order, state) {
      if (!left.length) return true;
      for (let i = 0; i < left.length; i++) {
        const o = left[i];
        // o can go next only if no remaining op returned before o was invoked
        if (left.some((x) => x !== o && x.status === "ok" && x.ret < o.invoke)) continue;
        if (o.kind === "get" && o.result !== state) continue;
        const rest = left.slice(0, i).concat(left.slice(i + 1));
        if (permute(rest, order, o.kind === "put" ? o.value : state)) return true;
      }
      return false;
    }
  }

  test("explains a stale read", () => {
    const e = explain([P(1, 0, 1), P(2, 2, 3), G(1, 4, 5)]);
    return (e && e.kind === "stale" && e.read.result === 1 && e.newWrite.value === 2) || JSON.stringify(e);
  });

  // ── the Raft implementation

  test("same seed, same run", () => {
    const a = new Sim({ seed: 42, chaos: true }), b = new Sim({ seed: 42, chaos: true });
    a.runUntil(3000); b.runUntil(3000);
    return JSON.stringify(a.history) === JSON.stringify(b.history) || "histories differ";
  });
  test("elects a leader within a second", () => {
    const s = new Sim({ seed: 3 });
    s.runUntil(1000);
    return !!s.currentLeader() || "no leader";
  });
  test("serves client operations without faults", () => {
    const s = new Sim({ seed: 5, drop: 0 });
    s.runUntil(3000);
    const r = checkHistory(s.history);
    return (s.stats.ok > 100 && s.stats.info === 0 && r.ok) || `ok=${s.stats.ok} info=${s.stats.info} lin=${r.ok}`;
  });
  test("survives the loss of two nodes", () => {
    const s = new Sim({ seed: 8 });
    s.runUntil(800);
    s.crash(s.nodes[0]); s.crash(s.nodes[1]);
    const before = s.stats.ok;
    s.runUntil(3000);
    return s.stats.ok - before > 50 || `only ${s.stats.ok - before} ops completed`;
  });
  test("a minority partition makes no progress", () => {
    const s = new Sim({ seed: 9, drop: 0 });
    s.runUntil(800);
    const l = s.currentLeader();
    s.partition([l.id]);
    s.runUntil(1600);
    const lead = s.nodes[l.id];
    const commitBefore = lead.commit;
    s.runUntil(3000);
    return lead.commit === commitBefore || "isolated leader kept committing";
  });
  test("recovers after the network heals", () => {
    const s = new Sim({ seed: 11, chaos: true });
    s.runUntil(5000);
    s.chaos = false;
    s.heal();
    for (const nd of s.nodes) if (!nd.up) s.restart(nd);
    const before = s.stats.ok;
    s.runUntil(7000);
    return s.stats.ok - before > 50 || `only ${s.stats.ok - before} ops after healing`;
  });
  test("committed log prefixes agree on all nodes (60 chaotic runs)", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const s = new Sim({ seed, chaos: true });
      s.runUntil(4000);
      for (const a of s.nodes) for (const b of s.nodes) {
        const k = Math.min(a.commit, b.commit);
        for (let i = 1; i <= k; i++) if (a.log[i].uid !== b.log[i].uid) return `seed ${seed}: n${a.id + 1} and n${b.id + 1} differ at committed index ${i}`;
      }
    }
  });
  test("correct Raft passes 150 chaotic fuzz runs", () => {
    let ops = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const r = fuzzOne(seed, {}, 6000, { budget: 2e6 });
      ops += r.sim.history.length;
      if (!r.safety) return `seed ${seed}: ${r.sim.violations[0].text}`;
      if (r.unknown) return `seed ${seed}: checker gave up`;
      if (!r.linearizable) return `seed ${seed}: history is not linearizable`;
    }
    return ops > 25000 || `only ${ops} operations`;
  });

  // ── each planted bug is found by fuzzing
  const expected = { noLogCheck: 20, earlyAck: 20, skipPrevCheck: 20, staleReads: 60, forgetVote: 300 };
  for (const [bug, limit] of Object.entries(expected)) {
    test(`fuzzing finds “${SB.BUGS[bug].label}” within ${limit} seeds`, () => {
      for (let seed = 1; seed <= limit; seed++) if (fuzzOne(seed, { [bug]: true }).found) return true;
      return "not found";
    });
  }
  return results;
}

if (typeof module !== "undefined" && module.exports) module.exports = runSplitbrainTests;
