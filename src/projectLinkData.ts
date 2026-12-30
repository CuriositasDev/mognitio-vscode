import {createHash} from 'node:crypto';

export interface SourcePoint {line: number; character: number}
export interface SourceSpan {start: SourcePoint; end: SourcePoint; selected: string}
export interface CompilerLocation {
  file: string; line: number; column: number; start: number; end: number;
  phase: string; message: string; related: boolean; span: SourceSpan;
}
export const digest = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

/** The CLI's one_line representation; never interpret reported paths as URIs. */
export function compilerEscape(value: string): string {
  return Array.from(value, c => c === '\\' ? '\\\\' : c === '\n' ? '\\n' : c === '\r' ? '\\r' :
    c.codePointAt(0)! < 32 || [127, 0x2028, 0x2029].includes(c.codePointAt(0)!) ?
      '\\u' + c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0') : c).join('');
}

function unescapeMessage(value: string): string | undefined {
  let result = '';
  for (let i = 0; i < value.length; i++) {
    if (value[i] !== '\\') {result += value[i]; continue;}
    const c = value[++i];
    if (c === '\\') result += '\\';
    else if (c === 'n') result += '\n';
    else if (c === 'r') result += '\r';
    else if (c === 'u' && /^[0-9A-F]{4}$/.test(value.slice(i + 1, i + 5))) {
      result += String.fromCharCode(parseInt(value.slice(i + 1, i + 5), 16)); i += 4;
    } else return undefined;
  }
  return compilerEscape(result) === value ? result : undefined;
}

/** Match byte boundaries and scalar coordinates before producing editor positions. */
export function sourceSpan(bytes: Buffer, start: number, end: number, line: number, column: number): SourceSpan | undefined {
  if (![start, end, line, column].every(Number.isSafeInteger) || start < 0 || end < start ||
      end > bytes.length || line < 1 || column < 1) return undefined;
  let text: string;
  try {text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);} catch {return undefined;}
  const bom = text.startsWith('\uFEFF');
  const boundaries = new Map<number, {point: SourcePoint; line: number; column: number; offset: number}>();
  let byte = 0, scalarLine = 1, scalarColumn = 1, editorLine = 0, character = 0, offset = 0;
  const mark = () => {
    if (byte === start || byte === end) boundaries.set(byte,
      {point: {line: editorLine, character}, line: scalarLine, column: scalarColumn, offset});
  };
  mark();
  for (const c of text) {
    if (byte > end) break;
    const size = Buffer.byteLength(c);
    if (c === '\n' && offset > 0 && text[offset - 1] === '\r') {
      boundaries.delete(byte);
      scalarLine++; scalarColumn = 1; editorLine++; character = 0;
    } else if (c === '\n') {
      scalarLine++; scalarColumn = 1; editorLine++; character = 0;
    } else if (c === '\r' && text[offset + 1] === '\n') {
      scalarColumn++;
    } else if (c === '\r') {
      scalarColumn++; editorLine++; character = 0;
    } else {
      scalarColumn++;
      if (!(bom && offset === 0)) character += c.length;
    }
    byte += size; offset += c.length; mark();
  }
  if (bom) boundaries.delete(0);
  const a = boundaries.get(start), b = boundaries.get(end);
  if (!a || !b || a.line !== line || a.column !== column) return undefined;
  if (start !== end && a.point.line === b.point.line && a.point.character === b.point.character) return undefined;
  return {start: a.point, end: b.point, selected: text.slice(a.offset, b.offset)};
}

/** Only the exact, complete raw CLI diagnostic group is accepted. */
export function parseCompilerDiagnostics(stderr: string, inputs: ReadonlyMap<string, Buffer>): CompilerLocation[] {
  if (!stderr.startsWith('mgn: ') || !stderr.endsWith('\n') || /[\x00-\x09\x0b-\x1f\x7f\u2028\u2029]/u.test(stderr)) return [];
  const lines = stderr.slice(5, -1).split('\n');
  const result: CompilerLocation[] = [];
  let phase: string | undefined;
  for (let index = 0; index < lines.length; index++) {
    const matches: CompilerLocation[] = [];
    for (const [file, bytes] of inputs) {
      if (!file.startsWith('src/') || !file.endsWith('.mgn') ||
          file.split('/').some(p => !p || p === '.' || p === '..') || (process.platform === 'win32' && file.includes('\\'))) continue;
      const prefix = compilerEscape(file) + ':';
      if (!lines[index].startsWith(prefix)) continue;
      const match = /^(0|[1-9][0-9]*):(0|[1-9][0-9]*): (source|lex|parse|semantic|type): (.*) \[bytes (0|[1-9][0-9]*),(0|[1-9][0-9]*)\)$/u.exec(lines[index].slice(prefix.length));
      if (!match || (phase && phase !== match[3])) continue;
      const [, l, c, kind, message, a, b] = match;
      const decoded = unescapeMessage(message);
      if (decoded === undefined) continue;
      const span = sourceSpan(bytes, Number(a), Number(b), Number(l), Number(c));
      if (span) matches.push({file, line: Number(l), column: Number(c), start: Number(a), end: Number(b),
        phase: kind, message: decoded, related: index > 0, span});
    }
    // Invalid related positions must not discard a valid main diagnostic.
    if (matches.length > 1 || (index === 0 && matches.length !== 1)) return [];
    if (matches.length === 1) {result.push(matches[0]); phase ??= matches[0].phase;}
    else {
      // A related line must still have the exact compiler syntax, even if it cannot be selected.
      if (!/^.+:[1-9][0-9]*:[1-9][0-9]*: (source|lex|parse|semantic|type): .* \[bytes [0-9]+,[0-9]+\)$/u.test(lines[index])) return [];
    }
  }
  return result;
}

export interface DisplayFragment {text: string; startIndex: number; length: number; cells: number}
export function visible(value: string): string {
  return Array.from(value, c => /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(c) ?
    '\\u{' + c.codePointAt(0)!.toString(16) + '}' : c).join('');
}
export function cells(value: string): number {
  return Array.from(value, c => /^[\x20-\x7e]$/.test(c) ? 1 : 2).reduce((a, b) => a + b, 0);
}

/** Bound UTF-16 length and conservative terminal width independently. */
export function fragments(prefix: string, value: string, cols: number): {ascii: boolean; rows: DisplayFragment[]} {
  const safe = visible(value);
  const digits = Math.max(1, safe.length.toString(36).length);
  const ascii = cols - 2 < prefix.length + digits + 5;
  const tokens: string[] = ascii ?
    Array.from(safe, c => /^[\x21-\x7e]$/.test(c) && c !== '\\' ? c : '\\u{' + c.codePointAt(0)!.toString(16) + '}') :
    Array.from(new Intl.Segmenter('en', {granularity: 'grapheme'}).segment(safe), s => s.segment);
  const rows: DisplayFragment[] = [];
  let part = '', number = 0;
  const label = () => prefix + (++number).toString(36) + (ascii ? ':' : ' ');
  let head = label();
  const fits = (v: string) => head.length + v.length + 2 <= (ascii ? 959 : 960) &&
    (ascii || cells(head) + cells(v) + 2 <= cols - 2);
  const flush = () => {
    let text = head + '[' + part + ']';
    if (ascii && cols > 1 && text.length % cols === cols - 1) text += ']';
    rows.push({text, startIndex: head.length, length: text.length - head.length, cells: cells(text)});
    part = ''; head = label();
  };
  for (const token of tokens) {
    if (fits(part + token)) {part += token; continue;}
    if (part) flush();
    if (fits(token)) {part = token; continue;}
    // An oversized grapheme is split only at scalar boundaries.
    for (const scalar of Array.from(token)) {
      if (!fits(part + scalar) && part) flush();
      part += scalar;
    }
  }
  flush();
  return {ascii, rows};
}
