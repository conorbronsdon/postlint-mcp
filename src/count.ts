/**
 * Counting primitives.
 *
 * Each platform measures a post in a different unit, and none of them is
 * `text.length`. A post is split into units (a link, a mention, or one grapheme
 * cluster), each priced by the platform's rule, and the length is their sum.
 * Keeping the units is what lets a failing check say where the limit falls.
 *
 *   - X: twitter-text decides what is a link (23 each) and what a character
 *     weighs. It is X's own library, so its answer is the one to match.
 *   - Bluesky: grapheme clusters, links in full, plus a UTF-8 byte cap.
 *   - Mastodon: grapheme clusters, but a link that starts with http:// or
 *     https:// is 23 and a remote mention costs only its username.
 *   - Threads: characters, except that an emoji costs its UTF-8 byte count.
 *   - LinkedIn and Discord: UTF-16 code units, JavaScript's `.length`.
 */

import twitter from "twitter-text";
import type { CountMode } from "./limits.js";

/** t.co rewrites every link to a fixed width. twitter-text v3 `transformedURLLength`. */
export const TCO_URL_LENGTH = 23;

/**
 * Mastodon bills every link at a fixed width too, and picked the same number.
 * `URL_PLACEHOLDER = 'x' * 23` in app/validators/status_length_validator.rb.
 */
export const MASTODON_URL_LENGTH = 23;

/**
 * A representative real link, used to price `[URL]`-style placeholders in a
 * draft. YouTube short links are the shortest thing actually posted, so this is
 * the conservative floor: a draft that passes with this may still fail with a
 * longer link, but a draft that fails here fails for real.
 *
 * Carried over from a private promo-linting script, which added it after
 * an X post measured 264 with `[URL]` in place and 282 once the link was filled
 * in — over the limit, and invisible until post time.
 */
export const PLACEHOLDER_STANDIN = "https://youtu.be/0Lh8GBhrwzk";

/** Draft link placeholders. Case-insensitive. */
const PLACEHOLDER_RE =
  /\[(?:URL|LINK|YOUTUBE URL|YOUTUBE LINK|EPISODE PAGE URL|EPISODE URL|SUBSTACK URL|CLIPS FOLDER URL|NEEDED[^\]]*)\]/gi;

/**
 * Resolve `[URL]`-style placeholders and report where each substitution landed,
 * and what it replaced, so those links can be flagged as estimated.
 */
function resolveWithSpans(text: string): { text: string; spans: [number, number, string][] } {
  const spans: [number, number, string][] = [];
  let out = "";
  let cursor = 0;
  PLACEHOLDER_RE.lastIndex = 0;
  for (let m = PLACEHOLDER_RE.exec(text); m; m = PLACEHOLDER_RE.exec(text)) {
    out += text.slice(cursor, m.index);
    spans.push([out.length, out.length + PLACEHOLDER_STANDIN.length, m[0]]);
    out += PLACEHOLDER_STANDIN;
    cursor = m.index + m[0].length;
  }
  return { text: out + text.slice(cursor), spans };
}

/**
 * The links Mastodon discounts: only those with an explicit scheme
 * (`extract_url_without_protocol: false` in StatusLengthValidator). It also
 * allows any non-space character in a path, where twitter-text stops at CJK, so
 * twitter-text validates the host and the path is re-read here.
 */
function mastodonUrls(text: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let cursor = 0;
  for (const { indices } of twitter.extractUrlsWithIndices(text, {
    extractUrlsWithoutProtocol: false,
  })) {
    const [start] = indices;
    if (start < cursor) continue;
    const head = /^https?:\/\/[^/?#\s]+(?=[/?])/i.exec(text.slice(start, indices[1]));
    cursor = head ? Math.max(indices[1], pathEnd(text, start + head[0].length)) : indices[1];
    out.push({ start, end: cursor });
  }
  return out;
}

/** Where a link's path ends: balanced parentheses stay in, sentence punctuation stays out. */
function pathEnd(text: string, from: number): number {
  let end = from;
  const open: number[] = [];
  for (; end < text.length && !/[\s<>]/.test(text[end]!); end++) {
    if (text[end] === "(") open.push(end);
    else if (text[end] === ")" && open.pop() === undefined) break;
  }
  if (open.length > 0) end = open[0]!;
  while (end > from && /[!*"'「」;:=,.$%[\]~&|?]/.test(text[end - 1]!)) end--;
  return end;
}

/**
 * Remote mentions, `@user@example.social`. Mirrors `Account::MENTION_RE`, whose
 * usernames may hold dots and hyphens between word characters.
 */
const REMOTE_MENTION_RE =
  /(?<![=/\p{L}\p{M}\p{N}_])@([a-z0-9_]+(?:[.-]+[a-z0-9_]+)*)@[\p{L}\p{M}\p{N}_]+(?:[.-]+[\p{L}\p{M}\p{N}_]+)*/giu;

let segmenter: Intl.Segmenter | undefined;

/**
 * Count extended grapheme clusters — Bluesky's unit.
 *
 * `Intl.Segmenter` implements UAX #29, so ZWJ sequences (👨‍👩‍👧‍👦), regional
 * indicator pairs (🇺🇸), skin-tone modifiers, and combining accents each count
 * as one. Node ships full ICU from 14 on; if a runtime has stripped it, this
 * throws rather than silently falling back to a code-point count that would
 * report a passing number for an over-limit post.
 */
export function graphemeLength(text: string): number {
  let n = 0;
  for (const _ of getSegmenter().segment(text)) n++;
  return n;
}

function getSegmenter(): Intl.Segmenter {
  if (typeof Intl.Segmenter !== "function") {
    throw new Error(
      "Intl.Segmenter is unavailable, so grapheme counts cannot be computed. Run on Node 18+ with full ICU (the default build).",
    );
  }
  return (segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" }));
}

/** A cluster that renders as an emoji by default, or is told to by U+FE0F or a keycap mark. */
const EMOJI = /\p{Emoji_Presentation}|\p{Emoji}\uFE0F|[0-9#*]\u20E3/u;

/** One whole emoji, sequences included. Built from a string because the compile target predates `v`. */
const WHOLE_EMOJI = new RegExp("^\\p{RGI_Emoji}$", "v");

/** What one grapheme cluster costs. Links and mentions are priced before this. */
function clusterCost(cluster: string, mode: CountMode): number {
  switch (mode) {
    case "x":
      if (/^[ -~\n]$/.test(cluster)) return 1;
      // X's docs price every emoji at 2. twitter-text's own emoji list stops at
      // 2018, so it would bill a newer sequence once per part.
      if (WHOLE_EMOJI.test(cluster)) return 2;
      // Anything else is weighed per code point: a Hindi or Thai cluster bills
      // every vowel sign, not one character for the whole cluster.
      return twitter.parseTweet(cluster).weightedLength;
    case "grapheme":
    case "mastodon":
      return 1;
    case "threads":
      return EMOJI.test(cluster) ? byteLength(cluster) : cluster.length;
    case "plain":
      // LinkedIn and Discord publish no counting rule. UTF-16 units are the
      // conservative choice: an emoji costs at least as much as it would in
      // code points, so a post that passes here passes either way.
      return cluster.length;
  }
}

export interface Unit {
  /** As written in the post, so a placeholder reads `[URL]` and not its stand-in. */
  text: string;
  /** What it costs in the platform's unit. */
  cost: number;
  /** UTF-8 bytes it adds to the published text. */
  bytes: number;
  kind: "url" | "mention" | "emoji" | "text";
  /** A link that came from a `[URL]`-style placeholder, so its price is an estimate. */
  placeholder?: boolean;
}

/** Split a post into priced units. Their costs sum to the length the platform sees. */
export function toUnits(text: string, mode: CountMode): Unit[] {
  // X normalizes to NFC before counting, so a decomposed "é" bills 1, not 2.
  const { text: resolved, spans } = resolveWithSpans(mode === "x" ? text.normalize("NFC") : text);

  const urlCost = (url: string) =>
    mode === "x"
      ? TCO_URL_LENGTH
      : mode === "mastodon"
        ? MASTODON_URL_LENGTH
        : mode === "grapheme"
          ? graphemeLength(url)
          : url.length;

  const found: { start: number; end: number; cost: number; kind: Unit["kind"] }[] = (
    mode === "mastodon"
      ? mastodonUrls(resolved)
      : twitter
          .extractUrlsWithIndices(resolved)
          .map(({ url, indices: [start] }) => ({ start, end: start + url.length }))
  ).map((u) => ({ ...u, cost: urlCost(resolved.slice(u.start, u.end)), kind: "url" }));
  if (mode === "mastodon") {
    for (const m of resolved.matchAll(REMOTE_MENTION_RE)) {
      found.push({
        start: m.index,
        end: m.index + m[0].length,
        cost: 1 + m[1]!.length,
        kind: "mention",
      });
    }
    found.sort((a, b) => a.start - b.start);
  }

  const units: Unit[] = [];
  const pushClusters = (part: string) => {
    for (const { segment } of getSegmenter().segment(part)) {
      units.push({
        text: segment,
        cost: clusterCost(segment, mode),
        bytes: byteLength(segment),
        kind: EMOJI.test(segment) ? "emoji" : "text",
      });
    }
  };

  let cursor = 0;
  for (const { start, end, cost, kind } of found) {
    if (start < cursor) continue; // Overlaps a link already taken.
    pushClusters(resolved.slice(cursor, start));
    const raw = resolved.slice(start, end);
    const span = spans.find(([a, b]) => start >= a && start < b);
    units.push({
      text: span ? raw.replace(PLACEHOLDER_STANDIN, span[2]) : raw,
      cost,
      bytes: byteLength(raw),
      kind,
      ...(span ? { placeholder: true } : {}),
    });
    cursor = end;
  }
  pushClusters(resolved.slice(cursor));
  return units;
}

/** UTF-8 byte length. Bluesky enforces one on the record as well as a grapheme cap. */
export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * The text the Bluesky app would post. Its composer replaces each http(s) link
 * with the host plus at most 16 characters of path, then checks the limit and
 * submits the shortened text; the full address survives in the link facet. A
 * post sent through the API is not shortened. Mirrors `shortenLinks` and `toShortUrl` in
 * bluesky-social/social-app and the link detection in @bsky/sdk, which finds a
 * link only at the start of the text or after whitespace or "(".
 */
export function blueskyAppText(text: string): string {
  return resolveWithSpans(text).text.replace(/(^|[\s(])(https?:\/\/\S+)/g, (_m, before, match) => {
    let url: string = match.replace(/[.,;:!?]$/, "");
    if (url.endsWith(")") && !url.includes("(")) url = url.slice(0, -1);
    return before + shortenForBluesky(url) + match.slice(url.length);
  });
}

function shortenForBluesky(url: string): string {
  try {
    const { host, pathname, search, hash } = new URL(url);
    const path = (pathname === "/" ? "" : pathname) + search + hash;
    return host + (path.length > 15 ? path.slice(0, 13) + "..." : path);
  } catch {
    return url;
  }
}
