/**
 * Minimal EDN reader for Sente 1.11's default :edn packer.
 * Keywords become strings without the leading colon (matching JVM JSON).
 * Lists become arrays; sets become arrays marked with `EDN_SET` so patches can
 * keep set semantics. Tagged #uuid / #inst become strings.
 */

export const EDN_SET = Symbol('edn-set');

export function markSet(items) {
  Object.defineProperty(items, EDN_SET, { value: true, enumerable: false });
  return items;
}

export function isSet(v) {
  return Array.isArray(v) && v[EDN_SET] === true;
}

function isWs(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ',' || ch === '\f';
}

class Reader {
  /**
   * @param {string} src
   */
  constructor(src) {
    this.src = src;
    this.i = 0;
  }

  peek() {
    return this.src[this.i];
  }

  eof() {
    return this.i >= this.src.length;
  }

  skip() {
    while (!this.eof()) {
      const ch = this.peek();
      if (isWs(ch)) {
        this.i += 1;
        continue;
      }
      if (ch === ';') {
        while (!this.eof() && this.peek() !== '\n') this.i += 1;
        continue;
      }
      break;
    }
  }

  readValue() {
    this.skip();
    if (this.eof()) throw new Error('unexpected end of EDN');
    const ch = this.peek();
    if (ch === 'n' && this.src.startsWith('nil', this.i) && !this.isIdentChar(this.src[this.i + 3])) {
      this.i += 3;
      return null;
    }
    if (ch === 't' && this.src.startsWith('true', this.i) && !this.isIdentChar(this.src[this.i + 4])) {
      this.i += 4;
      return true;
    }
    if (ch === 'f' && this.src.startsWith('false', this.i) && !this.isIdentChar(this.src[this.i + 5])) {
      this.i += 5;
      return false;
    }
    if (ch === '"') return this.readString();
    if (ch === ':') return this.readKeyword();
    if (ch === '[') return this.readSeq(']', true);
    if (ch === '(') return this.readSeq(')', true);
    if (ch === '{') return this.readMap();
    if (ch === '#') return this.readDispatch();
    if (ch === '\\') return this.readChar();
    if (ch === '-' || ch === '+' || (ch >= '0' && ch <= '9')) return this.readNumber();
    return this.readSymbol();
  }

  isIdentChar(ch) {
    return ch != null && /[A-Za-z0-9:*+!_\-?$%&=<>./]/.test(ch);
  }

  readString() {
    this.i += 1;
    let out = '';
    while (!this.eof()) {
      const ch = this.src[this.i++];
      if (ch === '"') return out;
      if (ch === '\\') {
        if (this.eof()) throw new Error('unterminated EDN string escape');
        const e = this.src[this.i++];
        switch (e) {
          case 'n':
            out += '\n';
            break;
          case 't':
            out += '\t';
            break;
          case 'r':
            out += '\r';
            break;
          case 'b':
            out += '\b';
            break;
          case 'f':
            out += '\f';
            break;
          case '"':
          case '\\':
          case '/':
            out += e;
            break;
          case 'u': {
            const hex = this.src.slice(this.i, this.i + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error(`bad unicode escape \\u${hex}`);
            out += String.fromCharCode(parseInt(hex, 16));
            this.i += 4;
            break;
          }
          default:
            out += e;
        }
        continue;
      }
      out += ch;
    }
    throw new Error('unterminated EDN string');
  }

  readKeyword() {
    this.i += 1;
    const start = this.i;
    while (!this.eof() && this.isIdentChar(this.peek())) this.i += 1;
    if (this.i === start) throw new Error('empty EDN keyword');
    return this.src.slice(start, this.i);
  }

  readSymbol() {
    const start = this.i;
    while (!this.eof() && this.isIdentChar(this.peek())) this.i += 1;
    if (this.i === start) throw new Error(`unexpected EDN character ${JSON.stringify(this.peek())}`);
    const sym = this.src.slice(start, this.i);
    if (sym === 'nil') return null;
    if (sym === 'true') return true;
    if (sym === 'false') return false;
    return sym;
  }

  readNumber() {
    const start = this.i;
    if (this.peek() === '+' || this.peek() === '-') this.i += 1;
    if (this.src.startsWith('0x', this.i) || this.src.startsWith('0X', this.i)) {
      this.i += 2;
      while (!this.eof() && /[0-9a-fA-F]/.test(this.peek())) this.i += 1;
      return Number.parseInt(this.src.slice(start, this.i), 16);
    }
    while (!this.eof() && this.peek() >= '0' && this.peek() <= '9') this.i += 1;
    if (this.peek() === '.') {
      this.i += 1;
      while (!this.eof() && this.peek() >= '0' && this.peek() <= '9') this.i += 1;
    }
    if (this.peek() === 'e' || this.peek() === 'E') {
      this.i += 1;
      if (this.peek() === '+' || this.peek() === '-') this.i += 1;
      while (!this.eof() && this.peek() >= '0' && this.peek() <= '9') this.i += 1;
    }
    const raw = this.src.slice(start, this.i);
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`invalid EDN number ${raw}`);
    if (Number.isInteger(n) && !raw.includes('.') && !/[eE]/.test(raw) && Number.isSafeInteger(n)) {
      return n;
    }
    return n;
  }

  readChar() {
    this.i += 1;
    if (this.eof()) throw new Error('unterminated EDN char');
    if (this.src.startsWith('newline', this.i)) {
      this.i += 7;
      return '\n';
    }
    if (this.src.startsWith('space', this.i)) {
      this.i += 5;
      return ' ';
    }
    if (this.src.startsWith('tab', this.i)) {
      this.i += 3;
      return '\t';
    }
    if (this.src.startsWith('return', this.i)) {
      this.i += 6;
      return '\r';
    }
    if (this.src.startsWith('formfeed', this.i)) {
      this.i += 8;
      return '\f';
    }
    if (this.src.startsWith('backspace', this.i)) {
      this.i += 9;
      return '\b';
    }
    const ch = this.src[this.i++];
    return ch;
  }

  readSeq(end, asArray) {
    this.i += 1;
    const items = [];
    while (true) {
      this.skip();
      if (this.eof()) throw new Error(`unterminated EDN sequence, expected ${end}`);
      if (this.peek() === end) {
        this.i += 1;
        return asArray ? items : items;
      }
      items.push(this.readValue());
    }
  }

  readMap() {
    return this.readMapInto({}, null);
  }

  readNamespacedMap(ns) {
    return this.readMapInto({}, ns);
  }

  readMapInto(obj, defaultNs) {
    this.i += 1;
    while (true) {
      this.skip();
      if (this.eof()) throw new Error('unterminated EDN map');
      if (this.peek() === '}') {
        this.i += 1;
        return obj;
      }
      const start = this.i;
      const key = this.readValue();
      const token = this.src.slice(start, this.i);
      const val = this.readValue();
      obj[namespacedMapKey(key, defaultNs, token)] = val;
    }
  }

  readDispatch() {
    this.i += 1;
    if (this.peek() === '{') {
      const items = this.readSeq('}', true);
      return markSet([...new Set(items)]);
    }
    if (this.peek() === '"') {
      return this.readString();
    }
    if (this.peek() === ':') {
      // #:ns{:key v} → {"ns/key": v}; already-qualified keys stay unchanged.
      this.i += 1;
      const nsStart = this.i;
      while (!this.eof() && this.isIdentChar(this.peek())) this.i += 1;
      const ns = this.src.slice(nsStart, this.i);
      this.skip();
      return this.readNamespacedMap(ns);
    }
    const tagStart = this.i;
    while (!this.eof() && this.isIdentChar(this.peek())) this.i += 1;
    const tag = this.src.slice(tagStart, this.i);
    this.skip();
    const val = this.readValue();
    if (tag === 'uuid' || tag === 'inst') return String(val);
    return val;
  }
}

function mapKey(key) {
  if (key == null) return 'nil';
  if (typeof key === 'string') return key;
  if (typeof key === 'number' || typeof key === 'boolean') return String(key);
  return String(key);
}

/** Apply EDN #:ns{...} rules: unqualified keyword keys become ns/name. */
function namespacedMapKey(key, defaultNs, token) {
  const k = mapKey(key);
  if (!defaultNs || typeof key !== 'string' || token[0] === '"' || token[0] === '\\' ||
      token[0] === '#') return k;
  if (k.startsWith('_/')) return k.slice(2);
  return k.includes('/') ? k : `${defaultNs}/${k}`;
}

/**
 * @param {string} src
 * @returns {unknown}
 */
export function readEdn(src) {
  const reader = new Reader(String(src));
  const value = reader.readValue();
  reader.skip();
  if (!reader.eof()) {
    throw new Error(`trailing EDN at offset ${reader.i}`);
  }
  return value;
}

/**
 * Unpack a Sente prefixed packed string (`-` unwrapped, `+` wrapped).
 * @param {string} prefixed
 * @returns {{ clj: unknown, cbUuid: unknown }}
 */
export function unpackSente(prefixed) {
  const s = String(prefixed ?? '');
  if (!s) throw new Error('empty Sente package');
  const wrapped = s.startsWith('+');
  const pstr = s.startsWith('+') || s.startsWith('-') ? s.slice(1) : s;
  const clj = readEdn(pstr);
  if (!wrapped) return { clj, cbUuid: null };
  if (!Array.isArray(clj)) return { clj, cbUuid: null };
  return { clj: clj[0], cbUuid: clj.length > 1 ? clj[1] : null };
}

export function isHandshake(clj) {
  return Array.isArray(clj) && clj[0] === 'chsk/handshake';
}
