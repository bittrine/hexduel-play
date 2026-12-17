// Feedback layer: floating numbers, spell projectiles, hit flashes and synthesized sounds.
// Purely cosmetic: reads core events and state diffs, never touches the rules.
// Every sound is generated with WebAudio oscillators and noise, so there are no sample files.

// ---------------------------------------------------------------- sound
export function makeSFX() {
  let ac = null, out = null, noiseBuf = null;
  let on = localStorage.getItem('hexduel.sound') !== '0';

  function ctx() {
    if (!on) return null;
    if (!ac) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ac = new AC();
      out = ac.createDynamicsCompressor(); out.connect(ac.destination);
      const n = ac.sampleRate;
      noiseBuf = ac.createBuffer(1, n, n);
      const d = noiseBuf.getChannelData(0);
      for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
    }
    if (ac.state === 'suspended') ac.resume();
    return ac;
  }
  // Browsers start audio only after a user gesture.
  for (const ev of ['pointerdown', 'keydown']) addEventListener(ev, () => ctx(), { passive: true });

  function env(g, t, dur, vol, attack = 0.005) {
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  }
  function filt(type, f0, f1, t, dur, q = 1) {
    const f = ac.createBiquadFilter(); f.type = type; f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    if (f1 && f1 !== f0) f.frequency.exponentialRampToValueAtTime(f1, t + dur);
    return f;
  }
  function tone(t, { type = 'sine', f0, f1 = f0, dur, vol, attack, lp, bp, q }) {
    const o = ac.createOscillator(), g = ac.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, t + dur);
    env(g, t, dur, vol, attack);
    let node = o;
    if (lp) { const f = filt('lowpass', lp, lp, t, dur, q ?? 0.7); node.connect(f); node = f; }
    if (bp) { const f = filt('bandpass', bp, bp, t, dur, q ?? 1.5); node.connect(f); node = f; }
    node.connect(g); g.connect(out);
    o.start(t); o.stop(t + dur + 0.05);
    return o;
  }
  function noise(t, { type = 'bandpass', f0, f1 = f0, dur, vol, q = 1, attack }) {
    const s = ac.createBufferSource(), g = ac.createGain();
    s.buffer = noiseBuf; s.loop = true;
    const f = filt(type, f0, f1, t, dur, q);
    env(g, t, dur, vol, attack);
    s.connect(f); f.connect(g); g.connect(out);
    s.start(t, Math.random() * 0.5); s.stop(t + dur + 0.05);
  }

  const S = {
    step(t) { tone(t, { f0: 150, f1: 55, dur: 0.09, vol: 0.5 }); noise(t, { type: 'lowpass', f0: 500, dur: 0.05, vol: 0.25 }); },
    steps(t, n = 3) { for (let k = 0; k < n; k++) S.step(t + k * 0.15); },                     // топ-топ-топ
    swing(t) { noise(t, { f0: 500, f1: 2600, dur: 0.18, vol: 0.3, q: 1.5, attack: 0.04 }); },
    hit(t) {                                                                                     // бдыщ
      noise(t, { f0: 1400, f1: 250, dur: 0.22, vol: 0.7, q: 0.8 });
      tone(t, { type: 'triangle', f0: 190, f1: 45, dur: 0.2, vol: 0.7 });
    },
    boom(t, big = 1) {                                                                           // бабах
      noise(t, { type: 'lowpass', f0: 2200, f1: 70, dur: 0.9 * big, vol: 0.9, q: 0.5 });
      tone(t, { f0: 95, f1: 28, dur: 0.7 * big, vol: 0.9 });
    },
    ouch(t) {                                                                                    // ой
      const o = tone(t, { type: 'sawtooth', f0: 380, dur: 0.3, vol: 0.4, attack: 0.02, bp: 750, q: 2 });
      o.frequency.cancelScheduledValues(t);
      o.frequency.setValueAtTime(380, t);
      o.frequency.linearRampToValueAtTime(560, t + 0.06);
      o.frequency.exponentialRampToValueAtTime(290, t + 0.28);
    },
    die(t) {
      tone(t, { type: 'sawtooth', f0: 320, f1: 55, dur: 0.6, vol: 0.35, lp: 1100 });
      noise(t + 0.05, { type: 'lowpass', f0: 900, f1: 120, dur: 0.5, vol: 0.3 });
    },
    heal(t) { [660, 880, 1320].forEach((f, k) => tone(t + k * 0.07, { f0: f, dur: 0.4, vol: 0.16 })); },
    fire(t) { noise(t, { f0: 250, f1: 1600, dur: 0.4, vol: 0.5, q: 1, attack: 0.08 }); },     // фшух
    dark(t) {
      tone(t, { type: 'sawtooth', f0: 110, f1: 52, dur: 0.7, vol: 0.35, lp: 500, attack: 0.08 });
      tone(t, { f0: 55, dur: 0.7, vol: 0.4, attack: 0.08 });
    },
    bell(t) { [1046, 1568, 2093].forEach((f, k) => tone(t + k * 0.03, { f0: f, dur: 1.2, vol: 0.12 })); },
    wood(t) {                                                                                     // тук-тук
      for (let k = 0; k < 2; k++) {
        tone(t + k * 0.11, { type: 'triangle', f0: [392, 523][k], dur: 0.16, vol: 0.35 });
        noise(t + k * 0.11, { type: 'highpass', f0: 2500, dur: 0.03, vol: 0.2 });
      }
    },
    sparkle(t) { [1200, 1600, 2000, 2400].forEach((f, k) => tone(t + k * 0.05, { f0: f, dur: 0.18, vol: 0.08 })); },
    summon(t) { noise(t, { f0: 200, f1: 2200, dur: 0.35, vol: 0.25, attack: 0.1 }); tone(t + 0.15, { f0: 330, f1: 660, dur: 0.4, vol: 0.18 }); },
    coin(t) { tone(t, { type: 'square', f0: 988, dur: 0.08, vol: 0.08 }); tone(t + 0.08, { type: 'square', f0: 1319, dur: 0.3, vol: 0.08 }); },
    tink(t) { tone(t, { f0: 1500, dur: 0.12, vol: 0.12 }); },
    whoosh(t) { noise(t, { f0: 2000, f1: 400, dur: 0.25, vol: 0.25, attack: 0.03 }); },
    gong(t) { tone(t, { f0: 196, dur: 1.0, vol: 0.12 }); tone(t, { f0: 294, dur: 0.8, vol: 0.07 }); },
    crash(t) { S.boom(t, 1.4); noise(t + 0.05, { type: 'highpass', f0: 3000, f1: 900, dur: 0.7, vol: 0.35 }); },
    fanfare(t) {
      [523, 659, 784].forEach((f, k) => tone(t + k * 0.14, { type: 'triangle', f0: f, dur: 0.18, vol: 0.3 }));
      [523, 659, 784, 1046].forEach(f => tone(t + 0.45, { type: 'triangle', f0: f, dur: 1.2, vol: 0.18 }));
    },
    defeat(t) { [392, 311, 262].forEach((f, k) => tone(t + k * 0.3, { type: 'triangle', f0: f, dur: k === 2 ? 1.2 : 0.35, vol: 0.3 })); },
  };

  return {
    get on() { return on; },
    set on(v) { on = v; localStorage.setItem('hexduel.sound', v ? '1' : '0'); if (v) ctx(); },
    // play(name, delay seconds, ...args)
    play(name, delay = 0, ...args) {
      const a = ctx();
      if (!a || a.state !== 'running' || !S[name]) return;
      S[name](a.currentTime + 0.01 + delay, ...args);
    },
  };
}

// ---------------------------------------------------------------- visuals
// posOf(target) -> [x, y] | null on the current frame; target = {unit} | {leader} | {city} | {cell}.
// size() -> hex radius in px. redraw() repaints the board, which calls paint() at its end.
export function makeFX({ posOf, size, redraw, sfx }) {
  let items = [];
  let raf = 0;
  const now = () => performance.now();

  function loop() {
    raf = 0;
    redraw();
  }
  function kick() { if (!raf) raf = requestAnimationFrame(loop); }

  // Called at the end of every board draw.
  function paint(ctx) {
    const t = now(), s = size();
    items = items.filter(it => t < it.at + it.dur);
    for (const it of items) {
      const k = (t - it.at) / it.dur;
      if (k < 0) continue;
      ctx.save();
      DRAW[it.kind](ctx, it, k, s);
      ctx.restore();
    }
    if (items.length) kick();
  }
  const ease = k => 1 - (1 - k) ** 3;
  const at = (it, key = 'pos') => { const p = posOf(it[key]); if (p) it['_' + key] = p; return it['_' + key]; };

  const DRAW = {
    text(ctx, it, k, s) {
      const p = at(it); if (!p) return;
      const pop = k < 0.15 ? 0.6 + k / 0.15 * 0.6 : 1.2 - Math.min(0.2, (k - 0.15) * 0.5);
      const fs = s * 0.42 * (it.scale ?? 1) * pop;
      const y = p[1] - s * 0.25 - ease(k) * s * 0.7 + (it.row ?? 0) * fs * 0.9;
      ctx.globalAlpha = k > 0.7 ? (1 - k) / 0.3 : 1;
      ctx.font = `900 ${fs}px system-ui, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round'; ctx.lineWidth = Math.max(3, fs * 0.16); ctx.strokeStyle = '#000';
      ctx.strokeText(it.text, p[0], y);
      ctx.fillStyle = it.color; ctx.fillText(it.text, p[0], y);
    },
    burst(ctx, it, k, s) {
      const p = at(it); if (!p) return;
      const r = s * (0.25 + ease(k) * (it.rad ?? 0.9));
      ctx.globalAlpha = 1 - k;
      ctx.globalCompositeOperation = 'lighter';
      const g = ctx.createRadialGradient(p[0], p[1], 0, p[0], p[1], r);
      g.addColorStop(0, it.core ?? '#fff'); g.addColorStop(0.35, it.color); g.addColorStop(1, it.color + '00');
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(p[0], p[1], r, 0, 2 * Math.PI); ctx.fill();
      ctx.lineWidth = s * 0.06 * (1 - k); ctx.strokeStyle = it.color;
      ctx.beginPath(); ctx.arc(p[0], p[1], r * 1.1, 0, 2 * Math.PI); ctx.stroke();
      for (const q of it.parts) {
        const d = ease(k) * q.v * s;
        ctx.fillStyle = q.c;
        ctx.beginPath(); ctx.arc(p[0] + Math.cos(q.a) * d, p[1] + Math.sin(q.a) * d + k * k * s * 0.3, s * q.r * (1 - k), 0, 2 * Math.PI); ctx.fill();
      }
    },
    proj(ctx, it, k, s) {
      const a = at(it, 'from'), b = at(it, 'to'); if (!a || !b) return;
      const e = k * k;                                   // accelerate into the target
      const arc = -Math.sin(k * Math.PI) * s * (it.arc ?? 0.8);
      const x = a[0] + (b[0] - a[0]) * e, y = a[1] + (b[1] - a[1]) * e + arc;
      ctx.globalCompositeOperation = 'lighter';
      for (let j = 6; j >= 0; j--) {                    // trail
        const kk = Math.max(0, k - j * 0.035), ee = kk * kk, aa = -Math.sin(kk * Math.PI) * s * (it.arc ?? 0.8);
        const tx = a[0] + (b[0] - a[0]) * ee, ty = a[1] + (b[1] - a[1]) * ee + aa;
        const r = s * (it.r ?? 0.22) * (1 - j / 8);
        ctx.globalAlpha = 1 - j / 7;
        const g = ctx.createRadialGradient(tx, ty, 0, tx, ty, r);
        g.addColorStop(0, j ? it.color : '#fff'); g.addColorStop(1, it.color + '00');
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(tx, ty, r, 0, 2 * Math.PI); ctx.fill();
      }
      ctx.globalAlpha = 1;
      const g = ctx.createRadialGradient(x, y, 0, x, y, s * (it.r ?? 0.22) * 1.4);
      g.addColorStop(0, '#fff'); g.addColorStop(0.4, it.color); g.addColorStop(1, it.color + '00');
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, s * (it.r ?? 0.22) * 1.4, 0, 2 * Math.PI); ctx.fill();
    },
    beam(ctx, it, k, s) {                                // a column of light falling on the target
      const p = at(it); if (!p) return;
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = k < 0.2 ? k / 0.2 : 1 - (k - 0.2) / 0.8;
      const w = s * 0.5 * (1 - k * 0.5);
      const g = ctx.createLinearGradient(p[0] - w, 0, p[0] + w, 0);
      g.addColorStop(0, it.color + '00'); g.addColorStop(0.5, it.color); g.addColorStop(1, it.color + '00');
      ctx.fillStyle = g; ctx.fillRect(p[0] - w, p[1] - s * 6, 2 * w, s * 6.3);
    },
    slash(ctx, it, k, s) {                               // claw marks on the target
      const p = at(it); if (!p) return;
      ctx.globalAlpha = 1 - k;
      ctx.strokeStyle = '#fff'; ctx.lineCap = 'round'; ctx.lineWidth = s * 0.07;
      const len = s * 0.75 * Math.min(1, k * 4);
      for (let j = -1; j <= 1; j++) {
        const ox = j * s * 0.18;
        ctx.beginPath(); ctx.moveTo(p[0] + ox - s * 0.35, p[1] - s * 0.35);
        ctx.lineTo(p[0] + ox - s * 0.35 + len * 0.7, p[1] - s * 0.35 + len * 0.7); ctx.stroke();
      }
    },
    line(ctx, it, k, s) {                                // attack direction streak
      const a = at(it, 'from'), b = at(it, 'to'); if (!a || !b) return;
      ctx.globalAlpha = (1 - k) * 0.8;
      ctx.strokeStyle = it.color; ctx.lineCap = 'round'; ctx.lineWidth = s * 0.12 * (1 - k);
      const e = Math.min(1, k * 3);
      ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(a[0] + (b[0] - a[0]) * e, a[1] + (b[1] - a[1]) * e); ctx.stroke();
    },
  };

  // Colours that get an alpha suffix ('00') must be #rrggbb.
  function add(kind, delay, dur, props) {
    items.push({ kind, at: now() + delay, dur, ...props });
    kick();
  }
  function burst(pos, delay, color, opt = {}) {
    const n = opt.n ?? 14, cols = opt.cols ?? [color, '#fff'];
    const parts = Array.from({ length: n }, () => ({
      a: Math.random() * 2 * Math.PI, v: 0.4 + Math.random() * 0.8, r: 0.04 + Math.random() * 0.06,
      c: cols[Math.floor(Math.random() * cols.length)],
    }));
    add('burst', delay, opt.dur ?? 600, { pos, color, core: opt.core, rad: opt.rad, parts });
  }

  // Spell look per faction prefix of the card id.
  const LOOK = {
    fire: { color: '#ff7a1a', parts: ['#ffd23f', '#ff5a00', '#fff3b0'], sfx: 'fire', impact: 'boom', proj: true },
    death: { color: '#9b5cff', parts: ['#b388ff', '#40ff9a', '#3a0060'], sfx: 'dark', impact: 'hit', proj: true },
    light: { color: '#ffe680', parts: ['#fff', '#ffe680', '#ffd0a0'], sfx: 'bell', impact: null, beam: true },
    nature: { color: '#5ee05e', parts: ['#9cff7a', '#2e8b2e', '#e0ff9a'], sfx: 'wood', impact: 'hit', proj: true },
    neutral: { color: '#7fe0ff', parts: ['#fff', '#7fe0ff', '#b6a0ff'], sfx: 'sparkle', impact: null, proj: true },
  };

  // evs: core events of one command; before/after: state JSON around it; spellId(v) -> card id.
  function play(evs, before, after, spellId) {
    const tgt = (p, a) => a === 0xfe ? { leader: p, cell: before.players[p].leader_cell }
      : a === 0xff ? { city: p }
        : { unit: a, cell: (after.units[a] ?? before.units[a])?.cell };
    const keyOfT = t => t.unit !== undefined ? 'u' + t.unit : t.leader !== undefined ? 'l' + t.leader : t.city !== undefined ? 'c' + t.city : 'g' + t.cell;
    const rows = new Map();
    const row = t => { const k = keyOfT(t), n = rows.get(k) ?? 0; rows.set(k, n + 1); return n; };
    const text = (t, s, color, delay, scale) => add('text', delay + row(t) * 90, 1300, { pos: t, text: s, color, scale, row: 0 });
    const sounds = new Set();
    const snd = (name, d = 0) => { if (sounds.has(name)) return; sounds.add(name); sfx.play(name, d / 1000); };

    // Spell: projectile from the caster to every unit/leader/city it affected.
    let impact = 0, look = null;
    const cast = evs.find(e => e[0] === 14);
    if (cast) {
      const [, p] = cast;
      look = LOOK[(spellId(cast[4]) || '').split('.')[0]] ?? LOOK.neutral;
      const from = before.players[p].leader_alive ? { leader: p, cell: before.players[p].leader_cell } : { city: p };
      const hits = new Map();
      for (const e of evs) {
        let t = null;
        if (e[0] === 8 || e[0] === 16 || e[0] === 18) t = tgt(e[1], e[2]);
        else if (e[0] === 5) t = { unit: e[2], cell: e[3] };
        else if (e[0] === 19) t = { cell: e[2] };
        if (t && t.cell !== NONE_CELL) hits.set(keyOfT(t), t);
      }
      const list = [...hits.values()].slice(0, 6);
      snd(look.sfx);
      if (!list.length) burst(from, 0, look.color, { cols: look.parts, rad: 1.2 });
      for (const t of list) {
        if (look.beam) add('beam', 0, 700, { pos: t, color: look.color });
        else if (keyOfT(t) !== keyOfT(from)) add('proj', 0, 420, { from, to: t, color: look.color, r: look.color === LOOK.fire.color ? 0.3 : 0.22 });
        burst(t, look.beam ? 150 : 420, look.color, { cols: look.parts, n: 18, rad: 1.0, dur: 650 });
      }
      impact = look.beam ? 200 : 420;
      if (list.length && look.impact) snd(look.impact, impact);
      else if (list.length) snd('sparkle', impact);
    }

    for (const e of evs) {
      const [type, p, a, b, v] = e;
      switch (type) {
      case 0: snd('gong'); break;                                             // turn start
      case 3: text({ leader: p, cell: before.players[p].leader_cell }, '+PM', ['#c9b6ff', '#fff6d0', '#ff8a5c', '#8fe07a'][a] ?? '#fff', 0, 0.8); snd('coin'); break;
      case 5: if (!cast) { burst({ unit: a, cell: b }, 0, '#7fe0ff', { cols: ['#fff', '#7fe0ff'], rad: 0.7 }); snd('summon'); } break;
      case 6: case 4: snd('steps'); break;
      case 7: {                                                               // attack
        const from = { unit: a, cell: before.units[a]?.cell };
        const to = b === 0 ? { unit: v, cell: before.units[v]?.cell } : b === 1 ? { leader: v, cell: before.players[v].leader_cell } : { city: v };
        add('line', 0, 350, { from, to, color: '#fff' });
        add('slash', 120, 380, { pos: to });
        impact = Math.max(impact, 160);
        snd('swing'); snd('hit', 140);
        break;
      }
      case 8: {                                                               // damage
        const t = tgt(p, a);
        text(t, `−${v}`, '#ff4040', impact, 1.15);
        if (!cast && !evs.some(x => x[0] === 7)) burst(t, impact, '#ff4040', { n: 8, rad: 0.6, dur: 400 });
        if (a === 0xfe) snd('ouch', impact + 60);
        else if (a === 0xff) snd('crash', impact);
        else if (!cast) snd('hit', impact);
        break;
      }
      case 16: text(tgt(p, a), `+${v}`, '#4dff7a', impact, 1.1); snd('heal', impact); break;
      case 9: text({ unit: a, cell: b }, '☠', '#ddd', impact + 250, 1.3); burst({ cell: b }, impact + 200, '#888888', { cols: ['#555', '#999', '#222'], rad: 0.8 }); snd('die', impact + 200); break;
      case 10: text({ unit: a, cell: b }, '↩', '#fff', impact + 300, 0.9); snd('whoosh', impact + 300); break;
      case 11: text({ leader: p, cell: before.players[p].leader_cell }, '☠', '#ddd', impact + 250, 1.6); snd('die', impact + 200); break;
      case 12: burst({ city: p }, impact, '#ff7a1a', { cols: ['#ffd23f', '#555', '#ff5a00'], n: 30, rad: 2, dur: 1200 }); snd('crash', impact); break;
      case 17: if (v) text({ leader: p, cell: before.players[p].leader_cell }, `🩸${v > 0 ? '+' : ''}${v}`, '#ff5a6e', impact, 0.8); break;
      case 19: if (!cast) burst({ cell: a }, 0, '#ffd45c', { n: 10, rad: 0.8 }); break;
      case 22: if (!cast) { snd('sparkle'); } break;
      }
    }

    // Stat and status changes that are not plain damage/heal.
    after.units.forEach((u, i) => {
      const o = before.units[i];
      if (!u.alive || !o?.alive) return;
      const t = { unit: i, cell: u.cell }, d = impact + 150;
      const bits = [];
      const diff = (k, icon) => { const x = (u[k] ?? 0) - (o[k] ?? 0); if (x) bits.push([`${icon}${x > 0 ? '+' : '−'}${Math.abs(x)}`, x > 0 ? '#ffe14d' : '#ff9a4d']); };
      diff('atk', '⚔'); diff('def', '🛡'); diff('max_hp', '❤'); diff('speed', '👣'); diff('range', '🏹'); diff('blessing', '✚');
      if (u.fire > o.fire) bits.push([`🔥${u.fire}`, '#ff8a3d']);
      if (u.blood > o.blood) bits.push([`🩸+${u.blood - o.blood}`, '#ff5a6e']);
      if (u.root && !o.root) bits.push(['🌿', '#5ee05e']);
      if (u.stun && !o.stun) bits.push(['💫', '#fff']);
      if (u.death_mark && !o.death_mark) bits.push(['☠', '#c9b6ff']);
      if (u.spell_shield && !o.spell_shield) bits.push(['◈', '#7fe0ff']);
      for (const [bit, ic] of [[1, '⛓'], [2, '🛡'], [4, '☀'], [8, '✟']]) if (u.triggers & bit && !(o.triggers & bit)) bits.push([ic, '#ffe680']);
      for (const [s, c] of bits) text(t, s, c, d, 0.85);
      if (bits.length) snd('tink', d);
    });
  }
  const NONE_CELL = 255;

  return {
    paint,
    play,
    busy() { const t = now(); return items.reduce((m, it) => Math.max(m, it.at + it.dur - t), 0); },
    clear() { items = []; },
  };
}
