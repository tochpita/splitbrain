/*
 * Splitbrain — a deterministic Raft simulator with fault injection, planted bugs,
 * safety monitors and a linearizability checker.
 *
 *   • 5 Raft nodes: leader election, log replication, commitment, a key-value state machine
 *   • a simulated network with delays, loss and partitions; crash / restart with persistent state
 *   • clients that issue reads and writes and record a history with real-time bounds
 *   • monitors for Election Safety and State Machine Safety (Raft paper, Fig. 3)
 *   • a Wing–Gong / Lowe linearizability checker with memoisation (the algorithm behind
 *     Knossos and Porcupine), run per key
 *
 * Everything is driven by one seeded PRNG, so any run can be replayed exactly.
 * Zero dependencies; runs in browsers and Node.
 */
function SplitbrainFactory() {
  "use strict";

  function mulberry32(seed) {
    return () => {
      seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Binary min-heap of events ordered by (time, sequence number).
  class Heap {
    constructor() { this.a = []; }
    get size() { return this.a.length; }
    peek() { return this.a[0]; }
    less(x, y) { return x.t < y.t || (x.t === y.t && x.seq < y.seq); }
    push(x) {
      const a = this.a;
      a.push(x);
      let i = a.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (!this.less(a[i], a[p])) break;
        [a[i], a[p]] = [a[p], a[i]];
        i = p;
      }
    }
    pop() {
      const a = this.a, top = a[0], last = a.pop();
      if (a.length) {
        a[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < a.length && this.less(a[l], a[m])) m = l;
          if (r < a.length && this.less(a[r], a[m])) m = r;
          if (m === i) break;
          [a[i], a[m]] = [a[m], a[i]];
          i = m;
        }
      }
      return top;
    }
  }

  const BUGS = {
    staleReads: {
      label: "Leader answers reads from local state",
      detail: "A popular optimisation done wrong: the leader replies to a read without checking it is still the leader. An old leader cut off in a minority partition keeps serving stale values.",
    },
    noLogCheck: {
      label: "Vote without the up-to-date log check",
      detail: "Followers grant votes to any candidate, even one whose log is missing committed entries (§5.4.1). The new leader then overwrites acknowledged writes.",
    },
    forgetVote: {
      label: "Don't persist votedFor",
      detail: "A node that crashes and restarts forgets whom it voted for, and can vote twice in one term, electing two leaders.",
    },
    earlyAck: {
      label: "Acknowledge writes before they commit",
      detail: "The leader tells the client \u201cdone\u201d as soon as the write is in its own log. If that leader is cut off before a majority stores the entry, an acknowledged write silently disappears.",
    },
    skipPrevCheck: {
      label: "Skip the prevLogTerm check in AppendEntries",
      detail: "Followers append whatever the leader sends without checking that the entry before it matches (the Log Matching property, \u00a75.3). Logs quietly diverge, and nodes apply different commands at the same index.",
    },
  };

  const RV_RETRY = 40, HEARTBEAT = 50, ELECTION_MIN = 150, ELECTION_SPREAD = 150, CLIENT_TIMEOUT = 400, MAX_BATCH = 20;

  class Sim {
    constructor(o = {}) {
      this.n = o.nodes || 5;
      this.seed = o.seed == null ? 1 : o.seed;
      this.rand = mulberry32(this.seed);
      this.bugs = Object.assign({ staleReads: false, noLogCheck: false, forgetVote: false, earlyAck: false, skipPrevCheck: false }, o.bugs);
      this.chaos = !!o.chaos;
      this.drop = o.drop == null ? 0.02 : o.drop;
      this.now = 0;
      this.q = new Heap();
      this.seq = 0;
      this.uid = 0;
      this.valueSeq = 0;
      this.group = new Array(this.n).fill(0);
      this.nodes = Array.from({ length: this.n }, (_, id) => this.freshNode(id));
      // Like Jepsen, each client is bound to one node; followers forward requests to their leader.
      this.clients = Array.from({ length: o.clients || this.n }, (_, i) => ({ id: i, node: i % this.n, op: null, gen: 0 }));
      this.history = [];
      this.violations = [];
      this.leaders = new Map();
      this.committed = [];
      this.flagged = new Set();
      this.msgs = [];
      this.events = [];
      this.stats = { sent: 0, dropped: 0, elections: 0, ok: 0, info: 0 };
      for (const nd of this.nodes) this.resetElection(nd);
      for (const c of this.clients) this.at(30 + this.rand() * 60, "client", { c: c.id });
      this.chaosPending = false;
      if (this.chaos) this.setChaos(true);
    }

    freshNode(id) {
      return {
        id, up: true, role: "follower", term: 0, votedFor: null, log: [{ term: 0, cmd: null, uid: 0 }],
        commit: 0, applied: 0, kv: {}, votes: new Set(), answered: new Set(), next: [], match: [], gen: 0, hbGen: 0,
        leader: null, pending: new Map(), deadline: 0, timerStart: 0,
      };
    }

    // ── event loop

    at(dt, kind, data) { this.q.push({ t: this.now + dt, seq: this.seq++, kind, data }); }
    note(text, kind = "info") {
      this.events.push({ t: this.now, text, kind });
      if (this.events.length > 600) this.events.splice(0, 200);
    }
    violate(kind, text) {
      this.violations.push({ t: this.now, kind, text });
      this.note(text, "violation");
    }
    runUntil(t) {
      while (this.q.size && this.q.peek().t <= t) {
        const e = this.q.pop();
        this.now = e.t;
        this.handle(e);
      }
      if (t > this.now) this.now = t;
    }
    handle(e) {
      const d = e.data;
      switch (e.kind) {
        case "deliver": return this.deliver(d);
        case "election": {
          const nd = this.nodes[d.id];
          if (nd.up && nd.gen === d.gen && nd.role !== "leader") this.startElection(nd);
          return;
        }
        case "heartbeat": {
          const nd = this.nodes[d.id];
          if (nd.up && nd.role === "leader" && nd.hbGen === d.gen) {
            this.broadcastAE(nd);
            this.at(HEARTBEAT, "heartbeat", { id: nd.id, gen: nd.hbGen });
          }
          return;
        }
        case "rvretry": {
          const nd = this.nodes[d.id];
          if (nd.up && nd.role === "candidate" && nd.term === d.term) this.requestVotes(nd);
          return;
        }
        case "client": return this.clientTick(this.clients[d.c]);
        case "ctimeout": return this.clientTimeout(this.clients[d.c], d.gen);
        case "cresend": {
          const c = this.clients[d.c];
          if (c.op && c.gen === d.gen) this.sendToNode(c);
          return;
        }
        case "chaos":
          if (!this.chaos) { this.chaosPending = false; return; }
          return this.chaosTick();
        case "restart": return this.restart(this.nodes[d.id]);
        case "reboot": {
          const nd = this.nodes[d.id];
          if (!nd.up || this.nodes.filter((x) => !x.up).length >= 2) return;
          this.crash(nd);
          this.at(2 + this.rand() * 8, "restart", { id: nd.id });
          return;
        }
      }
    }

    // ── network

    linkOK(a, b) { return this.group[a] === this.group[b]; }
    send(from, to, msg) {
      msg.from = from;
      msg.to = to;
      this.stats.sent++;
      const delay = 4 + this.rand() * 16;
      const dropped = !this.linkOK(from, to) || this.rand() < this.drop;
      this.msgs.push({ from, to, t0: this.now, t1: this.now + delay, type: msg.type, big: !!(msg.entries && msg.entries.length), dropped });
      if (this.msgs.length > 800) this.msgs.splice(0, 300);
      if (dropped) { this.stats.dropped++; return; }
      this.at(delay, "deliver", msg);
    }
    deliver(m) {
      if (m.type === "CRESP") return this.clientResponse(m);
      const nd = this.nodes[m.to];
      if (!nd.up) return;
      if (m.type === "CREQ") return this.clientRequest(nd, m, true);
      if (m.type === "FWD") return this.linkOK(m.from, m.to) && this.clientRequest(nd, m, false);
      if (!this.linkOK(m.from, m.to)) return; // partition appeared while in flight
      if (m.term > nd.term) this.stepDown(nd, m.term);
      switch (m.type) {
        case "RV": return this.onRequestVote(nd, m);
        case "RVR":
          if (nd.role === "candidate" && m.term === nd.term) nd.answered.add(m.from);
          if (nd.role === "candidate" && m.term === nd.term && m.granted) {
            nd.votes.add(m.from);
            if (nd.votes.size * 2 > this.n) this.becomeLeader(nd);
          }
          return;
        case "AE": return this.onAppendEntries(nd, m);
        case "AER": return this.onAppendReply(nd, m);
      }
    }

    // ── Raft

    lastIndex(nd) { return nd.log.length - 1; }
    lastTerm(nd) { return nd.log[nd.log.length - 1].term; }

    resetElection(nd) {
      nd.gen++;
      const d = ELECTION_MIN + this.rand() * ELECTION_SPREAD;
      nd.timerStart = this.now;
      nd.deadline = this.now + d;
      this.at(d, "election", { id: nd.id, gen: nd.gen });
    }

    stepDown(nd, term) {
      nd.term = term;
      nd.votedFor = null;
      if (nd.role !== "follower") {
        nd.role = "follower";
        nd.pending.clear();
        nd.hbGen++;
        this.resetElection(nd);
      }
    }

    startElection(nd) {
      nd.term++;
      nd.role = "candidate";
      nd.votedFor = nd.id;
      nd.votes = new Set([nd.id]);
      nd.leader = null;
      this.stats.elections++;
      this.note(`n${nd.id + 1} starts an election for term ${nd.term}`, "election");
      nd.answered = new Set([nd.id]);
      this.resetElection(nd);
      this.requestVotes(nd);
    }
    requestVotes(nd) {
      for (let p = 0; p < this.n; p++) {
        if (!nd.answered.has(p)) this.send(nd.id, p, { type: "RV", term: nd.term, lastLogIndex: this.lastIndex(nd), lastLogTerm: this.lastTerm(nd) });
      }
      this.at(RV_RETRY, "rvretry", { id: nd.id, term: nd.term });
    }

    onRequestVote(nd, m) {
      let granted = false;
      if (m.term === nd.term && (nd.votedFor === null || nd.votedFor === m.from)) {
        const lt = this.lastTerm(nd), li = this.lastIndex(nd);
        const upToDate = m.lastLogTerm > lt || (m.lastLogTerm === lt && m.lastLogIndex >= li);
        if (upToDate || this.bugs.noLogCheck) {
          granted = true;
          nd.votedFor = m.from;
          this.resetElection(nd);
          // Buggify (FoundationDB-style targeted fault): sometimes reboot right after voting.
          if (this.chaos && this.rand() < 0.08) {
            const id = nd.id;
            this.at(1 + this.rand() * 4, "reboot", { id });
          }
        }
      }
      this.send(nd.id, m.from, { type: "RVR", term: nd.term, granted });
    }

    becomeLeader(nd) {
      nd.role = "leader";
      nd.leader = nd.id;
      this.note(`n${nd.id + 1} becomes leader of term ${nd.term}`, "leader");
      const prev = this.leaders.get(nd.term);
      if (prev !== undefined && prev !== nd.id) {
        this.violate("election", `Election Safety violated: n${prev + 1} and n${nd.id + 1} are both leaders of term ${nd.term}`);
      } else this.leaders.set(nd.term, nd.id);
      nd.log.push({ term: nd.term, cmd: { type: "noop" }, uid: ++this.uid, by: nd.id });
      nd.next = new Array(this.n).fill(this.lastIndex(nd));
      nd.match = new Array(this.n).fill(0);
      nd.match[nd.id] = this.lastIndex(nd);
      nd.gen++; // cancel the election timer
      nd.hbGen++;
      this.broadcastAE(nd);
      this.at(HEARTBEAT, "heartbeat", { id: nd.id, gen: nd.hbGen });
    }

    broadcastAE(nd) {
      for (let p = 0; p < this.n; p++) if (p !== nd.id) this.sendAE(nd, p);
    }
    sendAE(nd, p) {
      const prev = Math.max(0, Math.min(nd.next[p] - 1, this.lastIndex(nd)));
      this.send(nd.id, p, {
        type: "AE", term: nd.term, prevIndex: prev, prevTerm: nd.log[prev].term,
        entries: nd.log.slice(prev + 1, prev + 1 + MAX_BATCH), leaderCommit: nd.commit,
      });
    }

    onAppendEntries(nd, m) {
      if (m.term < nd.term) {
        this.send(nd.id, m.from, { type: "AER", term: nd.term, success: false, hint: nd.log.length });
        return;
      }
      if (nd.role !== "follower") {
        nd.role = "follower";
        nd.pending.clear();
        nd.hbGen++;
      }
      nd.leader = m.from;
      this.resetElection(nd);
      if (m.prevIndex > this.lastIndex(nd) || (nd.log[m.prevIndex].term !== m.prevTerm && !this.bugs.skipPrevCheck)) {
        this.send(nd.id, m.from, { type: "AER", term: nd.term, success: false, hint: Math.max(1, Math.min(m.prevIndex, nd.log.length)) });
        return;
      }
      let idx = m.prevIndex;
      for (const e of m.entries) {
        idx++;
        if (idx < nd.log.length) {
          if (nd.log[idx].term !== e.term) { nd.log.length = idx; nd.log.push(e); }
        } else nd.log.push(e);
      }
      if (m.leaderCommit > nd.commit) {
        nd.commit = Math.min(m.leaderCommit, idx);
        this.apply(nd);
      }
      this.send(nd.id, m.from, { type: "AER", term: nd.term, success: true, match: idx });
    }

    onAppendReply(nd, m) {
      if (nd.role !== "leader" || m.term !== nd.term) return;
      const p = m.from;
      if (m.success) {
        if (m.match > nd.match[p]) nd.match[p] = m.match;
        nd.next[p] = Math.max(nd.next[p], m.match + 1);
        this.advanceCommit(nd);
        if (nd.next[p] <= this.lastIndex(nd)) this.sendAE(nd, p);
      } else {
        nd.next[p] = Math.max(1, Math.min(nd.next[p] - 1, m.hint));
        this.sendAE(nd, p);
      }
    }

    advanceCommit(nd) {
      for (let N = this.lastIndex(nd); N > nd.commit; N--) {
        if (nd.log[N].term !== nd.term) break; // §5.4.2: only current-term entries commit by counting
        let c = 0;
        for (let p = 0; p < this.n; p++) if ((p === nd.id ? this.lastIndex(nd) : nd.match[p]) >= N) c++;
        if (c * 2 > this.n) {
          nd.commit = N;
          this.apply(nd);
          return;
        }
      }
    }

    apply(nd) {
      while (nd.applied < nd.commit && nd.applied < this.lastIndex(nd)) {
        const i = ++nd.applied;
        const e = nd.log[i];
        const g = this.committed[i];
        if (g && g.uid !== e.uid) {
          if (!this.flagged.has(i)) {
            this.flagged.add(i);
            this.violate("statemachine", `State Machine Safety violated: n${nd.id + 1} applied ${describeEntry(e)} at index ${i}, but ${describeEntry(g)} was already applied there`);
          }
        } else if (!g) this.committed[i] = e;
        let result = "ok";
        const c = e.cmd;
        if (c && c.type === "put") nd.kv[c.key] = c.value;
        else if (c && c.type === "get") result = c.key in nd.kv ? nd.kv[c.key] : null;
        if (nd.role === "leader" && nd.pending.has(i)) {
          const p = nd.pending.get(i);
          nd.pending.delete(i);
          if (p.uid === e.uid) this.replyClient(nd.id, p.c, { opId: p.opId, ok: true, result });
        }
      }
    }

    // ── clients

    replyClient(node, c, body) {
      this.at(2 + this.rand() * 8, "deliver", Object.assign({ type: "CRESP", node, c }, body));
    }

    clientRequest(nd, m, mayForward) {
      if (nd.role !== "leader") {
        if (mayForward && nd.leader !== null && nd.leader !== nd.id) {
          this.send(nd.id, nd.leader, { type: "FWD", c: m.c, opId: m.opId, cmd: m.cmd });
        } else this.replyClient(nd.id, m.c, { opId: m.opId, ok: false });
        return;
      }
      if (m.cmd.type === "get" && this.bugs.staleReads) {
        const v = m.cmd.key in nd.kv ? nd.kv[m.cmd.key] : null;
        this.replyClient(nd.id, m.c, { opId: m.opId, ok: true, result: v });
        return;
      }
      const e = { term: nd.term, cmd: m.cmd, uid: ++this.uid, by: nd.id };
      nd.log.push(e);
      nd.match[nd.id] = this.lastIndex(nd);
      if (m.cmd.type === "put" && this.bugs.earlyAck) this.replyClient(nd.id, m.c, { opId: m.opId, ok: true, result: "ok" });
      else nd.pending.set(this.lastIndex(nd), { c: m.c, opId: m.opId, uid: e.uid });
      this.broadcastAE(nd);
    }

    clientTick(c) {
      if (c.op) return;
      const key = this.rand() < 0.5 ? "x" : "y";
      const put = this.rand() < 0.5;
      const op = {
        id: this.history.length, client: c.id, kind: put ? "put" : "get", key,
        value: put ? ++this.valueSeq : undefined, invoke: this.now, ret: null, result: undefined, status: "pending", node: null,
      };
      this.history.push(op);
      c.op = op;
      c.gen++;
      this.sendToNode(c);
      this.at(CLIENT_TIMEOUT, "ctimeout", { c: c.id, gen: c.gen });
    }

    sendToNode(c) {
      const op = c.op;
      this.at(2 + this.rand() * 8, "deliver", {
        type: "CREQ", to: c.node, c: c.id, opId: op.id,
        cmd: { type: op.kind, key: op.key, value: op.value, opId: op.id },
      });
    }

    clientResponse(m) {
      const c = this.clients[m.c];
      if (!c.op || c.op.id !== m.opId) return;
      if (!m.ok) {
        this.at(15 + this.rand() * 25, "cresend", { c: c.id, gen: c.gen }); // no leader known yet: retry
        return;
      }
      const op = c.op;
      op.ret = this.now;
      op.result = m.result;
      op.status = "ok";
      op.node = m.node;
      this.stats.ok++;
      c.op = null;
      c.gen++;
      this.at(5 + this.rand() * 40, "client", { c: c.id });
    }

    clientTimeout(c, gen) {
      if (!c.op || c.gen !== gen) return;
      c.op.status = "info"; // outcome unknown: it may or may not take effect, later
      this.stats.info++;
      c.op = null;
      c.gen++;
      this.at(5 + this.rand() * 40, "client", { c: c.id });
    }

    // ── faults

    partition(groupA) {
      this.setGroups(this.group.map((_, i) => (groupA.includes(i) ? 1 : 0)));
    }
    setGroups(groups) {
      this.group = groups.slice();
      const ids = [...new Set(this.group)];
      if (ids.length < 2) return this.note("network healed", "fault");
      this.note("partition: " + ids.map((g) => "{" + this.group.map((x, i) => (x === g ? "n" + (i + 1) : "")).filter(Boolean).join(" ") + "}").join(" | "), "fault");
    }
    partitionRandom() {
      const ids = Array.from({ length: this.n }, (_, i) => i);
      for (let i = ids.length - 1; i > 0; i--) { const j = Math.floor(this.rand() * (i + 1)); [ids[i], ids[j]] = [ids[j], ids[i]]; }
      this.partition(ids.slice(0, this.rand() < 0.5 ? 1 : 2));
    }
    currentLeader() {
      let best = null;
      for (const nd of this.nodes) if (nd.up && nd.role === "leader" && (!best || nd.term > best.term)) best = nd;
      return best;
    }
    isolateLeader() {
      const l = this.currentLeader();
      if (l) this.partition([l.id]);
    }
    heal() {
      if (this.group.some((g) => g)) this.note("network healed", "fault");
      this.group.fill(0);
    }
    crash(nd) {
      if (!nd.up) return;
      nd.up = false;
      nd.gen++;
      nd.hbGen++;
      nd.pending.clear();
      this.note(`n${nd.id + 1} crashes`, "fault");
    }
    restart(nd) {
      if (nd.up) return;
      // Persistent state survives: currentTerm, votedFor, log. Everything else is volatile.
      if (this.bugs.forgetVote) nd.votedFor = null;
      Object.assign(nd, { up: true, role: "follower", commit: 0, applied: 0, kv: {}, leader: null, votes: new Set(), answered: new Set(), next: [], match: [] });
      nd.pending = new Map();
      this.resetElection(nd);
      this.note(`n${nd.id + 1} restarts (term ${nd.term}, ${this.lastIndex(nd)} log entries)`, "fault");
    }
    setChaos(on) {
      this.chaos = on;
      if (on && !this.chaosPending) {
        this.chaosPending = true;
        this.at(500 + this.rand() * 500, "chaos", {});
      }
    }
    chaosTick() {
      const r = this.rand();
      const down = this.nodes.filter((nd) => !nd.up).length;
      if (r < 0.3) this.partitionRandom();
      else if (r < 0.55) this.heal();
      else if (r < 0.75 && down < 2) {
        const ups = this.nodes.filter((nd) => nd.up);
        const nd = ups[Math.floor(this.rand() * ups.length)];
        this.crash(nd);
        this.at(100 + this.rand() * 600, "restart", { id: nd.id });
      } else if (r < 0.85 && down < 2) {
        const ups = this.nodes.filter((nd) => nd.up);
        const nd = ups[Math.floor(this.rand() * ups.length)];
        this.crash(nd);
        this.at(5 + this.rand() * 40, "restart", { id: nd.id }); // a quick reboot
      } else this.isolateLeader();
      this.at(250 + this.rand() * 600, "chaos", {});
    }
  }

  function describeEntry(e) {
    const c = e.cmd;
    if (!c) return "the initial entry";
    const from = e.by === undefined ? "" : ` from n${e.by + 1}`;
    if (c.type === "noop") return `the no-op${from} (term ${e.term})`;
    return `${c.type === "put" ? `put ${c.key}=${c.value}` : `get ${c.key}`}${from} (term ${e.term})`;
  }

  // ───────────────────────────────────────────────────────── linearizability

  // Wing & Gong's algorithm with Lowe's memoisation, for one read/write register.
  // ops: { kind: "put"|"get", value, result, invoke, ret, status: "ok"|"info"|"pending" }.
  // An op whose outcome is unknown may take effect at any point after its invocation (or never).
  function checkRegister(ops, budget = 400000) {
    const n = ops.length;
    if (!n) return { ok: true, steps: 0 };
    const evs = [];
    ops.forEach((op, i) => {
      evs.push({ t: op.invoke, call: true, i });
      evs.push({ t: op.status === "ok" ? op.ret : Infinity, call: false, i });
    });
    evs.sort((a, b) => a.t - b.t || (a.call === b.call ? 0 : a.call ? -1 : 1));
    const head = { next: null, prev: null };
    const callNode = new Array(n), retNode = new Array(n);
    let tail = head;
    for (const e of evs) {
      const node = { e, prev: tail, next: null };
      tail.next = node;
      tail = node;
      (e.call ? callNode : retNode)[e.i] = node;
    }
    const unlink = (x) => { x.prev.next = x.next; if (x.next) x.next.prev = x.prev; };
    const relink = (x) => { x.prev.next = x; if (x.next) x.next.prev = x; };
    const words = new Uint32Array(Math.ceil(n / 32));
    const cache = new Set();
    const stack = [];
    let state = null, entry = head.next, steps = 0, deepest = -1, blame = -1;
    while (head.next) {
      if (++steps > budget) return { ok: null, steps, reason: "search budget exhausted" };
      if (entry.e.call) {
        const i = entry.e.i, op = ops[i];
        const legal = op.kind === "put" || op.result === state;
        if (legal) {
          const ns = op.kind === "put" ? op.value : state;
          words[i >> 5] |= 1 << (i & 31);
          const key = words.join(",") + "#" + ns;
          if (!cache.has(key)) {
            cache.add(key);
            stack.push({ i, state });
            state = ns;
            unlink(callNode[i]);
            unlink(retNode[i]);
            entry = head.next;
            continue;
          }
          words[i >> 5] &= ~(1 << (i & 31));
        }
        entry = entry.next;
      } else {
        if (stack.length >= deepest) { deepest = stack.length; blame = entry.e.i; }
        if (!stack.length) return { ok: false, steps, blame: ops[blame], linearized: deepest };
        const top = stack.pop();
        state = top.state;
        words[top.i >> 5] &= ~(1 << (top.i & 31));
        relink(retNode[top.i]);
        relink(callNode[top.i]);
        entry = callNode[top.i].next;
      }
    }
    return { ok: true, steps };
  }

  // Registers are independent, so a history is linearizable iff each key's sub-history is.
  function checkHistory(history, budget) {
    const byKey = new Map();
    for (const op of history) {
      if (op.kind === "get" && op.status !== "ok") continue; // a read with no answer constrains nothing
      if (!byKey.has(op.key)) byKey.set(op.key, []);
      byKey.get(op.key).push(op);
    }
    const results = [];
    for (const [key, ops] of [...byKey].sort()) results.push(Object.assign({ key, ops: ops.length }, checkRegister(ops, budget)));
    return {
      ok: results.every((r) => r.ok === true),
      unknown: results.some((r) => r.ok === null),
      results,
    };
  }

  // Find a short, human-readable reason a register history is not linearizable.
  // Looks for two classic patterns; returns null when neither applies.
  function explain(ops) {
    const done = ops.filter((o) => o.status === "ok");
    const writerOf = (v) => (v === null ? { initial: true, ret: -Infinity } : ops.find((o) => o.kind === "put" && o.value === v));
    const reads = done.filter((o) => o.kind === "get").sort((a, b) => a.invoke - b.invoke);
    for (const r of reads) {
      const w = writerOf(r.result);
      if (!w || (!w.initial && w.status !== "ok")) continue;
      // Pattern 1: a newer write finished before the read began.
      for (const w2 of done) {
        if (w2.kind !== "put" || w2 === w || w2.value === r.result) continue;
        if (w.ret < w2.invoke && w2.ret < r.invoke) return { kind: "stale", read: r, oldWrite: w.initial ? null : w, newWrite: w2 };
      }
    }
    // Pattern 2: two reads that go back in time.
    for (const r1 of reads) for (const r2 of reads) {
      if (r1.ret >= r2.invoke || r1.result === r2.result) continue;
      const w1 = writerOf(r1.result), w2 = writerOf(r2.result);
      if (w1 && w2 && (w2.initial || w2.status === "ok") && w2.ret < w1.invoke) return { kind: "backwards", first: r1, second: r2 };
    }
    return null;
  }

  function fuzzOne(seed, bugs, duration = 6000, opts = {}) {
    const sim = new Sim({ seed, bugs, chaos: true, drop: opts.drop });
    sim.runUntil(duration);
    const lin = checkHistory(sim.history, opts.budget);
    return {
      seed, sim, lin,
      safety: sim.violations.length === 0,
      linearizable: lin.ok,
      unknown: lin.unknown,
      found: sim.violations.length > 0 || (!lin.ok && !lin.unknown),
    };
  }

  return { Sim, BUGS, checkRegister, checkHistory, explain, fuzzOne, describeEntry, mulberry32 };
}

if (typeof module !== "undefined" && module.exports) module.exports = SplitbrainFactory();
else if (typeof self !== "undefined") self.Splitbrain = SplitbrainFactory();
