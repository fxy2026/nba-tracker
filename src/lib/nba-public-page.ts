// The only recognized source is an inert, uniquely identified JSON tag.
// Keep the byte limits here so the list and box readers reject oversized pages alike.
export const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript"]);

function endOfTag(html: string, from: number): number {
  let quote: string | null = null;
  for (let i = from; i < html.length; i++) {
    const char = html[i];
    if (quote) { if (char === quote) quote = null; }
    else if (char === '"' || char === "'") quote = char;
    else if (char === ">") return i;
  }
  return -1;
}

/** Read only the uniquely identified inert script. Skip comments, attributes,
 * raw-text elements and template contents. No DOM, script evaluation, or I/O. */
export function nextDataScript(html: string): string | null {
  if (typeof html !== "string" || html.length > MAX_HTML_BYTES || Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES) return null;
  const opener = /<(\/?)([a-z][\w:-]*)(?=[\s/>])/iy;
  let payload: string | null = null, templateDepth = 0, pos = 0;
  while (pos < html.length) {
    const start = html.indexOf("<", pos);
    if (start < 0) break;
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      if (end < 0) return null;
      pos = end + 3;
      continue;
    }
    if (html.startsWith("<!", start) || html.startsWith("<?", start)) {
      const end = endOfTag(html, start + 2);
      if (end < 0) return null;
      pos = end + 1;
      continue;
    }
    opener.lastIndex = start;
    const open = opener.exec(html);
    if (!open) { pos = start + 1; continue; }
    const [, closing, name] = open, tag = name.toLowerCase(), attrsStart = opener.lastIndex;
    const end = endOfTag(html, attrsStart);
    if (end < 0) return null;
    pos = end + 1;
    if (tag === "template") templateDepth = Math.max(0, templateDepth + (closing ? -1 : 1));
    if (closing) continue;
    if (tag === "plaintext") break;
    if (!RAW_TEXT.has(tag)) continue;
    const close = new RegExp(`</${tag}\\s*>`, "ig");
    close.lastIndex = pos;
    const terminator = close.exec(html);
    if (!terminator) return null;
    if (tag === "script" && templateDepth === 0) {
      const attrs = Array.from(html.slice(attrsStart, end).matchAll(/([^\s/>=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g),
        ([, name, double, single, unquoted]) => [name.toLowerCase(), double ?? single ?? unquoted]);
      const ids = attrs.filter(([name]) => name === "id");
      if (ids.some(([, value]) => value === "__NEXT_DATA__")) {
        const types = attrs.filter(([name]) => name === "type");
        if (payload !== null || ids.length !== 1 || types.length !== 1 || types[0][1] !== "application/json" ||
          attrs.some(([name]) => name === "src")) return null;
        const json = html.slice(pos, terminator.index);
        if (Buffer.byteLength(json, "utf8") > MAX_PAYLOAD_BYTES) return null;
        payload = json;
      }
    }
    pos = close.lastIndex;
  }
  return payload;
}

/** JSON.parse accepts duplicate keys. Refuse that ambiguity before validating
 * the fields. JSON grammar has already been checked by the built-in parser. */
export function hasUniqueKeys(json: string): boolean {
  const containers: Array<Set<string> | null> = [];
  const tokens = /"(?:[^"\\\u0000-\u001f]|\\[^])*"|[{}\[\]]/g;
  for (const match of json.matchAll(tokens)) {
    const token = match[0];
    if (token === "{" || token === "[") {
      if (containers.length >= 128) return false;
      containers.push(token === "{" ? new Set() : null);
    } else if (token === "}" || token === "]") containers.pop();
    else {
      const keys = containers.at(-1);
      if (!keys) continue;
      let next = match.index + token.length;
      while (" \t\r\n".includes(json[next] ?? "\0")) next++;
      if (json[next] !== ":") continue;
      const key = JSON.parse(token) as string;
      if (keys.has(key)) return false;
      keys.add(key);
    }
  }
  return true;
}
