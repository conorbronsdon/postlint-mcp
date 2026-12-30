/**
 * The check itself: text plus a platform in, a verdict plus the arithmetic out.
 *
 * The arithmetic is the point. "308 / 280, over by 28" is not actionable on its
 * own; "3 URLs cost 69 of your 280" tells you which sentence to cut.
 */

import {
  MASTODON_URL_LENGTH,
  PLACEHOLDER_STANDIN,
  TCO_URL_LENGTH,
  blueskyAppText,
  byteLength,
  graphemeLength,
  toUnits,
  type Unit,
} from "./count.js";
import type { Platform } from "./limits.js";

export interface CheckResult {
  platform: string;
  limit: number;
  unit: string;
  length: number;
  over: boolean;
  /** Headroom left against `limit`. Negative when over it. */
  remaining: number;
  /**
   * Only when over: the last stretch of the post that still fits. Everything
   * after it is past the limit. A position to edit around, not a suggested cut.
   */
  fitsThrough?: string;
  /** What drove the count, in plain arithmetic. Only entries that apply. */
  drivers: string[];
  /** Non-fatal: truncation points, secondary caps, estimated placeholder pricing. */
  warnings: string[];
}

/**
 * Platforms strip leading and trailing whitespace before enforcing the limit,
 * so counting it would fail a post that would actually go through.
 */
function normalize(text: string): string {
  return text.trim();
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "3 URLs counted as 23 each = 69", or "1 URL counted as 23" for a single link. */
const urlLine = (n: number, each: number, total: number) =>
  n === 1
    ? `1 URL counted as ${each}`
    : `${n} URLs counted as ${each} each = ${total}`;

/**
 * The characters left after the special cases. Only called "other" when there
 * were special cases to be other than, and dropped entirely when it is zero —
 * "0 other characters" is noise in a response an agent pays for.
 */
const remainderLine = (n: number, word: string, hasOthers: boolean) =>
  n === 0 ? "" : plural(n, hasOthers ? `other ${word}` : word);

/** How much of the fitting text to quote. Enough to find the spot in the post. */
const CONTEXT_CHARS = 40;

/** The tail of the text that fits, given the caps every platform rule reduces to. */
function lastFitting(units: Unit[], limit: number, byteLimit: number): string {
  let cost = 0;
  let bytes = 0;
  let end = 0;
  for (; end < units.length; end++) {
    cost += units[end]!.cost;
    bytes += units[end]!.bytes;
    if (cost > limit || bytes > byteLimit) break;
  }
  let start = end;
  let shown = 0;
  while (start > 0 && shown < CONTEXT_CHARS) shown += units[--start]!.text.length;
  return units.slice(start, end).map((u) => u.text).join("");
}

const sum = (units: Unit[], key: "cost" | "bytes") => units.reduce((n, u) => n + u[key], 0);

export function checkPost(text: string, platform: Platform): CheckResult {
  const units = toUnits(normalize(text), platform.mode);
  const urls = units.filter((u) => u.kind === "url");
  const length = sum(units, "cost");
  const urlCost = sum(urls, "cost");
  const drivers: string[] = [];
  const warnings: string[] = [];
  let overBytes = false;

  switch (platform.mode) {
    case "x": {
      let heavy = 0;
      for (const u of units) {
        if (u.kind === "url") continue;
        // An emoji is one unit of 2. Otherwise each code point is 1 or 2, so
        // the cost above one apiece is the number that billed double.
        heavy += u.kind === "emoji" ? Math.floor(u.cost / 2) : u.cost - [...u.text].length;
      }
      if (urls.length > 0) drivers.push(urlLine(urls.length, TCO_URL_LENGTH, urlCost));
      if (heavy > 0) {
        drivers.push(
          heavy === 1
            ? "1 non-Latin character (CJK, Hangul, or emoji) counted as 2"
            : `${heavy} non-Latin characters (CJK, Hangul, or emoji) counted as 2 each = ${heavy * 2}`,
        );
      }
      const light = remainderLine(
        length - urlCost - heavy * 2,
        "character",
        urls.length > 0 || heavy > 0,
      );
      if (light) drivers.push(`${light} counted as 1 each`);
      break;
    }

    case "grapheme": {
      const codeUnits = units.reduce(
        (n, u) => n + (u.kind === "url" ? u.cost : u.text.length),
        0,
      );
      if (codeUnits !== length) {
        drivers.push(
          `${codeUnits} UTF-16 code units collapse to ${length} graphemes (emoji sequences, flags, and combining marks each count as 1)`,
        );
      }
      if (urls.length > 0) {
        drivers.push(
          `${plural(urls.length, "URL")} counted in full = ${urlCost}, as for any post sent through the API`,
        );
      }
      // The collapse line above already states the total, so the remainder is
      // only worth printing when links took a share of it.
      if (urls.length > 0) {
        drivers.push(remainderLine(length - urlCost, "grapheme", true));
      } else if (drivers.length === 0) {
        drivers.push(plural(length, "grapheme"));
      }
      break;
    }

    case "mastodon": {
      if (urls.length > 0) drivers.push(urlLine(urls.length, MASTODON_URL_LENGTH, urlCost));
      const mentions = units.filter((u) => u.kind === "mention").length;
      if (mentions > 0) {
        drivers.push(
          `${plural(mentions, "remote mention")} counted as the username only, domain free`,
        );
      }
      drivers.push(remainderLine(length - urlCost, "grapheme", urls.length > 0 || mentions > 0));
      warnings.push(
        "500 is the default only. Each instance sets its own — read configuration.statuses.max_characters from the target server's /api/v2/instance.",
      );
      warnings.push(
        "A content warning counts toward the same limit. This check covers the post body alone.",
      );
      break;
    }

    case "threads":
    case "plain": {
      if (urls.length > 0) drivers.push(`${plural(urls.length, "URL")} counted in full = ${urlCost}`);
      const emoji = platform.mode === "threads" ? units.filter((u) => u.kind === "emoji") : [];
      const emojiCost = sum(emoji, "cost");
      if (emoji.length > 0) {
        drivers.push(`${emoji.length} emoji counted as UTF-8 bytes = ${emojiCost}`);
      }
      drivers.push(
        remainderLine(length - urlCost - emojiCost, "character", urls.length > 0 || emoji.length > 0),
      );
      break;
    }
  }

  if (platform.secondary) {
    const bytes = sum(units, "bytes");
    const cap = platform.secondary;
    overBytes = bytes > cap.limit;
    if (overBytes) {
      // A driver, not a warning: the platform rejects the post on this alone,
      // and check_post_all carries only drivers.
      drivers.push(
        `Over the ${cap.name} cap: ${bytes} of ${cap.limit} ${cap.unit}, so cut at least ${bytes - cap.limit} bytes`,
      );
    }
  }

  const over = length > platform.limit || overBytes;

  if (over && platform.id === "bluesky") {
    // A driver so check_post_all carries it. The verdict stays the API's: the
    // app is a client that can change, and this server cannot tell which one
    // will send the post.
    const inApp = blueskyAppText(normalize(text));
    const appLength = graphemeLength(inApp);
    if (appLength < length) {
      const appOver =
        appLength > platform.limit || byteLength(inApp) > (platform.secondary?.limit ?? Infinity);
      drivers.push(
        `The Bluesky app shortens links before it counts, to about ${appLength} here, so posting from the app ${appOver ? "would still be over" : "may fit"}`,
      );
    }
  }

  const estimated = urls.filter((u) => u.placeholder).length;
  if (estimated > 0) {
    warnings.push(
      `${estimated} link placeholder${estimated === 1 ? " was" : "s were"} priced as a ${PLACEHOLDER_STANDIN.length}-character link. A longer real URL raises the count everywhere except X and Mastodon, where links are a flat 23.`,
    );
  }

  if (platform.truncatesAt !== undefined && length > platform.truncatesAt) {
    warnings.push(
      `Roughly the first ${platform.truncatesAt} characters show before "see more"; the rest needs a click. LinkedIn cuts by line count, not character count, so treat this as approximate.`,
    );
  }

  return {
    platform: platform.id,
    limit: platform.limit,
    unit: platform.unit,
    length,
    over,
    remaining: platform.limit - length,
    ...(over
      ? { fitsThrough: lastFitting(units, platform.limit, platform.secondary?.limit ?? Infinity) }
      : {}),
    drivers: drivers.filter(Boolean),
    warnings,
  };
}
