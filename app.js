/* Splitbrain UI: animates the simulator, injects faults, runs the checker, hunts for failing seeds. */
(() => {
  "use strict";
  const SB = window.Splitbrain;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const TERM_COLORS = ["#5aa9ff", "#ff9d3d", "#5fd08a", "#c08bff", "#ff6b9a", "#4dd6d6", "#e6d84d", "#ff7a4d"];
  const termColor = (t) => (t === 0 ? "#3a404c" : TERM_COLORS[(t - 1) % TERM_COLORS.length]);
  const ms = (t) => `${Math.round(t)} ms`;
  const fmtV = (v) => (v === null || v === undefined ? "∅" : v);

  let sim, playing = true, speed = 0.1, lastFrame = performance.now(), seenViolations = 0;
  let highlight = new Map(), freezeWindow = null, linState = null, stopAt = null, afterStop = null;
  const bugs = {};

  // ── controls

  const bugBox = $("bugs");
  for (const [key, b] of Object.entries(SB.BUGS)) {
    const div = document.createElement("div");
    div.className = "bug";
    div.innerHTML = `<label class="check"><input type="checkbox" data-bug="${key}"> <span>${esc(b.label)}</span></label><div class="why">${esc(b.detail)}</div>`;
    bugBox.appendChild(div);
    div.querySelector("input").addEventListener("change", (e) => {
      bugs[key] = e.target.checked;
      div.classList.toggle("on", e.target.checked);
      sim.bugs[key] = e.target.checked;
    });
  }

  function reset(seed, opts = {}) {
    sim = new SB.Sim({ seed, bugs: Object.assign({}, bugs), chaos: $("chaos").checked });
    seenViolations = 0;
    highlight = new Map();
    freezeWindow = null;
    linState = null;
    stopAt = null;
    afterStop = null;
    $("seed").value = seed;
    $("verdict").innerHTML = opts.verdict || `<span class="dim">Try it: tick <b>Leader answers reads from local state</b>, press <b>Isolate leader</b>, wait a second, then <b>Check linearizability</b>. Or tick any bug and press <b>Hunt</b>.</span>`;
  }

  function setPlaying(p) {
    playing = p;
    $("play").textContent = p ? "❚❚ Pause" : "▶ Play";
    lastFrame = performance.now();
    if (p) { freezeWindow = null; }
  }

  $("play").onclick = () => setPlaying(!playing);
  $("step").onclick = () => { setPlaying(false); advance(10); render(); };
  $("speed").onchange = (e) => { speed = +e.target.value; };
  $("reset").onclick = () => { reset(Math.max(1, +$("seed").value || 1)); setPlaying(true); };
  $("chaos").onchange = (e) => sim.setChaos(e.target.checked);
  $("isolate").onclick = () => { sim.isolateLeader(); render(); };
  $("split").onclick = () => { sim.partitionRandom(); render(); };
  $("crashLeader").onclick = () => { const l = sim.currentLeader(); if (l) sim.crash(l); render(); };
  $("heal").onclick = () => {
    sim.heal();
    for (const nd of sim.nodes) if (!nd.up) sim.restart(nd);
    render();
  };
  $("check").onclick = () => { setPlaying(false); runCheck(); render(); };

  // ── simulation clock

  function advance(dt) {
    let target = sim.now + dt;
    if (stopAt !== null && target >= stopAt) target = stopAt;
    sim.runUntil(target);
    if (sim.violations.length > seenViolations) {
      seenViolations = sim.violations.length;
      setPlaying(false);
      const v = sim.violations[seenViolations - 1];
      $("verdict").innerHTML = `<div class="bad">✖ ${esc(v.text)}</div><div class="why dim">The simulation paused at ${ms(v.t)}. The log rows above show the damage.</div>`;
    }
    if (stopAt !== null && sim.now >= stopAt) {
      stopAt = null;
      setPlaying(false);
      if (afterStop) { const f = afterStop; afterStop = null; f(); }
    }
  }

  function frame(now) {
    const dt = Math.min(now - lastFrame, 100);
    lastFrame = now;
    if (playing) advance(dt * speed);
    render();
    requestAnimationFrame(frame);
  }

  // ── linearizability

  function runCheck() {
    lastNow = -1;
    const t0 = performance.now();
    const res = SB.checkHistory(sim.history, 3e6);
    const took = performance.now() - t0;
    const n = sim.history.filter((o) => !(o.kind === "get" && o.status !== "ok")).length;
    const steps = res.results.reduce((a, r) => a + r.steps, 0);
    highlight = new Map();
    if (res.ok) {
      linState = "ok";
      $("verdict").innerHTML = `<div class="good">✓ Linearizable.</div><div class="why dim">${n.toLocaleString()} operations on ${res.results.length} keys can be put in one order that respects real time and register semantics. The checker explored ${steps.toLocaleString()} search states in ${took.toFixed(0)} ms.</div>`;
      return;
    }
    if (res.unknown) {
      linState = null;
      $("verdict").innerHTML = `<div class="dim">The checker gave up after ${steps.toLocaleString()} states. Linearizability checking is NP-complete; try a shorter history.</div>`;
      return;
    }
    linState = "bad";
    const bad = res.results.find((r) => r.ok === false);
    const ops = sim.history.filter((o) => o.key === bad.key && !(o.kind === "get" && o.status !== "ok"));
    const ex = SB.explain(ops);
    let why;
    if (ex && ex.kind === "stale") {
      const { read: r, oldWrite: w, newWrite: w2 } = ex;
      if (w) highlight.set(w.id, "①");
      highlight.set(w2.id, w ? "②" : "①");
      highlight.set(r.id, w ? "③" : "②");
      why = `${w ? `① <code>put ${bad.key}=${w.value}</code> finished, then ② ` : "① "}<code>put ${bad.key}=${w2.value}</code> was acknowledged at ${ms(w2.ret)}. Then ${w ? "③" : "②"} client ${r.client + 1} read <code>${bad.key} = ${fmtV(r.result)}</code> via n${r.node + 1} at ${ms(r.invoke)}, the older value. Either the read was stale or an acknowledged write was lost.`;
      freeze([r, w, w2]);
    } else if (ex && ex.kind === "backwards") {
      const { first: a, second: b } = ex;
      highlight.set(a.id, "①"); highlight.set(b.id, "②");
      why = `Client ${a.client + 1} read <code>${bad.key} = ${fmtV(a.result)}</code>, and afterwards client ${b.client + 1} read the older value <code>${fmtV(b.result)}</code>. Time went backwards.`;
      freeze([a, b]);
    } else {
      if (bad.blame) { highlight.set(bad.blame.id, "!"); freeze([bad.blame]); }
      why = `No order of the ${bad.ops} operations on <code>${bad.key}</code> matches what the clients saw. The search got stuck after linearizing ${bad.linearized} of them.`;
    }
    $("verdict").innerHTML = `<div class="bad">✖ Not linearizable (key <code>${bad.key}</code>)</div><div class="why">${why}</div>`;
  }

  function freeze(ops) {
    const xs = ops.filter(Boolean);
    const a = Math.min(...xs.map((o) => o.invoke)), b = Math.max(...xs.map((o) => (o.status === "ok" ? o.ret : o.invoke + 400)));
    const pad = Math.max(60, (b - a) * 0.25);
    freezeWindow = [a - pad, b + pad];
  }

  // ── hunting

  let hunting = false;
  $("hunt").onclick = () => {
    if (hunting) { hunting = false; return; }
    hunting = true;
    setPlaying(false);
    const chosen = Object.keys(bugs).filter((k) => bugs[k]);
    const active = Object.fromEntries(chosen.map((k) => [k, true]));
    const start = Math.max(1, +$("seed").value || 1), max = chosen.length ? 1000 : 200;
    let seed = start, ops = 0;
    const t0 = performance.now();
    $("hunt").textContent = "Stop";
    const out = $("huntOut");
    const finish = (html) => { hunting = false; $("hunt").textContent = "Hunt for a failing seed"; out.innerHTML = html; };
    const tick = () => {
      if (!hunting) return finish(`stopped at seed ${seed}`);
      const end = performance.now() + 30;
      while (performance.now() < end) {
        if (seed >= start + max) {
          return finish(`<div class="found">${max} seeds, ${ops.toLocaleString()} client operations, no failures. ${chosen.length ? "This bug hides well. Try another starting seed." : "Correct Raft survives the chaos monkey."}</div>`);
        }
        const r = SB.fuzzOne(seed, active, 6000, { budget: 2e6 });
        ops += r.sim.history.length;
        if (r.found) {
          const f = describeFound(r);
          const tried = seed - start + 1;
          finish(`<div class="found"><b>Seed ${seed} fails</b> ${tried === 1 ? "on the first try" : `after ${tried - 1} clean run${tried === 2 ? "" : "s"} (${ops.toLocaleString()} operations, ${((performance.now() - t0) / 1000).toFixed(1)} s)`}.<br>${esc(f.text)}</div><button id="replay" class="wide">▶ Replay seed ${seed}</button>`);
          $("replay").onclick = () => replay(seed, f);
          return;
        }
        seed++;
      }
      out.textContent = `seed ${seed} · ${ops.toLocaleString()} operations checked`;
      setTimeout(tick, 0);
    };
    tick();
  };

  function describeFound(r) {
    const s = r.sim;
    if (s.violations.length) return { kind: "monitor", t: s.violations[0].t, text: s.violations[0].text };
    const bad = r.lin.results.find((x) => x.ok === false);
    const ops = s.history.filter((o) => o.key === bad.key && !(o.kind === "get" && o.status !== "ok"));
    const ex = SB.explain(ops);
    const op = ex ? ex.read || ex.second : bad.blame;
    return { kind: "lin", t: op ? op.ret || op.invoke : 3000, text: `The history on key ${bad.key} is not linearizable.` };
  }

  function replay(seed, f) {
    $("chaos").checked = true;
    reset(seed, { verdict: `<span class="dim">Replaying seed ${seed} with the chaos monkey. Watch the cluster; it will pause at the failure.</span>` });
    sim.runUntil(Math.max(0, f.t - 600));
    if (f.kind === "lin") {
      stopAt = f.t + 30;
      afterStop = runCheck;
    }
    $("speed").value = "0.1";
    speed = 0.1;
    setPlaying(true);
  }

  // ── rendering

  const CX = 260, CY = 196, R = 140, NR = 33;
  const pos = (i) => {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / 5;
    return [CX + R * Math.cos(a), CY + R * Math.sin(a)];
  };

  function renderCluster() {
    const s = sim, now = s.now;
    let h = "";
    // links
    for (let a = 0; a < s.n; a++) for (let b = a + 1; b < s.n; b++) {
      const [x1, y1] = pos(a), [x2, y2] = pos(b);
      const cut = s.group[a] !== s.group[b];
      h += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${cut ? "#ff5d6c" : "#2a303b"}" stroke-width="${cut ? 1.2 : 1}" ${cut ? 'stroke-dasharray="3 5" opacity="0.55"' : ""}/>`;
    }
    // messages
    for (const m of s.msgs) {
      if (now < m.t0 || now > m.t1) continue;
      let f = (now - m.t0) / (m.t1 - m.t0);
      if (m.dropped && f > 0.5) continue;
      const [x1, y1] = pos(m.from), [x2, y2] = pos(m.to);
      const x = x1 + (x2 - x1) * f, y = y1 + (y2 - y1) * f;
      const isRV = m.type === "RV" || m.type === "RVR";
      const col = m.dropped ? "none" : isRV ? "#c08bff" : m.type === "FWD" ? "#4dd6d6" : m.big ? "#ff9d3d" : "#5d6575";
      const r = m.big ? 5.5 : isRV || m.type === "FWD" ? 4.5 : 3;
      h += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}" fill="${col}" ${m.dropped ? `stroke="#ff5d6c" stroke-width="1.5" opacity="${(1 - f * 1.6).toFixed(2)}"` : ""}/>`;
    }
    // nodes
    for (const nd of s.nodes) {
      const [x, y] = pos(nd.id);
      const role = nd.up ? nd.role : "down";
      const fill = { leader: "#ffc24d", candidate: "#5aa9ff", follower: "#2b313c", down: "#1a1d24" }[role];
      const stroke = { leader: "#ffe09a", candidate: "#9ccaff", follower: "#8a93a3", down: "#ff5d6c" }[role];
      const txt = role === "leader" || role === "candidate" ? "#10131a" : "#dde1e8";
      h += `<g class="node" data-id="${nd.id}">`;
      if (s.group.some((g) => g) && nd.up) h += `<circle cx="${x}" cy="${y}" r="${NR + 9}" fill="none" stroke="${s.group[nd.id] ? "#c08bff" : "#4dd6d6"}" stroke-width="2" stroke-dasharray="2 3" opacity="0.8"/>`;
      h += `<circle cx="${x}" cy="${y}" r="${NR}" fill="${fill}" stroke="${stroke}" stroke-width="2"/>`;
      if (nd.up && nd.role !== "leader" && nd.deadline > nd.timerStart) {
        const fr = Math.max(0, Math.min(1, (now - nd.timerStart) / (nd.deadline - nd.timerStart)));
        const a0 = -Math.PI / 2, a1 = a0 + fr * 2 * Math.PI, rr = NR + 4;
        if (fr > 0.01) h += `<path d="M ${x + rr * Math.cos(a0)} ${y + rr * Math.sin(a0)} A ${rr} ${rr} 0 ${fr > 0.5 ? 1 : 0} 1 ${(x + rr * Math.cos(a1)).toFixed(1)} ${(y + rr * Math.sin(a1)).toFixed(1)}" fill="none" stroke="${fr > 0.8 ? "#ff9d3d" : "#5d6575"}" stroke-width="2.5"/>`;
      }
      h += `<text x="${x}" y="${y - 4}" text-anchor="middle" font-size="15" font-weight="700" fill="${txt}" font-family="var(--mono)">n${nd.id + 1}</text>`;
      h += `<text x="${x}" y="${y + 13}" text-anchor="middle" font-size="10.5" fill="${txt}" opacity="0.85" font-family="var(--mono)">${role === "down" ? "✕ crashed" : `term ${nd.term}`}</text>`;
      // state machine contents
      const kv = `x=${fmtV(nd.kv.x)} y=${fmtV(nd.kv.y)}`;
      const ly = y > CY ? y + NR + 17 : y - NR - 9;
      h += `<text x="${x}" y="${ly}" text-anchor="middle" font-size="10.5" fill="#7f8796" font-family="var(--mono)">${nd.up ? kv : ""}</text>`;
      h += `</g>`;
    }
    $("cluster").innerHTML = h;
  }

  function renderLogs() {
    const s = sim, SZ = 17, GAP = 2, X0 = 34, COLS = 38;
    const maxLast = Math.max(...s.nodes.map((nd) => nd.log.length - 1));
    const from = Math.max(1, maxLast - COLS + 1);
    let h = "";
    for (let i = from; i <= maxLast; i++) {
      if ((i % 5 === 0) || i === from) h += `<text x="${X0 + (i - from) * (SZ + GAP) + SZ / 2}" y="9" font-size="8.5" fill="#5d6575" text-anchor="middle" font-family="var(--mono)">${i}</text>`;
    }
    for (const nd of s.nodes) {
      const y = 15 + nd.id * (SZ + 9);
      h += `<text x="0" y="${y + 12}" font-size="11" fill="${nd.up ? (nd.role === "leader" ? "#ffc24d" : "#dde1e8") : "#ff5d6c"}" font-family="var(--mono)" font-weight="600">n${nd.id + 1}</text>`;
      for (let i = from; i < nd.log.length; i++) {
        const e = nd.log[i], x = X0 + (i - from) * (SZ + GAP), col = termColor(e.term);
        const committed = i <= nd.commit;
        const flagged = s.flagged.has(i);
        h += `<rect x="${x}" y="${y}" width="${SZ}" height="${SZ}" rx="3" fill="${committed ? col : "none"}" stroke="${flagged ? "#ff5d6c" : col}" stroke-width="${flagged ? 2.5 : 1.3}" ${nd.up ? "" : 'opacity="0.45"'}/>`;
        const c = e.cmd;
        const lab = !c ? "" : c.type === "noop" ? "·" : c.type === "put" ? `${c.key}${c.value % 100}` : "r";
        h += `<text x="${x + SZ / 2}" y="${y + 12}" font-size="${lab.length > 2 ? 7 : 8.5}" text-anchor="middle" fill="${committed ? "#10131a" : col}" font-family="var(--mono)">${lab}</text>`;
      }
    }
    $("logs").innerHTML = h;
  }

  function renderTimeline() {
    const s = sim, W = 760, X0 = 58, LANE = 27;
    const [a, b] = freezeWindow || [Math.max(0, s.now - 1500), Math.max(1500, s.now)];
    const sx = (t) => X0 + ((t - a) / (b - a)) * (W - X0 - 6);
    let h = "";
    for (let c = 0; c < s.clients.length; c++) {
      const y = 18 + c * LANE;
      h += `<text x="0" y="${y + 14}" font-size="11" fill="#7f8796" font-family="var(--mono)">c${c + 1} → n${s.clients[c].node + 1}</text>`;
      h += `<line x1="${X0}" y1="${y + 22}" x2="${W - 6}" y2="${y + 22}" stroke="#222731"/>`;
    }
    // time axis
    const step = niceStep((b - a) / 6);
    for (let t = Math.ceil(a / step) * step; t <= b; t += step) {
      const x = sx(t);
      h += `<line x1="${x}" y1="4" x2="${x}" y2="${18 + s.clients.length * LANE - 6}" stroke="#1d2129"/><text x="${x}" y="${18 + s.clients.length * LANE + 6}" font-size="9" text-anchor="middle" fill="#5d6575" font-family="var(--mono)">${Math.round(t)}</text>`;
    }
    const top = [];
    for (const op of s.history) {
      const end = op.status === "ok" ? op.ret : op.status === "info" ? op.invoke + 400 : s.now;
      if (end < a || op.invoke > b) continue;
      const x1 = Math.max(X0, sx(op.invoke)), x2 = Math.min(W - 6, sx(end));
      const y = 18 + op.client * LANE + 3;
      const hl = highlight.has(op.id);
      if (hl) { top.push([op, x1, x2, y]); continue; }
      const col = op.kind === "put" ? "#ff9d3d" : "#5aa9ff";
      const dim = highlight.size && !hl;
      h += `<rect x="${x1}" y="${y}" width="${Math.max(2, x2 - x1)}" height="16" rx="3" fill="${col}" fill-opacity="${op.status === "ok" ? (dim ? 0.12 : 0.85) : 0.1}" stroke="${hl ? "#ff5d6c" : col}" stroke-width="${hl ? 2.5 : 1}" ${op.status === "info" ? 'stroke-dasharray="3 2"' : ""} ${dim ? 'opacity="0.35"' : ""}/>`;
      const lab = op.kind === "put" ? `${op.key}=${op.value}` : `${op.key}→${op.status === "ok" ? fmtV(op.result) : "…"}`;
      if (x2 - x1 > lab.length * 6 + 4) h += `<text x="${(x1 + x2) / 2}" y="${y + 12}" font-size="10" text-anchor="middle" fill="${op.status === "ok" && !dim ? "#10131a" : "#dde1e8"}" font-family="var(--mono)" font-weight="600">${lab}</text>`;
      if (op.status === "info") h += `<text x="${x2 + 3}" y="${y + 12}" font-size="11" fill="#ffc24d" font-family="var(--mono)">?</text>`;
    }
    for (const [op, x1, x2, y] of top) {
      const w = Math.max(8, x2 - x1), col = op.kind === "put" ? "#ff9d3d" : "#5aa9ff";
      h += `<rect x="${x1}" y="${y}" width="${w}" height="16" rx="3" fill="${col}" stroke="#ff5d6c" stroke-width="2.5"/>`;
      const lab = `${highlight.get(op.id)} ${op.kind === "put" ? `put ${op.key}=${op.value}` : `read ${op.key}→${fmtV(op.result)}`}`;
      const lw = lab.length * 6.4 + 10, lx = Math.min(W - lw - 2, Math.max(X0, x1 + w / 2 - lw / 2));
      h += `<rect x="${lx}" y="${y - 13}" width="${lw}" height="14" rx="3" fill="#ff5d6c"/><text x="${lx + lw / 2}" y="${y - 2.5}" font-size="10.5" text-anchor="middle" fill="#10131a" font-weight="700" font-family="var(--mono)">${lab}</text>`;
    }
    $("timeline").innerHTML = h;
  }
  function niceStep(x) {
    const p = Math.pow(10, Math.floor(Math.log10(x)));
    for (const m of [1, 2, 5, 10]) if (m * p >= x) return m * p;
    return 10 * p;
  }

  function renderSide() {
    const s = sim;
    $("clock").textContent = `t = ${Math.round(s.now)} ms`;
    const elec = s.violations.find((v) => v.kind === "election");
    const smv = s.violations.find((v) => v.kind === "statemachine");
    const lin = linState === "ok" ? ["ok", "✓", "client history is linearizable"] : linState === "bad" ? ["bad", "✖", "client history is <b>not</b> linearizable"] : ["", "·", "press <b>Check linearizability</b>"];
    $("monitors").innerHTML =
      mon(!elec, "Election Safety", elec ? "two leaders in one term" : "at most one leader per term") +
      mon(!smv, "State Machine Safety", smv ? "nodes applied different commands at one index" : "every index applies the same command everywhere") +
      `<div class="mon"><span class="st ${lin[0]}">${lin[1]}</span><span class="txt"><b>Linearizability</b>: ${lin[2]}</span></div>` +
      `<div class="mon"><span class="st"> </span><span class="txt">${s.stats.elections} elections · ${s.stats.sent.toLocaleString()} messages (${s.stats.dropped.toLocaleString()} lost) · ${s.stats.ok.toLocaleString()} ops ok, ${s.stats.info} timed out</span></div>`;
    const evs = s.events.slice(-140).reverse();
    $("events").innerHTML = evs.map((e) => `<div class="ev ${e.kind}"><span class="t">${Math.round(e.t)}</span><span>${esc(e.text)}</span></div>`).join("");
  }
  const mon = (ok, name, text) => `<div class="mon"><span class="st ${ok ? "ok" : "bad"}">${ok ? "✓" : "✖"}</span><span class="txt"><b>${name}</b>: ${text}</span></div>`;

  let lastEvents = -1, lastNow = -1;
  function render() {
    renderCluster();
    renderLogs();
    renderTimeline();
    if (sim.now !== lastNow || sim.events.length !== lastEvents) {
      renderSide();
      lastNow = sim.now;
      lastEvents = sim.events.length;
    }
  }

  $("cluster").addEventListener("click", (e) => {
    const g = e.target.closest(".node");
    if (!g) return;
    const nd = sim.nodes[+g.dataset.id];
    if (nd.up) sim.crash(nd); else sim.restart(nd);
    render();
  });

  window.splitbrainApp = { get sim() { return sim; }, reset, setPlaying, runCheck, replay, advance };
  reset(1);
  requestAnimationFrame(frame);
})();
