// Ported from jarvis-live src/holograms/expr.ts (working tree, 29 Nov 2026), types stripped.
// Formulas a user or an agent wrote. mathjs reads them; only numbers, the named variables and the
// functions below are accepted, and they are worked out here: nothing in a formula can run.
import { parse } from 'mathjs/number';
const FN = {
    sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan, sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh,
    sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs, exp: Math.exp, ln: Math.log, log: Math.log10, floor: Math.floor, ceil: Math.ceil, sign: Math.sign,
    min: Math.min, max: Math.max, pow: Math.pow, atan2: Math.atan2, mod: (a, b) => a - b * Math.floor(a / b),
};
const CONST = { pi: Math.PI, e: Math.E, tau: Math.PI * 2 };
const MAX_DEPTH = 60;
export function parseExpr(source, allowed) {
    const src = String(source).slice(0, 400).trim().replace(/\*\*/g, '^').replace(/[×·]/g, '*').replace(/−/g, '-').replace(/π/g, 'pi').replace(/²/g, '^2').replace(/³/g, '^3').toLowerCase()
        // Hidden products of functions: sin(x)cos(y), 2sin(x).
        .replace(/(\)|\d)\s*(?=[a-df-z][a-z]*\d?\s*\()/g, '$1*');
    const fail = (what) => { throw new Error(`This formula cannot be read near "${what.slice(0, 20)}".`); };
    if (!src || !/^[\w\s.+\-*/^(),]+$/.test(src))
        fail(src || 'the end');
    let tree;
    try {
        tree = parse(src);
    }
    catch {
        return fail(src);
    }
    function make(node, depth) {
        if (depth > MAX_DEPTH)
            return fail('too deep');
        const n = node;
        switch (n.type) {
            case 'ConstantNode': {
                const c = n.value;
                return typeof c === 'number' ? () => c : fail(String(c));
            }
            case 'ParenthesisNode': return make(n.content, depth + 1);
            case 'SymbolNode': {
                if (allowed.includes(n.name)) {
                    const k = n.name;
                    return (v) => v[k];
                }
                if (Object.hasOwn(CONST, n.name)) {
                    const c = CONST[n.name];
                    return () => c;
                }
                return fail(n.name);
            }
            case 'OperatorNode': {
                const [a, b] = n.args.map((x) => make(x, depth + 1));
                if (n.args.length === 1)
                    return n.op === '-' ? (v) => -a(v) : n.op === '+' ? a : fail(n.op);
                if (n.op === '+')
                    return (v) => a(v) + b(v);
                if (n.op === '-')
                    return (v) => a(v) - b(v);
                if (n.op === '*')
                    return (v) => a(v) * b(v);
                if (n.op === '/')
                    return (v) => a(v) / b(v);
                if (n.op === '^')
                    return (v) => a(v) ** b(v);
                return fail(n.op);
            }
            case 'FunctionNode': {
                const name = n.fn?.name ?? '';
                // "x(y - 1)" is a product, not a call.
                if (allowed.includes(name) && n.args.length === 1) {
                    const a = make(n.args[0], depth + 1);
                    return (v) => v[name] * a(v);
                }
                if (!Object.hasOwn(FN, name) || n.args.length < 1 || n.args.length > 2)
                    return fail(name);
                const f = FN[name];
                const a = make(n.args[0], depth + 1);
                const b = n.args[1] ? make(n.args[1], depth + 1) : () => 0;
                return (v) => f(a(v), b(v));
            }
            default: return fail(n.type);
        }
    }
    return make(tree, 0);
}
