// Hotseat / online UI for the four-faction prototype (Fire, Death, Nature, Light). All rules live in the wasm core:
// this file sends commands, renders the JSON state and asks the core (hd_try)
// which clicks would be legal.
import createHexduel from './hexduel.js?v=v2.5';
import { makeAI, streams } from './ai.js?v=v2.5';
import { makeSFX, makeFX } from './fx.js?v=v2.5';

// Safari before 16 (iOS 15) has no CanvasRenderingContext2D.roundRect: without it draw() throws halfway.
if (!CanvasRenderingContext2D.prototype.roundRect) CanvasRenderingContext2D.prototype.roundRect = function (x, y, w, h, r) {
  r = Math.max(0, Math.min(typeof r === 'number' ? r : 0, w / 2, h / 2));
  this.moveTo(x + r, y); this.arcTo(x + w, y, x + w, y + h, r); this.arcTo(x + w, y + h, x, y + h, r);
  this.arcTo(x, y + h, x, y, r); this.arcTo(x, y, x + w, y, r); this.closePath();
};

// ---- language ----
// The choice is shared with the card viewer (same origin, same key). Switching reloads the page: a running game resumes.
const LANG = localStorage.getItem('hexduel.lang') === 'en' ? 'en' : 'ru';
const tr = (ru, en) => LANG === 'en' ? en : ru;
document.documentElement.lang = LANG;
if (LANG === 'en') {                       // index.html is written in Russian, the English sits in data-en / data-en-title
  document.title = 'Hex Duel — prototype';
  for (const el of document.querySelectorAll('[data-en]')) el.textContent = el.dataset.en;
  for (const el of document.querySelectorAll('[data-en-title]')) el.title = el.dataset.enTitle;
}
for (const b of document.querySelectorAll('.lang')) {
  b.textContent = tr('EN', 'RU');
  b.title = tr('Switch to English', 'Переключить на русский');
  b.onclick = () => {
    localStorage.setItem('hexduel.lang', tr('en', 'ru'));
    if (!document.getElementById('game').classList.contains('hidden')) sessionStorage.setItem('hexduel.resume', '1');
    location.reload();
  };
}

const M = await createHexduel();
// Cards, palette and asset URLs: built by tools/catalog.py from data/cards and data/assets.toml, shared with the card
// viewer. Nothing of that is repeated here. Factions, units and spells are indexed as in the core.
// Every text there is {en, ru}: it becomes the chosen language's string right here.
const CAT = JSON.parse(await (await fetch('catalog.json?v=v2.5')).text(), (_, v) => v?.en !== undefined && v.ru !== undefined ? v[LANG] : v);
const FACT = CAT.core_factions.map(id => CAT.factions.find(f => f.id === id));
const CARDS = {
  units: CAT.units.map(u => ({ ...u, faction: CAT.core_factions.indexOf(u.faction),
    pop: u.population, im: u.cost.im, pm_lock: u.cost.pm_lock })),
  spells: CAT.spells.map(s => ({ ...s, faction: CAT.core_factions.indexOf(s.faction),
    im: s.cost.im, pm: s.cost.pm, ap: s.cost.ap ?? 1, hp: s.cost.hp ?? 0, duration: s.duration_raw })),
};
const GEO = JSON.parse(M.UTF8ToString(M._hd_geometry()));

// ---- core enums (core/include/hexduel/game.hpp) ----
const T = { EndPhase: 0, Mine: 1, LeaderMove: 2, Summon: 3, Alchemy: 4, Ritual: 5, UnlockPm: 6,
            CastSpell: 7, MoveUnit: 8, Attack: 9, LeaderAbility: 10, UnitAbility: 11, Activate: 12, Pass: 13,
            Push: 14, Mulligan: 15 };
const AB = { Scorch: 0, Desecrate: 1, Bloodletting: 2, Consecrate: 3, Execute: 4,
             Overgrowth: 5, ShiftingGrove: 6, Bless: 7, Spark: 8, BarrowCall: 9 };
const AB_NAME = tr(['Опаление', 'Осквернение', 'Кровопускание', 'Освящение', 'Метка Жатвы', 'Разрастание', 'Оборотная чаща', 'Благословение', 'Искра', 'Зов Кургана'],
  ['Scorch', 'Desecrate', 'Bloodletting', 'Consecrate Ground', 'Harvest Mark', 'Overgrowth', 'Shifting Grove', 'Blessing', 'Spark', 'Barrow Call']);
// Factions (hexduel::Faction) with rules of their own in this file.
const F = { Death: 0, Light: 1, Fire: 2, Nature: 3 };
const PLAYABLE = CAT.playable.map(id => CAT.core_factions.indexOf(id));
const facOption = f => `<option value="${f}">${FACT[f].name} — ${FACT[f].leader.name}</option>`;
const TG = { Unit: 0, Leader: 1, City: 2, Ground: 3 };
const PH = { Leader: 0, Movement: 1, Combat: 2, GameOver: 3, Mulligan: 4 };
const NONE = 255;
const COLORS = ['B', 'W', 'R', 'G'];
const COLOR_NAME = tr(['Чёрная', 'Белая', 'Красная', 'Зелёная'], ['Black', 'White', 'Red', 'Green']);
const duoName = m => COLOR_NAME.filter((_, i) => m >> i & 1).map((n, k) => k ? n.toLowerCase() : n).join(tr(' и ', ' and '));   // a dual hex by its colour mask
for (const [c, m] of Object.entries(CAT.mana)) {   // mana pips (style.css)
  const css = document.documentElement.style;
  css.setProperty(`--${c}`, m.color); css.setProperty(`--im-${c}`, `url(${m.im})`); css.setProperty(`--pm-${c}`, `url(${m.pm})`);
}
// Tile art is one ink drawing per colour set, tinted with the colour of the faction that owns the set.
const TILE_FACTION = new Map(FACT.map(f => [f.mask, f]));
const RIVER = 2;   // Nature's tile subtype River / Lake
// Tile art is 554x640; a single bilinear drawImage minifying it 4-8x aliases the ink lines into mush.
// Keep a halving pyramid per tile and draw from the smallest level at least as big as the target.
const tilePyr = new Map();
// Art and tint of a board tile; a cell always shows the same one of several drawings.
function tileLook(t, cell) {
  const f = TILE_FACTION.get(t.colors);
  if (!f) return { color: '#777' };
  if (f.river && t.sub === RIVER) return { art: f.river.tile, color: f.river.color };
  const n = f.tiles.length;
  return { art: f.tiles[n > 1 ? ((cell * 2654435761) >>> 0) % 7 % n : 0], color: f.color };
}
function pyramid(src, px) {
  const im = img(src);
  if (!im.complete || !im.naturalWidth) return null;
  if (!tilePyr.has(src)) {
    const lv = [im];
    for (let w = im.naturalWidth, h = im.naturalHeight; h > 48;) {
      w = Math.round(w / 2); h = Math.round(h / 2);
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(lv[lv.length - 1], 0, 0, w, h);
      lv.push(c);
    }
    tilePyr.set(src, lv);
  }
  const lv = tilePyr.get(src);
  let best = lv[0];
  for (const l of lv) if ((l.height ?? l.naturalHeight) >= px) best = l;
  return best;
}
// Fills the clipped hex at x, y with ink art tinted by color. Ink on black would vanish, so black gets a negative:
// pale lines on a black ground.
function paintArt(tex, color, x, y, s) {
  const fill = (op, c) => { ctx.globalCompositeOperation = op; ctx.fillStyle = c; ctx.fillRect(x - s, y - s, 2 * s, 2 * s); };
  fill('source-over', '#fff');
  ctx.drawImage(tex, x - s * Math.sqrt(3) / 2, y - s, s * Math.sqrt(3), 2 * s);
  if (color === '#000000') { fill('difference', '#fff'); fill('multiply', CAT.black_lights); }
  else fill('multiply', color);
  ctx.globalCompositeOperation = 'source-over';
}
const ERR = tr(['ок', 'игра окончена', 'не та фаза', 'нет AP', 'неверный выбор', 'сюда нельзя', 'не хватает маны',
             'лимит населения', 'юнит не готов', 'вне радиуса', 'Лидер мёртв', 'ещё не реализовано',
             'неверная цель', 'не хватает Крови', 'в стопке нет тайлов'], ['ok', 'the game is over', 'wrong phase', 'no AP', 'invalid choice', 'not there', 'not enough mana',
             'population limit', 'the unit is not ready', 'out of range', 'the Leader is dead', 'not implemented yet',
             'invalid target', 'not enough Blood', 'no tiles in the stack']);
// Per player, filled from the game's factions (setFactions).
const PNAME = ['', ''];
const CITY = ['', ''];     // the capital's name
const cityName = p => `${CITY[p]} (${PNAME[p]})`;
const LEADER = ['', ''];
let FAC = [F.Fire, F.Death];
function setFactions(f) {
  FAC = [...f];
  for (let p = 0; p < 2; p++) { PNAME[p] = FACT[f[p]].name; CITY[p] = FACT[f[p]].capital; LEADER[p] = FACT[f[p]].leader.name; }
  for (let p = 0; p < 2; p++) {
    PCOL[p] = FACT[f[p]][p === 1 && f[0] === f[1] ? 'color_mirror' : 'color'];   // in a mirror match player 2 takes the second shade
    const css = document.documentElement.style;
    css.setProperty('--p' + p, PCOL[p]);
    css.setProperty('--p' + p + '-plate', isDark(PCOL[p]) ? PALE : 'transparent');
  }
}
// A dark player colour (Death's black) is lost on the dark UI: its text gets a pale plate, its lines a pale edge.
const PALE = '#e9e5ef';
const isDark = c => [1, 3, 5].reduce((l, i, k) => l + parseInt(c.slice(i, i + 2), 16) * [.299, .587, .114][k], 0) < 90;
// Strokes the current path in player p's colour.
function strokeOwner(p, width) {
  ctx.lineWidth = width + 2.5; ctx.strokeStyle = isDark(PCOL[p]) ? PALE : '#000b'; ctx.stroke();   // edge: the colour may match the tile
  ctx.lineWidth = width; ctx.strokeStyle = PCOL[p]; ctx.stroke();
}
const PCOL = ['#ff8a3d', '#a77bff'];
const PHASE_NAME = tr(['Лидер', 'Движение', 'Бой'], ['Leader', 'Movement', 'Combat']);
const phaseName = () => S.phase === PH.Mulligan ? tr('стартовая рука', 'opening hand') : PHASE_NAME[S.phase];
const SLOT_NAME = tr({ mage: 'Маг', dd1: 'T1 DD', tank1: 'T1 Танк', dd2: 'T2 DD', tank2: 'T2 Танк', beast: 'Зверь' }, { mage: 'Mage', dd1: 'T1 DD', tank1: 'T1 Tank', dd2: 'T2 DD', tank2: 'T2 Tank', beast: 'Beast' });
const NEUTRALS = ['neutral.summon_elemental', 'neutral.mana_conversion', 'neutral.mana_surge', 'neutral.crystallize',
  'neutral.emergency_provisions', 'neutral.scry', 'neutral.salvage', 'neutral.arcane_focus',
  'neutral.dispel', 'neutral.spell_shield'];
const DRAFT_ORDER = [0, 1, 1, 0, 0, 1, 1, 0];

// How each spell picks its target. target: unit / Leader / City / Ground (target_id = cell);
// cell: Command.cell; cells: up to N cells in extra; none: no target.
// opt: choice put into Command.b before targeting.
const SPELL_UI = {
  'fire.flame_touch': { pick: 'target' }, 'fire.fireball': { pick: 'target', splash: true },
  'fire.cinder_trap': { pick: 'none' }, 'fire.fury_of_flame': { pick: 'target' },
  'fire.flame_lance': { pick: 'cell' },
  'fire.flame_burst': { pick: 'cell' }, 'fire.meteor_strike': { pick: 'cell' }, 'fire.magma_lock': { pick: 'cell' },
  'fire.purging_flames': { pick: 'cell' }, 'fire.flame_barrier': { pick: 'none' },
  'fire.cremation': { pick: 'target' }, 'fire.blazing_speed': { pick: 'target' }, 'fire.friendly_fire': { pick: 'target' },
  'fire.phoenix_ash': { pick: 'target' },
  'fire.wildfire': { pick: 'cell2', first: tr('Лес в R2, откуда пойдёт пламя', 'a Forest in R2 where the fire starts'), second: tr('гекс цепи, который станет Выжженной землёй', 'the hex of the chain that becomes Scorched Earth') },
  'fire.pyroclastic_surge': { pick: 'cell2', first: tr('первый гекс линии (R4)', 'first hex of the line (R4)'), second: tr('второй гекс: задаёт направление', 'second hex: sets the direction') },
  'fire.stoke_the_embers': { pick: 'target' }, 'fire.combustion': { pick: 'target' },
  'fire.searing_ash': { pick: 'none' }, 'fire.cinder_barrage': { pick: 'cells', max: 4 },
  'death.blood_sacrifice': { pick: 'target', opt: { label: tr('Цвет IM за T2', 'IM colour for a T2'), choices: COLORS.map((c, i) => [COLOR_NAME[i], i]) } },
  'death.dark_offering': { pick: 'none' }, 'death.crimson_shroud': { pick: 'none' },
  'death.life_drain': { pick: 'target', opt: { label: tr('Кровь', 'Blood'), choices: [[tr('обычно (3)', 'normal (3)'), 0], [tr('+1 Кровь (4)', '+1 Blood (4)'), 1]] } },
  'death.crimson_tide': { pick: 'target' }, 'death.corpse_explosion': { pick: 'target' },
  'death.unholy_reanimation': { pick: 'discard', then: 'cell', opt: { label: tr('Оплата', 'Payment'), choices: [['IM', 0], [tr('2 Крови', '2 Blood'), 1]] } },
  'death.plague': { pick: 'target' },
  'death.charnel_ground': { pick: 'none' }, 'death.eclipse': { pick: 'none' },
  'death.blood_ritual': { pick: 'pair', leader: true, first: tr('кого принести в жертву', 'whom to sacrifice'), second: tr('кому Кровь (юнит Нави или Лич)', 'who gets the Blood (a Darkborn unit or the Lich)') }, 'death.blood_harvest': { pick: 'harvest' },
  'death.blood_transfusion': { pick: 'transfusion', opt: { label: tr('Режим', 'Mode'), choices: [[tr('ХП Лич → Гаргулья', 'HP Lich → Gargoyle'), 0],
    [tr('ХП Гаргулья → Лич', 'HP Gargoyle → Lich'), 3], [tr('ХП Лича в Кровь', 'HP of the Lich into Blood'), 1], [tr('Кровь на юнита / на Лича, +3 ХП', 'Blood onto a unit / the Lich, +3 HP'), 2]] } },
  'death.sanguine_severance': { pick: 'target' }, 'death.hemorrhage': { pick: 'targets', max: 4 },
  'death.essence_siphon': { pick: 'target' }, 'death.entropic_decay': { pick: 'target' },
  'death.vessel_of_ash': { pick: 'target' }, 'death.grave_tether': { pick: 'target' },
  'death.death_sentence': { pick: 'target' },
  'neutral.summon_elemental': { pick: 'cell' },
  'neutral.mana_conversion': { pick: 'colour' }, 'neutral.mana_surge': { pick: 'colour' },
  'neutral.crystallize': { pick: 'colour' },
  'neutral.emergency_provisions': { pick: 'none' }, 'neutral.scry': { pick: 'none' },
  'neutral.salvage': { pick: 'discard' }, 'neutral.arcane_focus': { pick: 'none' },
  'neutral.dispel': { pick: 'target', opt: { label: tr('Снять', 'Remove'), choices: [[tr('баффы', 'buffs'), 0], [tr('дебаффы', 'debuffs'), 1]] } },
  'neutral.spell_shield': { pick: 'target' },
  'light.vow_of_martyrdom': { pick: 'target' }, 'light.guardians_ward': { pick: 'target' },
  'light.retribution': { pick: 'target' }, 'light.purifying_flame': { pick: 'target' },
  'light.pilgrims_path': { pick: 'target' }, 'light.sanctuary': { pick: 'none' },
  'nature.roots_of_renewal': { pick: 'cell' }, 'nature.barkskin': { pick: 'target' },
  'nature.living_bridge': { pick: 'cell2', first: tr('первый гекс Леса/Реки (R3)', 'first Forest/River hex (R3)'), second: tr('второй гекс: станет соседним', 'second hex: becomes adjacent') },
  'nature.unsleeping_grove': { pick: 'target' },
  'nature.bramble_wall': { pick: 'target' },
  'nature.rushing_creek': { pick: 'stream' },
  'nature.predators_scent': { pick: 'target' },
  'nature.symbiosis': { pick: 'pair', first: tr('первый союзник (R2)', 'first ally (R2)'), second: tr('второй союзник', 'second ally') },
  'nature.stampede_of_the_wilds': { pick: 'none' }, 'nature.deluge': { pick: 'cell' },
  'nature.primal_fury': { pick: 'target' }, 'nature.gaias_wrath': { pick: 'none' },
  'nature.snaring_roots': { pick: 'none' }, 'nature.natures_thorns': { pick: 'target' },
  'nature.strangling_vines': { pick: 'target' }, 'nature.roots_of_iron': { pick: 'target' },
  'nature.call_of_the_wild': { pick: 'hand-cell' }, 'nature.wild_growth': { pick: 'target' },
  'nature.strength_of_the_pack': { pick: 'target' }, 'nature.devouring_forest': { pick: 'target' },
  'light.radiance_of_faith': { pick: 'target' }, 'light.blinding_light': { pick: 'target' },
  'light.sacred_flame': { pick: 'target' }, 'light.divine_shield': { pick: 'target' },
  'light.aegis_of_dawn': { pick: 'target' }, 'light.divine_intervention': { pick: 'target' },
  'light.beacon_of_hope': { pick: 'cell' }, 'light.pillar_of_light': { pick: 'cell' },
  // Manual-trigger enchants go face up onto the table; ENCHANT_UI picks their target when activated.
  'light.lay_on_hands': { pick: 'none' }, 'light.absolution': { pick: 'none' }, 'light.miracle_of_faith': { pick: 'none' },
  'light.halo_of_purity': { pick: 'none' }, 'light.litany_of_dawn': { pick: 'none' }, 'light.sacrificial_grace': { pick: 'none' },
};

// Manual enchants on the table (Command Activate): any time, also in answer to the enemy (the chain).
const ENCHANT_UI = {
  'light.lay_on_hands': { pick: 'target', hint: tr('союзник рядом со Святой, +5 HP', 'an ally next to the Saint, +5 HP') },
  'light.absolution': { pick: 'target', hint: tr('союзник рядом со Святой, снять дебафф', 'an ally next to the Saint, remove a debuff') },
  'light.miracle_of_faith': { pick: 'target', hint: tr('союзник в R2 переживёт смертельный урон с 1 HP', 'an ally in R2 survives lethal damage with 1 HP') },
  'light.halo_of_purity': { pick: 'none', hint: tr('союзники вокруг Святой: очищение и +3 HP', 'allies around the Saint: cleansing and +3 HP') },
  'light.litany_of_dawn': { pick: 'cell', hint: tr('центр зоны R2 в радиусе 4: союзники +3 HP', 'centre of an R2 area within 4: allies +3 HP') },
  'light.sanctuary': { pick: 'cell', hint: tr('центр зоны R2 в радиусе 4: +2 DEF до конца хода, Святой и Зверям +3 HP', 'centre of an R2 area within 4: +2 DEF this turn, the Saint and Beasts +3 HP') },
  'light.sacrificial_grace': { pick: 'target', hint: tr('пожертвовать своего T1/T2: +2 Благословения союзникам рядом', 'sacrifice your T1/T2: +2 Blessing to allies nearby') },
};

// Unit actives (Command UnitAbility): how each picks its target.
const UNIT_AB = {
  'nature.shapeshifter_she_bear': { label: u => u.form ? tr('Обернуться человеком (1 G IM)', 'Turn human (1 G IM)') : tr('Обернуться Медведицей (1 G IM, на Лесу)', 'Turn into the Bear (1 G IM, on Forest)'), pick: 'none' },
  'nature.rusalka': { label: () => tr('Иди на голос (2 G IM + 1 AP, R2)', 'Follow My Voice (2 G IM + 1 AP, R2)'), pick: 'target' },
  'nature.wild_boar': { label: () => tr('Натиск Тура (1 AP + 1 G PM, до 3 гексов по прямой)', 'Horned Charge (1 AP + 1 G PM, up to 3 hexes in a line)'), pick: 'cell' },
  'light.exorcist': { label: () => tr('Экзорцизм (тап + 1 W IM, R1)', 'Exorcism (tap + 1 W IM, R1)'), pick: 'target' },
  'light.cleric': { label: () => tr('Заступничество (тап, лечит союзника рядом на 3)', 'Intercession (tap, heals an adjacent ally for 3)'), pick: 'target' },
  'light.hermit': { label: () => tr('Рвение мученика (тап + 2 W IM, −3 HP, Благословение союзникам)', "Martyr's Zeal (tap + 2 W IM, −3 HP, Blessing to allies)"), pick: 'none' },
  'light.seraph': { label: () => tr('Точный удар (тап + 1 AP + 1 W PM, 10 урона, R2)', 'Precision Strike (tap + 1 AP + 1 W PM, 10 damage, R2)'), pick: 'target' },
  'death.ghoul': { label: () => tr('Обольщение (тап, R2): Stun с 3 каунтерами', 'Seduction (tap, R2): Stun with 3 counters'), pick: 'target' },
  'fire.dragonslayer': { label: () => tr('Неотступная погоня (тап + движение + 2 R IM): догнать Нежить/Зверя/Великана в 3 гексах', 'Relentless Pursuit (tap + movement + 2 R IM): catch an Undead/Beast/Giant 3 hexes away'), pick: 'pursuit' },
};

// ---- core calls ----
const cmdArgs = c => [c.type, c.a ?? 0, c.b ?? 0, c.cell ?? NONE, c.unit ?? 0, c.target ?? 0, c.tid ?? 0,
  ...(c.extra ?? [NONE, NONE, NONE, NONE]), (c.pay ?? []).reduce((acc, v, i) => acc | (v & 15) << 4 * i, 0)];
const tryCmd = c => M._hd_try(...cmdArgs(c));
const mask = (lo, hi) => { const s = new Set(); for (let i = 0; i < 32; i++) { if (lo >>> i & 1) s.add(i); if (hi >>> i & 1) s.add(i + 32); } return s; };
let S = null;            // current state JSON
let save = null;         // {v, seed, n:[mask0, mask1], log:[cmd]}
const RULES = 4;         // a saved game is a command log: it only replays under the rules it was played with
const sameRules = s => s && (s.lobby || (s.v ?? 1) === RULES) ? s : null;

function refresh() { S = JSON.parse(M.UTF8ToString(M._hd_state())); }
function events() { return JSON.parse(M.UTF8ToString(M._hd_events())); }
function persist() { localStorage.setItem(net.on ? 'hexduel.online.' + net.room : 'hexduel.save', JSON.stringify(save)); }

// ---- paying the generic ("any") part of a cost: the player picks the colours ----
const CIDX = { B: 0, W: 1, R: 2, G: 3 };
function genericChoice(c) {
  if ((c.type !== T.Summon && c.type !== T.CastSpell) || c.pay) return null;
  const pl = S.players[S.active], ref = pl.hand[c.a];
  if (!ref) return null;
  const card = cardOf(ref);
  if (card.id === 'death.unholy_reanimation' && c.b === 1) return null;   // paid with Blood: fixed cost
  const cost = [0, 0, 0, 0, 0];
  for (const [k, v] of Object.entries(card.im || {})) cost[k === 'any' ? 4 : CIDX[k]] = v;
  if (pl.arcane_focus) { let k = 0; for (let i = 1; i < 5; i++) if (cost[i] > cost[k]) k = i; if (cost[k] > 0) cost[k]--; }
  const n = cost[4];
  if (!n) return null;
  const pmCost = card.pm ?? card.pm_lock ?? {};
  const im = COLORS.map((col, i) => Math.max(0, pl.im[i] - cost[i]));
  const pm = COLORS.map((col, i) => pl.unlocked_pm ? Math.max(0, pl.pm[i] - (pmCost[col] || 0)) : 0);
  const avail = im.map((v, i) => v + pm[i]);
  if (avail.filter(Boolean).length < 2) return null;     // a single colour can pay: nothing to choose
  return { n, im, pm, avail };
}
function payPicker(c, gc) {
  const pay = [0, 0, 0, 0];
  for (let left = gc.n; left > 0;) {                      // start from the automatic choice: largest IM first
    let best = -1;
    for (let i = 0; i < 4; i++) if (gc.im[i] - pay[i] > 0 && (best < 0 || gc.im[i] - pay[i] > gc.im[best] - pay[best])) best = i;
    if (best < 0) for (let i = 0; i < 4; i++) if (gc.avail[i] - pay[i] > 0) { best = i; break; }
    if (best < 0) break;
    pay[best]++; left--;
  }
  const name = nameOf(cardOf(S.players[S.active].hand[c.a]));
  openModal(tr(`${name}: чем оплатить ${gc.n} любой маны`, `${name}: how to pay ${gc.n} mana of any colour`), body => {
    const rows = document.createElement('div'); rows.className = 'payrows';
    const ok = Object.assign(document.createElement('button'), { textContent: tr('Оплатить', 'Pay') });
    const render = () => {
      const sum = pay.reduce((a, b) => a + b, 0);
      rows.innerHTML = '';
      COLORS.forEach((col, i) => {
        if (!gc.avail[i]) return;
        const r = document.createElement('div'); r.className = 'payrow';
        const src = gc.pm[i] ? ` <small>(IM ${gc.im[i]}, PM ${gc.pm[i]})</small>` : ` <small>(IM ${gc.im[i]})</small>`;
        r.innerHTML = `<span class="pip ${col}">${pay[i]}</span>${src}`;
        const minus = Object.assign(document.createElement('button'), { textContent: '−', disabled: pay[i] === 0 });
        const plus = Object.assign(document.createElement('button'), { textContent: '+', disabled: pay[i] >= gc.avail[i] || sum >= gc.n });
        minus.onclick = () => { pay[i]--; render(); };
        plus.onclick = () => { pay[i]++; render(); };
        r.prepend(minus); r.append(plus);
        rows.append(r);
      });
      ok.disabled = sum !== gc.n;
      ok.textContent = sum === gc.n ? tr('Оплатить', 'Pay') : tr(`Оплатить (${sum}/${gc.n})`, `Pay (${sum}/${gc.n})`);
    };
    ok.onclick = () => { closeModal(); doCmd({ ...c, pay: [...pay] }); };
    render();
    body.append(rows, ok);
  });
}

// opt.ai: issued by the computer player (no pay picker, allowed on its turn).
function doCmd(c, opt = {}) {
  if (net.on && S.active !== net.me) { toast(tr('Сейчас ход соперника', "It is the opponent's turn")); return false; }
  if (!opt.ai && aiTurn()) { toast(tr('Сейчас ходит компьютер', "It is the computer's turn")); return false; }
  const gc = !opt.ai && genericChoice(c);
  if (gc) { payPicker(c, gc); return true; }
  if (opt.ai) c = { ...c, ai: true };
  const e = M._hd_apply(...cmdArgs(c));
  if (e !== 0) { toast(tr('Нельзя: ', 'Not possible: ') + ERR[e]); return false; }
  save.log.push(c); persist();
  const before = S;
  refresh();
  const evs = events();
  logEvents(evs, before);
  fx.play(evs, before, S, spellId);
  setMode(null);
  if (net.on) netSend({ t: 'cmd', c, n: save.log.length, h: stateHash() });
  return true;
}

// ---- computer player ----
const AI = makeAI({ M, cmdArgs, state: () => S, cards: CARDS, T, TG, NONE, dist: hexDist });
const AI_DELAY = 350;                    // ms between its commands, so a human can follow
let aiTimer = 0;
const aiTurn = () => !net.on && !!save?.ai?.[S?.active] && S.phase !== PH.GameOver;
function aiSchedule() {
  clearTimeout(aiTimer);
  if (!S || !aiTurn()) return;
  aiTimer = setTimeout(() => {
    if (!aiTurn()) return;
    const c = AI.next();
    const fallback = S.chain.length ? T.Pass : T.EndPhase;
    if (!doCmd(c, { ai: true }) && c.type !== fallback) doCmd({ type: fallback }, { ai: true });
    render();
  }, window.hexduel?.aiDelay ?? Math.max(AI_DELAY, fx.busy() - 250));   // let effects play out
}

function startGame(s) {
  save = s; save.v = RULES;
  setFactions(s.f ?? [F.Fire, F.Death]);
  const d = s.d ?? [];
  M._hd_new(s.seed >>> 0, Math.floor(s.seed / 2 ** 32) >>> 0, s.n[0], s.n[1], FAC[0], FAC[1],
    ...[0, 1].flatMap(p => [d[p]?.u ?? 0, d[p]?.s ?? 0, d[p]?.k ?? 0].map(x => x >>> 0)));
  refresh();
  logEl.innerHTML = '';
  fx.clear();
  logEvents(events(), S);
  for (const c of s.log) {
    if (M._hd_apply(...cmdArgs(c)) !== 0) { console.warn('replay stopped', c); break; }
    const before = S; refresh(); logEvents(events(), before);
  }
  persist();
  show('game');
  setMode(null);
}

// ---- helpers over data ----
const $ = id => document.getElementById(id);
// Phone layout (portrait, or a short landscape screen); keep in sync with the media query in style.css.
const PHONE = matchMedia('(max-width: 760px), (max-aspect-ratio: 4/5), (max-height: 520px)');
// Strip mode (portrait phone): compact panels, leader actions in their own row. Landscape phones keep side columns.
const LAND = matchMedia('(max-height: 520px) and (min-aspect-ratio: 4/5)');
const strip = () => PHONE.matches && !LAND.matches;
const unitCard = i => CARDS.units[i];
const spellCard = i => CARDS.spells[i];
const cardOf = ref => ref.kind === 1 ? unitCard(ref.index) : spellCard(ref.index);
const nameOf = c => c.name;
const unitName = u => u.elemental ? ELEMENTAL.name : nameOf(unitCard(u.card.index));
const ELEMENTAL = CAT.tokens.mana_elemental;
const leaderCard = p => CARDS.units.find(u => u.id === FACT[FAC[p]].leader.id);
function pips(cost, cls = '') {
  return Object.entries(cost || {}).filter(([, v]) => v).map(([k, v]) =>
    `<span class="pip ${k === 'any' ? 'any' : k} ${cls}">${v}</span>`).join('');
}
function costHtml(c) {
  return pips(c.im) + pips(c.pm ?? c.pm_lock, 'pm lock') + (c.hp ? `<span class="pip hp">${c.hp}♥</span>` : '');
}

// ---- cards (DOM) ----
let readCard = '';   // the card shown last by a tap
function cardEl(ref, { small = false, off = false } = {}) {
  const c = cardOf(ref);
  const el = document.createElement('div');
  el.className = 'card' + (off ? ' off' : '');
  const icon = (FACT[c.faction] ?? CAT.factions.find(f => f.id === 'neutral')).icon;
  // Nothing is written over the art: the cost goes under it, the name and the text to the detail panel,
  // on hover or on tap. Only a card without a picture carries its name.
  el.title = nameOf(c);
  el.innerHTML = (c.art ? `<div class="art" style="background-image:url(${c.art})"></div>`
    : `<div class="art blank">${icon}<b>${nameOf(c)}</b></div>`) + `<div class="cost">${costHtml(c)}${ref.kind === 2 && c.ap === 0 ? '<span class="ap0">0 AP</span>' : ''}</div>`;
  el.addEventListener('mouseenter', () => detailCard(ref));
  el.addEventListener('click', e => {
    detailCard(ref);
    // Touch has no hover: in the deck builder and in dialogs the first tap reads the card, the second one picks it.
    const key = `${ref.kind}:${ref.index}:${ref.copy}`;
    if (lastPointer !== 'mouse' && readCard !== key && el.closest('#deck, #modal')) {
      for (const o of document.querySelectorAll('.card.read')) o.classList.remove('read');
      el.classList.add('read'); e.stopImmediatePropagation();
    }
    readCard = key;
  }, true);
  return el;
}
function esc(s) { return (s || '').replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch]); }
function detailCard(ref, extra = '') {
  const c = cardOf(ref);
  let head = '';
  if (ref.kind === 1) {
    const ps = c.profiles[ref.copy] ?? c.profiles[0];
    head = `${SLOT_NAME[c.slot]} · ${tr('население', 'population')} ${c.pop}${c.tags.length ? ' · ' + c.tags.join(', ') : ''}\n` +
      ps.map(p => `${p.label ? p.label + ': ' : ''}❤${p.hp} ⚔${p.atk} ➜${p.speed} 🛡${p.def} ◎${p.range < 0 ? '–' : p.range}`).join('\n');
  } else {
    head = `${c.duration || ''}${c.range != null ? tr(' · радиус ', ' · range ') + c.range : ''}${c.ap === 0 ? ' · 0 AP' : ''}`;
  }
  const html = `<h3>${nameOf(c)} <span class="mana">${costHtml(c)}</span></h3>${esc(head)}${extra}\n\n${esc(c.text)}`;
  for (const d of document.querySelectorAll('.detail')) d.innerHTML = html;
}
// Trigger spells lying on a unit: bit in `triggers` (TriggerBit in game.hpp) -> card, named as in the catalog.
const spellName = id => nameOf(CARDS.spells.find(s => s.id === id));
const TRIG = [[1, 'nature.roots_of_iron'], [2, 'light.divine_shield'], [4, 'light.aegis_of_dawn'], [8, 'light.divine_intervention'],
  [16, 'fire.phoenix_ash'], [32, 'death.vessel_of_ash'], [64, 'death.grave_tether'], [128, 'nature.barkskin'], [256, 'nature.symbiosis'],
  [512, 'light.vow_of_martyrdom'], [1024, 'light.guardians_ward'], [2048, 'light.retribution'],
  [4096, 'nature.bramble_wall']];
const TRIG_ICON = { 1: '⛓', 2: '🛡', 4: '☀', 8: '✟' };
function detailUnit(i) {
  const u = S.units[i];
  if (u.elemental) {
    $('detail').innerHTML = `<h3>${ELEMENTAL.name}</h3>❤${u.hp}/${u.max_hp} ⚔${u.atk} ➜${u.speed} 🛡${u.def} ◎${u.range}\n${tr('Счётчики', 'Counters')}: ${u.counters}`;
    return;
  }
  const st = [];
  if (u.fire) st.push(tr(`Огонь ${u.fire}`, `Fire ${u.fire}`));
  if (u.blood) st.push(tr(`Кровь ${u.blood}`, `Blood ${u.blood}`));
  if (u.atk_bonus) st.push(`+${u.atk_bonus} ATK`);
  if (u.death_mark) st.push(tr('Метка Смерти', 'Mark of Death'));
  if (u.spell_shield) st.push(tr('Щит заклинаний', 'Spell Shield'));
  if (u.blessing) st.push(tr(`Благословение ${u.blessing}`, `Blessing ${u.blessing}`));
  for (const [b, id] of TRIG) if (u.triggers & b) st.push(spellName(id));
  if (u.first_strike) st.push(tr('Первый удар', 'First Strike'));
  if (u.ignore_def) st.push(tr('игнорирует DEF', 'ignores DEF'));
  if (u.root) st.push(tr('Корни', 'Root'));
  if (u.stun) st.push(tr('Оглушён', 'Stunned'));
  if (u.charm) st.push(tr(`Очарован Гулем (${u.charm})`, `Charmed by a Ghoul (${u.charm})`));
  if (u.sentence) st.push(tr('Смертный приговор: погибнет в конце хода', 'Death Sentence: dies at the end of the turn'));
  if (u.grove === 1) st.push(tr(`${spellName('nature.unsleeping_grove')}: атакует без тапа`, `${spellName('nature.unsleeping_grove')}: attacks without tapping`));
  if (u.fury) st.push(tr(`${spellName('nature.primal_fury')}: Натиск Тура бесплатно, 6 урона`, `${spellName('nature.primal_fury')}: free Horned Charge, 6 damage`));
  if (u.scent) st.push(tr(`${spellName('nature.predators_scent')}: юниты Древичей получают +2 к движению к нему`, `${spellName('nature.predators_scent')}: Wildgrown units get +2 Movement towards it`));
  if (u.sick) st.push(tr('призван в этот ход', 'summoned this turn'));
  if (u.tapped) st.push(tr('атаковал', 'has attacked'));
  if (u.moved) st.push(tr('ходил', 'has moved'));
  detailCard(u.card, `\n${tr('Сейчас', 'Now')}: ❤${u.hp}/${u.max_hp} ⚔${u.atk} ➜${u.speed} 🛡${u.def} ◎${u.range < 0 ? '–' : u.range}` +
    (st.length ? '\n' + st.join(' · ') : ''));
}

// ---- board geometry ----
const canvas = $('board');
const ctx = canvas.getContext('2d');
let view = { size: 40, ox: 0, oy: 0, zoom: 1, px: 0, py: 0, base: 40 };
const imgCache = new Map();
function img(src) {
  if (!imgCache.has(src)) { const im = new Image(); im.onload = draw; im.src = src; imgCache.set(src, im); }
  return imgCache.get(src);
}
// The core's axial grid is laid out flat-top with city A north; the view turns it 90° counter-clockwise:
// pointy-top hexes (tile art upright), city A on the left, city B on the right.
function centre(c) {
  const [q, r] = GEO[c];
  const fx = 1.5 * q, fy = Math.sqrt(3) * (r + q / 2);   // flat-top layout
  return [view.ox + view.size * fy, view.oy - view.size * fx];
}
function hexPath(x, y, s) {
  ctx.beginPath();
  for (let k = 0; k < 6; k++) { const a = Math.PI / 6 + Math.PI / 3 * k; ctx.lineTo(x + s * Math.cos(a), y + s * Math.sin(a)); }
  ctx.closePath();
}
function cellAt(px, py) {
  const s = view.size, x = -(py - view.oy), y = px - view.ox;   // back to the flat-top frame
  let q = (2 / 3 * x) / s, r = (-1 / 3 * x + Math.sqrt(3) / 3 * y) / s;
  let rq = Math.round(q), rr = Math.round(r), rs = Math.round(-q - r);
  const dq = Math.abs(rq - q), dr = Math.abs(rr - r), ds = Math.abs(rs + q + r);
  if (dq > dr && dq > ds) rq = -rr - rs; else if (dr > ds) rr = -rq - rs;
  return GEO.findIndex(([a, b]) => a === rq && b === rr);
}

// ---- interaction modes ----
// mode: { prompt, cands: Map<key, cmd>, onPick(key, cmd), opts: [[label, fn, on]], done: fn, selected: key }
// ---- effects and sound (cosmetic only) ----
const sfx = makeSFX();
const spellId = v => CARDS.spells[v]?.id;
function fxPos(t) {
  const k = t.unit !== undefined ? keyOf('u', t.unit) : t.leader !== undefined ? keyOf('l', t.leader) : null;
  const tok = k && tokens.find(o => o.key === k);
  if (tok) return [tok.x, tok.y];
  if (t.city !== undefined) { const c = S.board.findIndex(b => b.kind === 2 && b.owner === t.city); return c >= 0 ? centre(c) : null; }
  return t.cell !== undefined && t.cell !== NONE ? centre(t.cell) : null;
}
const fxBase = document.createElement('canvas');
const fx = makeFX({ posOf: fxPos, size: () => view.size, redraw: () => fxFrame(), sfx });
function renderSound() { $('btn-sound').textContent = sfx.on ? '🔊' : '🔇'; }

let mode = null;
let tokens = [];         // hit areas drawn last frame: {key, x, y, r}
const keyOf = (t, id) => t + id;

function targetsFor(build) {
  const m = new Map();
  const add = (k, c) => { if (c && tryCmd(c) === 0) m.set(k, c); };
  S.units.forEach((u, i) => { if (u.alive) add(keyOf('u', i), build(TG.Unit, i)); });
  for (let p = 0; p < 2; p++) {
    if (S.players[p].leader_alive) add(keyOf('l', p), build(TG.Leader, p));
    add(keyOf('c', p), build(TG.City, p));
  }
  for (let c = 0; c < GEO.length; c++) add(keyOf('g', c), build(TG.Ground, c));
  return m;
}
function cellsFor(build) {
  const m = new Map();
  for (let c = 0; c < GEO.length; c++) { const cmd = build(c); if (tryCmd(cmd) === 0) m.set(keyOf('g', c), cmd); }
  return m;
}

function setMode(m) {
  mode = m;
  netActivity(m);
  const bar = $('prompt');
  if (!m) bar.classList.add('hidden');
  else {
    bar.classList.remove('hidden');
    $('prompt-cancel').classList.toggle('hidden', m.mulligan !== undefined);   // a choice that has to be made
    $('prompt-text').textContent = m.prompt + (m.cands && m.cands.size === 0 && !m.opts?.length ? tr(' — нет допустимых целей', ' — no valid targets') : '');
    const o = $('prompt-opts');
    o.innerHTML = '';
    for (const [label, fn, on] of m.opts ?? []) {
      const b = document.createElement('button');
      b.textContent = label; if (on) b.classList.add('on');
      b.onclick = fn; o.appendChild(b);
    }
  }
  render();
}

function pick(key) {
  if (!mode?.cands?.has(key)) return false;
  const c = mode.cands.get(key);
  if (mode.onPick) mode.onPick(key, c); else doCmd(c);
  return true;
}

function clickBoard(px, py) {
  if (!S || S.phase === PH.GameOver) return;
  const hits = tokens.filter(t => Math.hypot(t.x - px, t.y - py) <= t.r).map(t => t.key);
  const cell = cellAt(px, py);
  const keys = [...hits];
  if (cell >= 0) {
    const city = S.board[cell].kind === 2 ? S.board[cell].owner : -1;
    if (city >= 0) keys.push(keyOf('c', city));
    keys.push(keyOf('g', cell));
  }
  for (const k of keys) if (pick(k)) return;
  // nothing to pick: select something of the active player
  for (const k of hits) {
    if (k[0] === 'u') { const i = +k.slice(1); if (S.units[i].owner === S.active) return selectUnit(i); detailUnit(i); }
    if (k[0] === 'l' && +k.slice(1) === S.active) return selectLeader();
  }
  if (mode) setMode(null);
}

// The unit's active ability, if it has one and it is usable now: [label, fn] for the prompt bar.
function abilityOpt(i) {
  const u = S.units[i];
  const ab = !u.elemental && UNIT_AB[unitCard(u.card.index).id];
  if (!ab) return null;
  const base = { type: T.UnitAbility, unit: i };
  const label = ab.label(u), name = unitName(u);
  if (ab.pick === 'none') return tryCmd(base) === 0 ? [label, () => doCmd(base)] : null;
  if (ab.pick === 'pursuit') {                     // the quarry, then the free hex next to it to land on
    const landings = tid => cellsFor(c => ({ ...base, target: TG.Unit, tid, cell: c }));
    const cands = new Map();
    S.units.forEach((t, tid) => { if (t.alive && t.owner !== u.owner && landings(tid).size) cands.set(keyOf('u', tid), { ...base, target: TG.Unit, tid }); });
    if (!cands.size) return null;
    return [label, () => setMode({ prompt: tr(`${name}: кого догнать`, `${name}: whom to catch`), cands, selected: keyOf('u', i),
      onPick: (k, c) => setMode({ prompt: tr(`${name}: на какой гекс рядом с целью`, `${name}: which hex next to the target`), cands: landings(c.tid), selected: keyOf('u', i) }) })];
  }
  const cands = ab.pick === 'cell' ? cellsFor(c => ({ ...base, cell: c }))
    : targetsFor((t, id) => t === TG.Unit || t === TG.Leader ? { ...base, target: t, tid: id } : null);
  if (!cands.size) return null;
  return [label, () => setMode({ prompt: tr(`${name}: ${label} — выберите цель`, `${name}: ${label} — choose a target`), cands, selected: keyOf('u', i) })];
}

function selectUnit(i) {
  detailUnit(i);
  const u = S.units[i], name = unitName(u);
  const ab = abilityOpt(i), opts = ab ? [ab] : [];
  if (S.phase === PH.Movement) {
    const cands = new Map();
    const set = mask(M._hd_move_cells(i, 0), M._hd_move_cells(i, 1));
    for (const c of set) cands.set(keyOf('g', c), { type: T.MoveUnit, unit: i, cell: c });
    setMode({ prompt: tr(`${name}: куда идти`, `${name}: where to go`), cands, selected: keyOf('u', i), opts });
  } else if (S.phase === PH.Combat) {
    const cands = targetsFor((t, id) => t === TG.Ground ? null : { type: T.Attack, unit: i, target: t, tid: id });
    setMode({ prompt: tr(`${name}: кого атаковать`, `${name}: whom to attack`), cands, selected: keyOf('u', i), opts });
  } else if (ab) {
    setMode({ prompt: tr(`${name}: способность`, `${name}: ability`), cands: new Map(), selected: keyOf('u', i), opts });
  } else if (S.phase === PH.Leader && u.card && !u.elemental && unitCard(u.card.index).id === 'death.reaper') {
    const cands = targetsFor((t, id) => t === TG.Unit ? { type: T.LeaderAbility, a: AB.Execute, unit: i, target: t, tid: id } : null);
    setMode({ prompt: tr('Жнец: Казнь — выберите вражеского T1/T2 в радиусе 2', 'Reaper: Harvest Mark — choose an enemy T1/T2 within 2'), cands, selected: keyOf('u', i) });
  } else setMode({ prompt: tr(`${name}: в фазе Лидера юниты не действуют`, `${name}: units do not act in the Leader phase`), cands: new Map(), selected: keyOf('u', i) });
}

// leader_move_cells() is geometry only; the core also checks phase and AP.
function leaderMoves() {
  const cands = new Map();
  for (const c of mask(M._hd_leader_cells(0), M._hd_leader_cells(1))) {
    const cmd = { type: T.LeaderMove, cell: c };
    if (tryCmd(cmd) === 0) cands.set(keyOf('g', c), cmd);
  }
  return cands;
}
function selectLeader() {
  if (S.phase !== PH.Leader) return toast(tr('Лидер действует в фазе Лидера', 'The Leader acts in the Leader phase'));
  const cands = leaderMoves();
  if (!cands.size) return toast(tr('Перемещение невозможно: ', 'Cannot move: ') + ERR[tryCmd({ type: T.LeaderMove, cell: 0 })]);
  setMode({ prompt: tr(`${LEADER[S.active]}: переместиться (1 AP)`, `${LEADER[S.active]}: move (1 AP)`), cands, selected: keyOf('l', S.active) });
}

// Commands that activate enchant k of the acting player, by board key.
function enchantCands(k) {
  const r = S.players[S.active].enchants[k], ui = ENCHANT_UI[spellCard(r.index).id] ?? { pick: 'target' };
  const base = { type: T.Activate, a: k };
  if (ui.pick === 'none') return tryCmd(base) === 0 ? new Map([['none', base]]) : new Map();
  if (ui.pick === 'cell') return cellsFor(c => ({ ...base, cell: c }));
  return targetsFor((t, id) => t === TG.Unit ? { ...base, target: t, tid: id } : null);
}
function activateEnchant(k) {
  const r = S.players[S.active].enchants[k], sp = spellCard(r.index), name = nameOf(sp);
  const hint = ENCHANT_UI[sp.id]?.hint ?? '';
  if (mode?.enchant === k) return setMode(null);
  const cands = enchantCands(k);
  if (!cands.size) return toast(tr(`${name}: сейчас не на кого (${hint})`, `${name}: no target now (${hint})`));
  if (cands.has('none')) {
    const c = cands.get('none');
    return setMode({ prompt: `${name}: ${hint}`, cands: new Map(), enchant: k, opts: [[tr('Применить', 'Use'), () => doCmd(c)]] });
  }
  setMode({ prompt: tr(`${name}: ${hint} — выберите цель`, `${name}: ${hint} — choose a target`), cands, enchant: k });
}

function clickHand(h) {
  const ref = S.players[S.active].hand[h];
  if (S.chain.length) return toast(tr('Идёт цепь: можно ответить чарами со стола или способностью юнита, либо «Пас»', 'A chain is open: answer with an enchantment on the table or a unit ability, or press Pass'));
  if (S.phase !== PH.Leader) return toast(tr('Карты играются в фазе Лидера', 'Cards are played in the Leader phase'));
  if (ref.kind === 1) {
    const cands = new Map();
    let err = 0;
    for (const c of mask(M._hd_summon_cells(0), M._hd_summon_cells(1))) {
      const cmd = { type: T.Summon, a: h, cell: c };
      const e = tryCmd(cmd);
      if (e === 0) cands.set(keyOf('g', c), cmd); else err = e;
    }
    if (!cands.size) return toast(tr('Призыв невозможен: ', 'Cannot summon: ') + ERR[err || 5]);
    return setMode({ prompt: tr(`Призыв: ${nameOf(cardOf(ref))} — выберите гекс`, `Summon ${nameOf(cardOf(ref))}: choose a hex`), cands, hand: h });
  }
  castSpell(h, 0);
}

function castSpell(h, b, extra) {
  const ref = S.players[S.active].hand[h];
  const sp = spellCard(ref.index);
  const ui = SPELL_UI[sp.id] ?? { pick: 'target' };
  const name = nameOf(sp);
  const base = { type: T.CastSpell, a: h, b };
  const opts = ui.opt ? ui.opt.choices.map(([l, v]) => [`${ui.opt.label}: ${l}`, () => castSpell(h, v), v === b]) : [];
  const fail = c => { const e = tryCmd(c); toast(`${name}: ${ERR[e]}`); };
  switch (ui.pick) {
  case 'none': {
    const c = { ...base };
    if (tryCmd(c) !== 0) return fail(c);
    return setMode({ prompt: tr(`${name}: применить?`, `${name}: use it?`), cands: new Map(), hand: h, opts: [[tr('Применить', 'Use'), () => doCmd(c)]] });
  }
  case 'cell2': {                    // Command.cell, then extra[0]
    const pair = (c, d) => ({ ...base, cell: c, extra: [d, NONE, NONE, NONE] });
    if (extra?.length) {
      const c = extra[0], cands = new Map();
      for (let d = 0; d < GEO.length; d++) if (tryCmd(pair(c, d)) === 0) cands.set(keyOf('g', d), pair(c, d));
      return setMode({ prompt: `${name}: ${ui.second}`, cands, hand: h });
    }
    const cands = new Map();
    for (let c = 0; c < GEO.length; c++)
      for (let d = 0; d < GEO.length; d++) if (tryCmd(pair(c, d)) === 0) { cands.set(keyOf('g', c), pair(c, d)); break; }
    return setMode({ prompt: `${name}: ${ui.first}`, cands, hand: h, onPick: k => castSpell(h, b, [+k.slice(1)]) });
  }
  case 'stream': {                   // Rushing Creek: a River / Lake, then 3 hexes one after another (cell, extra[0..2])
    const chosen = extra ?? [], cands = new Map();
    for (const [lake, path] of streams(S, hexDist)) {
      const way = [lake, ...path], k = keyOf('g', way[chosen.length]);
      if (cands.has(k) || chosen.some((c, i) => c !== way[i])) continue;
      const cmd = { ...base, cell: lake, extra: [...path, NONE] };
      if (tryCmd(cmd) === 0) cands.set(k, cmd);
    }
    const step = [tr('река или озеро, откуда пойдёт поток (R4)', 'the River or Lake it starts from (R4)'), tr('первый гекс потока', 'first hex of the stream'),
      tr('второй гекс', 'second hex'), tr('последний гекс: станет рекой, сюда снесёт врагов', 'last hex: becomes a River, enemies are carried here')][chosen.length];
    return setMode({ prompt: `${name}: ${step}`, cands, hand: h, chosen,
      onPick: chosen.length === 3 ? null : k => castSpell(h, b, [...chosen, +k.slice(1)]) });
  }
  case 'pair': {                     // a unit target, then a second own unit (or own Leader) in extra[0]
    if (extra?.length) {
      const c0 = extra[0], cands = new Map();
      const add = (k, to) => { const c = { ...c0, extra: [to, NONE, NONE, NONE] }; if (tryCmd(c) === 0) cands.set(k, c); };
      if (ui.leader) add(keyOf('l', S.active), NONE);
      S.units.forEach((u, i) => { if (u.alive && u.owner === S.active) add(keyOf('u', i), i); });
      return setMode({ prompt: `${name}: ${ui.second}`, cands, hand: h, selected: keyOf('u', c0.tid) });
    }
    const cands = new Map();
    S.units.forEach((u, i) => {
      if (!u.alive) return;
      const c = { ...base, target: TG.Unit, tid: i };
      const ok = (ui.leader && tryCmd({ ...c, extra: [NONE, NONE, NONE, NONE] }) === 0) ||
        S.units.some((v, j) => v.alive && j !== i && tryCmd({ ...c, extra: [j, NONE, NONE, NONE] }) === 0);
      if (ok) cands.set(keyOf('u', i), c);
    });
    return setMode({ prompt: `${name}: ${ui.first}`, cands, hand: h, onPick: (k, c) => castSpell(h, b, [c]) });
  }
  case 'transfusion': {              // Command.b = mode; extra[0] = amount (as much as fits; 1–3 asked for mode 1)
    const amt = b === 1 ? 1 : 5;
    const cands = targetsFor((t, id) => ({ ...base, target: t, tid: id, extra: [amt, NONE, NONE, NONE] }));
    const onPick = b !== 1 ? null : (k, c) => setMode({ prompt: tr(`${name}: сколько ХП Лича перевести в Кровь`, `${name}: how much HP of the Lich to turn into Blood`), cands: new Map(), hand: h,
      opts: [1, 2, 3].filter(n => tryCmd({ ...c, extra: [n, NONE, NONE, NONE] }) === 0)
        .map(n => [`${n}`, () => doCmd({ ...c, extra: [n, NONE, NONE, NONE] })]) });
    return setMode({ prompt: tr(`${name}: выберите цель`, `${name}: choose a target`), cands, hand: h, opts, onPick });
  }
  case 'targets': {                  // up to N enemies in extra: unit index, or 0x80 | player for a Leader
    const chosen = extra ?? [];
    const ext = cs => [...cs, NONE, NONE, NONE, NONE].slice(0, 4);
    const cands = new Map();
    if (chosen.length < ui.max) {
      const add = (k, x) => { if (!chosen.includes(x) && tryCmd({ ...base, extra: ext([...chosen, x]) }) === 0) cands.set(k, x); };
      S.units.forEach((u, i) => { if (u.alive) add(keyOf('u', i), i); });
      for (let p = 0; p < 2; p++) if (S.players[p].leader_alive) add(keyOf('l', p), 0x80 | p);
    }
    const fin = chosen.length ? [[tr(`Ударить (${chosen.length})`, `Strike (${chosen.length})`), () => doCmd({ ...base, extra: ext(chosen) })]] : [];
    return setMode({ prompt: tr(`${name}: цели ${chosen.length}/${ui.max} (урон делится по очереди)`, `${name}: targets ${chosen.length}/${ui.max} (damage is dealt out in turn)`), cands, hand: h, opts: fin,
      onPick: (k, x) => castSpell(h, b, [...chosen, x]) });
  }
  case 'harvest': {                  // up to 2 Death unit cards from the discard; each gives 2 IM or 1 Blood
    const pl = S.players[S.active];
    const ok = pl.discard.map((r, i) => tryCmd({ ...base, extra: [i, NONE, NONE, NONE] }) === 0);
    if (!ok.some(Boolean)) return toast(tr(`${name}: в сбросе нет юнитов Нави`, `${name}: no Darkborn units in the discard`));
    const sel = [];
    return openModal(tr(`${name}: до 2 юнитов Нави из сброса под колоду`, `${name}: up to 2 Darkborn units from the discard under the deck`), body => {
      const wrap = document.createElement('div'); wrap.className = 'cards small';
      const row = document.createElement('div'); row.className = 'row';
      const redo = () => {
        row.innerHTML = '';
        const ex = [sel[0] ?? NONE, sel[1] ?? NONE, NONE, NONE];
        const ways = sel.length === 1 ? [['2 IM', 0], [tr('1 Кровь', '1 Blood'), 1]] : sel.length === 2 ? [['4 IM', 0], [tr('2 IM + 1 Кровь', '2 IM + 1 Blood'), 2], [tr('2 Крови', '2 Blood'), 3]] : [];
        for (const [l, bb] of ways) {
          const bt = document.createElement('button'); bt.textContent = l;
          bt.onclick = () => { closeModal(); doCmd({ ...base, b: bb, extra: ex }); };
          row.appendChild(bt);
        }
      };
      pl.discard.forEach((r, i) => {
        const el = cardEl(r, { small: true, off: !ok[i] });
        if (ok[i]) el.onclick = () => {
          const k = sel.indexOf(i);
          if (k >= 0) sel.splice(k, 1); else if (sel.length < 2) sel.push(i);
          el.classList.toggle('sel', sel.includes(i));
          redo();
        };
        wrap.appendChild(el);
      });
      body.appendChild(wrap); body.appendChild(row);
    });
  }
  case 'colour':
    return setMode({ prompt: tr(`${name}: выберите цвет`, `${name}: choose a colour`), cands: new Map(), hand: h,
      opts: COLORS.map((_, i) => [COLOR_NAME[i], () => doCmd({ ...base, b: i })]) });
  case 'cell':
  case 'discard-cell': {
    const cands = cellsFor(c => ({ ...base, cell: c, extra }));
    return setMode({ prompt: tr(`${name}: выберите гекс`, `${name}: choose a hex`), cands, hand: h, opts });
  }
  case 'cells': {
    const chosen = extra ?? [];
    const ext = cs => [...cs, NONE, NONE, NONE, NONE].slice(0, 4);
    const cands = new Map();
    if (chosen.length < ui.max)
      for (let c = 0; c < GEO.length; c++) {
        if (chosen.includes(c)) continue;
        const cmd = { ...base, extra: ext([...chosen, c]) };
        if (tryCmd(cmd) === 0) cands.set(keyOf('g', c), cmd);
      }
    const fin = chosen.length ? [[tr(`Ударить (${chosen.length})`, `Strike (${chosen.length})`), () => doCmd({ ...base, extra: ext(chosen) })]] : [];
    return setMode({ prompt: tr(`${name}: гексы ${chosen.length}/${ui.max}`, `${name}: hexes ${chosen.length}/${ui.max}`), cands, hand: h, chosen, opts: fin,
      onPick: (k) => castSpell(h, b, [...chosen, +k.slice(1)]) });
  }
  case 'hand-cell': {               // a Nature T1 from hand onto a Forest / River (index after this spell leaves)
    const pl = S.players[S.active];
    const after = i => i < h ? i : i - 1;
    const ok = pl.hand.map((r, i) => i !== h && r.kind === 1 &&
      [...Array(GEO.length).keys()].some(c => tryCmd({ ...base, cell: c, extra: [after(i), NONE, NONE, NONE] }) === 0));
    if (!ok.some(Boolean)) return toast(tr(`${name}: нет подходящего юнита или гекса`, `${name}: no suitable unit or hex`));
    return openModal(tr(`${name}: кого призвать`, `${name}: whom to summon`), body => {
      const wrap = document.createElement('div'); wrap.className = 'cards small';
      pl.hand.forEach((r, i) => {
        if (i === h || r.kind !== 1) return;
        const el = cardEl(r, { small: true, off: !ok[i] });
        if (ok[i]) el.onclick = () => {
          closeModal();
          const cands = cellsFor(c => ({ ...base, cell: c, extra: [after(i), NONE, NONE, NONE] }));
          setMode({ prompt: tr(`${name}: ${nameOf(cardOf(r))} — выберите Лес или Реку`, `${name}: ${nameOf(cardOf(r))} — choose a Forest or a River`), cands, hand: h });
        };
        wrap.appendChild(el);
      });
      body.appendChild(wrap);
    });
  }
  case 'discard': {
    const pl = S.players[S.active];
    const ok = pl.discard.map((r, i) => {
      if (ui.then === 'cell') {
        for (let c = 0; c < GEO.length; c++) if (tryCmd({ ...base, cell: c, extra: [i, NONE, NONE, NONE] }) === 0) return true;
        return false;
      }
      return tryCmd({ ...base, extra: [i, NONE, NONE, NONE] }) === 0;
    });
    if (!ok.some(Boolean)) return toast(tr(`${name}: в сбросе нет подходящих карт`, `${name}: no suitable cards in the discard`));
    return openModal(tr(`${name}: выберите карту из сброса`, `${name}: choose a card from the discard`), body => {
      const wrap = document.createElement('div'); wrap.className = 'cards small';
      pl.discard.forEach((r, i) => {
        const el = cardEl(r, { small: true, off: !ok[i] });
        if (ok[i]) el.onclick = () => {
          closeModal();
          if (ui.then === 'cell') {
            const cands = cellsFor(c => ({ ...base, cell: c, extra: [i, NONE, NONE, NONE] }));
            setMode({ prompt: tr(`${name}: ${nameOf(cardOf(r))} — выберите гекс`, `${name}: ${nameOf(cardOf(r))} — choose a hex`), cands, hand: h, opts });
          } else doCmd({ ...base, extra: [i, NONE, NONE, NONE] });
        };
        wrap.appendChild(el);
      });
      body.appendChild(wrap);
      if (opts.length) { const o = document.createElement('div'); o.className = 'row'; for (const [l, fn, on] of opts) { const bt = document.createElement('button'); bt.textContent = l + (on ? ' ✓' : ''); bt.onclick = () => { closeModal(); fn(); }; o.appendChild(bt); } body.appendChild(o); }
    });
  }
  default: {
    const cands = targetsFor((t, id) => ({ ...base, target: t, tid: id }));
    const onPick = ui.splash ? (k, c) => fireballSplash(c, name) : null;
    return setMode({ prompt: tr(`${name}: выберите цель`, `${name}: choose a target`), cands, hand: h, opts, onPick });
  }
  }
}

// Fireball: if the target can die, the overkill goes to a chosen adjacent enemy.
function fireballSplash(c, name) {
  if (c.target !== TG.Unit) return doCmd(c);
  const t = S.units[c.tid];
  const cands = new Map();
  S.units.forEach((u, i) => {
    if (u.alive && u.owner !== S.active && i !== c.tid && hexDist(u.cell, t.cell) === 1)
      cands.set(keyOf('u', i), { ...c, extra: [i, NONE, NONE, NONE] });
  });
  if (!cands.size) return doCmd(c);
  setMode({ prompt: tr(`${name}: кому избыточный урон (если цель погибнет)`, `${name}: who takes the excess damage (if the target dies)`), cands, selected: keyOf('u', c.tid),
    opts: [[tr('Никому', 'Nobody'), () => doCmd(c)]] });
}
function hexDist(a, b) {
  const [q1, r1] = GEO[a], [q2, r2] = GEO[b];
  return (Math.abs(q1 - q2) + Math.abs(r1 - r2) + Math.abs(q1 + r1 - q2 - r2)) / 2;
}

// ---- what the acting player can still do: highlights, and the phase button lights up when nothing is left ----
// Computed once per state (every probe is a hd_try on a copy). Only for a local human who may act now.
let actCache = null;
function actable() {
  if (actCache?.S === S) return actCache;
  const r = actCache = { S, live: false, units: new Set(), leader: false, acts: false, hand: new Set(), ench: new Set() };
  if (!S || S.phase === PH.GameOver || S.phase === PH.Mulligan || S.pushes.length || aiTurn() || (net.on && S.active !== net.me)) return r;
  r.live = true;
  const p = S.active, pl = S.players[p], chain = S.chain.length > 0;
  S.units.forEach((u, i) => {
    if (!u.alive || u.owner !== p) return;
    let ok = !!abilityOpt(i);                    // an active usable now (in the Leader phase only this counts)
    if (!ok && !chain && S.phase === PH.Movement)
      ok = [...mask(M._hd_move_cells(i, 0), M._hd_move_cells(i, 1))].some(c => tryCmd({ type: T.MoveUnit, unit: i, cell: c }) === 0);
    else if (!ok && !chain && S.phase === PH.Combat)
      ok = targetsFor((t, id) => t === TG.Ground ? null : { type: T.Attack, unit: i, target: t, tid: id }).size > 0;
    else if (!ok && !chain && S.phase === PH.Leader && u.card && !u.elemental && unitCard(u.card.index).id === 'death.reaper')
      ok = targetsFor((t, id) => t === TG.Unit ? { type: T.LeaderAbility, a: AB.Execute, unit: i, target: t, tid: id } : null).size > 0;
    if (ok) r.units.add(keyOf('u', i));
  });
  if (!chain && S.phase === PH.Leader && pl.leader_alive) {
    r.leader = leaderMoves().size > 0;
    r.acts = leaderActions(p).some(([, ok, fn]) => ok && fn);
    pl.hand.forEach((ref, h) => {
      const ok = ref.kind === 1
        ? [...mask(M._hd_summon_cells(0), M._hd_summon_cells(1))].some(c => tryCmd({ type: T.Summon, a: h, cell: c }) === 0)
        : AI.spellCands(S, h).some(c => tryCmd(c) === 0);
      if (ok) r.hand.add(h);
    });
  }
  pl.enchants.forEach((_, k) => { if (enchantCands(k).size) r.ench.add(k); });
  r.any = r.units.size > 0 || r.leader || r.acts || r.hand.size > 0 || r.ench.size > 0;
  return r;
}

// ---- Leader actions (panel buttons) ----
// Icon and one-word caption per Leader action (by the start of its label); the full label is the tooltip / detail text.
const ACT_ICON = tr(
  [['Добыть', '⛏', 'Добыть'], ['Ритуал', '🔮', 'Ритуал'], ['Алхимия:', '⚗️', 'Алхимия'], ['Открыть', '🔓', 'Откр. PM'], ['Переместить', '👣', 'Шаг'], ['Разрастание', '🌱', 'Рост'], ['Оборотная', '🌊', 'Чаща'], ['Освящение', '☀️', 'Освящ.'], ['Благословение', '✚', 'Благосл.'], ['Опаление', '🔥', 'Опаление'], ['Искра', '⚡', 'Искра'], ['Осквернение', '🧟', 'Скверна'], ['Кровопускание', '🩸', 'Кровь'], ['Казнь:', '🪓', 'Казнь'], ['Зов Кургана', '⚱️', 'Курган']],
  [['Mine', '⛏', 'Mine'], ['Ritual', '🔮', 'Ritual'], ['Alchemy:', '⚗️', 'Alchemy'], ['Unlock', '🔓', 'Unlock'], ['Move', '👣', 'Step'], ['Overgrowth', '🌱', 'Grow'], ['Shifting', '🌊', 'Shift'], ['Consecrate', '☀️', 'Consecr.'], ['Blessing', '✚', 'Bless'], ['Scorch', '🔥', 'Scorch'], ['Spark', '⚡', 'Spark'], ['Desecrate', '🧟', 'Desecr.'], ['Bloodletting', '🩸', 'Blood'], ['Harvest Mark:', '🪓', 'Mark'], ['Barrow Call', '⚱️', 'Barrow']]);
const actIcon = label => ACT_ICON.find(([k]) => label.startsWith(k)) ?? [null, '•', label.split(' ')[0]];
function leaderActions(p) {
  const pl = S.players[p];
  const acts = [];
  const can = c => tryCmd(c) === 0;
  const tile = S.board[pl.leader_cell];
  const tileCols = COLORS.map((_, i) => i).filter(i => tile && tile.colors >> i & 1);
  acts.push([tr('Добыть (2 AP): +1 PM цвета гекса', "Mine (2 AP): +1 PM of the hex's colour"), can({ type: T.Mine, a: NONE }), () => {
    if (tileCols.length > 1)
      setMode({ prompt: tr('Добыть: какой цвет', 'Mine: which colour'), cands: new Map(), opts: tileCols.map(i => [COLOR_NAME[i], () => doCmd({ type: T.Mine, a: i })]) });
    else doCmd({ type: T.Mine, a: NONE });
  }]);
  const ritual = COLORS.map((_, i) => i).filter(i => can({ type: T.Ritual, a: i }));
  acts.push([tr('Ритуал (1 AP): вся IM в один цвет', 'Ritual (1 AP): all IM into one colour'), ritual.length > 0, () =>
    setMode({ prompt: tr('Ритуал: в какой цвет', 'Ritual: into which colour'), cands: new Map(), opts: ritual.map(i => [COLOR_NAME[i], () => doCmd({ type: T.Ritual, a: i })]) })]);
  const alchTo = i => COLORS.map((_, j) => j).filter(j => can({ type: T.Alchemy, a: i, b: j }));
  const alchFrom = COLORS.map((_, i) => i).filter(i => alchTo(i).length > 0);
  acts.push([tr('Алхимия: 2 IM → 1 IM другого цвета', 'Alchemy: 2 IM → 1 IM of another colour'), alchFrom.length > 0, () =>
    setMode({ prompt: tr('Алхимия: отдать 2 IM цвета', 'Alchemy: give 2 IM of colour'), cands: new Map(), opts: alchFrom.map(i => [COLOR_NAME[i], () =>
      setMode({ prompt: tr(`Алхимия: 2 ${COLOR_NAME[i]} → 1`, `Alchemy: 2 ${COLOR_NAME[i]} → 1`), cands: new Map(), opts: alchTo(i).map(j => [COLOR_NAME[j], () => doCmd({ type: T.Alchemy, a: i, b: j })]) })]) })]);
  acts.push([tr('Открыть PM (1 AP)', 'Unlock PM (1 AP)'), can({ type: T.UnlockPm }), () => doCmd({ type: T.UnlockPm })]);
  acts.push([tr('Переместить Лидера (1 AP)', 'Move the Leader (1 AP)'), leaderMoves().size > 0, selectLeader]);
  const ab = (a, extra = {}) => ({ type: T.LeaderAbility, a, ...extra });
  const abCells = (a, b = 0) => cellsFor(c => ab(a, { cell: c, b }));
  const small = (label, prompt, cands, onPick) => acts.push([label, cands.size > 0, () => setMode({ prompt, cands, onPick })]);
  // Conquest of land: 2 AP, own land or foreign land while there is a tile for it.
  // A foreign dual hex stays dual: the player picks the colour that gives way (extra[1]), the tile comes from the shared supply.
  const mask = FACT[pl.faction].mask;
  const conquer = c => {
    const t = S.board[c.cell], gone = COLORS.map((_, i) => i).filter(i => t.colors >> i & 1);
    if (gone.length < 2 || t.colors & mask) return doCmd(c);
    const way = i => ({ ...c, extra: [c.extra?.[0] ?? NONE, i, NONE, NONE] });
    const left = i => duoName(t.colors & ~(1 << i) | mask);
    setMode({ prompt: tr('Дуальный гекс: что на нём будет?', 'Dual hex: what will it become?'), cands: new Map(),
      opts: gone.filter(i => can(way(i))).map(i => [left(i), () => doCmd(way(i))]) });
  };
  const stack = tr(`тайлов в стопке: ${pl.tiles[0] + pl.tiles[1]}`, `tiles in the stack: ${pl.tiles[0] + pl.tiles[1]}`);
  if (pl.faction === F.Nature) {
    const cells = b => { const m = abCells(AB.Overgrowth, b);       // on own land only stepping there may be legal
      for (const [k, c] of cellsFor(c => ab(AB.Overgrowth, { cell: c, b, extra: [1, NONE, NONE, NONE] }))) if (!m.has(k)) m.set(k, c);
      return m; };
    const grow = b => setMode({ prompt: tr(`Разрастание: гекс в R2 (Лесов в стопке: ${pl.tiles[0]}, Рек/Озёр: ${pl.tiles[1]})`, `Overgrowth: a hex in R2 (in the stack: ${pl.tiles[0]} Forest, ${pl.tiles[1]} River/Lake)`),
      cands: cells(b), opts: [[tr('Лес', 'Forest'), () => grow(0), b === 0], [tr('Река/Озеро', 'River/Lake'), () => grow(1), b === 1]],
      onPick: (_, c) => {
        const go = { ...c, extra: [1, NONE, NONE, NONE] }, stay = { ...c, extra: undefined };
        const ways = [[tr('Перейти туда', 'Step there'), go], [tr('Остаться', 'Stay'), stay]].filter(([, x]) => can(x));
        if (ways.length === 1) conquer(ways[0][1]);
        else setMode({ prompt: tr('Разрастание: Волхв переходит на этот гекс?', 'Overgrowth: does the Volkhv step onto this hex?'), cands: new Map(), opts: ways.map(([l, x]) => [l, () => conquer(x)]) });
      } });
    acts.push([tr(`Разрастание (2 AP, 3 G IM; по цепи от города 2): гекс в R2 → Лес или Река, Root врагам на нём или шаг Волхва туда; ${stack}`, `Overgrowth (2 AP, 3 G IM; 2 along the chain from the city): hex in R2 → Forest or River, Root to enemies there or the Volkhv steps onto it; ${stack}`),
      cells(0).size > 0 || cells(1).size > 0, () => grow(cells(0).size ? 0 : 1)]);
    small(tr('Оборотная чаща (1 AP, 1 G IM): на цепи под Волхвом Лес ↔ Река/Озеро тайлом из стопки; дуальный гекс только → Река/Озеро', 'Shifting Grove (1 AP, 1 G IM): on the chain under the Volkhv Forest ↔ River/Lake with a tile from the stack; a dual hex only → River/Lake'),
      tr('Оборотная чаща: выберите гекс цепи', 'Shifting Grove: choose a hex of the chain'), abCells(AB.ShiftingGrove));
  } else if (pl.faction === F.Light) {
    small(tr(`Освящение (2 AP, 4 W IM): гекс в R1 → Святая земля, по 1 Благословению каждому своему юниту на нём; ${stack}`, `Consecrate Ground (2 AP, 4 W IM): hex in R1 → Sacred Ground, 1 Blessing to each of your units there; ${stack}`),
      tr('Освящение: выберите гекс', 'Consecrate Ground: choose a hex'), abCells(AB.Consecrate), (_, c) => conquer(c));
    small(tr('Благословение (1 AP, 1 W IM): 1 фишка союзнику в R2', 'Blessing (1 AP, 1 W IM): 1 token to an ally in R2'), tr('Благословение: выберите союзника', 'Blessing: choose an ally'),
      targetsFor((t, id) => t === TG.Unit ? ab(AB.Bless, { target: t, tid: id }) : null));
  } else if (pl.faction === F.Fire) {
    small(tr(`Опаление (2 AP, 4 R IM): гекс в R2 → красный, 3 урона всем на нём; ${stack}`, `Scorch (2 AP, 4 R IM): hex in R2 → red, 3 damage to everyone there; ${stack}`),
      tr('Опаление: выберите гекс', 'Scorch: choose a hex'), abCells(AB.Scorch), (_, c) => conquer(c));
    small(tr('Искра (1 AP, 1 R IM): 1 урон врагу в R3', 'Spark (1 AP, 1 R IM): 1 damage to an enemy in R3'), tr('Искра: выберите цель', 'Spark: choose a target'),
      targetsFor((t, id) => ab(AB.Spark, { target: t, tid: id })));
  } else {
    const dead = pl.raise >= 0 ? unitCard(pl.discard[pl.raise].index).name : null;
    const who = dead ? tr(`поднимется ${dead}; если гекс занят, то на гексе Лича`, `${dead} rises there or, if the hex is taken, on the Lich's own hex`) : tr('поднимать некого, только захват', 'nobody to raise, the land only');
    const pays = pl.cheap_raise ? [0] : [0, 1, 2];
    const raise = b => setMode({ prompt: tr(`Осквернение: гекс в R1 (${who})`, `Desecrate: a hex in R1 (${who})`), cands: abCells(AB.Desecrate, b), onPick: (_, c) => conquer(c),
      opts: pl.cheap_raise ? [] : [['2 HP', () => raise(0), b === 0], [tr('1 HP + 1 Кровь', '1 HP + 1 Blood'), () => raise(1), b === 1], [tr('2 Крови', '2 Blood'), () => raise(2), b === 2]] });
    const way = pays.find(b => abCells(AB.Desecrate, b).size > 0);
    acts.push([tr(`Осквернение (2 AP, 3 B IM, 2 HP или Крови): гекс в R1 → чёрный, встаёт последний юнит из сброса, кроме Гаргульи; ${stack}`, `Desecrate (2 AP, 3 B IM, 2 HP or Blood): hex in R1 → black, the last unit in the discard rises, except the Gargoyle; ${stack}`), way !== undefined, () => raise(way)]);
    acts.push([tr('Кровопускание (1 AP): 2 HP → 2 Крови', 'Bloodletting (1 AP): 2 HP → 2 Blood'), can(ab(AB.Bloodletting)), () => doCmd(ab(AB.Bloodletting))]);
    acts.push([tr('Казнь: кликните Жнеца на поле', 'Harvest Mark: click the Reaper on the board'), false, null]);
    const bc = (b, x) => ab(AB.BarrowCall, { b, extra: [x[0] ?? NONE, x[1] ?? NONE, NONE, NONE] });
    const bcOk = pl.discard.some((_, i) => can(bc(0, [i])) || can(bc(1, [i])));
    acts.push([tr('Зов Кургана (1 AP, 1 B IM, 1 Кровь; нужен Драугр): карта из сброса в руку или 2 в колоду', 'Barrow Call (1 AP, 1 B IM, 1 Blood; needs a Draugr): a card from the discard to your hand, or 2 into the deck'), bcOk, () => barrowCall(p, bc)]);
  }
  return acts;
}

// Barrow Call: one card from the discard back to hand, or up to two shuffled into the deck.
function barrowCall(p, bc) {
  const pl = S.players[p], can = c => tryCmd(c) === 0;
  let mode = 0; const chosen = [];
  openModal(tr('Зов Кургана', 'Barrow Call'), body => {
    const fill = () => {
      body.innerHTML = '';
      const row = document.createElement('div'); row.className = 'row';
      for (const [l, m] of [[tr('В руку (1 карта)', 'To hand (1 card)'), 0], [tr('В колоду (до 2)', 'Into the deck (up to 2)'), 1]]) {
        const b = document.createElement('button'); b.textContent = l + (mode === m ? ' ✓' : '');
        b.onclick = () => { mode = m; chosen.length = 0; fill(); }; row.appendChild(b);
      }
      body.appendChild(row);
      const wrap = document.createElement('div'); wrap.className = 'cards small';
      pl.discard.forEach((r, i) => {
        const ok = mode === 0 ? can(bc(0, [i])) : can(bc(1, [i]));
        const el = cardEl(r, { small: true, off: !ok });
        if (chosen.includes(i)) el.classList.add('sel');
        if (ok) el.onclick = () => {
          if (mode === 0) { closeModal(); doCmd(bc(0, [i])); return; }
          const k = chosen.indexOf(i);
          if (k >= 0) chosen.splice(k, 1); else if (chosen.length < 2) chosen.push(i);
          fill();
        };
        wrap.appendChild(el);
      });
      body.appendChild(wrap);
      if (mode === 1) {
        const go = document.createElement('button'); go.textContent = tr(`Замешать в колоду (${chosen.length})`, `Shuffle into the deck (${chosen.length})`);
        go.disabled = !chosen.length || !can(bc(1, chosen));
        go.onclick = () => { closeModal(); doCmd(bc(1, chosen)); };
        body.appendChild(go);
      }
    };
    fill();
  });
}

// ---- rendering ----
const logEl = $('log');
function show(id) { for (const s of ['draft', 'deck', 'game']) $(s).classList.toggle('hidden', s !== id); }
let toastTimer = 0;
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 2500);
}

function render() {
  if (!S) return;
  const a = S.active;
  $('turninfo').innerHTML = S.phase === PH.GameOver
    ? `<b>${tr('Победа', 'Victory')}: <span class="p${S.winner}">${PNAME[S.winner]}</span></b>`
    : `${tr('Ход', 'Turn')} ${S.turn} · <b class="p${S.turn_player}">${PNAME[S.turn_player]}</b>` + chainHtml() +
      (aiTurn() ? tr(' <span class="spin"></span> компьютер думает', ' <span class="spin"></span> the computer is thinking') : '');
  $('phases').innerHTML = PHASE_NAME.map((n, i) => `<span class="${i === S.phase ? 'on' : ''}">${n}</span>`).join('→');
  const next = $('btn-next');
  next.textContent = S.chain.length ? tr('Пас ▶', 'Pass ▶') : tr(['К движению ▶', 'К бою ▶', 'Закончить ход ▶', '—', '—'], ['Move ▶', 'Combat ▶', 'End turn ▶', '—', '—'])[S.phase];
  next.classList.toggle('pass', S.chain.length > 0);
  next.disabled = S.phase === PH.GameOver || S.phase === PH.Mulligan || (net.on && S.active !== net.me) || aiTurn() || S.pushes.length > 0;
  const can = actable();
  next.classList.toggle('ready', can.live && !can.any && !next.disabled);   // nothing left to do: end the phase
  $('btn-undo').disabled = !S.can_undo || net.on;
  renderNet();
  $('mobacts').classList.add('hidden');                    // phone: leader actions strip, filled by renderPanel
  for (let p = 0; p < 2; p++) renderPanel(p);
  renderHand();
  draw();
  renderVictory();
  aiSchedule();
  pushPrompt();
  mulliganPrompt();
}

// Before the first turn each side looks at its opening hand once: keep it or shuffle it in and draw a new one.
function mulliganPrompt() {
  if (S.phase !== PH.Mulligan || aiTurn() || (net.on && S.active !== net.me) || mode?.mulligan === S.active) return;
  const go = a => () => doCmd({ type: T.Mulligan, a });
  setMode({ mulligan: S.active, prompt: tr(`${PNAME[S.active]}: стартовая рука. Пересдать можно один раз и только целиком`, `${PNAME[S.active]}: your opening hand. You may redraw it once, the whole hand`), cands: new Map(),
    opts: [[tr('Оставить', 'Keep'), go(0)], [tr('Пересдать', 'Redraw'), go(1)]] });
}

// Surtr's Onslaught left a unit more than one way out: its owner picks the hex.
function pushPrompt() {
  if (!S.pushes.length || aiTurn() || (net.on && S.active !== net.me) || mode?.push) return;
  const u = S.pushes[0];
  setMode({ push: true, prompt: tr(`Натиск Сурта: куда отступает ${unitName(S.units[u])}`, `Surtr's Onslaught: where does ${unitName(S.units[u])} retreat`),
    cands: cellsFor(c => ({ type: T.Push, unit: u, cell: c })), selected: keyOf('u', u) });
}

// An open chain: what waits to resolve (last on top) and who may answer now.
function linkText(l) {
  const u = i => S.units[i] ? unitName(S.units[i]) : '?';
  const tgt = () => l.target === TG.Unit ? u(l.tid) : l.target === TG.Leader ? LEADER[l.tid] : l.target === TG.City ? cityName(l.tid) : tr('гекс', 'a hex');
  switch (l.type) {
  case T.Attack: return `${u(l.unit)} ⚔ ${tgt()}`;
  case T.CastSpell: { const r = S.players[l.player].hand[l.a]; return `${LEADER[l.player]}: ${r ? nameOf(cardOf(r)) : tr('заклинание', 'spell')}`; }
  case T.LeaderAbility: return `${LEADER[l.player]}: ${AB_NAME[l.a] ?? ''}`;
  case T.UnitAbility: return tr(`${u(l.unit)}: способность`, `${u(l.unit)}: ability`);
  case T.Activate: return `${PNAME[l.player]}: ${nameOf(spellCard(l.card.index))}`;
  }
  return '?';
}
function chainHtml() {
  if (!S.chain.length) return '';
  const links = S.chain.map(l => `<span class="p${l.player}">${esc(linkText(l))}</span>`).join(' ← ');
  return `<div class="chain">⚡ ${tr('Цепь', 'Chain')}: ${links} · ${tr('ответ', 'to answer')}: <b class="p${S.active}">${PNAME[S.active]}</b> (${tr('или «Пас»', 'or Pass')})</div>`;
}

// Game over: a big banner over the board (once per game; "Посмотреть поле" hides it).
let victoryShown = false;
function renderVictory() {
  const el = $('victory');
  if (S.phase !== PH.GameOver) { el.classList.add('hidden'); victoryShown = false; return; }
  if (victoryShown) return;
  victoryShown = true;
  const w = S.winner, l = w ^ 1;
  const why = S.players[l].city_hp <= 0 ? tr(`Столица разрушена: ${cityName(l)}`, `Capital destroyed: ${cityName(l)}`)
    : tr(`Лидер не вернулся за 3 хода: ${LEADER[l]} (${PNAME[l]})`, `The Leader did not return in 3 turns: ${LEADER[l]} (${PNAME[l]})`);
  const lost = net.on ? w !== net.me : save?.ai?.[w] && !save?.ai?.[l];
  const title = lost ? tr('ПОРАЖЕНИЕ', 'DEFEAT') : tr('ПОБЕДА!', 'VICTORY!');
  const sub = `<b class="p${w}">${PNAME[w]} — ${LEADER[w]}</b> ${tr('побеждает', 'wins')}. ${why}.`;
  el.style.setProperty('--vc', lost ? '#c33' : isDark(PCOL[w]) ? PALE : PCOL[w]);
  $('v-title').textContent = title;
  $('v-sub').innerHTML = sub;
  el.classList.remove('hidden');
  if (fx.busy() > 0) sfx.play(lost ? 'defeat' : 'fanfare', 0.8);   // only when it ended just now, not on reload
}

// Phone: a tap outside an open panel folds it again.
document.addEventListener('pointerdown', e => {
  for (const el of document.querySelectorAll('.panel.open')) if (!el.contains(e.target)) el.classList.remove('open');
}, true);
const duals = () => S.duals.map((n, m) => n ? `${duoName(m)}${n > 1 ? ` ×${n}` : ''}` : '').filter(Boolean).join(', ') + '.';   // shared supply
function renderPanel(p) {
  const pl = S.players[p], el = $('panel' + p), act = p === S.active && S.phase !== PH.GameOver;
  el.classList.toggle('active', act);
  el.classList.toggle('foe', strip() && !act);   // phone: the side not acting folds to one line (tap opens it)
  const units = S.units.filter(u => u.alive && u.owner === p).length;
  let html = `<h2 class="p${p}">${PNAME[p]} — ${LEADER[p]}<small class="sum">${pl.leader_alive ? `❤ ${pl.leader_hp}` : '✝'} · ♜ ${pl.city_hp} · ${tr('рука', 'hand')} ${pl.hand.length}</small></h2>
    <div class="stat"><span>${tr('Лидер', 'Leader')}</span><b>${pl.leader_alive ? `❤ ${pl.leader_hp}/15` : tr(`мёртв (осталось ходов: ${pl.backup_turns_left})`, `dead (turns left: ${pl.backup_turns_left})`)}</b></div>
    <div class="stat"><span>${tr('Столица', 'Capital')} · ${FACT[pl.faction].capital}</span><b>${pl.city_hp}/30</b></div>
    <div class="stat"><span>AP</span><b>${act ? pl.ap : '–'}</b></div>
    <div class="stat" title="${tr('Перекрасить чужой гекс можно, пока в стопке есть тайлы. Тайл вашего цвета, снятый врагом, возвращается к вам. Дуальные гексы перекрашиваются из общего запаса, сейчас в нём: ', 'Foreign land can be repainted while the stack has tiles. A tile of your colour the enemy takes off the board comes back to you. Dual hexes are repainted from the shared supply, now in it: ')}${duals()}"><span>${tr('Тайлы в стопке', 'Tiles in the stack')}</span><b>${pl.faction === F.Nature ? `🌲 ${pl.tiles[0]} · 🌊 ${pl.tiles[1]}` : pl.tiles[0]}</b></div>
    ${pl.faction === F.Death ? `<div class="stat"><span>${tr('Кровь (всего)', 'Blood (total)')}</span><b>${pl.blood_pool} (${tr('на Личе', 'on the Lich')} ${pl.lich_blood})</b></div>` : ''}
    ${pl.shroud ? `<div>🛡 ${spellName('death.crimson_shroud')}</div>` : ''}${pl.arcane_focus ? tr('<div>✦ Фокус: −1 IM на след. заклинание</div>', '<div>✦ Focus: −1 IM on the next spell</div>') : ''}${pl.flame_barrier ? `<div>🔥 ${spellName('fire.flame_barrier')}</div>` : ''}${pl.charnel ? `<div>⚰ ${spellName('death.charnel_ground')} (${tr('Кровь', 'Blood')} ≥ 3)</div>` : ''}${pl.eclipse ? `<div>🌑 ${spellName('death.eclipse')} (${tr('Кровь', 'Blood')} ≥ 4)</div>` : ''}${pl.cheap_raise ? tr('<div>⚰ Осквернение: только AP</div>', '<div>⚰ Desecrate: AP only</div>') : ''}${pl.cinder_trap ? `<div>🔥 ${spellName('fire.cinder_trap')}: ${tr('враг на источнике маны', 'an enemy on a mana source')}</div>` : ''}${pl.ember_field ? `<div>🔥 ${spellName('fire.searing_ash')}: ${tr('враг на Выжженной земле', 'an enemy on Scorched Earth')}</div>` : ''}${pl.sanctuary_cell !== NONE ? `<div>⛨ ${spellName('light.sanctuary')}: ${tr('до конца хода +2 DEF союзникам в зоне, столица в зоне неуязвима', 'this turn +2 DEF to allies in the area, the capital in the area is invulnerable')}</div>` : ''}
    <div class="section mana-sec"><h4>${tr('Мана', 'Mana')}</h4>
      <div class="mana">IM ${COLORS.map((c, i) => `<span class="pip im ${c}">${pl.im[i]}</span>`).join('')}</div>
      <div class="mana">PM ${COLORS.map((c, i) => `<span class="pip pm ${c}">${pl.pm[i]}</span>`).join('')}
        ${pl.pm_locked.some(Boolean) ? tr(' занято ', ' locked ') + COLORS.map((c, i) => pl.pm_locked[i] ? `<span class="pip pm ${c} lock">${pl.pm_locked[i]}</span>` : '').join('') : ''}
        ${pl.unlocked_pm ? tr(' (открыта)', ' (unlocked)') : ''}</div>
    </div>
    <div class="section"><div class="stat"><span>${tr('Колода / рука / сброс', 'Deck / hand / discard')}</span><b>${pl.deck} / ${pl.hand.length} / <a href="#" data-discard="${p}">${pl.discard.length}</a></b></div>
      <div class="stat"><span>${tr('Юнитов на поле', 'Units on the board')}</span><b>${units}</b></div></div>`;
  const leaderActs = act && S.phase === PH.Leader && pl.leader_alive && !S.chain.length;
  if (pl.enchants.length) html += `<div class="section ench-sec"><h4>${tr('Чары на столе', 'Enchantments on the table')}</h4><div class="ench" id="ench${p}"></div></div>`;
  if (leaderActs && !strip()) html += `<div class="section"><h4>${tr('Действия Лидера', 'Leader actions')}</h4><div class="actions" id="acts${p}"></div></div>`;
  if (p !== S.active) html += `<div class="section"><h4>${tr('Рука (открытая)', 'Hand (open)')}</h4><div class="mini" id="mini${p}"></div></div>`;
  if (strip()) html += '<div class="more">▾</div>';
  el.innerHTML = html;
  el.querySelector('[data-discard]').onclick = e => { e.preventDefault(); e.stopPropagation(); showDiscard(p); };
  // Phone: the panel is a compact strip; a tap opens the whole panel over the board.
  // Only the header line or the ▾ opens it: a tap anywhere on the strip (or a mis-tap above the board) opened it before.
  el.onclick = strip() ? e => { if (e.target.closest('h2, .more') && !e.target.closest('button')) el.classList.toggle('open'); } : null;
  if (!strip()) el.classList.remove('open');
  const acts = strip() ? (act ? $('mobacts') : null) : $('acts' + p);
  if (acts && leaderActs) {
    acts.innerHTML = ''; acts.classList.remove('hidden');
    for (const [label, ok, fn] of leaderActions(p)) {
      const [, icon, short] = actIcon(label);
      const b = document.createElement('button'); b.className = 'act-ic' + (ok && fn ? ' can' : ' off'); b.title = label;
      b.innerHTML = `<span class="ic">${icon}</span><span class="cap">${esc(short)}</span>`;
      b.onmouseenter = () => { $('detail').innerHTML = `<h3>${icon} ${esc(label)}</h3>`; };
      // Unavailable actions stay tappable and say what they are, since a phone has no hover tooltip.
      b.onclick = ok && fn ? fn : () => toast(label + tr(' — сейчас недоступно', ' — not available now'));
      acts.appendChild(b);
    }
  }
  const ench = $('ench' + p);
  if (ench) pl.enchants.forEach((r, k) => {
    const sp = spellCard(r.index), ui = ENCHANT_UI[sp.id];
    const b = document.createElement('button');
    const ok = act && enchantCands(k).size > 0;
    b.className = 'ench-b' + (ok ? (actable().ench.has(k) ? ' can' : '') : ' off') + (mode?.enchant === k && act ? ' on' : '');
    b.textContent = '✦ ' + nameOf(sp);
    b.title = ui?.hint ?? '';
    b.onmouseenter = () => detailCard(r);
    b.onclick = e => { e.stopPropagation(); if (act) activateEnchant(k); else detailCard(r); };
    ench.appendChild(b);
  });
  const mini = $('mini' + p);
  if (mini) pl.hand.forEach(r => {
    const d = document.createElement('div'); const c = cardOf(r);
    d.innerHTML = `${r.kind === 1 ? '⚔' : '✦'} ${nameOf(c)} <span class="mana">${costHtml(c)}</span>`;
    d.onmouseenter = () => detailCard(r); mini.appendChild(d);
  });
}

function canAfford(ref) {
  if (S.phase !== PH.Leader || S.chain.length) return false;
  const pl = S.players[S.active], c = cardOf(ref);
  if (pl.ap < (ref.kind === 1 ? 1 : (c.ap == null || c.ap < 0 ? 1 : c.ap))) return false;
  if (c.hp && pl.leader_hp <= c.hp) return false;
  const cost = [0, 0, 0, 0, 0];
  for (const [k, v] of Object.entries(c.im || {})) cost[k === 'any' ? 4 : CIDX[k]] = v;
  if (pl.arcane_focus) { let k = 0; for (let i = 1; i < 5; i++) if (cost[i] > cost[k]) k = i; if (cost[k] > 0) cost[k]--; }
  const pm = [...pl.pm];
  for (const [k, v] of Object.entries(c.pm ?? c.pm_lock ?? {})) { pm[CIDX[k]] -= v; if (pm[CIDX[k]] < 0) return false; }
  let short = 0, left = 0;
  for (let i = 0; i < 4; i++) { short += Math.max(0, cost[i] - pl.im[i]); left += Math.max(0, pl.im[i] - cost[i]); }
  short += Math.max(0, cost[4] - left);
  return short === 0 || (pl.unlocked_pm && pm.reduce((a, b) => a + b, 0) >= short);
}
function renderHand() {
  const hand = $('hand');
  hand.innerHTML = '';
  const pl = S.players[S.active];
  pl.hand.forEach((r, h) => {
    const can = actable(), ok = S.phase === PH.Mulligan || (can.live ? can.hand.has(h) : canAfford(r));
    const el = cardEl(r, { off: !ok });
    if (ok && can.live) el.classList.add('can');
    if (mode?.hand === h) el.classList.add('sel');
    el.onclick = () => (mode?.hand === h ? setMode(null) : clickHand(h));
    hand.appendChild(el);
  });
}

function showDiscard(p) {
  openModal(tr(`Сброс: ${PNAME[p]}`, `Discard: ${PNAME[p]}`), body => {
    const w = document.createElement('div'); w.className = 'cards small';
    for (const r of S.players[p].discard) w.appendChild(cardEl(r, { small: true }));
    body.appendChild(w);
  });
}
function openModal(title, fill) {
  $('modal-title').textContent = title; $('modal-detail').innerHTML = ''; readCard = ''; const b = $('modal-body'); b.innerHTML = ''; fill(b); $('modal').classList.remove('hidden');
}
function closeModal() { $('modal').classList.add('hidden'); }

function draw() {
  if (!S) return;
  const dpr = window.devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) { canvas.width = w * dpr; canvas.height = h * dpr; }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  view.base = Math.min(w / 13.6, h / 11.15);   // width leaves room for the city HP badges
  view.size = view.base * view.zoom;
  clampPan(w, h);
  view.ox = w / 2 + view.px; view.oy = h / 2 + view.py;
  ctx.imageSmoothingQuality = 'high';
  const s = view.size;
  tokens = [];
  const hl = mode?.cands ?? new Map();
  const can = actable();
  const ready = mode ? new Set() : new Set([...can.units, ...(can.leader ? [keyOf('l', S.active)] : [])]);
  // tiles
  const cityBadges = [];
  for (let c = 0; c < GEO.length; c++) {
    const [x, y] = centre(c), t = S.board[c];
    const cols = COLORS.map((_, i) => i).filter(i => t.colors >> i & 1);
    ctx.save(); hexPath(x, y, s * 0.97); ctx.clip();
    if (t.kind === 2) {
      const f = FACT[FAC[t.owner]], tex = pyramid(f.town, 2 * s * dpr);
      ctx.fillStyle = '#2a2530'; ctx.fillRect(x - s, y - s, 2 * s, 2 * s);
      if (tex) paintArt(tex, f.town_color, x, y, s);
    }
    else if (!cols.length) { ctx.fillStyle = '#5b5762'; ctx.fillRect(x - s, y - s, 2 * s, 2 * s); }
    else {
      const { art, color } = tileLook(t, c), tex = art && pyramid(art, 2 * s * dpr);
      if (tex) paintArt(tex, color, x, y, s);
      else { ctx.fillStyle = color; ctx.fillRect(x - s, y - s, 2 * s, 2 * s); }
    }
    ctx.restore();
    hexPath(x, y, s * 0.97);
    ctx.lineWidth = 1; ctx.strokeStyle = '#0009'; ctx.stroke();
    if (t.kind === 2) {
      strokeOwner(t.owner, 3);
      cityBadges.push([x, y, t.owner]);
    }
    if (t.source) { ctx.fillStyle = '#fff'; ctx.strokeStyle = '#000'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, y - s * 0.86); ctx.lineTo(x + s * 0.1, y - s * 0.72); ctx.lineTo(x, y - s * 0.58); ctx.lineTo(x - s * 0.1, y - s * 0.72); ctx.closePath(); ctx.fill(); ctx.stroke(); }
    const sanct = S.players.some(q => q.sanctuary_cell === c) && '⛨';
    const mk = [t.flooded && '💧', t.bridge && '🌉', sanct].filter(Boolean).join(' ');
    if (mk) {
      ctx.font = `bold ${s * 0.3}px sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      const w = ctx.measureText(mk).width + s * 0.16, yy = y + s * 0.72;
      ctx.fillStyle = 'rgba(0,0,0,.65)'; ctx.beginPath(); ctx.roundRect(x - w / 2, yy - s * 0.2, w, s * 0.4, s * 0.2); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.fillText(mk, x, yy); ctx.textBaseline = 'alphabetic';
    }
    const key = keyOf('g', c);
    if (hl.has(key) || (t.kind === 2 && hl.has(keyOf('c', t.owner)))) {
      hexPath(x, y, s * 0.9); ctx.fillStyle = '#ffd45c40'; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = '#ffd45c'; ctx.stroke();
    }
    if (mode?.chosen?.includes(c)) { hexPath(x, y, s * 0.8); ctx.lineWidth = 4; ctx.strokeStyle = '#fff'; ctx.stroke(); }
  }
  // pieces per cell
  const pieces = [];
  for (let c = 0; c < GEO.length; c++) {
    const items = [];
    for (let p = 0; p < 2; p++) if (S.players[p].leader_alive && S.players[p].leader_cell === c) items.push({ key: keyOf('l', p), leader: p });
    S.units.forEach((u, i) => { if (u.alive && u.cell === c) items.push({ key: keyOf('u', i), unit: i }); });
    if (!items.length) continue;
    const [x, y] = centre(c), n = items.length;
    const r = n === 1 ? s * 0.42 : n <= 3 ? s * 0.3 : s * 0.22;
    const ring = n === 1 ? 0 : n <= 3 ? s * 0.36 : s * 0.5;
    items.forEach((it, k) => {
      const a = -Math.PI / 2 + 2 * Math.PI * k / n;
      pieces.push([x + ring * Math.cos(a), y + ring * Math.sin(a) + (n === 1 ? s * 0.08 : 0), r, it]);
    });
  }
  // Back to front, so a standing figure overlaps the ones behind it, not the other way round.
  pieces.sort((a, b) => a[1] - b[1]).forEach(([x, y, r, it]) => drawToken(x, y, r, it, hl, ready));
  // city HP badges on top of the figures standing in the city
  for (const [x, y, p] of cityBadges) {               // HP badge on the city's outer side, outside the board
    const fs = Math.max(10, s * 0.26), dir = x < view.ox ? -1 : 1, hp = String(S.players[p].city_hp);
    ctx.font = `bold ${fs}px sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const bw = Math.max(fs * 1.5, ctx.measureText(hp).width + fs * 0.5), bh = fs * 2.5;
    const bx = x + dir * (s * Math.sqrt(3) / 2 + bw / 2 + s * 0.06);
    ctx.fillStyle = isDark(PCOL[p]) ? PALE : '#000d'; ctx.beginPath(); ctx.roundRect(bx - bw / 2, y - bh / 2, bw, bh, fs * 0.35); ctx.fill();
    ctx.lineWidth = 1.5; ctx.strokeStyle = PCOL[p]; ctx.stroke();
    ctx.fillStyle = PCOL[p]; ctx.fillText('♜', bx, y - fs * 0.55); ctx.fillText(hp, bx, y + fs * 0.6);
  }
  const bc = fxBase.getContext('2d');                     // board image for effect-only frames
  if (fxBase.width !== canvas.width || fxBase.height !== canvas.height) { fxBase.width = canvas.width; fxBase.height = canvas.height; }
  else bc.clearRect(0, 0, fxBase.width, fxBase.height);
  bc.drawImage(canvas, 0, 0);
  fx.paint(ctx);
}
// Effect frames repaint the cached board and the effects on top, not the whole board.
function fxFrame() {
  if (fxBase.width !== canvas.width || fxBase.height !== canvas.height) return draw();
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height); ctx.drawImage(fxBase, 0, 0);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  fx.paint(ctx);
}

// Standing figures cut out of the art (assets/sprites); a unit without one is drawn as a round token.
// -> { src, facing }: facing 1 = looks right, -1 = left, 0 = at the viewer (never flipped).
const spriteOf = it => {
  if (it.leader !== undefined) return leaderCard(it.leader).sprites?.[0];
  const u = S.units[it.unit];
  if (u.elemental) return ELEMENTAL.sprite;
  const sp = unitCard(u.card.index).sprites;
  return sp?.[u.form ? 1 : 0] ?? sp?.[0];   // the She-bear has a figure per form: woman in a bear pelt / the bear itself
};
// A piece that can still act now: a dashed gold ring (solid gold = a target to pick, white = selected).
function readyRing(path, on) {
  if (!on) return;
  ctx.save(); ctx.setLineDash([6, 4]); ctx.lineWidth = 3; ctx.strokeStyle = '#ffd45c';
  ctx.shadowColor = '#ffd45c'; ctx.shadowBlur = 8; path(); ctx.stroke(); ctx.restore();
}
function drawToken(x, y, r, it, hl, ready) {
  const sprite = spriteOf(it), sp = sprite && img(sprite.src);
  if (sp?.complete && sp.naturalWidth) return drawStandee(x, y, r, it, hl, sp, sprite.facing, ready);
  const s = view.size;
  let owner, src, label = '', dim = false, badge = '';
  if (it.leader !== undefined) {
    owner = it.leader; src = leaderCard(owner).art;
    const pl = S.players[owner]; label = `♛${pl.leader_hp}`;
  } else {
    const u = S.units[it.unit]; owner = u.owner;
    src = u.elemental ? ELEMENTAL.art : unitCard(u.card.index).art;
    label = `${u.atk}/${u.hp}`;
    dim = u.tapped || (u.sick && !u.elemental);
    if (u.fire) badge += '🔥' + u.fire;
    if (u.blood) badge += '🩸' + u.blood;
    if (u.death_mark) badge += '☠';
    if (u.spell_shield) badge += '◈';
    if (u.blessing) badge += '✚' + u.blessing;
    for (const b of [1, 2, 4, 8]) if (u.triggers & b) badge += TRIG_ICON[b];
    if (u.root) badge += '🌿';
    if (u.stun) badge += '💫';
    if (u.charm) badge += '💘';
  }
  ctx.save();
  ctx.globalAlpha = dim ? 0.55 : 1;
  ctx.beginPath(); ctx.arc(x, y, r, 0, 2 * Math.PI); ctx.fillStyle = '#111'; ctx.fill();
  if (src) { const im = img(src); if (im.complete && im.naturalWidth) { ctx.save(); ctx.clip(); ctx.drawImage(im, x - r, y - r * 1.15, 2 * r, 2 * r * im.naturalHeight / im.naturalWidth); ctx.restore(); } }
  else { ctx.fillStyle = '#8fd'; ctx.font = `${r}px serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('✦', x, y); }
  ctx.globalAlpha = 1;
  ctx.beginPath(); ctx.arc(x, y, r, 0, 2 * Math.PI); strokeOwner(owner, it.leader !== undefined ? 4 : 3);
  if (hl.has(it.key)) { ctx.lineWidth = 3; ctx.strokeStyle = '#ffd45c'; ctx.beginPath(); ctx.arc(x, y, r + 4, 0, 2 * Math.PI); ctx.stroke(); }
  if (mode?.selected === it.key) { ctx.lineWidth = 3; ctx.strokeStyle = '#fff'; ctx.beginPath(); ctx.arc(x, y, r + 4, 0, 2 * Math.PI); ctx.stroke(); }
  readyRing(() => { ctx.beginPath(); ctx.arc(x, y, r + 5, 0, 2 * Math.PI); }, ready.has(it.key));
  const fs = Math.max(10, s * 0.2);
  ctx.font = `bold ${fs}px sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const tw = ctx.measureText(label).width + 6;
  ctx.fillStyle = '#000c'; ctx.fillRect(x - tw / 2, y + r - fs * 0.6, tw, fs * 1.1);
  ctx.fillStyle = '#fff'; ctx.fillText(label, x, y + r);
  if (badge) { ctx.font = `${fs * 0.85}px sans-serif`; ctx.fillText(badge, x, y - r - fs * 0.3); }
  ctx.restore();
  tokens.push({ key: it.key, x, y, r });
}

function tokenInfo(it) {
  if (it.leader !== undefined) return { owner: it.leader, label: `♛${S.players[it.leader].leader_hp}`, dim: false, badge: '' };
  const u = S.units[it.unit];
  let badge = '';
  if (u.fire) badge += '🔥' + u.fire;
  if (u.blood) badge += '🩸' + u.blood;
  if (u.death_mark) badge += '☠';
  if (u.spell_shield) badge += '◈';
  if (u.blessing) badge += '✚' + u.blessing;
  for (const b of [1, 2, 4, 8]) if (u.triggers & b) badge += TRIG_ICON[b];
  if (u.root) badge += '🌿';
  if (u.stun) badge += '💫';
    if (u.charm) badge += '💘';
  return { owner: u.owner, label: `${u.atk}/${u.hp}`, dim: u.tapped || (u.sick && !u.elemental), badge };
}
// A figure standing on a coloured base: base colour and glow = owner; a figure that looks sideways turns to the board's centre.
function drawStandee(x, y, r, it, hl, sp, face, ready) {
  const s = view.size, { owner, label, dim, badge } = tokenInfo(it);
  const leader = it.leader !== undefined;
  const footY = y + r * 0.75, bw = r * 0.95, bh = r * 0.36;
  const H = r * (leader ? 3.3 : 3.0);
  let w = H * sp.naturalWidth / sp.naturalHeight, h = H;
  if (w > r * 3) { h *= r * 3 / w; w = r * 3; }
  ctx.save();
  // base
  ctx.beginPath(); ctx.ellipse(x, footY, bw, bh, 0, 0, 2 * Math.PI);
  ctx.fillStyle = PCOL[owner] + (isDark(PCOL[owner]) ? 'cc' : '66'); ctx.fill();
  const ring = mode?.selected === it.key ? '#fff' : hl.has(it.key) ? '#ffd45c' : null;
  if (ring) { ctx.lineWidth = 4; ctx.strokeStyle = ring; ctx.stroke(); }
  else strokeOwner(owner, leader ? 3 : 2);
  readyRing(() => { ctx.beginPath(); ctx.ellipse(x, footY, bw + 5, bh + 4, 0, 0, 2 * Math.PI); }, ready.has(it.key));
  // figure
  ctx.globalAlpha = dim ? 0.55 : 1;
  ctx.shadowColor = PCOL[owner]; ctx.shadowBlur = Math.max(5, r * 0.25);
  ctx.translate(x, footY + bh * 0.3);
  const want = x < view.ox - s * 0.3 ? 1 : x > view.ox + s * 0.3 ? -1 : owner === 0 ? 1 : -1;
  if (face && face !== want) ctx.scale(-1, 1);
  ctx.drawImage(sp, -w / 2, -h, w, h);
  ctx.restore();
  ctx.save();
  const fs = Math.max(10, s * 0.2);
  ctx.font = `bold ${fs}px sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const tw = ctx.measureText(label).width + 6, ly = footY + bh + fs * 0.3;
  ctx.fillStyle = leader && isDark(PCOL[owner]) ? PALE : '#000c'; ctx.fillRect(x - tw / 2, ly - fs * 0.55, tw, fs * 1.1);
  ctx.fillStyle = leader ? PCOL[owner] : '#fff'; ctx.fillText(label, x, ly);
  if (badge) { ctx.font = `${fs * 0.85}px sans-serif`; ctx.fillText(badge, x, footY - h - fs * 0.2); }
  ctx.restore();
  tokens.push({ key: it.key, x, y: footY - h * 0.45, r: Math.max(r, h * 0.45) });
}

// ---- event log ----
function logEvents(evs, before) {
  const unitN = (st, i) => { const u = st?.units[i] ?? S.units[i]; return u ? unitName(u) : '?'; };
  const who = (p, a, st) => a === 0xfe ? LEADER[p] : a === 0xff ? cityName(p) : unitN(st, a);
  for (const [t, p, a, b, v] of evs) {
    let line = null, cls = '';
    switch (t) {
    case 0: line = tr(`— Ход ${v}: ${PNAME[p]} —`, `— Turn ${v}: ${PNAME[p]} —`); cls = 'turn'; break;
    case 1: line = tr(`${PNAME[p]}: доход +${v} IM`, `${PNAME[p]}: income +${v} IM`); break;
    case 3: line = tr(`${PNAME[p]}: добыта ${COLOR_NAME[a]} PM`, `${PNAME[p]}: mined ${COLOR_NAME[a]} PM`); break;
    case 5: line = tr(`${PNAME[p]}: призыв — ${unitN(S, a)}`, `${PNAME[p]}: summoned ${unitN(S, a)}`); break;
    case 7: line = tr(`${unitN(S, a)} атакует`, `${unitN(S, a)} attacks`); break;
    case 8: line = tr(`${who(p, a, S)} получает ${v} урона`, `${who(p, a, S)} takes ${v} damage`); break;
    case 9: line = tr(`${unitN(S, a)} погибает`, `${unitN(S, a)} dies`); break;
    case 10: line = v === 1 ? tr(`Натиск Сурта оттесняет: ${unitN(S, a)}`, `${unitN(S, a)} is pushed out by Surtr's Onslaught`) : tr(`${unitN(S, a)} отступает`, `${unitN(S, a)} steps back`); break;
    case 11: line = tr(`${LEADER[p]} погибает!`, `${LEADER[p]} dies!`); break;
    case 12: line = tr(`Столица разрушена: ${cityName(p)}!`, `Capital destroyed: ${cityName(p)}!`); break;
    case 13: line = tr(`ПОБЕДА: ${PNAME[p]}`, `VICTORY: ${PNAME[p]}`); cls = 'turn'; break;
    case 14: line = tr(`${PNAME[p]}: заклинание ${nameOf(spellCard(v))}`, `${PNAME[p]}: spell ${nameOf(spellCard(v))}`); break;
    case 16: line = tr(`${who(p, a, S)} лечится на ${v}`, `${who(p, a, S)} heals ${v}`); break;
    case 17: line = v > 0 ? tr(`${PNAME[p]}: +${v} Крови`, `${PNAME[p]}: +${v} Blood`) : tr(`${PNAME[p]}: потрачено ${-v} Крови`, `${PNAME[p]}: ${-v} Blood spent`); break;
    case 19: line = tr(`Гекс перекрашен: ${v ? duoName(v) : COLOR_NAME[b]}`, `Hex recoloured: ${v ? duoName(v) : COLOR_NAME[b]}`); break;
    case 18: line = b === 5 ? tr(`${unitN(S, a)}: дебафф снят`, `${unitN(S, a)}: debuff removed`) : b === 11 ? `${unitN(S, a)}: ${spellName('light.miracle_of_faith')}`
      : b === 12 ? tr(`${unitN(S, a)}: очарование (3 хода)`, `${unitN(S, a)} is charmed (3 turns)`) : b === 13 ? tr(`${unitN(S, a)}: чары спали`, `${unitN(S, a)}: the charm is gone`)
      : b === 14 ? tr(`${unitN(S, a)} восстаёт из пепла`, `${unitN(S, a)} rises from the ashes`) : b === 15 ? `${LEADER[p]}: ${spellName('fire.flame_barrier')}`
      : b === 16 ? `${unitN(S, a)}: ${spellName('death.grave_tether')} ${tr('возвращает урон', 'sends the damage back')}` : b === 17 ? tr(`${unitN(S, a)}: приговор исполнен`, `${unitN(S, a)}: the sentence is carried out`)
      : b === 18 ? `${unitN(S, a)}: ${spellName('death.death_sentence')}` : b === 19 ? `${unitN(S, a)}: ${spellName('nature.barkskin')} ${tr('поглощает урон', 'absorbs the damage')}`
      : b === 20 ? `${unitN(S, a)}: ${spellName('nature.symbiosis')} — ${tr('урон пополам', 'damage split')}` : b === 21 ? `${unitN(S, a)}: ${spellName('light.retribution')}`
      : b === 22 ? `${unitN(S, a)}: ${spellName('nature.bramble_wall')}` : b === 23 ? `${who(p, a, S)}: ${spellName('fire.cinder_trap')}`
      : b === 24 ? `${who(p, a, S)}: ${spellName('fire.searing_ash')}` : null; break;
    case 21: line = a === 0xff ? tr(`${PNAME[p]}: действие сорвалось (цель больше недоступна)`, `${PNAME[p]}: the action fizzled (the target is gone)`) : `${spellName('neutral.spell_shield')}: ${tr('заклинание поглощено', 'the spell is absorbed')}`; break;
    case 23: line = `⚡ ${tr('Можно ответить', 'May answer')}: ${PNAME[p]}`; cls = 'chain'; break;
    case 24: line = a === 1 ? tr(`${PNAME[p]}: ответ — ${unitN(S, b)}`, `${PNAME[p]}: answer — ${unitN(S, b)}`) : `${PNAME[p]}: ${nameOf(spellCard(v))}`; break;
    case 25: line = tr(`Цепь разрешена (${a})`, `Chain resolved (${a})`); cls = 'chain'; break;
    case 26: line = a ? tr(`${PNAME[p]}: пересдаёт руку`, `${PNAME[p]} redraws the opening hand`) : tr(`${PNAME[p]}: оставляет руку`, `${PNAME[p]} keeps the opening hand`); break;
    case 22: line = a === 0xff ? tr(`${unitN(S, b)}: способность`, `${unitN(S, b)}: ability`) : `${LEADER[p]}: ${AB_NAME[a]}`; break;
    }
    if (!line) continue;
    const d = document.createElement('div'); d.textContent = line; if (cls) d.className = cls;
    logEl.appendChild(d);
  }
  while (logEl.childNodes.length > 300) logEl.removeChild(logEl.firstChild);
  logEl.scrollTop = logEl.scrollHeight;
}

// ---- draft ----
let lastPointer = 'mouse';
document.addEventListener('pointerdown', e => { lastPointer = e.pointerType; }, true);
function draft(resume) {
  const picks = [];
  let preview = -1;
  setFactions(resume?.f ?? FAC);
  for (let p = 0; p < 2; p++) {
    const sel = $('fac' + p);
    sel.innerHTML = PLAYABLE.map(facOption).join('');
    sel.value = FAC[p];
    sel.onchange = () => {
      const f = [...FAC]; f[p] = +sel.value;
      if (f[0] === f[1]) f[p ^ 1] = FAC[p];            // no mirror matches: the other side takes the old faction
      setFactions(f); $('fac0').value = f[0]; $('fac1').value = f[1]; render();
    };
  }
  const ai = [...(resume?.ai ?? [false, false])];
  for (let p = 0; p < 2; p++) {
    const box = $('ai' + p);
    box.checked = ai[p];
    box.onchange = () => { ai[p] = box.checked; render(); };
    box.parentElement.classList.remove('hidden');
  }
  let aiPickTimer = 0;
  const render = () => {
    const turn = picks.length;
    clearTimeout(aiPickTimer);
    if (turn < DRAFT_ORDER.length && ai[DRAFT_ORDER[turn]])     // the computer drafts by a fixed priority
      aiPickTimer = setTimeout(() => {
        const k = AI_DRAFT.map(id => NEUTRALS.indexOf(id)).find(k => !picks.includes(k));
        picks.push(k); if (picks.length === DRAFT_ORDER.length) finish(); else render();
      }, 400);
    $('draft-status').innerHTML = turn < DRAFT_ORDER.length
      ? `${tr('Драфт нейтральных заклинаний, пик', 'Neutral spell draft, pick')} ${turn + 1}/8: <b class="p${DRAFT_ORDER[turn]}">${PNAME[DRAFT_ORDER[turn]]}</b>`
      : tr('Драфт завершён', 'The draft is over');
    for (let p = 0; p < 2; p++) {
      const box = $('draft-p' + p); box.innerHTML = '';
      picks.forEach((k, i) => { if (DRAFT_ORDER[i] === p) box.appendChild(cardEl(spellRef(k), { small: true })); });
    }
    const pool = $('draft-pool'); pool.innerHTML = '';
    NEUTRALS.forEach((id, k) => {
      if (picks.includes(k)) return;
      const el = cardEl(spellRef(k));
      if (k === preview) el.classList.add('sel');
      el.onclick = () => {
        if (ai[DRAFT_ORDER[picks.length]]) return;
        if (lastPointer !== 'mouse' && preview !== k) { preview = k; render(); return; }   // touch: 1st tap reads
        preview = -1;
        picks.push(k); if (picks.length === DRAFT_ORDER.length) finish(); else render();
      };
      pool.appendChild(el);
    });
  };
  const finish = () => {
    const n = [0, 0];
    picks.forEach((k, i) => { n[DRAFT_ORDER[i]] |= 1 << k; });
    const r = new Uint32Array(2); crypto.getRandomValues(r);
    clearTimeout(aiPickTimer);
    const s = { seed: r[0] + r[1] % 2 ** 20 * 2 ** 32, n, f: [...FAC], ai: [...ai], d: [null, null], log: [] };
    const build = p => {                         // each human side builds its deck; the computer keeps the default
      if (p > 1) return startGame(s);
      if (ai[p]) return build(p + 1);
      deckBuilder(p, s.f[p], n[p], d => { s.d[p] = d; build(p + 1); });
    };
    build(0);
  };
  $('draft-random').onclick = () => {
    const ks = NEUTRALS.map((_, k) => k).sort(() => Math.random() - 0.5);
    picks.length = 0; picks.push(...ks.slice(0, 8)); finish();
  };
  $('draft-online').onclick = () => netHost(null);
  for (const id of ['draft-random', 'draft-online']) $(id).classList.remove('hidden');
  $('draft-continue').classList.toggle('hidden', !resume);
  if (resume) $('draft-continue').onclick = () => startGame(resume);
  show('draft');
  render();
}
// ---- deck builder (GDD §8): 18 units in any mix + 8 faction spells + the 4 drafted neutrals ----
const DECK_SLOTS = ['dd1', 'tank1', 'dd2', 'tank2', 'beast'];
const DEFAULT_UNITS = 0b00011_01111_01111_01111_01111, DEFAULT_SPELLS = 0xff;
const DECK_UNITS = 18, DECK_SPELLS = 8;
// p: player; drafted: neutrals bitmask, all of them go into the deck; done({u, s, k}) gets the deck masks.
function deckBuilder(p, faction, drafted, done, title = '') {
  const pool = JSON.parse(M.UTF8ToString(M._hd_pool(faction)));
  const units = DECK_SLOTS.map(slot => CARDS.units.findIndex(u => u.faction === faction && u.slot === slot));
  let u = DEFAULT_UNITS, s = DEFAULT_SPELLS;
  const nbits = x => { let c = 0; for (; x; x &= x - 1) c++; return c; };
  const ready = () => nbits(u) === DECK_UNITS && nbits(s) === DECK_SPELLS;
  // Shown along the tempo curve (tools/spell_order.py); the mask bits keep the pool's own order.
  const byOrder = (a, b) => CARDS.spells[a[0].index].order - CARDS.spells[b[0].index].order;
  const render = () => {
    $('deck-who').innerHTML = `<b class="p${p}">${tr('Игрок', 'Player')} ${p + 1}</b> — ${FACT[faction].name}${title}`;
    const body = $('deck-body'); body.innerHTML = '';
    const group = (label, cards, tag = 'h4') => {
      const h = document.createElement(tag); h.innerHTML = label; body.appendChild(h);
      const w = document.createElement('div'); w.className = 'cards small'; body.appendChild(w);
      for (const [ref, isIn, toggle] of cards) {
        const el = cardEl(ref, { small: true });
        if (isIn) el.classList.add('in');
        if (ref.kind === 1) {                          // copies differ: show this copy's stats on the face
          const q = CARDS.units[ref.index].profiles[ref.copy][0], st = document.createElement('div');
          st.className = 'copy-stats'; st.textContent = `❤${q.hp} ⚔${q.atk} 🛡${q.def}`; el.appendChild(st);
        }
        el.onclick = () => { toggle(); render(); };
        w.appendChild(el);
      }
    };
    const nu = nbits(u), ns = nbits(s), of = (n, want) => `<b${n === want ? '' : ' class="bad"'}>${n}/${want}</b>`;
    group(`${tr('Юниты, в любом сочетании', 'Units, any mix')}: ${of(nu, DECK_UNITS)}`, []);
    DECK_SLOTS.forEach((slot, i) => {
      const idx = units[i], card = CARDS.units[idx], m = u >>> 5 * i & 31;
      const n = card.profiles.length;
      group(`${SLOT_NAME[slot]} · <b>${nbits(m)}</b> <small>${tr('из', 'of')} ${n}</small>`, card.profiles.map((_, c) =>
        [{ kind: 1, index: idx, copy: c }, m >> c & 1, () => { u ^= 1 << (5 * i + c); }]), 'h5');
    });
    const spells = pool.map((sp, j) => [{ kind: 2, index: sp, copy: 0 }, s >> j & 1, () => { s ^= 1 << j; }]).sort(byOrder);
    group(`${tr('Заклинания фракции', 'Faction spells')}: ${of(ns, DECK_SPELLS)}`, []);
    CAT.spell_tiers.forEach((t, i) => {
      const cards = spells.filter(([ref]) => CARDS.spells[ref.index].tempo === i);
      if (cards.length) group(`${t.name} <small>${t.mana}</small> · <b>${cards.filter(c => c[1]).length}</b>`, cards, 'h5');
    });
    group(tr('Нейтральные из драфта: <b>4/4</b>, входят все', 'Drafted neutrals: <b>4/4</b>, all go in'), NEUTRALS.map((_, j) => j).filter(j => drafted >> j & 1).map(j =>
      [spellRef(j), true, () => {}]).sort(byOrder));
    $('deck-status').innerHTML = `${tr('Юниты', 'Units')} ${of(nu, DECK_UNITS)} · ${tr('заклинания', 'spells')} ${of(ns + nbits(drafted), DECK_SPELLS + 4)}${ready() ? tr(' — готово', ' — ready') : ''}`;
    $('deck-done').disabled = !ready();
  };
  $('deck-default').onclick = () => done({ u: 0, s: 0, k: 0 });
  $('deck-done').onclick = () => { if (ready()) done({ u, s, k: drafted }); };
  show('deck');
  render();
}

const AI_DRAFT = ['neutral.summon_elemental', 'neutral.mana_surge', 'neutral.emergency_provisions', 'neutral.dispel',
  'neutral.spell_shield', 'neutral.salvage', 'neutral.arcane_focus', 'neutral.crystallize', 'neutral.scry', 'neutral.mana_conversion'];
const spellRef = k => ({ kind: 2, index: CARDS.spells.findIndex(s => s.id === NEUTRALS[k]), copy: 0 });

// ---- wiring ----
// ---- zoom & pan: wheel / pinch zoom around the pointer, drag to pan ----
const ZMIN = 1, ZMAX = 4;
function clampPan(w, h) {
  const mx = Math.max(0, view.base * view.zoom * 6.8 - w / 2 + view.base);
  const my = Math.max(0, view.base * view.zoom * 5.6 - h / 2 + view.base);
  if (view.zoom <= ZMIN) { view.px = 0; view.py = 0; return; }
  view.px = Math.max(-mx, Math.min(mx, view.px)); view.py = Math.max(-my, Math.min(my, view.py));
}
function zoomAt(x, y, f) {
  const z = Math.max(ZMIN, Math.min(ZMAX, view.zoom * f)), k = z / view.zoom;
  const cx = canvas.clientWidth / 2, cy = canvas.clientHeight / 2;
  view.px = x - cx - (x - cx - view.px) * k; view.py = y - cy - (y - cy - view.py) * k;
  view.zoom = z; draw();
}
const zoomCentre = f => zoomAt(canvas.clientWidth / 2, canvas.clientHeight / 2, f);
function zoomReset() { view.zoom = 1; view.px = view.py = 0; draw(); }
canvas.addEventListener('wheel', e => {
  e.preventDefault();
  const r = canvas.getBoundingClientRect();
  zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0015)));
}, { passive: false });
const ptrs = new Map();
let drag = null, swallowClick = false;
canvas.addEventListener('pointerdown', e => {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  canvas.setPointerCapture(e.pointerId);
  ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (ptrs.size === 2) { pinch = pinchState(); if (drag) drag.moved = true; return; }
  drag = { moved: false }; swallowClick = false;
});
// Two fingers: pinch zooms around their midpoint and drags the board with it.
const pinchState = () => { const [a, b] = [...ptrs.values()], r = canvas.getBoundingClientRect();
  return { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top }; };
let pinch = null;
canvas.addEventListener('pointermove', e => {
  const p = ptrs.get(e.pointerId); if (!p || !drag) return;
  if (ptrs.size === 2) {
    p.x = e.clientX; p.y = e.clientY;
    const q = pinchState();
    if (pinch && pinch.d > 0) {
      view.px += q.x - pinch.x; view.py += q.y - pinch.y;
      zoomAt(q.x, q.y, q.d / pinch.d);
    }
    pinch = q; drag.moved = true;
    return;
  }
  if (ptrs.size > 2) return;
  const dx = e.clientX - p.x, dy = e.clientY - p.y;
  // A tap jitters a few screen pixels; on a zoomed-out page ("desktop site" on a phone) that is many CSS pixels.
  const thr = (e.pointerType === 'mouse' ? 5 : 12) / (window.visualViewport?.scale || 1);
  if (!drag.moved && Math.hypot(dx, dy) < thr) return;
  if (view.zoom <= ZMIN) return;   // nothing to pan
  drag.moved = true; canvas.classList.add('panning');
  p.x = e.clientX; p.y = e.clientY;
  view.px += dx; view.py += dy; draw();
});
const ptrEnd = e => {
  ptrs.delete(e.pointerId);
  pinch = null;
  if (drag?.moved) swallowClick = true;
  if (!ptrs.size) { drag = null; canvas.classList.remove('panning'); }
};
canvas.addEventListener('pointerup', ptrEnd);
canvas.addEventListener('pointercancel', ptrEnd);
canvas.addEventListener('click', e => {
  if (swallowClick) { swallowClick = false; return; }
  const r = canvas.getBoundingClientRect(); clickBoard(e.clientX - r.left, e.clientY - r.top);
});
$('zoom-in').onclick = () => zoomCentre(1.25);
$('zoom-out').onclick = () => zoomCentre(0.8);
$('zoom-reset').onclick = zoomReset;
canvas.addEventListener('mousemove', e => {
  const r = canvas.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  const t = tokens.find(t => Math.hypot(t.x - x, t.y - y) <= t.r);
  if (!t) return;
  if (t.key[0] === 'u') detailUnit(+t.key.slice(1));
  else { const p = +t.key.slice(1); $('detail').innerHTML = `<h3>${LEADER[p]} (${PNAME[p]})</h3>❤ ${S.players[p].leader_hp}/15 · 🛡 2\n\n${esc(leaderCard(p).text)}`; }
});
$('btn-next').onclick = () => doCmd({ type: S.chain.length ? T.Pass : T.EndPhase });
$('btn-undo').onclick = undo;
$('btn-new').onclick = () => {
  if (net.on) { if (confirm(tr('Выйти из сетевой игры?', 'Leave the online game?'))) location.href = location.pathname; return; }
  if (S?.phase === PH.GameOver || confirm(tr('Начать новую игру? Текущая будет потеряна.', 'Start a new game? The current one will be lost.'))) { localStorage.removeItem('hexduel.save'); draft(null); }
};
$('v-board').onclick = () => $('victory').classList.add('hidden');
$('v-new').onclick = () => { $('victory').classList.add('hidden'); $('btn-new').click(); };
$('btn-sound').onclick = () => { sfx.on = !sfx.on; renderSound(); if (sfx.on) setTimeout(() => sfx.play('coin'), 50); };
renderSound();
$('btn-help').onclick = () => openModal(tr('Как играть', 'How to play'), b => { b.textContent = HELP; });
$('prompt-cancel').onclick = () => setMode(null);
$('modal-close').onclick = closeModal;
window.addEventListener('resize', draw);
PHONE.addEventListener('change', () => render());
LAND.addEventListener('change', () => render());
window.addEventListener('keydown', e => {
  if (e.key === 'Escape') { closeModal(); setMode(null); }
  if (e.target.closest?.('input, textarea')) return;
  if (e.key === '+' || e.key === '=') zoomCentre(1.25);
  if (e.key === '-') zoomCentre(0.8);
  if (e.key === '0') zoomReset();
  if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); undo(); }
});
function undo() {
  if (net.on) return;
  // Against the computer: take back its commands and the last one of the human.
  while (save.log.length && save.log[save.log.length - 1].ai) { if (!M._hd_undo()) break; save.log.pop(); }
  if (!M._hd_undo()) { persist(); refresh(); setMode(null); return; }
  save.log.pop(); persist(); refresh(); setMode(null);
  logEl.appendChild(Object.assign(document.createElement('div'), { textContent: tr('(отменено)', '(undone)') }));
}

const HELP = tr(`Хотсит: оба игрока за одним экраном, руки открыты. Галочка «компьютер» на экране драфта отдаёт сторону ИИ (жадный: пробует все допустимые команды в ядре и берёт ту, после которой позиция оценивается лучше). Отмена против компьютера откатывает и его ходы до вашего последнего действия.
Фракции (${PLAYABLE.map(f => FACT[f].name).join(', ')}) выбираются на экране драфта.
По сети: «Играть по сети» на экране драфта создаёт комнату с выбранными фракциями; вы — игрок 1, соперник — игрок 2. Отправьте ему ссылку из зелёной полосы. Нейтральные разбираются драфтом по очереди. В зелёной полосе видно, что сейчас делает соперник; состояние сверяется каждые 3 секунды. Перезагрузка страницы у любого из игроков продолжает ту же партию. Отмена хода по сети выключена.

Поле: колесо мыши или кнопки +/−/⟲ внизу поля (клавиши +/−/0) — зум; перетаскивание приближенного поля — сдвиг.

Перед первым ходом каждый смотрит свою руку из 4 карт и может один раз пересдать её целиком.

Фаза Лидера: кликните карту в руке, чтобы призвать юнита или сыграть заклинание; подсвеченные гексы и фишки — допустимые цели. Кнопки слева/справа: добыча, ритуал, алхимия, «Открыть PM», способности Лидера. Клик по своему Лидеру — перемещение.
Покорение земли (2 AP и цена вашего Лидера): гекс в радиусе становится вашего цвета и срабатывает эффект Лидера. На чужой гекс уходит тайл из стопки (в начале их 5); если враг перекрасит вашу землю, снятый тайл вернётся в вашу стопку. На своей земле тайл не тратится, но нужен повод для эффекта.
Дуальный гекс с вашим цветом — ваша земля. Чужой дуальный остаётся дуальным: один из двух цветов, на ваш выбор, меняется на ваш, тайл берётся из общего запаса (по одному на каждую пару цветов). Зелёный дуальный гекс считается Лесом, в родной цепи Древичей он всегда край: дальше через него цепь не идёт.
Фаза движения: кликните своего юнита, затем подсвеченный гекс. Способности юнитов — кнопка в полосе подсказки после клика по юниту.
Фаза боя: кликните своего юнита, затем подсвеченную цель (юнит, Лидер или столица).
Кнопка со стрелкой ▶ переключает фазы; после боя ход переходит сопернику.

Фишка: ATK/HP. Тусклая — уже атаковала или призвана в этот ход. 🔥 токены Огня, 🩸 Кровь, ☠ Метка Смерти, ◈ Щит заклинаний, ✚ Благословение, ⛓🛡☀✟ спелы-триггеры, 🌿 корни, 💫 оглушение. Голубой гекс — Река/Озеро. Белый ромб на гексе — источник маны, 💧 — гекс затоплен до конца хода, ⛨ — центр Святилища.
Ctrl+Z — отменить последнее действие. Игра сохраняется в браузере.`,
`Hotseat: both players share one screen, hands are open. The "computer" checkbox on the draft screen hands a side to the AI (greedy: it tries every legal command in the core and takes the one after which the position is rated best). Undo against the computer also takes back its moves, up to your last action.
Factions (${PLAYABLE.map(f => FACT[f].name).join(', ')}) are chosen on the draft screen.
Online: "Play online" on the draft screen creates a room with the chosen factions; you are player 1, the opponent is player 2. Send them the link from the green bar. Neutrals are drafted in turn. The green bar shows what the opponent is doing; the state is checked every 3 seconds. Reloading the page on either side continues the same game. Undo is off online.

Board: mouse wheel or the +/−/⟲ buttons below the board (keys +/−/0) zoom; drag a zoomed board to move it.

Before the first turn each side looks at its hand of 4 and may redraw the whole hand once.

Leader phase: click a card in hand to summon a unit or cast a spell; highlighted hexes and tokens are valid targets. Buttons at the sides: mining, ritual, alchemy, Unlock PM, the Leader's abilities. Click your Leader to move.
Conquest of land (2 AP and your Leader's price): a hex in range takes your colour and the Leader's effect happens there. Foreign land uses a tile from your stack (5 at the start); when the enemy repaints your land, the removed tile returns to your stack. Your own land costs no tile, but the effect needs something to act on.
A dual hex with your colour is your land. A foreign dual hex stays dual: one of its two colours, your choice, turns into yours, and the tile comes from the shared supply (one for each pair of colours). A dual hex with Green counts as Forest but is always an end of the native chain of the Wildgrown: the chain goes no further through it.
Movement phase: click your unit, then a highlighted hex. Unit abilities are a button in the hint bar after you click the unit.
Combat phase: click your unit, then a highlighted target (a unit, a Leader or the capital).
The button with the arrow ▶ moves to the next phase; after combat the turn passes to the opponent.

Token: ATK/HP. Dim: has already attacked or was summoned this turn. 🔥 Fire tokens, 🩸 Blood, ☠ Mark of Death, ◈ Spell Shield, ✚ Blessing, ⛓🛡☀✟ trigger spells, 🌿 Root, 💫 Stun. A blue hex is a River/Lake. A white diamond on a hex is a mana source, 💧 a hex flooded until the end of the turn, ⛨ the centre of a Sanctuary.
Ctrl+Z undoes the last action. The game is saved in the browser.`);

// debugging / automated checks
window.hexduel = { ai: AI, actable, score: c => M._hd_score(...cmdArgs(c)), evalNow: () => M._hd_eval(), dist: (a, b) => hexDist(a, b), state: () => S, mode: () => mode, doCmd, clickHand, clickBoard, centre, tryCmd, genericChoice, payPicker, cmdArgs, view };



// ---- online play: command lockstep over WebRTC (PeerJS) ----
// Both clients run the same deterministic core from the same seed and exchange only commands. The host
// (Fire, player 0) owns the room: on every (re)connect it sends the whole game (seed, neutrals, command
// log) and the guest (Death, player 1) replays it. After each command the sender's state hash travels
// with it; a mismatch means a desync, and the guest asks the host for a full resync.
// No hidden information yet: both clients know both hands, as in hotseat.
const net = { on: false, me: -1, host: false, room: null, peer: null, conn: null, status: '', desync: false,
              act: '', sentAct: '', seen: 0, lag: 0 };
const PEER_PREFIX = 'hexduel-v1-';

function stateHash() {
  const j = M.UTF8ToString(M._hd_state()).replace(/"can_undo":(true|false),?/, '');
  let h = 0x811c9dc5;
  for (let i = 0; i < j.length; i++) { h ^= j.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16);
}
function peerOptions() {
  // ?broker=host:port points at a self-hosted PeerJS server (used for local testing); default is the public one.
  const b = new URLSearchParams(location.search).get('broker');
  if (!b) return { debug: 1 };
  const [host, port] = b.split(':');
  return { host, port: +port || 9000, path: '/', secure: false, debug: 1, config: { iceServers: [] } };
}
function netSend(msg) { if (net.conn && net.conn.open) net.conn.send(msg); }
function setNetStatus(st) { net.status = st; renderNet(); if (lobby || (!net.host && !save)) renderLobby(); }
function roomLink() { return `${location.origin}${location.pathname}?room=${net.room}`; }

function renderNet() {
  const bar = $('netbar');
  if (!net.on) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
  const side = net.me >= 0 ? tr(`вы — <b class="p${net.me}">${PNAME[net.me]}</b>`, `you are <b class="p${net.me}">${PNAME[net.me]}</b>`) : '';
  let turn = '';
  if (S && S.phase !== PH.GameOver) {
    if (S.active === net.me) turn = tr(' · <b>ваш ход</b>', ' · <b>your turn</b>');
    else {
      const o = net.me ^ 1, what = net.act || tr(`фаза: ${phaseName()}`, `phase: ${phaseName()}`);
      turn = ` · <span class="spin"></span> <span class="act"><b class="p${o}">${PNAME[o]}</b> — ${esc(what)}</span>`;
    }
  }
  const silent = net.conn?.open && net.seen && Date.now() - net.seen > SILENT_MS
    ? ` · <b class="bad">${tr('соперник не отвечает', 'the opponent is silent for')} ${Math.round((Date.now() - net.seen) / 1000)} ${tr('с', 's')}</b>` : '';
  bar.innerHTML = `${tr('Онлайн', 'Online')}: ${side}${turn} · ${net.status}${silent}${net.desync ? tr(' · <b class="bad">рассинхрон, пересинхронизация…</b>', ' · <b class="bad">out of sync, resyncing…</b>') : ''}`;
  if (net.host) {
    const b = Object.assign(document.createElement('button'), { textContent: tr('Скопировать ссылку для соперника', 'Copy the link for your opponent') });
    b.onclick = () => navigator.clipboard?.writeText(roomLink()).then(() => toast(tr('Ссылка скопирована', 'Link copied')), () => prompt(tr('Ссылка:', 'Link:'), roomLink()));
    bar.append(' ', b);
  }
}

function attach(conn) {
  if (net.conn && net.conn !== conn) net.conn.close();
  net.conn = conn;
  conn.on('open', () => {
    setNetStatus(tr('соперник подключён', 'opponent connected'));
    if (net.host) conn.send(lobby ? { t: 'lobby', L: lobby } : syncMsg());
  });
  conn.on('data', onNetData);
  conn.on('close', () => { if (net.conn === conn) { net.conn = null; setNetStatus(net.host ? tr('соперник отключился, ждём', 'the opponent disconnected, waiting') : tr('связь потеряна, переподключение…', 'connection lost, reconnecting…')); if (!net.host) setTimeout(guestConnect, 2000); } });
  conn.on('error', e => console.warn('conn', e));
}

function onNetData(m) {
  net.seen = Date.now();
  if (m.t === 'lobby' && !net.host) { lobby = m.L; renderLobby(); return; }
  if (net.host && lobby && (m.t === 'pick_faction' || m.t === 'pick' || m.t === 'deck')) return lobbyGuest(m);
  if (m.t === 'sync' && !net.host) {
    lobby = null;
    net.desync = false; net.lag = 0;
    startGame({ seed: m.seed, n: m.n, f: m.f, d: m.d, log: m.log });
    return;
  }
  if (m.t === 'resync' && net.host) { netSend(syncMsg()); return; }
  if (m.t === 'act') { net.act = (m.l ?? 'ru') === LANG ? m.a || '' : ''; renderNet(); return; }
  if (m.t === 'chk') {                                    // periodic state check
    if (!S || lobby || !save) return;
    if (m.n === save.log.length) { net.lag = 0; if (m.h !== stateHash()) desync(); else if (net.desync) { net.desync = false; renderNet(); } }
    else if (++net.lag >= 3) { net.lag = 0; desync(); }  // logs disagree for three checks in a row
    return;
  }
  if (m.t !== 'cmd') return;
  net.act = '';
  if (m.n !== save.log.length + 1 || S.active === net.me) return desync();
  if (M._hd_apply(...cmdArgs(m.c)) !== 0) return desync();
  save.log.push(m.c); persist();
  const before = S;
  refresh();
  const evs = events();
  logEvents(evs, before);
  fx.play(evs, before, S, spellId);
  if (stateHash() !== m.h) return desync();
  setMode(null);
}
function desync() {
  console.warn('desync at', save.log.length);
  net.desync = true; renderNet();
  if (net.host) netSend(syncMsg());
  else netSend({ t: 'resync' });
}
const syncMsg = () => ({ t: 'sync', seed: save.seed, n: save.n, f: save.f ?? [F.Fire, F.Death], d: save.d, log: save.log });

// Every 3 s: send our log length + state hash (the other side compares) and refresh the liveness line.
const CHECK_MS = 3000, SILENT_MS = 10000;
setInterval(() => {
  if (!net.on) return;
  if (net.conn?.open && save && !lobby) netSend({ t: 'chk', n: save.log.length, h: stateHash() });
  renderNet();
}, CHECK_MS);
// What the local player is doing (the prompt of the current mode), for the opponent's status line. A prompt in the
// other language is not shown there, only the phase.
function netActivity(m) {
  if (!net.on || !S || S.active !== net.me) return;
  const a = m?.prompt ?? '';
  if (a !== net.sentAct) { net.sentAct = a; netSend({ t: 'act', a, l: LANG }); }
}

function netHost(room) {
  net.on = true; net.host = true; net.me = 0;
  let game = null;
  if (room) { try { game = sameRules(JSON.parse(localStorage.getItem('hexduel.online.' + room))); } catch { game = null; } }
  if (!room || !game) {
    const r = new Uint32Array(1); crypto.getRandomValues(r);
    room = r[0].toString(36) + Math.random().toString(36).slice(2, 6);
    game = { lobby: { stage: 'faction', f: [FAC[0], -1], picks: [] } };
  }
  net.room = room;
  const q = new URLSearchParams(location.search); q.delete('room'); q.set('host', room);
  history.replaceState(null, '', `${location.pathname}?${q}`);
  if (game.lobby) { lobby = game.lobby; lobbyStore(); renderLobby(); }
  else startGame(game);
  const open = () => {
    net.peer = new Peer(PEER_PREFIX + room, peerOptions());
    net.peer.on('open', () => setNetStatus(tr('ждём соперника: отправьте ему ссылку', 'waiting for the opponent: send them the link')));
    net.peer.on('connection', attach);
    net.peer.on('disconnected', () => net.peer.reconnect());
    net.peer.on('error', e => {
      setNetStatus(tr('ошибка сети: ', 'network error: ') + (e.type || e));
      if (e.type === 'unavailable-id') { net.peer.destroy(); setTimeout(open, 3000); }   // old session still holds the id
    });
  };
  setNetStatus(tr('подключение к брокеру…', 'connecting to the broker…'));
  open();
}

function guestConnect() {
  if (net.conn && net.conn.open) return;
  attach(net.peer.connect(PEER_PREFIX + net.room, { reliable: true }));
}
function netJoin(room) {
  net.on = true; net.host = false; net.me = 1; net.room = room;
  save = null;
  renderLobby();
  setNetStatus(tr('подключение…', 'connecting…'));
  net.peer = new Peer(peerOptions());
  net.peer.on('open', guestConnect);
  net.peer.on('disconnected', () => net.peer.reconnect());
  net.peer.on('error', e => {
    setNetStatus(e.type === 'peer-unavailable' ? tr('хозяин комнаты не в сети, повтор…', 'the host is offline, retrying…') : tr('ошибка сети: ', 'network error: ') + (e.type || e));
    if (e.type === 'peer-unavailable') setTimeout(guestConnect, 3000);
  });
}
// ---- online lobby: the host picks a faction and opens a room; the guest picks theirs; both draft ----
// The host owns the lobby state and sends it whole after every change; the guest only sends its choices.
let lobby = null;        // { stage: 'faction' | 'draft', f: [host, guest or -1], picks: [neutral index] }
function lobbyStore() { localStorage.setItem('hexduel.online.' + net.room, JSON.stringify({ lobby })); }
function lobbyChanged() { lobbyStore(); netSend({ t: 'lobby', L: lobby }); renderLobby(); }
let deckOpen = false;
function lobbyGuest(m) {                                // host: a choice from the guest
  const L = lobby;
  if (m.t === 'pick_faction' && L.stage === 'faction' && PLAYABLE.includes(m.f) && m.f !== L.f[0]) {
    L.f[1] = m.f; L.stage = 'draft'; lobbyChanged();
  } else if (m.t === 'pick') lobbyPick(m.k, 1);
  else if (m.t === 'deck') lobbyDeck(1, m.d);
  else netSend({ t: 'lobby', L });                       // stale choice: show the guest the real state
}
function lobbyPick(k, who) {                            // host: apply a draft pick of player `who`
  const L = lobby;
  if (L.stage !== 'draft' || DRAFT_ORDER[L.picks.length] !== who || L.picks.includes(k) || !(k >= 0 && k < NEUTRALS.length))
    return netSend({ t: 'lobby', L });
  L.picks.push(k);
  if (L.picks.length < DRAFT_ORDER.length) return lobbyChanged();
  L.n = [0, 0];
  L.picks.forEach((x, i) => { L.n[DRAFT_ORDER[i]] |= 1 << x; });
  L.stage = 'deck'; L.d = [null, null];
  lobbyChanged();
}
function lobbyDeck(who, d) {                            // host: a finished deck; both in -> the game starts
  const L = lobby;
  if (L.stage !== 'deck' || L.d[who]) return netSend({ t: 'lobby', L });
  L.d[who] = { u: d.u >>> 0, s: d.s >>> 0, k: d.k >>> 0 };
  if (!L.d[0] || !L.d[1]) return lobbyChanged();
  const r = new Uint32Array(2); crypto.getRandomValues(r);
  const { n, f, d: decks } = L;
  lobby = null;
  startGame({ seed: r[0] + r[1] % 2 ** 20 * 2 ** 32, n, f, d: decks, log: [] });
  netSend(syncMsg());
}
function renderLobby() {
  if (lobby?.stage === 'deck') {                        // each side builds its deck, then waits for the other
    const me = net.me, L = lobby;
    if (L.d[me]) {
      show('draft');
      $('draft-status').innerHTML = tr(`Сетевая игра, вы — игрок ${me + 1} · <span class="spin"></span> ждём колоду соперника…`, `Online game, you are player ${me + 1} · <span class="spin"></span> waiting for the opponent's deck…`);
      $('draft-pool').innerHTML = '';
      return;
    }
    if (deckOpen) return;
    deckOpen = true;
    setFactions(L.f);
    deckBuilder(me, L.f[me], L.n[me], d => {
      deckOpen = false;
      if (net.host) return lobbyDeck(0, d);
      if (lobby) lobby.d[me] = d;                       // guest: wait at once; the host's copy is the truth
      netSend({ t: 'deck', d }); renderLobby();
    }, tr(' · сетевая игра', ' · online game'));
    return;
  }
  deckOpen = false;
  show('draft');
  for (const id of ['draft-random', 'draft-online', 'draft-continue']) $(id).classList.add('hidden');
  for (let p = 0; p < 2; p++) $('ai' + p).parentElement.classList.add('hidden');
  const L = lobby, me = net.me, peer = net.conn?.open;
  const spin = t => `<span class="spin"></span> ${t}`;
  const copy = net.host ? ` <button id="lobby-copy">${tr('Скопировать ссылку для соперника', 'Copy the link for your opponent')}</button>` : '';
  if (!L) {
    $('draft-status').innerHTML = `${tr('Сетевая игра', 'Online game')} · ${spin(esc(net.status || tr('подключение…', 'connecting…')))}`;
    for (let p = 0; p < 2; p++) { $('fac' + p).innerHTML = ''; $('fac' + p).disabled = true; $('draft-p' + p).innerHTML = ''; }
    $('draft-pool').innerHTML = '';
    return;
  }
  setFactions(L.f);
  const turn = L.picks.length, picker = DRAFT_ORDER[turn];
  let status;
  if (L.stage === 'faction')
    status = me === 0
      ? (peer ? spin(tr('соперник выбирает фракцию…', 'the opponent is choosing a faction…')) : spin(tr('ждём соперника: отправьте ему ссылку', 'waiting for the opponent: send them the link')) + copy)
      : tr('Выберите свою фракцию и нажмите «Готово» <button id="lobby-ready">Готово</button>', 'Choose your faction and press Ready <button id="lobby-ready">Ready</button>');
  else
    status = tr(`Драфт нейтральных, пик ${turn + 1}/${DRAFT_ORDER.length}: `, `Neutral draft, pick ${turn + 1}/${DRAFT_ORDER.length}: `) +
      (picker === me ? tr('<b>выбираете вы</b>', '<b>your pick</b>') : spin(`<b class="p${picker}">${PNAME[picker]}</b>…`)) +
      (peer ? '' : tr(' · <b class="bad">соперник не в сети</b>', ' · <b class="bad">the opponent is offline</b>'));
  $('draft-status').innerHTML = tr(`Сетевая игра, вы — игрок ${me + 1} · ${status}`, `Online game, you are player ${me + 1} · ${status}`);
  $('lobby-copy')?.addEventListener('click', () =>
    navigator.clipboard?.writeText(roomLink()).then(() => toast(tr('Ссылка скопирована', 'Link copied')), () => prompt(tr('Ссылка:', 'Link:'), roomLink())));
  for (let p = 0; p < 2; p++) {
    const sel = $('fac' + p), other = L.f[p ^ 1];
    const opts = PLAYABLE.filter(f => f !== other || p === 0);
    const cur = L.f[p] >= 0 ? L.f[p] : (sel.dataset.choice !== undefined && opts.includes(+sel.dataset.choice) ? +sel.dataset.choice : opts.find(f => f !== L.f[0]));
    sel.innerHTML = (L.f[p] < 0 && p !== me ? tr('<option value="-1">выбирает…</option>', '<option value="-1">choosing…</option>') : '') +
      opts.map(facOption).join('');
    sel.value = L.f[p] < 0 && p !== me ? -1 : cur;
    sel.disabled = !(L.stage === 'faction' && p === me && (me === 1 || L.f[1] < 0));
    sel.onchange = () => {
      if (me === 0) { L.f[0] = +sel.value; lobbyChanged(); }
      else sel.dataset.choice = sel.value;
    };
    const box = $('draft-p' + p); box.innerHTML = '';
    L.picks.forEach((k, i) => { if (DRAFT_ORDER[i] === p) box.appendChild(cardEl(spellRef(k), { small: true })); });
  }
  $('lobby-ready')?.addEventListener('click', () => netSend({ t: 'pick_faction', f: +$('fac1').value }));
  const pool = $('draft-pool'); pool.innerHTML = '';
  if (L.stage !== 'draft') return;
  NEUTRALS.forEach((id, k) => {
    if (L.picks.includes(k)) return;
    const el = cardEl(spellRef(k), { off: picker !== me });
    el.onclick = () => {
      if (picker !== me) return;
      if (lastPointer !== 'mouse' && el.dataset.preview !== '1') {   // touch: the first tap reads the card
        for (const c of pool.children) delete c.dataset.preview, c.classList.remove('sel');
        el.dataset.preview = '1'; el.classList.add('sel'); return;
      }
      if (net.host) lobbyPick(k, 0); else netSend({ t: 'pick', k });
    };
    pool.appendChild(el);
  });
}

window.hexduel.net = net;
window.hexduel.lobby = () => lobby;
window.hexduel.stateHash = stateHash;

const params = new URLSearchParams(location.search);
if (params.get('room')) netJoin(params.get('room'));
else if (params.get('host')) netHost(params.get('host'));
else {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('hexduel.save')); } catch { saved = null; }
  if (!saved?.log || !sameRules(saved)) saved = null;
  const resume = sessionStorage.getItem('hexduel.resume');      // set by the language button
  sessionStorage.removeItem('hexduel.resume');
  draft(saved);
  if (resume && saved) startGame(saved);
}
