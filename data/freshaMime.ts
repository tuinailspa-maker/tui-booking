export type DecodedEmail = {
  from: string;
  subject: string;
  date: string;
  text: string;
  html: string;
  /** First text/calendar (.ics) part, including attachments. */
  calendar: string;
  decoded: boolean;
  parts: string[];
};

type MimePart = { headers: Record<string, string>; body: string };

const HEADER_BLOCK = /^(?:[A-Za-z][A-Za-z0-9-]*:[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*\r?\n)+\r?\n/;

export function looksLikeMime(value: string) {
  return HEADER_BLOCK.test(value.slice(0, 20_000)) && /^(?:content-type|mime-version|from|subject|received|delivered-to|return-path)\s*:/im.test(value.slice(0, 20_000));
}

function splitHeaders(value: string): MimePart {
  const separator = value.search(/\r?\n\r?\n/);
  const head = separator === -1 ? value : value.slice(0, separator);
  const body = separator === -1 ? "" : value.slice(separator).replace(/^\r?\n\r?\n/, "");
  const headers: Record<string, string> = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const index = line.indexOf(":");
    if (index <= 0) continue;
    const key = line.slice(0, index).trim().toLowerCase();
    if (!(key in headers)) headers[key] = line.slice(index + 1).trim();
  }
  return { headers, body };
}

function headerParam(header: string | undefined, name: string) {
  const match = header?.match(new RegExp(`${name}\\s*=\\s*(?:"([^"]+)"|([^;\\s]+))`, "i"));
  return match?.[1] ?? match?.[2] ?? null;
}

function bytesToString(bytes: Uint8Array, charset: string | null) {
  const label = (charset ?? "utf-8").toLowerCase();
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function quotedPrintableBytes(value: string, headerMode = false) {
  const source = (headerMode ? value.replace(/_/g, " ") : value).replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const hex = source.slice(index + 1, index + 3);
    if (char === "=" && /^[0-9A-F]{2}$/i.test(hex)) {
      bytes.push(parseInt(hex, 16));
      index += 2;
    } else {
      bytes.push(...new TextEncoder().encode(char));
    }
  }
  return new Uint8Array(bytes);
}

function decodeTransfer(body: string, encoding: string | undefined, charset: string | null) {
  const kind = encoding?.trim().toLowerCase();
  if (kind === "base64") return bytesToString(Buffer.from(body.replace(/\s+/g, ""), "base64"), charset);
  if (kind === "quoted-printable") return bytesToString(quotedPrintableBytes(body), charset);
  return body;
}

/**
 * Forwarders (Cloudflare Email Workers, some Gmail exports) sometimes pass a quoted-printable body as
 * plain text: "=3D", "=C3=A9", soft line breaks "=\n". Decode it only when those markers are present.
 */
export function decodeLooseQuotedPrintable(value: string) {
  const softBreaks = (value.match(/=\r?\n/g) ?? []).length;
  const escapes = (value.match(/=[0-9A-F]{2}/g) ?? []).length;
  if (softBreaks < 2 && !(escapes >= 3 && /=(?:3D|20|C2|C3|E2)/.test(value))) return value;
  return bytesToString(quotedPrintableBytes(value), "utf-8");
}

export function decodeEncodedWords(value: string) {
  return value
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_match, charset: string, kind: string, text: string) => {
      try {
        const bytes = kind.toUpperCase() === "B" ? Buffer.from(text, "base64") : quotedPrintableBytes(text, true);
        return bytesToString(bytes, charset);
      } catch {
        return text;
      }
    });
}

function walk(part: MimePart, found: { text: string[]; html: string[]; calendar: string[]; types: string[] }, depth = 0) {
  if (depth > 6) return;
  const contentType = part.headers["content-type"] ?? "text/plain";
  const mediaType = contentType.split(";")[0].trim().toLowerCase();
  found.types.push(mediaType);
  if (mediaType.startsWith("multipart/")) {
    const boundary = headerParam(contentType, "boundary");
    if (!boundary) return;
    const escaped = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // chunks[0] is the preamble ("This is a multi-part message…"); a chunk starting with "--" is the epilogue.
    const chunks = part.body.split(new RegExp(`(?:^|\\r?\\n)--${escaped}`));
    for (const chunk of chunks.slice(1)) {
      if (chunk.startsWith("--")) break;
      const section = chunk.replace(/^[ \t]*\r?\n/, "");
      if (!section.trim()) continue;
      walk(splitHeaders(section), found, depth + 1);
    }
    return;
  }
  if (mediaType === "message/rfc822") {
    walk(splitHeaders(decodeTransfer(part.body, part.headers["content-transfer-encoding"], null)), found, depth + 1);
    return;
  }
  const disposition = part.headers["content-disposition"] ?? "";
  const fileName = headerParam(disposition, "filename") ?? headerParam(contentType, "name") ?? "";
  if (mediaType === "text/calendar" || mediaType === "application/ics" || /\.ics$/i.test(fileName)) {
    found.calendar.push(decodeTransfer(part.body, part.headers["content-transfer-encoding"], headerParam(contentType, "charset")));
    return;
  }
  if (/attachment/i.test(disposition)) return;
  const decoded = decodeTransfer(part.body, part.headers["content-transfer-encoding"], headerParam(contentType, "charset"));
  if (mediaType === "text/html") found.html.push(decoded);
  else if (mediaType === "text/plain") found.text.push(decoded);
}

export function decodeMimeEmail(raw: string): DecodedEmail {
  const root = splitHeaders(raw.replace(/^\uFEFF/, ""));
  const found = { text: [] as string[], html: [] as string[], calendar: [] as string[], types: [] as string[] };
  walk(root, found);
  return {
    from: decodeEncodedWords(root.headers.from ?? ""),
    subject: decodeEncodedWords(root.headers.subject ?? ""),
    date: (root.headers.date ?? "").trim(),
    text: found.text.join("\n").trim(),
    html: found.html.join("\n").trim(),
    calendar: found.calendar.find((part) => /BEGIN:VEVENT/i.test(part))?.trim() ?? "",
    decoded: found.text.length > 0 || found.html.length > 0 || found.calendar.length > 0,
    parts: found.types,
  };
}
