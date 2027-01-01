// Computer player: a per-phase state machine that picks each command greedily.
//
// Every candidate command is tried on a copy of the game in the wasm core (hd_score), which also scores the
// position that results (material, threats, pull towards the enemy city). The AI knows no card by name:
// a spell is worth casting when some target makes the position better by more than the card in hand is worth.
//
// States per turn:  Leader: mine or summon → spell → unlock PM (→ back to summon) → ability → economy → end
//                   Movement: unit actives → move each unit once → end
//                   Combat: unit actives → best attack while one helps → end
// Chain open (it holds priority): the best response (enchant on the table, unit tap reaction) when it beats
// passing — hd_score resolves the chain on the copy as if both pass from then on — else Pass.

const INT_MIN = -2147483648;
const MAX_STEPS = 40;                  // commands per phase, a guard against loops
const GAIN = 15;                       // minimum improvement for a spell or an ability (1.5 material)
const MINE_LEAD = 2;                   // see mineFirst
const HAND_INDEX_SPELLS = new Set(['death.unholy_reanimation', 'neutral.salvage', 'nature.call_of_the_wild', 'death.blood_harvest']);
// Spells that take two hexes: cell + extra[0] (Wildfire: forest + the hex that burns; Pyroclastic Surge: first two).
const CELL_PAIR_SPELLS = new Set(['fire.wildfire', 'fire.pyroclastic_surge', 'nature.living_bridge']);
const CELLS = 37;
const RIVER = 2;                       // NatureSub::River

// Every course Rushing Creek may take: [lake, [3 hexes in a chain from it]]. The core checks range and the last hex.
export function* streams(S, dist) {
  const near = c => S.board.flatMap((_, d) => dist(c, d) === 1 ? [d] : []);
  for (let lake = 0; lake < CELLS; lake++) {
    if (S.board[lake].sub !== RIVER && !S.board[lake].flooded) continue;
    for (const a of near(lake)) for (const b of near(a)) for (const c of near(b))
      if (b !== lake && c !== lake && c !== a && S.board[c].kind === 0 && !S.board[c].source) yield [lake, [a, b, c]];
  }
}

export function makeAI({ M, cmdArgs, state, cards, T, TG, NONE, dist }) {
  const score = c => M._hd_score(...cmdArgs(c));
  const now = () => M._hd_eval();
  let phaseKey = '', st = '', steps = 0, done = new Set();

  // All target forms a spell or ability may take.
  function targets(S, base) {
    const out = [];
    S.units.forEach((u, i) => { if (u.alive) out.push({ ...base, target: TG.Unit, tid: i }); });
    for (let p = 0; p < 2; p++) {
      if (S.players[p].leader_alive) out.push({ ...base, target: TG.Leader, tid: p });
      out.push({ ...base, target: TG.City, tid: p });
    }
    for (let c = 0; c < CELLS; c++) out.push({ ...base, target: TG.Ground, tid: c }, { ...base, cell: c });
    return out;
  }
  function best(cands, minGain) {
    const base = now();
    let bc = null, bs = -Infinity;
    for (const c of cands) {
      const s = score(c);
      if (s !== INT_MIN && s > bs) { bs = s; bc = c; }
    }
    return bc && bs - base >= minGain ? bc : null;
  }

  function summon(S) {
    const pl = S.players[S.active], cands = [];
    pl.hand.forEach((r, h) => { if (r.kind === 1) for (let c = 0; c < CELLS; c++) cands.push({ type: T.Summon, a: h, cell: c }); });
    return best(cands, -Infinity);
  }
  // Every command form that may cast hand card h (a spell); also used by the UI to tell playable cards.
  function spellCands(S, h) {
    const pl = S.players[S.active], r = pl.hand[h], cands = [];
    if (r?.kind === 2) {
      const id = cards.spells[r.index].id;
      for (const b of [0, 1, 2, 3]) {
        const base = { type: T.CastSpell, a: h, b };
        if (b === 0) cands.push(base);
        if (id === 'death.blood_ritual' || id === 'nature.symbiosis') {   // a unit + a second own unit (or the Lich)
          if (b === 0) S.units.forEach((u, i) => {
            if (!u.alive || u.owner !== S.active) return;
            for (const to of [NONE, ...S.units.map((v, j) => j).filter(j => S.units[j].alive && S.units[j].owner === S.active && j !== i)])
              cands.push({ ...base, target: TG.Unit, tid: i, extra: [to, NONE, NONE, NONE] });
          });
        } else if (id === 'death.blood_transfusion') {   // mode b; amount in extra[0]
          for (const n of b === 1 ? [1, 2, 3] : [5]) cands.push(...targets(S, { ...base, extra: [n, NONE, NONE, NONE] }));
        } else if (id === 'death.hemorrhage') {          // all the damage into one enemy
          if (b === 0) {
            S.units.forEach((u, i) => { if (u.alive && u.owner !== S.active) cands.push({ ...base, extra: [i, NONE, NONE, NONE] }); });
            cands.push({ ...base, extra: [0x80 | (1 - S.active), NONE, NONE, NONE] });
          }
        } else if (id === 'nature.rushing_creek') {
          if (b === 0) for (const [lake, path] of streams(S, dist)) cands.push({ ...base, cell: lake, extra: [...path, NONE] });
        } else if (CELL_PAIR_SPELLS.has(id)) {
          if (b === 0) for (let c = 0; c < CELLS; c++) for (let d = 0; d < CELLS; d++) cands.push({ ...base, cell: c, extra: [d, NONE, NONE, NONE] });
        } else if (HAND_INDEX_SPELLS.has(id)) {
          const n = Math.max(pl.hand.length, pl.discard.length);
          for (let x = 0; x < n; x++) {
            const e = [x, NONE, NONE, NONE];
            cands.push({ ...base, extra: e });
            for (let c = 0; c < CELLS; c++) cands.push({ ...base, cell: c, extra: e });
          }
        } else {
          if (b < 2) cands.push(...targets(S, base));
          if (b === 0) for (let c = 0; c < CELLS; c++) cands.push({ ...base, extra: [c, NONE, NONE, NONE] });
        }
      }
    }
    return cands;
  }
  function spell(S) { return best(S.players[S.active].hand.flatMap((_, h) => spellCands(S, h)), GAIN); }
  function leaderAbility(S) {
    const cands = [];
    for (let a = 0; a <= 8; a++) for (const b of [0, 1, 2]) {
      const base = { type: T.LeaderAbility, a, b };
      if (b < 2) cands.push(base, ...targets(S, base));
      for (let c = 0; c < CELLS; c++) {              // Conquest: Blood for Desecrate, the Volkhv's step
        if (b === 2) cands.push({ ...base, cell: c });
        else cands.push({ ...base, cell: c, extra: [1, NONE, NONE, NONE] });
      }
    }
    const dis = S.players[S.active].discard.length;   // Barrow Call: a discard card back to hand / into the deck
    for (let x = 0; x < dis; x++) for (const b of [0, 1]) cands.push({ type: T.LeaderAbility, a: 9, b, extra: [x, NONE, NONE, NONE] });
    S.units.forEach((u, i) => {                     // Execute names the Reaper as `unit`
      if (u.alive && u.owner === S.active)
        S.units.forEach((v, j) => { if (v.alive && v.owner !== S.active) cands.push({ type: T.LeaderAbility, a: 4, unit: i, target: TG.Unit, tid: j }); });
    });
    return best(cands, GAIN);
  }
  function unitAbility(S) {
    const cands = [];
    S.units.forEach((u, i) => {
      if (!u.alive || u.owner !== S.active || u.elemental) return;
      const base = { type: T.UnitAbility, unit: i };
      cands.push(base, ...targets(S, base));
      if (S.phase === 2)                               // target + landing hex (Relentless Pursuit)
        S.units.forEach((t, tid) => {
          if (t.alive && t.owner !== S.active) for (let c = 0; c < CELLS; c++) cands.push({ ...base, target: TG.Unit, tid, cell: c });
        });
    });
    return best(cands, GAIN);
  }
  // Manual enchants on the table: used in the own turn only when one clearly helps.
  function activations(S) {
    const cands = [];
    S.players[S.active].enchants.forEach((_, k) => {
      const base = { type: T.Activate, a: k };
      cands.push(base, ...targets(S, base).filter(c => c.target === TG.Unit || c.cell !== undefined));
    });
    return cands;
  }
  function enchant(S) { return best(activations(S), GAIN); }
  function respond(S) {
    const cands = activations(S);
    if (S.active !== S.turn_player)
      S.units.forEach((u, i) => {
        if (!u.alive || u.owner !== S.active || u.elemental) return;
        const base = { type: T.UnitAbility, unit: i };
        cands.push(base, ...targets(S, base));
      });
    const pass = score({ type: T.Pass });
    let bc = null, bs = pass;
    for (const c of cands) { const s = score(c); if (s !== INT_MIN && s > bs) { bs = s; bc = c; } }
    return bc && bs - pass >= 1 ? bc : { type: T.Pass };
  }

  // Surtr's Onslaught: pick the hex the pushed unit lands on.
  function retreat(S) {
    let bc = null, bs = INT_MIN;
    for (let c = 0; c < CELLS; c++) {
      const cmd = { type: T.Push, unit: S.pushes[0], cell: c }, s = score(cmd);
      if (s !== INT_MIN && (bc === null || s > bs)) { bs = s; bc = cmd; }
    }
    return bc ?? { type: T.Push, unit: S.pushes[0], cell: NONE };
  }

  // Open PM to pay IM when a card in hand needs it, then go back to summoning.
  function unlock(S) {
    const pl = S.players[S.active];
    if (pl.unlocked_pm || pl.ap < 2 || pl.pm.reduce((x, y) => x + y, 0) < 1 || done.has('unlock')) return null;
    done.add('unlock');
    if (M._hd_try(...cmdArgs({ type: T.UnlockPm })) !== 0) return null;
    st = -1;                                         // next(): back to the first state
    return { type: T.UnlockPm };
  }
  const mineCmd = { type: T.Mine, a: NONE };
  // Mining takes 2 of the Leader's 3 AP, so it competes with summoning: mine first when a unit in hand waits
  // for PM of this hex's colour and the units on the board are ahead of the PM gathered by MINE_LEAD.
  function mineFirst(S) {
    const pl = S.players[S.active], colors = S.board[pl.leader_cell]?.colors ?? 0;
    const lack = pl.hand.some(r => r.kind === 1 && ['B', 'W', 'R', 'G'].some((k, i) =>
      colors >> i & 1 && (cards.units[r.index].pm_lock?.[k] ?? 0) > pl.pm[i]));
    if (!lack || M._hd_try(...cmdArgs(mineCmd)) !== 0) return null;
    const gathered = [...pl.pm, ...pl.pm_locked].reduce((x, y) => x + y, 0);
    const army = S.units.filter(u => u.alive && u.owner === S.active).length;
    return army >= gathered + MINE_LEAD ? mineCmd : null;
  }
  // Nothing better to do: mine with 2 AP left, or step the Leader onto a better tile (a source) with spare AP.
  function economy(S) {
    const pl = S.players[S.active];
    if (M._hd_try(...cmdArgs(mineCmd)) === 0) return mineCmd;
    if (pl.ap < 1 || S.board[pl.leader_cell]?.source || done.has('walk')) return null;
    done.add('walk');
    const cands = [];
    for (let c = 0; c < CELLS; c++) cands.push({ type: T.LeaderMove, cell: c });
    return best(cands, 1);
  }
  function move(S) {
    for (let i = 0; i < S.units.length; i++) {
      const u = S.units[i];
      if (!u.alive || u.owner !== S.active || done.has('m' + i)) continue;
      done.add('m' + i);
      const cands = [];
      for (let c = 0; c < CELLS; c++) cands.push({ type: T.MoveUnit, unit: i, cell: c });
      const lo = M._hd_dash_cells(i, 0) >>> 0, hi = M._hd_dash_cells(i, 1) >>> 0;
      const c = best((lo || hi) && foeInReach(S, u) ? cands.filter(k => !((k.cell < 32 ? lo >>> k.cell : hi >>> k.cell - 32) & 1)) : cands, 1);
      if (c) return c;
    }
    return null;
  }
  // A dash (Sunchosen on their land: +1 Movement) taps the unit, so it is not for one that may still fight this turn.
  function foeInReach(S, u) {
    const near = cell => dist(cell, u.cell) <= u.speed + Math.max(1, u.range), foe = S.players[1 - u.owner];
    return S.units.some(t => t.alive && t.owner !== u.owner && near(t.cell)) || (foe.leader_alive && near(foe.leader_cell))
      || S.board.some((t, c) => t.kind === 2 && t.owner === 1 - u.owner && near(c));
  }
  function attack(S) {
    const cands = [];
    S.units.forEach((u, i) => {
      if (!u.alive || u.owner !== S.active || u.tapped) return;
      for (const c of targets(S, { type: T.Attack, unit: i })) if (c.cell === undefined && c.target !== TG.Ground) cands.push(c);
    });
    return best(cands, 1);
  }

  const MACHINE = {
    0: [['mine', mineFirst], ['summon', summon], ['spell', spell], ['unlock', unlock], ['ability', leaderAbility], ['unit', unitAbility], ['enchant', enchant], ['economy', economy]],
    1: [['unit', unitAbility], ['enchant', enchant], ['move', move]],
    2: [['unit', unitAbility], ['enchant', enchant], ['attack', attack]],
  };

  // The next command for the active player, or EndPhase when the phase has nothing left that helps.
  function next() {
    const S = state();
    if (S.chain?.length) return respond(S);
    if (S.pushes?.length) return retreat(S);
    if (S.phase === 4)                               // opening hand: no T1 unit to summon early means a new one
      return { type: T.Mulligan, a: S.players[S.active].hand.some(r => r.kind === 1 && /1$/.test(cards.units[r.index].slot)) ? 0 : 1 };
    const key = `${S.turn}/${S.phase}`;
    if (key !== phaseKey) { phaseKey = key; st = 0; steps = 0; done = new Set(); }
    const states = MACHINE[S.phase] ?? [];
    if (++steps > MAX_STEPS) return { type: T.EndPhase };
    while (st < states.length) {
      const c = states[st][1](S);
      if (c) { if (st < 0) st = 0; return c; }
      st++;                                          // nothing more from this state: go to the next
    }
    return { type: T.EndPhase };
  }
  return { next, spellCands, state: () => (MACHINE[state().phase] ?? [])[st]?.[0] ?? 'end' };
}
