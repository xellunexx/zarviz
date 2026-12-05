// Reference n-gram trigger for the Jarvis context layers (DESIGN-context-layers.md, section 4).
// Standalone and pure: no Jarvis imports, no file or network access. A Devin lane may copy it into
// showcase/tauri/sidecar/ctxtrigger.mjs; knowledge.mjs's normalizeKeywordText is reproduced exactly so the
// existing knowledge-index.json subjects keep matching the way they do today.

// ---------- 1. normalising (identical to knowledge.mjs normalizeKeywordText) ----------
export function normalizeKeywordText(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
// NFKD strips the breve, so "й" arrives here as "и". The transliteration below accepts both.

// Splits identifiers the way window titles and paths carry them: DocAutomate, price_tag, sidekick.mjs.
export function splitIdent(text) {
  return String(text ?? '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[\\/_.\-]+/g, ' ');
}

// ---------- 2. Bulgarian <-> Latin ----------
// Bulgarian official transliteration (2009 Streamlined System), with ъ -> a and й -> y.
const BG = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sht', ъ: 'a', ь: 'y', ю: 'yu', я: 'ya', ё: 'yo', э: 'e', ы: 'i' };
export const hasCyr = (s) => /[Ѐ-ӿ]/.test(s);
export const translit = (s) => [...String(s)].map((c) => BG[c] ?? c).join('');

// ---------- 3. stop words (never score on their own; n-grams may not start or end with one) ----------
const STOP_EN = 'a an the and or but to of in on at for with by from into onto is are was were be been being am it its this that these those my me i you your yours we our us he she they them his her their what which who whom how when where why can could do does did done just like about have has had will would should shall may might must not no yes so if then than there here up down over again also too very ok okay please hey hi hello thanks thank good morning evening night bye well oh hmm um uh let lets let\'s whats what\'s it\'s that\'s i\'ll i\'m get got make made go going want wants need needs some any all each every one two new old now today tomorrow yesterday still more most'.split(' ');
const STOP_BG = 'и в във на с със за от до по при към през под над след преди между без е са бях беше бяха съм си сме сте ще би да не ли ни ги го му ѝ им я ме те ти ви аз той тя то ние вие те този тази това тези онзи онова там тук как какво кой коя кое кои кога къде защо колко много малко още вече пак сега днес утре вчера добро добър добра утро вечер здравей здрасти благодаря мерси моля ок окей хей ей да не всичко нещо някой някакво моят моя мое мои твоят твоя'.split(' ');
export const STOP = new Set([...STOP_EN, ...STOP_BG].map(normalizeKeywordText));

// Words that are also everyday words: alone they never load a subject (x0.35); inside a matched bigram they count.
// The list is data, not code: in Jarvis it lives as `generic: true` on the subject in knowledge-index.json.
export const GENERIC = new Set(['status', 'review', 'memory', 'design', 'windows', 'server', 'jarvis'].map(normalizeKeywordText));
// 'jarvis' is generic only in what ochak says (it is how he addresses the assistant); in a window title it is the project.
const GENERIC_IN_WINDOW_OK = new Set(['jarvis']);

// ---------- 4. light stemming (English + Bulgarian), min stem 3 letters ----------
const EN_SUFFIX = ['ations', 'ation', 'ings', 'ing', 'ates', 'ate', 'ions', 'ion', 'ers', 'er', 'ies', 'es', 'ed', 's'];
const BG_SUFFIX = ['ището', 'ищата', 'овете', 'ите', 'ата', 'ото', 'ета', 'ът', 'ят', 'та', 'то', 'те', 'ове', 'еве', 'ища', 'ия', 'а', 'я', 'и', 'о', 'е'].map(normalizeKeywordText);
export function stem(w) {
  if (/^\p{N}+$/u.test(w)) return w;
  const list = hasCyr(w) ? BG_SUFFIX : EN_SUFFIX;
  for (const suf of list) {
    if (w.length - suf.length >= 3 && w.endsWith(suf)) {
      const base = w.slice(0, -suf.length);
      return suf === 'ies' ? `${base}y` : base;
    }
  }
  return w;
}

// ---------- 5. phonetic key: for names heard through speech-to-text in either script ----------
export function phon(w) {
  let s = translit(w).toLowerCase();
  s = s.replace(/dzh|dj|zh/g, 'j').replace(/sht/g, 'st').replace(/ph/g, 'f').replace(/ck|c|q/g, 'k').replace(/w/g, 'v').replace(/x/g, 'ks').replace(/ts/g, 'z');
  s = s.replace(/h(?=[^aeiouy]|$)/g, '');           // silent h: "sh" keeps s, "kh" keeps k
  const first = s[0] ?? '';
  s = s.replace(/[aeiouy]/g, '').replace(/(.)\1+/g, '$1');
  return /[aeiouy]/.test(first) && s.length < 3 ? '' : s;
}

// ---------- 6. tokenising a source ----------
// Address words: "Hey Jarvis," at the start or ", Jarvis?" at the end are addressing, not a subject.
export function stripAddress(text, names = ['jarvis', 'джарвис']) {
  let t = String(text ?? '');
  const alt = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  t = t.replace(new RegExp(`^\\s*(?:(?:hey|hi|ok|okay|yo|хей|ей|ало)[\\s,]+)?(?:${alt})(?=[\\s,.!?:;]|$)[\\s,.!?:;]*`, 'iu'), '');
  t = t.replace(new RegExp(`[\\s,]+(?:${alt})\\s*[.!?]*\\s*$`, 'iu'), '');
  return t.trim();
}
const EDITORS = /^(?:visual studio code|code|cursor|windsurf|devin|zed|sublime text|intellij idea|webstorm|pycharm)$/i;
const BROWSERS = /^(?:google chrome|chrome|microsoft edge|edge|firefox|mozilla firefox|brave|opera|arc)$/i;
/** A window title -> [{ text, weight }]: the app name is weak, an editor's workspace segment is strong. */
export function windowParts(title) {
  const segs = String(title ?? '').split(/\s+[-|—–]\s+/).map((s) => s.trim()).filter(Boolean);
  if (!segs.length) return [];
  const app = segs.at(-1), out = [];
  const isEditor = EDITORS.test(app), isBrowser = BROWSERS.test(app);
  const body = isEditor || isBrowser ? segs.slice(0, -1) : segs;
  if (isEditor || isBrowser) out.push({ text: app, weight: 0.2 });
  body.forEach((s, i) => out.push({ text: s, weight: isEditor && i === body.length - 1 ? 1.0 : 0.6 }));
  return out;
}
export function tokens(text) {
  return normalizeKeywordText(splitIdent(text)).split(' ').filter(Boolean);
}

// ---------- 7. the alias index ----------
const formsOf = (toks) => {
  const st = toks.map(stem);
  const lat = st.map((t) => translit(t).replace(/x/g, 'ks'));
  const ph = toks.map(phon); // on the whole word: stemming "docautomate" -> "docautom" would hide the sound
  return {
    exact: toks.join(' '),
    joined: toks.join(''),
    stem: st.join(' '),
    lat: lat.join(' '),
    phon: ph.every((k) => k.length >= 2) && ph.join('').length >= 4 ? ph.join(' ') : '',
  };
};
/** registry: knowledge-index.json `subjects` ({ key: { aliases } }). extra: { key: [alias, ...] } (operator-confirmed). */
export function buildIndex(registry = {}, extra = {}) {
  const maps = { exact: new Map(), stem: new Map(), lat: new Map(), phon: new Map() };
  const df = new Map();
  const add = (kind, key, rec) => { if (!key) return; if (!maps[kind].has(key)) maps[kind].set(key, []); maps[kind].get(key).push(rec); };
  for (const [subject, s] of Object.entries(registry)) {
    const aliases = [...new Set([subject, ...(s.aliases ?? []), ...(extra[subject] ?? [])].map(normalizeKeywordText).filter(Boolean))];
    for (const alias of aliases) {
      const toks = alias.split(' ').slice(0, 3);
      const f = formsOf(toks);
      const rec = { subject, alias, n: toks.length, generic: toks.length === 1 && GENERIC.has(toks[0]) };
      add('exact', f.exact, rec); add('exact', f.joined, rec); add('stem', f.stem, rec); add('lat', f.lat, rec); add('phon', f.phon, rec);
      df.set(f.stem, new Set([...(df.get(f.stem) ?? []), subject]));
    }
  }
  return { maps, df, subjects: Object.keys(registry) };
}

// ---------- 8. scoring ----------
export const W_N = { 1: 1.0, 2: 1.8, 3: 2.4 };
export const W_MATCH = { exact: 1.0, stem: 0.95, lat: 0.9, phon: 0.75 };
export const THETA_L2 = 0.75, THETA_L3 = 2.0, CARRY = 0.5, CARRY_TURNS = 2;
const RECALL_INTENT = /\b(?:remember when|last time|what did we (?:decide|say|agree)|did we ever|back when|history of|why did we)\b|(?:помниш ли|последния път|миналия път|какво решихме|защо решихме|какво казахме)/iu;
const SMALLTALK = /^(?:hello|hi|hey|thanks|thank you|thx|ok|okay|cool|great|nice|bye|good (?:morning|night|evening)|hmm+|благодаря|мерси|добро утро|лека нощ|здравей|здрасти|чао|супер|окей)[\s.!?,]*$/iu;

/** One source's n-grams -> per subject { score, hits }. */
function scoreSource(index, text, weight, source, into) {
  const toks = tokens(text);
  const covered = new Map(); // subject -> Set(positions)
  for (let n = 3; n >= 1; n--) {
    for (let i = 0; i + n <= toks.length; i++) {
      const gram = toks.slice(i, i + n);
      if (STOP.has(gram[0]) || STOP.has(gram.at(-1))) continue;
      const f = formsOf(gram);
      const found = new Map(); // subject -> best { w, kind, rec }
      const look = (kind, key, w) => {
        for (const rec of index.maps[kind].get(key) ?? []) {
          const prev = found.get(rec.subject);
          if (!prev || prev.w < w) found.set(rec.subject, { w, kind, rec });
        }
      };
      look('exact', f.exact, W_MATCH.exact);
      if (n > 1) look('exact', f.joined, W_MATCH.exact);    // "close out" -> closeout, "ghost face os" -> "ghostface os" via stem below
      look('stem', f.stem, W_MATCH.stem);
      look('lat', f.lat, W_MATCH.lat);
      if (f.phon) look('phon', f.phon, W_MATCH.phon);
      for (const [subject, m] of found) {
        const pos = covered.get(subject) ?? new Set();
        let fresh = false;
        for (let k = i; k < i + n; k++) if (!pos.has(k)) fresh = true;
        if (!fresh) continue;                                  // a longer match already used these words
        for (let k = i; k < i + n; k++) pos.add(k);
        covered.set(subject, pos);
        const df = index.df.get(formsOf(m.rec.alias.split(' ')).stem)?.size ?? 1;
        const generic = m.rec.generic && !(source === 'window' && GENERIC_IN_WINDOW_OK.has(m.rec.alias));
        // Shared by two subjects (youtube and shorts both own "shorts"): both are meant. Shared by three or more: ambiguous.
        const w = weight * W_N[Math.min(n, 3)] * m.w / (df <= 2 ? 1 : Math.sqrt(df - 1)) * (generic ? 0.35 : 1);
        const s = into.get(subject) ?? { score: 0, hits: [] };
        s.score += w;
        s.hits.push(`${source}:${gram.join(' ')}~${m.rec.alias}(${m.kind},${w.toFixed(2)})`);
        into.set(subject, s);
      }
    }
  }
}

/**
 * text: ochak's own words only (no stamps, no app notes). window: the front window title (or '').
 * state: { subjects: { key: { score, turns } } } from the previous turn, or null.
 * -> { l2: [subjects], l3: [subjects], scores, state, recallIntent, smalltalk }
 */
export function trigger(index, { text = '', window = '', state = null, names } = {}) {
  const said = stripAddress(text, names);
  const scores = new Map();
  scoreSource(index, said, 1.0, 'said', scores);
  for (const part of windowParts(window)) scoreSource(index, part.text, part.weight, 'window', scores);
  const recallIntent = RECALL_INTENT.test(said);
  const smalltalk = !said || SMALLTALK.test(said);
  const next = { subjects: {} };
  const l2 = [], l3 = [];
  // Said beats screen: when ochak's own words load a subject, a subject seen only on screen stays out
  // (Chrome showing YouTube while he talks ERP must not leak YouTube in).
  const saidOf = (v) => v.hits.some((h) => h.startsWith('said:'));
  const anySaid = [...scores.values()].some((v) => v.score >= THETA_L2 && saidOf(v));
  for (const [k, v] of scores) {
    if (v.score < THETA_L2 || (anySaid && !saidOf(v))) continue;
    l2.push(k); next.subjects[k] = { score: v.score, turns: 0 };
    if (v.score >= THETA_L3 * 1.5 || recallIntent) l3.push(k);
  }
  // Carry: a subject loaded on one of the last two turns stays while the talk goes on ("make it public").
  // It yields when ochak names a different subject (no leaking the old project into the new one).
  // Carrying costs no tokens when the recall section is unchanged (it is not re-sent).
  const switched = l2.length > 0;
  for (const [k, v] of Object.entries(state?.subjects ?? {})) {
    if (next.subjects[k] || v.turns + 1 > CARRY_TURNS || smalltalk || switched) continue;
    next.subjects[k] = { score: v.score * CARRY, turns: v.turns + 1, carried: true };
    l2.push(k);
  }
  const rank = (a, b) => (next.subjects[b].score - next.subjects[a].score);
  return { l2: [...new Set(l2)].sort(rank), l3, scores: Object.fromEntries([...scores].map(([k, v]) => [k, { score: +v.score.toFixed(2), hits: v.hits }])), state: next, recallIntent, smalltalk };
}

// ---------- 9. today's detector (knowledge.mjs detectKeywords + stripAssistantNames), for before/after ----------
export function legacyDetect(text, registry, names = ['jarvis']) {
  let t = String(text ?? '');
  for (const n of names) t = t.replace(new RegExp(`\\b${n}\\b`, 'giu'), '');
  const hay = ` ${normalizeKeywordText(t.replace(/\s+/g, ' ').trim())} `;
  const hits = [];
  for (const [key, s] of Object.entries(registry)) {
    const aliases = [...new Set([key, ...(s.aliases ?? [])].map(normalizeKeywordText).filter(Boolean))];
    if (aliases.some((a) => hay.includes(` ${a} `))) hits.push(key);
  }
  return hits;
}
