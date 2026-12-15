# ⚡ Splitbrain

**Break Raft in your browser, then watch a linearizability checker catch it. A deterministic five-node Raft cluster with partitions, crashes and five real consensus bugs you can plant. A fuzzer hunts for a seed that breaks it, and a Jepsen-style checker proves the damage from client histories alone. Zero dependencies, nothing to install.**

### ▶ [Try it live](https://tochpita.github.io/splitbrain/) · [Run the test suite](https://tochpita.github.io/splitbrain/tests/)

![Isolating the Raft leader with the stale-read bug planted: a second leader is elected, the old one keeps serving reads, and the checker points at the read that returned an overwritten value](docs/demo.gif)

*Above: plant "leader answers reads from local state", isolate the leader, and press Check. The majority elects n4 and moves on to x=57, while n5, still sure it is the leader, serves x=53 to a client. The checker shows that no ordering of the operations can explain that read.*

Distributed-systems courses explain *why* Raft has its rules (the up-to-date log check, persisting `votedFor`, committing only through a majority). The usual way to really believe them is to break one and see what happens, and in a real cluster that takes days of setup. Here it takes a click.

## What's inside

**Raft** (`sim.js`)
- Leader election with randomised timeouts and vote retransmission
- Log replication with consistency checks and conflict hints for faster catch-up
- Commitment through a majority of the current term (§5.4.2)
- A replicated key-value store
- Persistent state (`currentTerm`, `votedFor`, log) that survives crashes; volatile state that doesn't
- Clients bound to nodes, Jepsen-style, with followers forwarding requests to their leader

**A deterministic world.** One seeded PRNG drives message delays, losses, timeouts, client behaviour and faults, so every run replays exactly from its seed. Faults include:
- partitions
- crashes and restarts
- quick reboots
- isolating the leader
- a chaos monkey
- FoundationDB-style "buggify" reboots at the moment a node votes

**Two kinds of oracle**
- **Safety monitors** check Raft's invariants from Figure 3 of the paper as the run goes: *Election Safety* (at most one leader per term) and *State Machine Safety* (no two nodes apply different commands at one index).
- **A linearizability checker** looks only at what clients saw, with real-time bounds, including operations whose outcome is unknown because they timed out. It uses the Wing–Gong search with Lowe's memoisation, the algorithm family behind Knossos and Porcupine, and it checks each key separately. When a history fails, it finds a witness and explains it in one sentence: ① this write finished, ② that write was acknowledged, ③ then this read returned the older value.

## The bugs you can plant

Each is a one-line change in `sim.js` behind a flag. The fuzzer runs each seed for 6 simulated seconds under the chaos monkey. Over seeds 1–300:

| Bug | What goes wrong | Seeds that fail (of 300) |
|---|---|---|
| none: correct Raft | — | **0** (83,134 client operations) |
| Vote without the up-to-date log check (§5.4.1) | a leader missing committed entries overwrites them | 266 |
| Acknowledge writes before they commit | an isolated leader acknowledges writes that are then lost | 206 |
| Leader answers reads from local state | an old leader in a minority serves stale reads | 162 |
| Skip the `prevLogTerm` check in AppendEntries (§5.3) | logs diverge; nodes apply different commands at one index | 159 |
| Don't persist `votedFor` | a node that reboots mid-election votes twice; two leaders in one term | **1** (seed 242) |

The last row is the interesting one. A bug that breaks safety on 1 seed in 300 would pass most test suites. The Hunt button finds it in about a second.

## Try this

1. Tick **Leader answers reads from local state**. Press **Isolate leader**, let it run for a second, then press **Check linearizability**.
2. Tick **Don't persist votedFor**, press **Hunt**, then **Replay**. The run pauses at the moment the second leader of the same term is elected.
3. With no bugs ticked, press **Hunt**. Correct Raft survives 200 seeds of chaos.

## Tests

[`tests/`](https://tochpita.github.io/splitbrain/tests/) runs 23 tests in the browser, or with `node tests/node.js`:
- The linearizability checker agrees with a brute-force checker on 400 random histories, including histories with unknown outcomes.
- Correct Raft passes 150 chaotic runs: committed log prefixes agree on every node, there are no monitor violations, and every history is linearizable.
- It elects a leader, survives losing two of five nodes, makes no progress in a minority partition, and recovers after healing.
- Fuzzing finds each planted bug within a fixed number of seeds.
- The same seed always gives the same run.

## Honest limits

- It's a simulation: a network model, not sockets. Delays are 4–20 ms, 2% of messages are lost, and partitions are clean.
- There are no snapshots, membership changes, pre-vote or leader leases. Reads go through the log, which is correct but slow.
- Linearizability checking is NP-complete. On badly broken histories, the checker can give up and says so rather than guessing.

## Run it locally

Any static file server works, for example `python -m http.server`, then open `/index.html`. There's no build step and there are no dependencies.

## References

- Diego Ongaro and John Ousterhout, *In Search of an Understandable Consensus Algorithm* (Raft), USENIX ATC 2014
- Maurice Herlihy and Jeannette Wing, *Linearizability: A Correctness Condition for Concurrent Objects*, 1990
- Jeannette Wing and Chun Gong, *Testing and Verifying Concurrent Objects*, 1993; Gavin Lowe, *Testing for Linearizability*, 2017
- Kyle Kingsbury's Jepsen analyses, and Anish Athalye's Porcupine

MIT licensed.
