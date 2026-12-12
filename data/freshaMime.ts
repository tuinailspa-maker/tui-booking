export type DecodedMimeEmail = {
  isMime: boolean;
  subject: string;
  innerSubjects: string[];
  textParts: string[];
  htmlParts: string[];
};

type HeaderMap = Map<string, string>;

const MAX_MIME_DEPTH = 8;

function decodeBytes(bytes: Uint8Array, charset: string | undefined) {
  const label = (charset || "utf-8").trim().replace(/^["']|["']$/g, "").toLowerCase();
  try {
    return new TextDecoder(label, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

export function decodeQuotedPrintable(input: string, charset?: string) {
  const unfolded = input.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let index = 0; index < unfolded.length; index += 1) {
    const char = unfolded[index];
    const hex = unfolded.slice(index + 1, index + 3);
    if (char === "=" && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
      continue;
    }
    const code = char.charCodeAt(0);
    if (code < 0x80) bytes.push(code);
    else bytes.push(...Buffer.from(char, "utf8"));
  }
  return decodeBytes(Uint8Array.from(bytes), charset);
}

function decodeBase64(input: string, charset?: string) {
  const compact = input.replace(/[^A-Za-z0-9+/=_-]/g, "");
  return decodeBytes(Buffer.from(compact, "base64"), charset);
}

export function looksQuotedPrintable(value: string) {
  if (/=\r?\n/.test(value) && /=[0-9A-F]{2}/.test(value)) return true;
  return (value.match(/=(?:3D|20|0A|0D|09|E2|C2|C3|5B|5D)/g)?.length ?? 0) >= 3;
}

export function decodeEncodedWords(value: string) {
  return value
    .replace(/(=\?[^?]+\?[BbQq]\?[^?]*\?=)\s+(?==\?[^?]+\?[BbQq]\?)/g, "$1")
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_match, charset: string, encoding: string, text: string) => {
      try {
        if (encoding.toUpperCase() === "B") return decodeBase64(text, charset);
        return decodeQuotedPrintable(text.replace(/_/g, " "), charset);
      } catch {
        return text;
      }
    });
}

function splitHeaderBlock(raw: string): { headers: HeaderMap; body: string; headerCount: number } {
  const normalized = raw.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const headers: HeaderMap = new Map();
  let current: string | null = null;
  let headerCount = 0;
  let index = 0;
  for (; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "") {
      index += 1;
      break;
    }
    if (/^[ \t]/.test(line) && current) {
      headers.set(current, `${headers.get(current) ?? ""} ${line.trim()}`);
      continue;
    }
    const match = line.match(/^([A-Za-z0-9][A-Za-z0-9-]*)\s*:\s?(.*)$/);
    if (!match) {
      return { headers: new Map(), body: normalized, headerCount: 0 };
    }
    current = match[1].toLowerCase();
    headerCount += 1;
    headers.set(current, headers.has(current) && current !== "subject" ? `${headers.get(current)}, ${match[2]}` : match[2]);
  }
  return { headers, body: lines.slice(index).join("\n"), headerCount };
}

function headerParam(value: string | undefined, name: string) {
  if (!value) return undefined;
  const pattern = new RegExp(`(?:^|;)\\s*${name}\\*?\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i");
  const match = value.match(pattern);
  const result = match?.[1] ?? match?.[2];
  return result?.replace(/^utf-8''/i, "");
}

function decodeTransfer(body: string, encoding: string | undefined, charset: string | undefined) {
  const mode = encoding?.trim().toLowerCase() ?? "";
  if (mode === "base64") return decodeBase64(body, charset);
  if (mode === "quoted-printable") return decodeQuotedPrintable(body, charset);
  if (!mode && looksQuotedPrintable(body)) return decodeQuotedPrintable(body, charset);
  return body;
}

function walkPart(raw: string, result: DecodedMimeEmail, depth: number) {
  if (depth > MAX_MIME_DEPTH) return;
  const { headers, body } = splitHeaderBlock(raw);
  const contentType = headers.get("content-type") ?? "text/plain";
  const mediaType = contentType.split(";")[0].trim().toLowerCase();
  const charset = headerParam(contentType, "charset");
  const encoding = headers.get("content-transfer-encoding");
  const disposition = headers.get("content-disposition")?.toLowerCase() ?? "";

  if (mediaType.startsWith("multipart/")) {
    const boundary = headerParam(contentType, "boundary");
    if (!boundary) return;
    const escaped = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sections = body.split(new RegExp(`^--${escaped}(?:--)?[ \\t]*$`, "m"));
    for (const section of sections.slice(1)) {
      const trimmed = section.replace(/^\n/, "");
      if (trimmed.trim()) walkPart(trimmed, result, depth + 1);
    }
    return;
  }

  if (mediaType === "message/rfc822") {
    const inner = decodeTransfer(body, encoding, charset);
    const innerHeaders = splitHeaderBlock(inner).headers;
    const innerSubject = innerHeaders.get("subject");
    if (innerSubject) result.innerSubjects.push(decodeEncodedWords(innerSubject).trim());
    walkPart(inner, result, depth + 1);
    return;
  }

  if (disposition.startsWith("attachment")) return;
  if (mediaType === "text/plain") result.textParts.push(decodeTransfer(body, encoding, charset));
  else if (mediaType === "text/html") result.htmlParts.push(decodeTransfer(body, encoding, charset));
}

export function looksLikeMime(raw: string) {
  const head = raw.replace(/\r\n?/g, "\n").split("\n\n", 1)[0] ?? "";
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\s*:/.test(head)) return false;
  return /^(?:mime-version|content-type|content-transfer-encoding)\s*:/im.test(head)
    || (/^from\s*:/im.test(head) && /^(?:subject|to|date)\s*:/im.test(head));
}

export function decodeMimeEmail(raw: string): DecodedMimeEmail {
  const result: DecodedMimeEmail = { isMime: false, subject: "", innerSubjects: [], textParts: [], htmlParts: [] };
  if (!raw || !looksLikeMime(raw)) return result;
  const { headers, headerCount } = splitHeaderBlock(raw);
  if (headerCount === 0) return result;
  result.isMime = true;
  result.subject = decodeEncodedWords(headers.get("subject") ?? "").trim();
  walkPart(raw, result, 0);
  return result;
}
