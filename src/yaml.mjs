/**
 * A YAML subset parser — exactly as much as the OpenAPI blocks on docs.kie.ai
 * need. This package has zero dependencies, and pulling in a full YAML parser
 * for one format is not worth it.
 *
 * Supported: mappings, sequences, scalars (quoted ones included), block scalars
 * (| |- > >-), comments, empty values.
 * Not supported: anchors, tags, flow style {a: 1}, multi-document files.
 * On unsupported input the parser does not throw — it keeps the raw string.
 */

const RE_KEY = /^(-\s+)?([^\s:][^:]*?):(\s|$)/;
const BLOCK = /^[|>][-+]?\d*$/;

function unquote(raw) {
  const s = raw.trim();
  if (!s) return '';
  if ((s.startsWith("'") && s.endsWith("'") && s.length > 1)) return s.slice(1, -1).replace(/''/g, "'");
  if ((s.startsWith('"') && s.endsWith('"') && s.length > 1)) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
  }
  if (s === 'null' || s === '~') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^-?\d*\.\d+$/.test(s)) return Number(s);
  return s;
}

/** Strips a trailing comment — but not a '#' inside quotes. */
function stripComment(line) {
  let inS = false, inD = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS) inD = !inD;
    else if (c === '#' && !inS && !inD && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

export function parseYaml(text) {
  const raw = text.replace(/\r\n?/g, '\n').split('\n');

  // Pre-pass: index, indent and content of every significant line.
  const lines = [];
  for (let i = 0; i < raw.length; i++) {
    const noComment = stripComment(raw[i]);
    if (!noComment.trim()) continue;
    const indent = noComment.length - noComment.trimStart().length;
    lines.push({ indent, text: noComment.trimEnd(), i });
  }

  let pos = 0;

  function parseBlockScalar(indent, marker) {
    const keep = marker.includes('+');
    const fold = marker.startsWith('>');
    const parts = [];
    while (pos < lines.length && lines[pos].indent > indent) {
      parts.push(lines[pos].text.slice(indent + 2 <= lines[pos].indent ? indent + 2 : lines[pos].indent));
      pos++;
    }
    const joined = fold ? parts.join(' ') : parts.join('\n');
    return keep ? joined : joined.trimEnd();
  }

  function parseNode(indent) {
    if (pos >= lines.length || lines[pos].indent < indent) return null;

    // Sequence
    if (lines[pos].text.trimStart().startsWith('- ') || lines[pos].text.trim() === '-') {
      const arr = [];
      const seqIndent = lines[pos].indent;
      while (pos < lines.length && lines[pos].indent === seqIndent && /^-(\s|$)/.test(lines[pos].text.trim())) {
        const body = lines[pos].text.trim().slice(1).trim();
        if (!body) {
          pos++;
          arr.push(parseNode(seqIndent + 1));
          continue;
        }
        // "- key: value" — a mapping item that starts on the same line
        if (RE_KEY.test(body) && !/^['"]/.test(body)) {
          const virtualIndent = lines[pos].indent + 2;
          lines[pos] = { indent: virtualIndent, text: ' '.repeat(virtualIndent) + body, i: lines[pos].i };
          arr.push(parseNode(virtualIndent));
          continue;
        }
        if (BLOCK.test(body)) {
          const at = lines[pos].indent;
          pos++;
          arr.push(parseBlockScalar(at, body));
          continue;
        }
        arr.push(unquote(body));
        pos++;
      }
      return arr;
    }

    // Mapping
    const map = {};
    const mapIndent = lines[pos].indent;
    while (pos < lines.length && lines[pos].indent === mapIndent) {
      const line = lines[pos].text.trim();
      const m = line.match(/^([^:]+):(?:\s+(.*))?$/);
      if (!m) { pos++; continue; }

      const key = unquote(m[1]);
      const inline = (m[2] ?? '').trim();
      pos++;

      if (inline && BLOCK.test(inline)) {
        map[key] = parseBlockScalar(mapIndent, inline);
      } else if (inline) {
        map[key] = unquote(inline);
      } else if (pos < lines.length && lines[pos].indent > mapIndent) {
        map[key] = parseNode(lines[pos].indent);
      } else if (
        // A sequence at the same indent as its key is legal YAML
        pos < lines.length && lines[pos].indent === mapIndent && /^-(\s|$)/.test(lines[pos].text.trim())
      ) {
        map[key] = parseNode(mapIndent);
      } else {
        map[key] = null;
      }
    }
    return map;
  }

  try {
    return parseNode(lines.length ? lines[0].indent : 0);
  } catch {
    return null;
  }
}

/** Extracts the first ```yaml block from markdown. */
export function extractYamlBlock(markdown) {
  const m = markdown.match(/```ya?ml\n([\s\S]*?)```/);
  return m ? m[1] : null;
}
