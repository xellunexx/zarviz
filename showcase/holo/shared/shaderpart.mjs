// Ported from jarvis-live src/holograms/shaderPart.ts (working tree, 29 Nov 2026), types stripped.
/** What every shader is given without asking. */
export const GIVEN = ['uTime', 'uReveal', 'uCamLocal', 'uSize', 'uGain', 'vUv', 'vPosition', 'vWorld', 'vNormal', 'iTime', 'iResolution', 'iMouse'];
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,30}$/;
// uGain: the page's own brightness dial, 1 for the shader as written. A view of it whose light is mostly bright
// pixels (a disk seen face-on) is turned down, or the map's glow makes it a blob.
const HEADER = `uniform float uTime; uniform float uReveal; uniform vec3 uCamLocal; uniform vec2 uSize; uniform float uGain;
varying vec2 vUv; varying vec3 vPosition; varying vec3 vWorld; varying vec3 vNormal;
#define iTime uTime
#define iResolution vec3(uSize, 1.0)
#define iMouse vec4(0.0)
`;
const DEFAULT_VERTEX = `void main() {
  vUv = uv; vPosition = position; vNormal = normalize(mat3(modelMatrix) * normal);
  vec4 w = modelMatrix * vec4(position, 1.0); vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;
/** The most turns one loop may take, and the most all of a shader's loops could take for one pixel if every
 *  one sat inside every other. A shader is only allowed loops that are known to end. */
export const LOOP_TURNS = 512, LOOP_PRODUCT = 20_000_000;
/** Every loop must be a "for" whose bound is a number the shader states. Returns the worst case of turns for one
 *  pixel; throws, in words its maker can act on, for a loop that might not end or a shader that could run away. */
export function loopBudget(code) {
    const src = String(code).replace(/\/\*[^]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
    if (/\b(?:while|do)\b/.test(src))
        throw new Error('A shader may not use "while" or "do": every loop must be a "for" with a number as its bound, so that it is known to end.');
    const known = new Map();
    for (const m of src.matchAll(/#define\s+(\w+)\s+\(?\s*(\d+(?:\.\d*)?)\s*\)?[ \t]*$/gm))
        known.set(m[1], Number(m[2]));
    for (const m of src.matchAll(/\bconst\s+(?:int|float)\s+(\w+)\s*=\s*(\d+(?:\.\d*)?)\s*;/g))
        known.set(m[1], Number(m[2]));
    let product = 1;
    for (const m of src.matchAll(/\bfor\s*\(([^;]*);([^;]*);([^)]*)\)/g)) {
        // Either end may be a number or a constant the shader names (a loop may count down from STEPS).
        const value = (word) => (word === undefined ? undefined : /^-?\d/.test(word) ? Number(word) : known.get(word));
        const start = value(m[1].match(/=\s*(-?\w+(?:\.\d*)?)/)?.[1]);
        const to = m[2].match(/(<=|>=|<|>|!=)\s*(-?\w+(?:\.\d*)?)/);
        const limit = value(to?.[2]);
        const from = start === undefined || !Number.isFinite(start) ? null : [String(start), String(start)];
        if (!from || limit === undefined || !Number.isFinite(limit))
            throw new Error(`A loop's bound must be a number the shader states, as in "for (int i = 0; i < 64; i++)". This one is not: "for (${[m[1], m[2], m[3]].join(';').trim().slice(0, 70)})".`);
        const turns = Math.ceil(Math.abs(limit - Number(from[1]))) + (to[1] === '<=' || to[1] === '>=' ? 1 : 0);
        if (turns > LOOP_TURNS)
            throw new Error(`A loop may take at most ${LOOP_TURNS} turns; this one takes ${turns}.`);
        product *= Math.max(1, turns);
    }
    if (product > LOOP_PRODUCT)
        throw new Error(`Its loops could take ${product.toLocaleString('en-US')} turns for a single pixel if they sit inside each other; the most allowed is ${LOOP_PRODUCT.toLocaleString('en-US')}. Fewer loops, or fewer turns.`);
    return product;
}
/** A short name for a shader's text: the same text always has the same name. */
export function shaderKey(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return `s${(h >>> 0).toString(36)}${text.length.toString(36)}`;
}
/** A uniform's value as numbers: a number, 2 to 4 numbers, or "#rrggbb" (a colour, three numbers from 0 to 1). */
export function uniformNumbers(name, v) {
    if (!NAME.test(name) || GIVEN.includes(name))
        throw new Error(`"${String(name).slice(0, 30)}" cannot be a uniform's name.`);
    if (typeof v === 'number' && Number.isFinite(v))
        return v;
    if (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v))
        return [1, 3, 5].map((i) => Math.round((parseInt(v.slice(i, i + 2), 16) / 255) * 1000) / 1000);
    if (Array.isArray(v) && v.length >= 2 && v.length <= 4 && v.every((x) => typeof x === 'number' && Number.isFinite(x)))
        return v.slice();
    throw new Error(`The uniform "${name}" must be a number, 2 to 4 numbers, or a colour "#rrggbb".`);
}
const declare = (name, v) => `uniform ${typeof v === 'number' ? 'float' : `vec${v.length}`} ${name};`;
/** The two programs and the uniforms' values. Throws, in words an agent can act on, when it cannot be one. */
export function shaderSources(spec) {
    const uniforms = {};
    for (const [name, v] of Object.entries(spec.uniforms ?? {}))
        uniforms[name] = uniformNumbers(name, v);
    const mine = [...GIVEN, ...Object.keys(uniforms)].join('|');
    // What the header already declares must not be declared twice: a second declaration does not compile.
    const tidy = (code) => String(code).replace(/^\s*#version[^\n]*$/gm, '').replace(new RegExp(`^\\s*(?:uniform|varying|in|out)\\s+(?:(?:lowp|mediump|highp)\\s+)?\\w+\\s+(?:${mine})\\s*;[ \\t]*$`, 'gm'), '');
    const decls = Object.entries(uniforms).map(([n, v]) => declare(n, v)).join('\n');
    const body = tidy(spec.fragment);
    loopBudget(body);
    if (spec.vertex)
        loopBudget(spec.vertex);
    const hasMain = /\bvoid\s+main\s*\(/.test(body);
    const hasImage = /\bvoid\s+mainImage\s*\(/.test(body);
    if (!hasMain && !hasImage)
        throw new Error('A shader needs "void main()" that sets gl_FragColor, or Shadertoy\'s "void mainImage(out vec4 fragColor, in vec2 fragCoord)".');
    // The shader's own main is run, then its alpha follows the hologram as it appears and leaves.
    const fragment = `${HEADER}${decls}\n#define main userMain\n${body}\n#undef main\n${hasMain
        ? 'void main() { userMain(); gl_FragColor.rgb *= uGain; gl_FragColor.a *= uReveal; }'
        : 'void main() { vec4 c = vec4(0.0); mainImage(c, vUv * uSize); gl_FragColor = vec4(c.rgb * uGain, c.a * uReveal); }'}\n`;
    let vertex = `${HEADER}${decls}\n${DEFAULT_VERTEX}\n`;
    if (spec.vertex) {
        const v = tidy(spec.vertex);
        if (!/\bvoid\s+main\s*\(/.test(v) || !/gl_Position/.test(v))
            throw new Error('A vertex shader needs "void main()" that sets gl_Position.');
        vertex = `${HEADER}${decls}\n${v}\n`;
    }
    return { vertexShader: vertex, fragmentShader: fragment, uniforms };
}
